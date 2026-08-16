const { ProcessQueue } = require('./process-queue');
const { StreamBuffer } = require('./stream-buffer');
const { streamEndPushOptions } = require('./push-options');
const { getVersion } = require('./version');
const { controlAccepted, controlRejected } = require('./control-result');
const { AcpProcessConnection } = require('./acp/process-launcher');
const { acpError } = require('./acp/sdk');

const DEFAULT_CANCEL_GRACE_MS = 5_000;
const DEFAULT_CONTROL_RECEIPT_TTL_MS = 10 * 60 * 1_000;
const DEFAULT_MAX_CONTROL_RECEIPTS = 256;
const DEFAULT_LONG_RUNNING_WARNING_MS = 60_000;
const DEFAULT_LONG_RUNNING_THROTTLE_MS = 60_000;
const DEFAULT_RUNTIME_STALLED_MS = 3 * 60_000;
const DEFAULT_TOOL_APPROVAL_TIMEOUT_MS = 60_000;
const DEFAULT_TOOL_PROGRESS_WINDOW_MS = 1_000;
const DEFAULT_MAX_TOOL_PROGRESS_EVENTS_PER_WINDOW = 10;
const DEFAULT_PERMISSION_CARD_RETRY_DELAYS_MS = Object.freeze([200, 500, 1_000]);

const ACP_TOOL_KIND_MAP = Object.freeze({
  read: { tool: 'Read', category: 'file_read' },
  edit: { tool: 'Write', category: 'file_edit' },
  delete: { tool: 'Edit', category: 'file_edit' },
  move: { tool: 'Edit', category: 'file_edit' },
  search: { tool: 'WebSearch', category: 'file_read' },
  fetch: { tool: 'WebFetch', category: 'file_read' },
  execute: { tool: 'Bash', category: 'code_exec' },
  other: { tool: 'Generic', category: 'generic' },
});

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function boundedText(value, limit = 8_000) {
  if (typeof value === 'string') return value.slice(0, limit);
  if (value == null) return '';
  try { return JSON.stringify(value).slice(0, limit); } catch { return String(value).slice(0, limit); }
}

function stablePayloadValue(value) {
  if (Array.isArray(value)) return value.map(stablePayloadValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, stablePayloadValue(value[key])])
  );
}

function toolEventFingerprint(eventType, payload) {
  return JSON.stringify(stablePayloadValue({ eventType, payload }));
}

function imSendErrorDiagnostic(error) {
  const details = [];
  let code = '';
  let current = error;
  const seen = new Set();
  for (let depth = 0; current && depth < 4 && !seen.has(current); depth += 1) {
    seen.add(current);
    if (!code && current.code != null) code = String(current.code);
    for (const value of [current.data?.details, current.details, current.message]) {
      const text = boundedText(value, 500).trim();
      if (text && !details.includes(text)) details.push(text);
    }
    current = current.cause;
  }
  return { code, detail: details.join(' | ') };
}

function isRetryableIMFrequencyError(error) {
  const diagnostic = imSendErrorDiagnostic(error);
  const normalizedCode = diagnostic.code.trim().toLowerCase();
  if (['2996', '10023', '72010', '429'].includes(normalizedCode)) return true;
  const detail = diagnostic.detail.toLowerCase();
  return detail.includes('websocket frequency block')
    || detail.includes('over frequency')
    || detail.includes('over_frequency')
    || detail.includes('frequency limit')
    || detail.includes('rate limit')
    || detail.includes('too many requests')
    || detail.includes('throttl');
}

function waitForRetry(delayMs) {
  return new Promise(resolve => setTimeout(resolve, delayMs));
}

function envMs(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function sanitizeDiagnosticSummary(value, limit = 160) {
  return boundedText(value, Math.max(limit * 4, limit))
    .replace(/\b(authorization|api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\bBearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/https?:\/\/[^\s]+/gi, '[url]')
    .replace(/[A-Za-z]:\\[^\s]+/g, '[path]')
    .replace(/\/(?:Users|home|private|tmp|var|opt|etc)\/[^\s]+/g, '[path]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function normalizedToolKind(value) {
  const kind = String(value || 'other').trim().toLowerCase();
  return kind || 'other';
}

function acpToolPayload(update, previous = {}, requiresApproval = false) {
  const merged = { ...previous, ...plainObject(update) };
  const toolUseID = String(merged.toolCallId || '');
  if (!toolUseID) return null;
  const toolKind = normalizedToolKind(merged.kind);
  const title = boundedText(merged.title || '', 512);
  const summary = boundedText(merged.summary || title, 1_000);
  if (toolKind === 'think' || toolKind === 'switch_mode') {
    return {
      merged: { ...merged, kind: toolKind },
      eventType: 'status',
      payload: {
        status: 'thinking',
        code: toolKind === 'think' ? 'ACP_THINKING' : 'ACP_SWITCH_MODE',
        message: summary || (toolKind === 'think'
          ? 'ACP runtime is thinking.'
          : 'ACP runtime is switching mode.'),
        tool_use_id: toolUseID,
        tool_kind: toolKind,
        title,
        summary,
      },
    };
  }
  const mapping = ACP_TOOL_KIND_MAP[toolKind] || ACP_TOOL_KIND_MAP.other;
  const input = plainObject(merged.rawInput);
  const locations = Array.isArray(merged.locations) ? merged.locations : [];
  const contents = Array.isArray(merged.content) ? merged.content : [];
  const diffContent = contents.find(item => item?.type === 'diff');
  const path = locations.find(item => item?.path)?.path || diffContent?.path || '';
  if (path && !input.file_path && !input.path) input.file_path = path;
  if (mapping.tool === 'Bash' && !input.command && merged.title) input.command = merged.title;

  const textContent = contents
    .filter(item => item?.type === 'content' && item.content?.type === 'text')
    .map(item => item.content.text || '')
    .join('\n');
  const status = {
    pending: 'pending',
    in_progress: 'executing',
    completed: 'completed',
    failed: 'failed',
  }[merged.status] || 'executing';
  const payload = {
    tool_use_id: toolUseID,
    tool: mapping.tool,
    tool_kind: toolKind,
    input,
    state: status,
    requires_approval: requiresApproval,
    requires_explicit_approval: false,
    tool_category: mapping.category,
    risk_level: requiresApproval ? 'high' : 'medium',
    title,
    summary,
  };
  const preview = boundedText(textContent || diffContent?.newText || '');
  const output = boundedText(merged.rawOutput);
  if (preview) payload.preview = preview;
  if (output) payload.output = output;
  if (status === 'completed') payload.exit_code = 0;
  if (status === 'failed') payload.exit_code = 1;
  if (requiresApproval) {
    payload.approval_reason = 'ACP runtime requires an App permission decision.';
  }
  return { merged: { ...merged, kind: toolKind }, eventType: 'tool', payload };
}

function permissionKey(sessionID, toolUseID) {
  return `${String(sessionID || '')}\u0000${String(toolUseID || '')}`;
}

function withControlCommitTimeout(promise, timeoutMs) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(acpError(
        'ACP_PERMISSION_COMMIT_TIMEOUT',
        'ACP permission response was not committed to the runtime.'
      )), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function acpTextChunk(update) {
  if (update?.sessionUpdate !== 'agent_message_chunk') return '';
  return update.content?.type === 'text' ? String(update.content.text || '') : '';
}

function notifyRuntimeSessionID(options, runtimeSessionID) {
  const callbacks = new Set([
    options.onRuntimeSessionId,
    options.onClaudeSessionId,
  ].filter(callback => typeof callback === 'function'));
  for (const callback of callbacks) callback(runtimeSessionID);
}

function createDeferred() {
  let resolve;
  const promise = new Promise(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

function controlReceiptKey(from, sessionID, requestID) {
  return JSON.stringify([String(from || ''), String(sessionID || ''), String(requestID || '')]);
}

function terminalReceiptKey(sessionID, requestID) {
  return JSON.stringify([String(sessionID || ''), String(requestID || '')]);
}

function waitForSettlement(promise, timeoutMs) {
  if (!(timeoutMs > 0)) return Promise.resolve(false);
  let timer;
  return Promise.race([
    Promise.resolve(promise).then(() => true),
    new Promise(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

class AcpBridge {
  constructor(imClient, options = {}) {
    if (!options.descriptor) throw new TypeError('AcpBridge requires a runtime descriptor.');
    this.imClient = imClient;
    this.descriptor = options.descriptor;
    this._controllerFactory = options.controllerFactory
      || ((descriptor, controllerOptions) => new AcpProcessConnection(descriptor, controllerOptions));
    this._controllerOptions = options.controllerOptions || {};
    this._queue = new ProcessQueue({
      maxConcurrency: options.maxConcurrency || 5,
      maxQueueSize: options.maxQueueSize || 50,
      queueTimeout: options.queueTimeout || 5 * 60 * 1000,
    });
    this._controllers = new Map();
    this._activeTurns = new Map();
    this._toolCallsBySession = new Map();
    this._pendingPermissionRequests = new Map();
    this._permissionCommitTimeoutMs = options.permissionCommitTimeoutMs || 10_000;
    const configuredApprovalTimeoutMs = Number(options.toolApprovalTimeoutMs);
    this._toolApprovalTimeoutMs = Number.isFinite(configuredApprovalTimeoutMs)
      && configuredApprovalTimeoutMs > 0
      ? configuredApprovalTimeoutMs
      : envMs('CHATCC_TOOL_APPROVAL_TIMEOUT_MS', DEFAULT_TOOL_APPROVAL_TIMEOUT_MS);
    this._cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this._controlReceiptTtlMs = options.controlReceiptTtlMs || DEFAULT_CONTROL_RECEIPT_TTL_MS;
    this._maxControlReceipts = options.maxControlReceipts || DEFAULT_MAX_CONTROL_RECEIPTS;
    this._longRunningWarningMs = options.longRunningWarningMs
      ?? DEFAULT_LONG_RUNNING_WARNING_MS;
    this._longRunningThrottleMs = options.longRunningThrottleMs
      ?? DEFAULT_LONG_RUNNING_THROTTLE_MS;
    this._runtimeStalledMs = options.runtimeStalledMs ?? DEFAULT_RUNTIME_STALLED_MS;
    this._toolProgressWindowMs = Number(options.toolProgressWindowMs) > 0
      ? Number(options.toolProgressWindowMs)
      : DEFAULT_TOOL_PROGRESS_WINDOW_MS;
    this._maxToolProgressEventsPerWindow = Number(options.maxToolProgressEventsPerWindow) > 0
      ? Number(options.maxToolProgressEventsPerWindow)
      : DEFAULT_MAX_TOOL_PROGRESS_EVENTS_PER_WINDOW;
    this._permissionCardRetryDelaysMs = Array.isArray(options.permissionCardRetryDelaysMs)
      ? options.permissionCardRetryDelaysMs
        .map(Number)
        .filter(delay => Number.isFinite(delay) && delay >= 0)
      : [...DEFAULT_PERMISSION_CARD_RETRY_DELAYS_MS];
    this._traceLogger = options.traceLogger || (process.env.NODE_ENV === 'test'
      ? () => {}
      : line => console.log(line));
    this._cancelReceipts = new Map();
    this._terminalReceipts = new Map();
    this._admittedTurns = new Map();
  }

  getQueueStatus() {
    return this._queue.getStatus();
  }

  getActiveTurn(sessionID, from = '') {
    const entry = this._activeTurns.get(String(sessionID || ''));
    if (!entry || (from && entry.from !== from)) return null;
    return this._activeTurnSnapshot(entry);
  }

  _activeTurnSnapshot(entry, now = Date.now()) {
    return {
      owner: entry.from,
      client_id: entry.from,
      msg_id: entry.msgID,
      session_id: entry.sessionID,
      request_id: entry.requestID,
      trace_id: entry.traceID,
      runtime: this.descriptor.id,
      runtime_session_id: entry.runtimeSessionID,
      status: entry.terminationUnconfirmed
        ? 'termination_unconfirmed'
        : entry.cancelRequested ? 'cancelling' : 'running',
      started_at: entry.startedAt,
      last_event_at: entry.lastEventAt,
      last_progress_at: entry.lastProgressAt,
      elapsed_ms: Math.max(0, now - entry.startedAt),
      last_acp_update_type: entry.lastAcpUpdateType,
      ...(entry.lastTool ? {
        last_tool: {
          tool_use_id: entry.lastTool.toolUseID,
          tool_kind: entry.lastTool.kind,
          title: entry.lastTool.title,
          status: entry.lastTool.status,
        },
      } : {}),
    };
  }

  _logTurn(entry, action, fields = {}) {
    const parts = [
      `[ACPTrace] action=${sanitizeDiagnosticSummary(action, 48)}`,
      `runtime=${sanitizeDiagnosticSummary(this.descriptor.id, 80)}`,
      `session=${sanitizeDiagnosticSummary(entry?.sessionID, 120)}`,
      `request=${sanitizeDiagnosticSummary(entry?.requestID, 120)}`,
      `trace=${sanitizeDiagnosticSummary(entry?.traceID, 120)}`,
      `runtime_session=${sanitizeDiagnosticSummary(entry?.runtimeSessionID, 120)}`,
    ];
    for (const [key, value] of Object.entries(fields)) {
      if (value == null || value === '') continue;
      parts.push(`${key}=${sanitizeDiagnosticSummary(value, 200)}`);
    }
    this._traceLogger(parts.join(' '));
  }

  _handleControllerLifecycle(entry, event = {}) {
    const kind = String(event.kind || 'unknown');
    this._logTurn(entry, 'process_lifecycle', {
      update: kind,
      pid: event.pid,
      exit_code: event.code,
      signal: event.signal,
      stderr_summary: event.stderrSummary || '',
    });
  }

  _startLongRunningMonitor(entry) {
    if (!(this._longRunningWarningMs > 0)) return;
    const intervalMs = Math.max(
      10,
      Math.min(1_000, Math.floor(this._longRunningWarningMs / 2) || 10)
    );
    entry.longRunningTimer = setInterval(() => {
      void this._maybeSendLongRunningStatus(entry).catch((error) => {
        this._logTurn(entry, 'long_running_status_failed', {
          update: entry.lastAcpUpdateType,
          status: error?.code || error?.message || 'send_failed',
        });
      });
    }, intervalMs);
    entry.longRunningTimer.unref?.();
  }

  _clearLongRunningMonitor(entry) {
    clearInterval(entry.longRunningTimer);
    entry.longRunningTimer = null;
  }

  async _maybeSendLongRunningStatus(entry) {
    if (entry.streamEnded || entry.cancelRequested || entry.longRunningSendInFlight) return;
    if (this._activeTurns.get(entry.sessionID) !== entry) return;
    const now = Date.now();
    const quietMs = now - entry.lastProgressAt;
    if (quietMs < this._longRunningWarningMs) return;
    if (now - entry.lastLongRunningStatusAt < this._longRunningThrottleMs) return;
    entry.longRunningSendInFlight = true;
    entry.lastLongRunningStatusAt = now;
    const runtimeState = quietMs >= this._runtimeStalledMs
      ? 'runtime_stalled'
      : 'long_running';
    const snapshot = this._activeTurnSnapshot(entry, now);
    const sanitizedLastTool = snapshot.last_tool ? {
      ...snapshot.last_tool,
      title: sanitizeDiagnosticSummary(snapshot.last_tool.title, 160),
    } : null;
    try {
      await this.imClient.sendCustomMessage(entry.from, 'agent_status', {
        msg_id: entry.msgID,
        request_id: entry.requestID,
        trace_id: entry.traceID,
        session_id: entry.sessionID,
        runtime: this.descriptor.id,
        runtime_session_id: entry.runtimeSessionID,
        adapter: 'acp_v1',
        status: 'long_running',
        runtime_state: runtimeState,
        code: runtimeState === 'runtime_stalled'
          ? 'ACP_RUNTIME_STALLED'
          : 'ACP_LONG_RUNNING',
        message: runtimeState === 'runtime_stalled'
          ? 'ACP runtime 长时间没有可见进度；Agent 仍在等待，可使用 Stop 结束本轮。'
          : 'ACP runtime 仍在运行；Agent 将继续等待，可使用 Stop 结束本轮。',
        elapsed_ms: snapshot.elapsed_ms,
        quiet_ms: quietMs,
        started_at: snapshot.started_at,
        last_event_at: snapshot.last_event_at,
        last_progress_at: snapshot.last_progress_at,
        last_acp_update_type: snapshot.last_acp_update_type,
        ...(sanitizedLastTool ? { last_tool: sanitizedLastTool } : {}),
      });
      this._logTurn(entry, 'long_running_status', {
        update: snapshot.last_acp_update_type,
        status: runtimeState,
        elapsed_ms: snapshot.elapsed_ms,
        quiet_ms: quietMs,
        tool: snapshot.last_tool?.tool_use_id || '',
        tool_kind: snapshot.last_tool?.tool_kind || '',
        tool_status: snapshot.last_tool?.status || '',
        title: sanitizeDiagnosticSummary(snapshot.last_tool?.title || '', 120),
      });
    } finally {
      entry.longRunningSendInFlight = false;
    }
  }

  async handleUserText(from, content, sessionID, options = {}) {
    const msgID = options.msgID || options.msgId || options.requestId || `acp-msg-${Date.now()}`;
    const requestID = options.requestId || msgID;
    const occupied = this._activeTurns.get(sessionID) || this._admittedTurns.get(sessionID);
    if (occupied) {
      const payload = {
        msg_id: msgID,
        request_id: requestID,
        trace_id: options.traceId || options.traceID || '',
        session_id: sessionID,
        runtime: this.descriptor.id,
        runtime_session_id: occupied.runtimeSessionID || '',
        adapter: 'acp_v1',
        exit_code: 1,
        final_state: 'busy',
        code: 'ACP_SESSION_BUSY',
        error: '该 Session 已有运行中的 ACP 任务；请等待完成或先停止当前任务。',
        active_request_id: occupied.requestID,
        can_stop: true,
        stop_hint: '使用 Stop，并将 target_request_id 设为 active_request_id。',
      };
      this._rememberTerminalReceipt(from, payload);
      this._logTurn(occupied, 'session_busy', {
        rejected_request: requestID,
        update: 'admission_rejected',
      });
      await this.imClient.sendCustomMessage(
        from,
        'stream_end',
        payload,
        streamEndPushOptions(payload, sessionID, from)
      );
      return;
    }
    const admission = {
      from,
      requestID,
      traceID: options.traceId || options.traceID || '',
      sessionID,
      runtimeSessionID: options.runtimeSessionId || '',
    };
    this._admittedTurns.set(sessionID, admission);
    try {
      return await this._queue.enqueue(sessionID, () => this._runTurn({
        from,
        content,
        sessionID,
        msgID,
        options,
      }), { requestID });
    } catch (error) {
      const cancelled = error?.code === 'ACP_CANCELLED';
      const payload = {
        msg_id: msgID,
        request_id: requestID,
        trace_id: options.traceId || options.traceID || '',
        session_id: sessionID,
        runtime: this.descriptor.id,
        adapter: 'acp_v1',
        exit_code: 1,
        final_state: cancelled ? 'cancelled' : 'queue_error',
        code: cancelled ? 'ACP_CANCELLED' : 'ACP_QUEUE_ERROR',
        error: error.message,
      };
      this._rememberTerminalReceipt(from, payload);
      await this.imClient.sendCustomMessage(
        from,
        'stream_end',
        payload,
        streamEndPushOptions(payload, sessionID, from)
      );
    } finally {
      if (this._admittedTurns.get(sessionID) === admission) {
        this._admittedTurns.delete(sessionID);
      }
    }
  }

  async _runTurn({ from, content, sessionID, msgID, options }) {
    const startedAt = Date.now();
    const turnSettled = createDeferred();
    const terminationConfirmed = createDeferred();
    const entry = {
      from,
      msgID,
      requestID: options.requestId || msgID,
      traceID: options.traceId || options.traceID || '',
      sessionID,
      runtimeSessionID: options.runtimeSessionId || '',
      streamEnded: false,
      terminalPayload: null,
      terminalSendPromise: null,
      terminalDelivered: false,
      cancelled: false,
      cancelRequested: false,
      cancelRequestID: '',
      cancelOperation: null,
      forceClosePromise: null,
      terminationUnconfirmed: false,
      terminationError: null,
      terminationConfirmed: terminationConfirmed.promise,
      resolveTerminationConfirmed: terminationConfirmed.resolve,
      turnExited: false,
      controlError: null,
      finalText: '',
      streamBuffer: null,
      startedAt,
      lastEventAt: startedAt,
      lastProgressAt: startedAt,
      lastAcpUpdateType: 'turn_started',
      lastTool: null,
      lastLongRunningStatusAt: 0,
      longRunningTimer: null,
      longRunningSendInFlight: false,
      toolDelivery: {
        lastSentFingerprints: new Map(),
        windowStartedAt: startedAt,
        progressSent: 0,
        exactSuppressed: 0,
        throttled: 0,
      },
      turnSettled: turnSettled.promise,
      resolveTurnSettled: turnSettled.resolve,
    };
    this._activeTurns.set(sessionID, entry);
    this._startLongRunningMonitor(entry);
    const streamBuffer = new StreamBuffer(async (delta) => {
      await this.imClient.sendCustomMessage(from, 'stream_chunk', {
        msg_id: msgID,
        request_id: entry.requestID,
        trace_id: entry.traceID,
        session_id: sessionID,
        runtime: this.descriptor.id,
        adapter: 'acp_v1',
        delta,
      });
    }, 0);
    entry.streamBuffer = streamBuffer;

    try {
      await this.imClient.sendCustomMessage(from, 'stream_start', {
        msg_id: msgID,
        request_id: entry.requestID,
        trace_id: entry.traceID,
        session_id: sessionID,
        runtime: this.descriptor.id,
        adapter: 'acp_v1',
        agent_version: getVersion(),
      });
      entry.lastProgressAt = Date.now();
      this._logTurn(entry, 'turn_started', { update: 'stream_start' });
      let controller = this._controllers.get(sessionID);
      if (!controller) {
        const resumeState = {
          loading: !!entry.runtimeSessionID,
          suppressedUpdates: 0,
          suppressedPermissions: 0,
        };
        controller = this._controllerFactory(this.descriptor, {
          ...this._controllerOptions,
          onLifecycleEvent: (event) => {
            try { this._controllerOptions.onLifecycleEvent?.(event); } catch {}
            this._handleControllerLifecycle(
              this._activeTurns.get(sessionID) || entry,
              event
            );
          },
          onSessionUpdate: async (notification) => {
            if (resumeState.loading) {
              resumeState.suppressedUpdates += 1;
              return;
            }
            return this._handleSessionUpdate(sessionID, notification);
          },
          onPermissionRequest: async (request, delivery) => {
            if (resumeState.loading) {
              resumeState.suppressedPermissions += 1;
              return { outcome: { outcome: 'cancelled' } };
            }
            return this._handlePermissionRequest(sessionID, request, delivery);
          },
        });
        this._controllers.set(sessionID, controller);
        let started;
        if (resumeState.loading) {
          console.log(
            `[ACPResume] load_start session=${sessionID} runtime=${this.descriptor.id}`
            + ` runtime_session=${entry.runtimeSessionID}`
          );
        }
        try {
          started = await controller.start({
            cwd: options.cwd || process.cwd(),
            runtimeSessionId: entry.runtimeSessionID,
            onRuntimeSessionId: (runtimeSessionID) => {
              entry.runtimeSessionID = runtimeSessionID;
              notifyRuntimeSessionID(options, runtimeSessionID);
            },
          });
        } catch (error) {
          if (resumeState.loading) {
            console.error(
              `[ACPResume] load_failed session=${sessionID} runtime=${this.descriptor.id}`
              + ` runtime_session=${entry.runtimeSessionID}`
              + ` code=${error?.code || 'ACP_SESSION_RESUME_FAILED'}`
            );
          }
          if (resumeState.loading && error?.code !== 'ACP_SESSION_RESUME_UNSUPPORTED') {
            throw acpError(
              'ACP_SESSION_RESUME_FAILED',
              `${this.descriptor.label || this.descriptor.id} 无法恢复原会话，请稍后重试。`,
              error
            );
          }
          throw error;
        }
        entry.runtimeSessionID = started.sessionId;
        this._logTurn(entry, 'runtime_started', {
          pid: controller.process?.pid,
          update: 'session_ready',
        });
        if (resumeState.loading) {
          console.log(
            `[ACPResume] load_complete session=${sessionID} runtime=${this.descriptor.id}`
            + ` runtime_session=${entry.runtimeSessionID}`
            + ` history_updates=${resumeState.suppressedUpdates}`
            + ` history_permissions=${resumeState.suppressedPermissions}`
          );
        }
        resumeState.loading = false;
      } else {
        entry.runtimeSessionID = controller.sessionID;
        notifyRuntimeSessionID(options, controller.sessionID);
        this._logTurn(entry, 'runtime_reused', {
          pid: controller.process?.pid,
          update: 'session_ready',
        });
      }

      this._logTurn(entry, 'prompt_start', {
        pid: controller.process?.pid,
        update: 'session/prompt',
      });
      const response = await controller.prompt(content);
      this._logTurn(entry, 'prompt_end', {
        pid: controller.process?.pid,
        update: 'prompt_response',
        status: response?.stopReason || '',
      });
      if (entry.forceClosePromise) await entry.forceClosePromise;
      await streamBuffer.flush();
      if (entry.controlError) {
        throw entry.controlError;
      } else if (response.stopReason === 'cancelled' || entry.cancelled || entry.cancelRequested) {
        await this._sendStreamEnd(entry, {
          exit_code: 1,
          final_state: 'cancelled',
          code: 'ACP_CANCELLED',
          error: `${this.descriptor.label || this.descriptor.id} 本次回复已取消。`,
        });
      } else {
        await this._sendStreamEnd(entry, {
          exit_code: 0,
          final_state: entry.finalText ? 'final_text' : 'no_final_text',
          final_text: entry.finalText,
          stop_reason: response.stopReason || '',
        });
      }
    } catch (error) {
      let terminalError = entry.controlError || error;
      if (entry.forceClosePromise) {
        try {
          await entry.forceClosePromise;
        } catch (closeError) {
          terminalError = closeError;
        }
      }
      await streamBuffer.flush();
      if (entry.terminationUnconfirmed) {
        await entry.terminationConfirmed;
        try {
          await this._sendStreamEnd(entry, {
            exit_code: 1,
            final_state: 'cancelled',
            code: 'ACP_CANCELLED',
            error: `${this.descriptor.label || this.descriptor.id} 本次回复已取消。`,
          });
        } catch {
          await this._sendStreamEnd(entry, {
            exit_code: 1,
            final_state: 'cancelled',
            code: 'ACP_CANCELLED',
            error: `${this.descriptor.label || this.descriptor.id} 本次回复已取消。`,
          });
        }
        return;
      }
      const cancelled = entry.cancelled || entry.cancelRequested;
      await this._sendStreamEnd(entry, {
        exit_code: 1,
        final_state: cancelled ? 'cancelled' : 'runtime_error',
        code: cancelled ? 'ACP_CANCELLED' : (terminalError.code || 'ACP_BRIDGE_ERROR'),
        error: cancelled
          ? `${this.descriptor.label || this.descriptor.id} 本次回复已取消。`
          : terminalError.message,
      });
      const controller = this._controllers.get(sessionID);
      this._controllers.delete(sessionID);
      await controller?.close(terminalError).catch(() => {});
    } finally {
      this._clearLongRunningMonitor(entry);
      this._settlePendingPermissions(sessionID, { outcome: { outcome: 'cancelled' } });
      await streamBuffer.end();
      entry.turnExited = true;
      entry.resolveTurnSettled();
      if (!entry.terminationUnconfirmed && this._activeTurns.get(sessionID) === entry) {
        this._activeTurns.delete(sessionID);
      }
    }
  }

  async _handleSessionUpdate(chatSessionID, { sessionId, update } = {}) {
    const entry = this._activeTurns.get(chatSessionID);
    if (!entry || (sessionId && entry.runtimeSessionID && sessionId !== entry.runtimeSessionID)) {
      return;
    }
    entry.lastEventAt = Date.now();
    entry.lastAcpUpdateType = String(update?.sessionUpdate || 'unknown');
    if (entry.cancelRequested) return;
    const text = acpTextChunk(update);
    if (text) {
      entry.finalText += text;
      entry.streamBuffer?.append(text);
      await entry.streamBuffer?.flush();
      entry.lastProgressAt = Date.now();
      this._logTurn(entry, 'session_update', {
        update: entry.lastAcpUpdateType,
        status: 'text',
        chars: text.length,
      });
      return;
    }
    if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
      await this._sendToolUpdate(entry, update, false);
      return;
    }
    this._logTurn(entry, 'session_update', {
      update: entry.lastAcpUpdateType,
      status: update?.status || '',
    });
  }

  async _handlePermissionRequest(chatSessionID, request = {}, delivery = {}) {
    const { sessionId, toolCall = {}, options = [] } = request;
    const entry = this._activeTurns.get(chatSessionID);
    if (!entry || (sessionId && entry.runtimeSessionID && sessionId !== entry.runtimeSessionID)) {
      return { outcome: { outcome: 'cancelled' } };
    }
    entry.lastEventAt = Date.now();
    entry.lastAcpUpdateType = 'session/request_permission';
    const toolUseID = String(toolCall.toolCallId || '');
    const allowOnce = options.find(option => option?.kind === 'allow_once' && option.optionId);
    const rejectOnce = options.find(option => option?.kind === 'reject_once' && option.optionId);
    if (!toolUseID || !allowOnce || !rejectOnce) {
      entry.controlError = acpError(
        'ACP_PERMISSION_OPTIONS_UNSUPPORTED',
        'ACP runtime did not provide both allow_once and reject_once permission options.'
      );
      return { outcome: { outcome: 'cancelled' } };
    }
    if (typeof delivery.waitForResponseCommit !== 'function') {
      entry.controlError = acpError(
        'ACP_PERMISSION_COMMIT_UNAVAILABLE',
        'ACP permission delivery cannot be confirmed.'
      );
      return { outcome: { outcome: 'cancelled' } };
    }

    const key = permissionKey(chatSessionID, toolUseID);
    if (this._pendingPermissionRequests.has(key)) {
      entry.controlError = acpError(
        'ACP_PERMISSION_DUPLICATE_REQUEST',
        `ACP runtime repeated pending permission ${toolUseID}.`
      );
      return { outcome: { outcome: 'cancelled' } };
    }

    let resolveRuntime;
    const outcomePromise = new Promise(resolve => { resolveRuntime = resolve; });
    const expiresAt = Date.now() + this._toolApprovalTimeoutMs;
    const pending = {
      key,
      entry,
      from: entry.from,
      chatSessionID,
      runtimeSessionID: entry.runtimeSessionID,
      toolUseID,
      allowOnceID: String(allowOnce.optionId),
      rejectOnceID: String(rejectOnce.optionId),
      waitForResponseCommit: delivery.waitForResponseCommit,
      resolveRuntime,
      decisionStarted: false,
      expiresAt,
      timer: null,
    };
    this._pendingPermissionRequests.set(key, pending);
    try {
      await this._sendPermissionCard(entry, toolCall, expiresAt);
    } catch (error) {
      this._pendingPermissionRequests.delete(key);
      entry.controlError = acpError(
        'ACP_PERMISSION_CARD_SEND_FAILED',
        'ACP permission request could not be delivered to the App.',
        error
      );
      return { outcome: { outcome: 'cancelled' } };
    }
    if (this._pendingPermissionRequests.get(key) === pending && !pending.decisionStarted) {
      const remainingApprovalMs = Math.max(1, expiresAt - Date.now());
      pending.timer = setTimeout(() => {
        void this._expirePermissionRequest(pending).catch((error) => {
          console.error(
            `[ACPControl] permission_timeout_failed runtime=${this.descriptor.id} `
            + `session=${chatSessionID} request=${entry.requestID} trace=${entry.traceID} `
            + `tool=${toolUseID} code=${error?.code || 'ACP_PERMISSION_TIMEOUT_FAILED'}`
          );
        });
      }, remainingApprovalMs);
      pending.timer.unref?.();
    }
    return outcomePromise;
  }

  async _expirePermissionRequest(pending) {
    if (this._pendingPermissionRequests.get(pending.key) !== pending
        || pending.decisionStarted) return false;

    pending.decisionStarted = true;
    clearTimeout(pending.timer);
    pending.timer = null;
    const timeoutSeconds = Math.max(1, Math.ceil(this._toolApprovalTimeoutMs / 1_000));
    const timeoutError = acpError(
      'TOOL_APPROVAL_TIMEOUT',
      `等待工具授权超过 ${timeoutSeconds} 秒，已中止本次回复。`
    );
    pending.entry.controlError = timeoutError;

    const committed = Promise.resolve(pending.waitForResponseCommit());
    pending.resolveRuntime({ outcome: { outcome: 'cancelled' } });
    let responseCommitted = false;
    try {
      await withControlCommitTimeout(committed, this._permissionCommitTimeoutMs);
      responseCommitted = true;
      console.log(
        `[ACPControl] permission_timeout_committed runtime=${this.descriptor.id} `
        + `session=${pending.chatSessionID} runtime_session=${pending.runtimeSessionID} `
        + `request=${pending.entry.requestID} trace=${pending.entry.traceID} `
        + `tool=${pending.toolUseID}`
      );
    } catch (error) {
      console.error(
        `[ACPControl] permission_timeout_commit_failed runtime=${this.descriptor.id} `
        + `session=${pending.chatSessionID} runtime_session=${pending.runtimeSessionID} `
        + `request=${pending.entry.requestID} trace=${pending.entry.traceID} `
        + `tool=${pending.toolUseID} code=${error?.code || 'ACP_PERMISSION_DELIVERY_FAILED'}`
      );
    } finally {
      if (this._pendingPermissionRequests.get(pending.key) === pending) {
        this._pendingPermissionRequests.delete(pending.key);
      }
    }

    await this._sendToolUpdate(pending.entry, {
      sessionUpdate: 'tool_call_update',
      toolCallId: pending.toolUseID,
      status: 'failed',
      rawOutput: 'Tool approval timed out.',
    }, false).catch(() => {});

    const controller = this._controllers.get(pending.chatSessionID);
    if (!controller) return true;
    if (!responseCommitted) {
      return this._forceCloseTimedOutPermission(pending, controller, timeoutError);
    }

    let cancelDelivered = false;
    try {
      cancelDelivered = await controller.cancel();
    } catch {}
    if (cancelDelivered
        && await waitForSettlement(pending.entry.turnSettled, this._cancelGraceMs)) {
      return true;
    }
    return this._forceCloseTimedOutPermission(pending, controller, timeoutError);
  }

  async _forceCloseTimedOutPermission(pending, controller, timeoutError) {
    const entry = pending.entry;
    entry.forceClosePromise = Promise.resolve().then(() => controller.close(timeoutError));
    this._logTurn(entry, 'permission_timeout_force_close', {
      pid: controller.process?.pid,
      update: 'controller_close',
      status: timeoutError.code,
      tool: pending.toolUseID,
    });
    try {
      await entry.forceClosePromise;
    } catch (error) {
      entry.terminationUnconfirmed = true;
      entry.terminationError = error;
      entry.forceClosePromise = null;
      console.error(
        `[ACPControl] permission_timeout_termination_unconfirmed runtime=${this.descriptor.id} `
        + `session=${pending.chatSessionID} runtime_session=${pending.runtimeSessionID} `
        + `request=${entry.requestID} trace=${entry.traceID} tool=${pending.toolUseID} `
        + `code=${error?.code || 'ACP_PROCESS_TERMINATION_FAILED'}`
      );
      throw error;
    }
    entry.terminationUnconfirmed = false;
    entry.terminationError = null;
    entry.resolveTerminationConfirmed();
    if (this._controllers.get(pending.chatSessionID) === controller) {
      this._controllers.delete(pending.chatSessionID);
    }
    return true;
  }

  async cancelGeneration(sessionID, from, options = {}) {
    this._pruneControlReceipts();
    const cancelRequestID = String(options.cancelRequestID || '');
    const targetRequestID = String(options.targetRequestID || '');
    const requestedRuntimeSessionID = String(options.requestedRuntimeSessionID || '');
    const receiptKey = cancelRequestID
      ? controlReceiptKey(from, sessionID, cancelRequestID)
      : '';
    const fingerprint = JSON.stringify([targetRequestID, requestedRuntimeSessionID]);
    const existingReceipt = receiptKey ? this._cancelReceipts.get(receiptKey) : null;
    if (existingReceipt) {
      if (existingReceipt.fingerprint !== fingerprint) {
        return controlRejected(
          'CONTROL_IDEMPOTENCY_CONFLICT',
          'The cancel request id was already used for a different target.',
          false
        );
      }
      if (targetRequestID) this._replayTerminalReceipt(sessionID, targetRequestID).catch(() => {});
      return existingReceipt.result;
    }

    const entry = this._activeTurns.get(sessionID);
    if (!entry) {
      const result = this._cancelInactiveTarget({
        sessionID,
        from,
        targetRequestID,
      });
      this._rememberCancelReceipt(receiptKey, fingerprint, result);
      return result;
    }
    if (entry.from !== from) {
      const result = controlRejected('CONTROL_SESSION_OWNER_MISMATCH');
      this._rememberCancelReceipt(receiptKey, fingerprint, result);
      return result;
    }
    if (requestedRuntimeSessionID && entry.runtimeSessionID
        && requestedRuntimeSessionID !== entry.runtimeSessionID) {
      const result = controlRejected(
        'CONTROL_RUNTIME_SESSION_MISMATCH',
        'The cancel request runtime session does not match the active turn.',
        false
      );
      this._rememberCancelReceipt(receiptKey, fingerprint, result);
      return result;
    }
    if (targetRequestID && targetRequestID !== entry.requestID) {
      const queuedResult = this._cancelQueuedTarget(sessionID, targetRequestID);
      if (queuedResult) {
        this._rememberCancelReceipt(receiptKey, fingerprint, queuedResult);
        return queuedResult;
      }
      const terminal = this._terminalReceipts.get(terminalReceiptKey(sessionID, targetRequestID));
      if (terminal) {
        this._replayTerminalReceipt(sessionID, targetRequestID).catch(() => {});
        const result = controlAccepted({
          status: 'already_terminal',
          target_request_id: targetRequestID,
        });
        this._rememberCancelReceipt(receiptKey, fingerprint, result);
        return result;
      }
      const result = controlRejected(
        'CONTROL_TARGET_REQUEST_MISMATCH',
        'The cancel request does not match the active or queued turn.',
        false
      );
      this._rememberCancelReceipt(receiptKey, fingerprint, result);
      return result;
    }
    const controller = this._controllers.get(sessionID);
    if (!controller) {
      const result = controlRejected('CONTROL_RUNTIME_BRIDGE_UNAVAILABLE');
      this._rememberCancelReceipt(receiptKey, fingerprint, result);
      return result;
    }

    entry.cancelRequested = true;
    entry.cancelled = true;
    entry.cancelRequestID = cancelRequestID;
    entry.lastEventAt = Date.now();
    entry.lastAcpUpdateType = 'session/cancel';
    this._logTurn(entry, 'cancel_requested', {
      update: 'session/cancel',
      status: 'cancelling',
      cancel_request: cancelRequestID,
    });
    const alreadyStopping = Boolean(entry.cancelOperation);
    if (!entry.cancelOperation) {
      entry.cancelOperation = this._cancelActiveTurn(entry, controller).catch((error) => {
        entry.cancelOperation = null;
        console.error(
          `[ACPControl] cancel convergence failed runtime=${this.descriptor.id} `
          + `session=${sessionID} request=${entry.requestID} code=${error.code || 'ACP_CANCEL_FAILED'}`
        );
        if (entry.terminationUnconfirmed) {
          return this._sendCancelTerminationFailure(entry, error).catch((sendError) => {
            console.error(
              `[ACPControl] termination failure delivery failed runtime=${this.descriptor.id} `
              + `session=${sessionID} request=${entry.requestID}: ${sendError.message}`
            );
          });
        }
        return undefined;
      });
    }
    const result = controlAccepted({
      status: alreadyStopping ? 'already_stopping' : 'accepted',
      target_request_id: targetRequestID || entry.requestID,
    });
    this._rememberCancelReceipt(receiptKey, fingerprint, result);
    return result;
  }

  _cancelInactiveTarget({ sessionID, from, targetRequestID }) {
    if (targetRequestID) {
      const queuedResult = this._cancelQueuedTarget(sessionID, targetRequestID);
      if (queuedResult) return queuedResult;
      const terminal = this._terminalReceipts.get(terminalReceiptKey(sessionID, targetRequestID));
      if (terminal) {
        this._replayTerminalReceipt(sessionID, targetRequestID).catch(() => {});
        return controlAccepted({
          status: 'already_terminal',
          target_request_id: targetRequestID,
        });
      }
      return controlRejected(
        'CONTROL_TARGET_REQUEST_NOT_FOUND',
        'The cancel target is not active, queued, or present in recent terminal receipts.',
        false
      );
    }
    const cancelledQueued = this._queue.cancelSession(
      sessionID,
      acpError('ACP_CANCELLED', 'Cancelled by user')
    );
    return cancelledQueued > 0
      ? controlAccepted({ status: 'accepted' })
      : controlRejected('CONTROL_NOT_PENDING');
  }

  _cancelQueuedTarget(sessionID, targetRequestID) {
    const cancelledQueued = this._queue.cancelRequest(
      sessionID,
      targetRequestID,
      acpError('ACP_CANCELLED', 'Cancelled by user')
    );
    return cancelledQueued > 0
      ? controlAccepted({
        status: 'accepted',
        target_request_id: targetRequestID,
        queued: true,
      })
      : null;
  }

  async _cancelActiveTurn(entry, controller) {
    const deadline = Date.now() + Math.max(0, this._cancelGraceMs);
    let forceReason = entry.terminationUnconfirmed
      ? (entry.terminationError || acpError(
        'ACP_PROCESS_TERMINATION_FAILED',
        'ACP runtime termination is still unconfirmed.'
      ))
      : null;
    if (!forceReason) {
      try {
        const permissionBudget = Math.max(1, deadline - Date.now());
        await this._cancelPendingPermissions(entry.sessionID, permissionBudget);
      } catch (error) {
        forceReason = error;
      }
    }

    if (!forceReason) {
      try {
        const delivered = await controller.cancel();
        if (!delivered) {
          forceReason = acpError(
            'ACP_CANCEL_DELIVERY_FAILED',
            'ACP runtime did not accept session/cancel.'
          );
        }
        this._logTurn(entry, 'cancel_delivered', {
          pid: controller.process?.pid,
          update: 'session/cancel',
          status: 'grace_wait',
        });
      } catch (error) {
        forceReason = error;
      }
    }

    if (!forceReason) {
      const remaining = Math.max(0, deadline - Date.now());
      if (await waitForSettlement(entry.turnSettled, remaining)) return;
      forceReason = acpError(
        'ACP_CANCEL_GRACE_EXPIRED',
        `ACP runtime did not finish within ${this._cancelGraceMs}ms after user stop.`
      );
    }

    this._settlePendingPermissions(entry.sessionID, { outcome: { outcome: 'cancelled' } });
    entry.forceClosePromise = Promise.resolve().then(() => controller.close(forceReason));
    this._logTurn(entry, 'force_close_start', {
      pid: controller.process?.pid,
      update: 'controller_close',
      status: forceReason?.code || 'forced_close',
    });
    try {
      await entry.forceClosePromise;
    } catch (error) {
      entry.terminationUnconfirmed = true;
      entry.terminationError = error;
      entry.forceClosePromise = null;
      throw error;
    }

    entry.terminationUnconfirmed = false;
    entry.terminationError = null;
    entry.resolveTerminationConfirmed();
    const diagnostics = controller.diagnostics?.() || {};
    this._logTurn(entry, 'force_close_confirmed', {
      pid: controller.process?.pid,
      update: 'controller_close',
      status: 'terminated',
      exit_code: diagnostics.exitCode,
      signal: diagnostics.signal,
      stderr_summary: diagnostics.stderrSummary,
    });
    if (this._controllers.get(entry.sessionID) === controller) {
      this._controllers.delete(entry.sessionID);
    }
    if (entry.turnExited) {
      try {
        await this._sendStreamEnd(entry, {
          exit_code: 1,
          final_state: 'cancelled',
          code: 'ACP_CANCELLED',
          error: `${this.descriptor.label || this.descriptor.id} 本次回复已取消。`,
        });
      } catch {
        await this._sendStreamEnd(entry, {
          exit_code: 1,
          final_state: 'cancelled',
          code: 'ACP_CANCELLED',
          error: `${this.descriptor.label || this.descriptor.id} 本次回复已取消。`,
        });
      } finally {
        if (this._activeTurns.get(entry.sessionID) === entry) {
          this._activeTurns.delete(entry.sessionID);
        }
      }
    }
  }

  async _sendCancelTerminationFailure(entry, error) {
    await this.imClient.sendCustomMessage(entry.from, 'error', {
      session_id: entry.sessionID,
      request_id: entry.cancelRequestID,
      target_request_id: entry.requestID,
      trace_id: entry.traceID,
      runtime_session_id: entry.runtimeSessionID,
      runtime: this.descriptor.id,
      type: 'cancel_generation_failed',
      code: error?.code || 'ACP_PROCESS_TERMINATION_FAILED',
      retryable: true,
      message: 'Agent 无法确认 runtime 已退出；停止尚未完成，请重试。',
    });
  }

  async resolveToolApproval(toolUseID, approved, from, sessionID, options = {}) {
    if (!sessionID || !toolUseID) return controlRejected('CONTROL_ID_REQUIRED');
    const key = permissionKey(sessionID, toolUseID);
    const pending = this._pendingPermissionRequests.get(key);
    if (!pending) return controlRejected('CONTROL_NOT_PENDING');
    if (pending.from !== from) return controlRejected('CONTROL_SESSION_OWNER_MISMATCH');
    if (pending.decisionStarted) {
      if (pending.approved !== approved) return controlRejected('CONTROL_ALREADY_RESOLVED');
      return pending.deliveryPromise || controlRejected('CONTROL_ALREADY_RESOLVED');
    }

    return this._deliverPermissionDecision(
      pending,
      approved,
      options.explicitUserDecision === true ? 'explicit_user' : 'app_policy'
    );
  }

  async _deliverPermissionDecision(pending, approved, origin) {
    const key = pending.key;
    const sessionID = pending.chatSessionID;
    pending.decisionStarted = true;
    clearTimeout(pending.timer);
    pending.timer = null;
    pending.approved = approved;
    const runtimeOptionID = approved ? pending.allowOnceID : pending.rejectOnceID;
    pending.deliveryPromise = (async () => {
      try {
        const committed = Promise.resolve(pending.waitForResponseCommit());
        pending.resolveRuntime({
          outcome: { outcome: 'selected', optionId: runtimeOptionID },
        });
        await withControlCommitTimeout(committed, this._permissionCommitTimeoutMs);
        this._pendingPermissionRequests.delete(key);
        console.log(
          `[ACPControl] permission_committed runtime=${this.descriptor.id} session=${sessionID} `
          + `runtime_session=${pending.runtimeSessionID} request=${pending.entry.requestID} trace=${pending.entry.traceID} `
          + `tool=${pending.toolUseID} option=${runtimeOptionID} origin=${origin}`
        );
        await this._sendToolUpdate(pending.entry, {
          sessionUpdate: 'tool_call_update',
          toolCallId: pending.toolUseID,
          status: approved ? 'in_progress' : 'failed',
          rawOutput: approved ? '' : 'Rejected once by user.',
        }, false).catch(() => {});
        return controlAccepted({ runtime_option_id: runtimeOptionID });
      } catch (error) {
        this._pendingPermissionRequests.delete(key);
        console.error(
          `[ACPControl] permission_commit_failed runtime=${this.descriptor.id} session=${sessionID} `
          + `runtime_session=${pending.runtimeSessionID} request=${pending.entry.requestID} trace=${pending.entry.traceID} `
          + `tool=${pending.toolUseID} option=${runtimeOptionID} code=${error.code || 'ACP_PERMISSION_DELIVERY_FAILED'}`
        );
        pending.entry.controlError = acpError(
          'ACP_PERMISSION_DELIVERY_FAILED',
          'ACP permission response could not be committed to the runtime.',
          error
        );
        const controller = this._controllers.get(sessionID);
        this._controllers.delete(sessionID);
        await controller?.close(pending.entry.controlError).catch(() => {});
        return controlRejected(
          'CONTROL_DELIVERY_FAILED',
          pending.entry.controlError.message,
          true,
          { runtime_option_id: runtimeOptionID }
        );
      }
    })();
    return pending.deliveryPromise;
  }

  resolveQuestionAnswer() {
    return controlRejected('CONTROL_NOT_PENDING');
  }

  async handleCompact(from, _sessionID, options = {}) {
    await this.imClient.sendCustomMessage(from, 'compact_response', {
      request_id: options.requestId || options.request_id || '',
      success: false,
      runtime: this.descriptor.id,
      adapter: 'acp_v1',
      code: 'ACP_COMPACT_UNSUPPORTED',
      error: '该 ACP runtime 尚未验证会话压缩能力。',
    }).catch(() => {});
  }

  async closeSession(sessionID, options = {}) {
    const normalizedSessionID = String(sessionID || '').trim();
    if (!normalizedSessionID) return false;

    const reason = String(options.reason || 'session_closed');
    const error = acpError(
      reason === 'client_unpaired' ? 'ACP_CLIENT_UNPAIRED' : 'ACP_SESSION_DELETED',
      reason === 'client_unpaired'
        ? 'ACP session closed because its App client was unpaired.'
        : 'ACP session closed because it was deleted.'
    );
    const queued = this._queue.cancelSession(normalizedSessionID, error.message);
    const entry = this._activeTurns.get(normalizedSessionID);
    if (entry) entry.controlError = error;
    const pendingCount = [...this._pendingPermissionRequests.values()]
      .filter(pending => pending.chatSessionID === normalizedSessionID).length;
    this._settlePendingPermissions(
      normalizedSessionID,
      { outcome: { outcome: 'cancelled' } }
    );

    const controller = this._controllers.get(normalizedSessionID);
    await controller?.close(error);
    if (this._controllers.get(normalizedSessionID) === controller) {
      this._controllers.delete(normalizedSessionID);
    }
    this._toolCallsBySession.delete(normalizedSessionID);

    const closed = Boolean(controller || entry || queued > 0 || pendingCount > 0);
    console.log(
      `[ACPLifecycle] close_session runtime=${this.descriptor.id} session=${normalizedSessionID} `
      + `owner=${String(options.from || '')} reason=${reason} closed=${closed}`
    );
    return closed;
  }

  async killAll() {
    this._queue.cancelAll('Cancelled by shutdown');
    this._settlePendingPermissions('', { outcome: { outcome: 'cancelled' } }, true);
    const controllers = [...this._controllers.values()];
    this._controllers.clear();
    await Promise.all(controllers.map(controller => controller.close().catch(() => {})));
    this._toolCallsBySession.clear();
  }

  async _sendToolUpdate(entry, update, requiresApproval, payloadOverrides = {}) {
    const sessionTools = this._toolCallsBySession.get(entry.sessionID) || new Map();
    this._toolCallsBySession.set(entry.sessionID, sessionTools);
    const toolUseID = String(update?.toolCallId || '');
    const mapped = acpToolPayload(update, sessionTools.get(toolUseID), requiresApproval);
    if (!mapped) return;
    sessionTools.set(toolUseID, mapped.merged);
    entry.lastTool = {
      toolUseID,
      kind: mapped.merged.kind,
      title: boundedText(mapped.merged.title || '', 512),
      status: String(mapped.merged.status || 'in_progress'),
    };
    const common = {
      msg_id: entry.msgID,
      request_id: entry.requestID,
      trace_id: entry.traceID,
      session_id: entry.sessionID,
      runtime: this.descriptor.id,
      runtime_session_id: entry.runtimeSessionID,
      adapter: 'acp_v1',
    };
    const eventType = mapped.eventType === 'status' ? 'agent_status' : 'agent_tool';
    const payload = { ...common, ...mapped.payload, ...payloadOverrides };
    const delivery = entry.toolDelivery;
    const fingerprint = toolEventFingerprint(eventType, payload);
    const lastFingerprint = delivery?.lastSentFingerprints.get(toolUseID);
    if (!requiresApproval && lastFingerprint === fingerprint) {
      delivery.exactSuppressed += 1;
      return mapped.eventType;
    }

    const isProgress = !requiresApproval && (
      mapped.eventType === 'status' || payload.state === 'executing'
    );
    if (delivery && isProgress) {
      const now = Date.now();
      if (now - delivery.windowStartedAt >= this._toolProgressWindowMs) {
        delivery.windowStartedAt = now;
        delivery.progressSent = 0;
      }
      if (delivery.progressSent >= this._maxToolProgressEventsPerWindow) {
        delivery.throttled += 1;
        return mapped.eventType;
      }
    }

    await this.imClient.sendCustomMessage(
      entry.from,
      eventType,
      payload
    );
    if (delivery) {
      delivery.lastSentFingerprints.set(toolUseID, fingerprint);
      if (isProgress) delivery.progressSent += 1;
      this._flushToolSuppressionDiagnostics(entry);
    }
    entry.lastProgressAt = Date.now();
    this._logTurn(entry, 'session_update', {
      update: entry.lastAcpUpdateType,
      status: entry.lastTool.status,
      tool: toolUseID,
      tool_kind: entry.lastTool.kind,
      title: sanitizeDiagnosticSummary(entry.lastTool.title, 120),
      visible_event: mapped.eventType === 'status' ? 'agent_status' : 'agent_tool',
    });
    return mapped.eventType;
  }

  _flushToolSuppressionDiagnostics(entry) {
    const delivery = entry?.toolDelivery;
    if (!delivery || (!delivery.exactSuppressed && !delivery.throttled)) return;
    this._logTurn(entry, 'tool_updates_coalesced', {
      update: entry.lastAcpUpdateType,
      exact_duplicates: delivery.exactSuppressed,
      throttled_progress: delivery.throttled,
      progress_window_ms: this._toolProgressWindowMs,
      progress_limit: this._maxToolProgressEventsPerWindow,
    });
    delivery.exactSuppressed = 0;
    delivery.throttled = 0;
  }

  async _sendPermissionCard(entry, toolCall, expiresAt) {
    const retryDelays = this._permissionCardRetryDelaysMs;
    let attempt = 0;
    while (true) {
      attempt += 1;
      try {
        const result = await this._sendToolUpdate(entry, toolCall, true, {
          state: 'pending',
          expires_at: expiresAt,
        });
        if (attempt > 1) {
          this._logTurn(entry, 'permission_card_send_recovered', {
            update: 'session/request_permission',
            tool: String(toolCall?.toolCallId || ''),
            attempts: attempt,
          });
        }
        return result;
      } catch (error) {
        const diagnostic = imSendErrorDiagnostic(error);
        const retryable = isRetryableIMFrequencyError(error);
        const retryDelayMs = retryDelays[attempt - 1];
        const withinDeadline = Number.isFinite(retryDelayMs)
          && Date.now() + retryDelayMs < expiresAt;
        const willRetry = retryable && withinDeadline;
        this._logTurn(entry, 'permission_card_send_failed', {
          update: 'session/request_permission',
          tool: String(toolCall?.toolCallId || ''),
          attempt,
          max_attempts: retryDelays.length + 1,
          retryable,
          retry_delay_ms: willRetry ? retryDelayMs : 0,
          im_code: diagnostic.code || 'unknown',
          im_detail: diagnostic.detail || 'unknown',
        });
        try {
          error.chatccIMDeliveryAttempts = attempt;
          error.chatccIMErrorCode = diagnostic.code;
          error.chatccIMErrorDetail = diagnostic.detail;
        } catch {}
        if (!willRetry) throw error;
        await waitForRetry(retryDelayMs);
      }
    }
  }

  async _cancelPendingPermissions(sessionID, timeoutMs = this._permissionCommitTimeoutMs) {
    const pendingItems = [...this._pendingPermissionRequests.values()]
      .filter(pending => pending.chatSessionID === sessionID && !pending.decisionStarted);
    for (const pending of pendingItems) {
      pending.decisionStarted = true;
      clearTimeout(pending.timer);
      pending.timer = null;
      const committed = Promise.resolve(pending.waitForResponseCommit());
      pending.resolveRuntime({ outcome: { outcome: 'cancelled' } });
      await withControlCommitTimeout(committed, timeoutMs);
      this._pendingPermissionRequests.delete(pending.key);
      await this._sendToolUpdate(pending.entry, {
        sessionUpdate: 'tool_call_update',
        toolCallId: pending.toolUseID,
        status: 'failed',
        rawOutput: 'Cancelled by user.',
      }, false).catch(() => {});
    }
    return pendingItems.length;
  }

  _settlePendingPermissions(sessionID, outcome, all = false) {
    for (const pending of [...this._pendingPermissionRequests.values()]) {
      if (!all && pending.chatSessionID !== sessionID) continue;
      this._pendingPermissionRequests.delete(pending.key);
      clearTimeout(pending.timer);
      pending.timer = null;
      if (!pending.decisionStarted) {
        pending.decisionStarted = true;
        pending.resolveRuntime(outcome);
      }
    }
  }

  _rememberCancelReceipt(key, fingerprint, result) {
    if (!key) return;
    this._cancelReceipts.set(key, {
      fingerprint,
      result,
      expiresAt: Date.now() + this._controlReceiptTtlMs,
    });
    this._pruneControlReceipts();
  }

  _rememberTerminalReceipt(from, payload) {
    const requestID = String(payload?.request_id || '');
    const sessionID = String(payload?.session_id || '');
    if (!requestID || !sessionID) return;
    this._terminalReceipts.set(terminalReceiptKey(sessionID, requestID), {
      from,
      payload,
      delivered: false,
      expiresAt: Date.now() + this._controlReceiptTtlMs,
    });
    this._pruneControlReceipts();
  }

  async _replayTerminalReceipt(sessionID, requestID) {
    const receipt = this._terminalReceipts.get(terminalReceiptKey(sessionID, requestID));
    if (!receipt) return false;
    if (receipt.delivered) return true;
    await this.imClient.sendCustomMessage(
      receipt.from,
      'stream_end',
      receipt.payload,
      streamEndPushOptions(receipt.payload, sessionID, receipt.from)
    );
    receipt.delivered = true;
    return true;
  }

  _pruneControlReceipts() {
    const now = Date.now();
    for (const [key, receipt] of this._cancelReceipts) {
      if (receipt.expiresAt <= now) this._cancelReceipts.delete(key);
    }
    for (const [key, receipt] of this._terminalReceipts) {
      if (receipt.expiresAt <= now) this._terminalReceipts.delete(key);
    }
    while (this._cancelReceipts.size > this._maxControlReceipts) {
      this._cancelReceipts.delete(this._cancelReceipts.keys().next().value);
    }
    while (this._terminalReceipts.size > this._maxControlReceipts) {
      this._terminalReceipts.delete(this._terminalReceipts.keys().next().value);
    }
  }

  async _sendStreamEnd(entry, payload) {
    this._flushToolSuppressionDiagnostics(entry);
    if (!entry.terminalPayload) {
      entry.terminalPayload = {
        msg_id: entry.msgID,
        request_id: entry.requestID,
        trace_id: entry.traceID,
        session_id: entry.sessionID,
        runtime: this.descriptor.id,
        runtime_session_id: entry.runtimeSessionID,
        adapter: 'acp_v1',
        agent_version: getVersion(),
        ...payload,
      };
      this._rememberTerminalReceipt(entry.from, entry.terminalPayload);
    }
    if (entry.terminalDelivered) return;
    if (entry.terminalSendPromise) return entry.terminalSendPromise;

    const receipt = this._terminalReceipts.get(
      terminalReceiptKey(entry.sessionID, entry.requestID)
    );
    entry.terminalSendPromise = this.imClient.sendCustomMessage(
      entry.from,
      'stream_end',
      entry.terminalPayload,
      streamEndPushOptions(entry.terminalPayload, entry.sessionID, entry.from)
    ).then(() => {
      entry.streamEnded = true;
      entry.terminalDelivered = true;
      this._logTurn(entry, 'stream_end', {
        update: 'stream_end',
        status: entry.terminalPayload.final_state,
        code: entry.terminalPayload.code || '',
      });
      if (receipt) receipt.delivered = true;
    }).finally(() => {
      entry.terminalSendPromise = null;
    });
    return entry.terminalSendPromise;
  }
}

module.exports = {
  AcpBridge,
  acpTextChunk,
  notifyRuntimeSessionID,
};
