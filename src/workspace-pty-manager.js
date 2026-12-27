const os = require('os');
const path = require('path');
const { probeNodePtySupport } = require('./terminal-capabilities');
const { isNativeWindowsLimited } = require('./platform-profile');
const { resolveRemoteWorkspace } = require('./workspace-discovery');
const logUploader = require('./log-uploader');

const PTY_PROTOCOL_VERSION = 1;
// A request-local transport cannot be supplied by an inbound IM payload.
const LOCAL_REPLY = Symbol('localPtyReply');
const DEFAULT_KEEPALIVE_INTERVAL_MS = 30_000;
const DEFAULT_LEASE_TIMEOUT_MS = 90_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_TRANSPORT_GRACE_MS = 90_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;
const DEFAULT_REPLAY_MAX_BYTES = 256 * 1024;
const DEFAULT_OUTPUT_CHUNK_BYTES = 6 * 1024;
const DEFAULT_MAX_INPUT_BYTES = 8 * 1024;
const DEFAULT_MAX_INPUT_QUEUE_ITEMS = 64;
const DEFAULT_MAX_INPUT_QUEUE_BYTES = 64 * 1024;
const DEFAULT_MAX_CLIENT_PTYS = 4;
const DEFAULT_MAX_AGENT_PTYS = 16;
const DEFAULT_MAX_PENDING_OUTPUT_EVENTS = 128;
const DEFAULT_MAX_PENDING_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_MAX_CONCURRENT_SENDS = 4;
const DEFAULT_MAX_PENDING_SENDS = 256;
const DEFAULT_MAX_CONCURRENT_EMERGENCY_SENDS = 2;
const DEFAULT_MAX_PENDING_EMERGENCY_SENDS = 32;
const DEFAULT_MAX_DELIVERY_FAILURES = 2;
const DEFAULT_TERMINATION_CONFIRM_MS = 1_000;
const MAX_TOMBSTONES = 256;
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

let sharedNodePtyStatusPromise;

function loadSharedNodePtyStatusAsync() {
  if (!sharedNodePtyStatusPromise) sharedNodePtyStatusPromise = probeNodePtySupport();
  return sharedNodePtyStatusPromise;
}

function byteLength(value) {
  return Buffer.byteLength(String(value || ''), 'utf8');
}

function validIdentifier(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 160
    && value.trim() === value
    && !value.includes('\0');
}

function validRequestCorrelation(data = {}) {
  return validIdentifier(data.request_id) && validIdentifier(data.trace_id);
}

function splitUtf8(value, maxBytes = DEFAULT_OUTPUT_CHUNK_BYTES) {
  const text = String(value || '');
  if (!text) return [];
  const chunks = [];
  let current = '';
  let currentBytes = 0;
  for (const codePoint of text) {
    const bytes = byteLength(codePoint);
    if (current && currentBytes + bytes > maxBytes) {
      chunks.push(current);
      current = '';
      currentBytes = 0;
    }
    current += codePoint;
    currentBytes += bytes;
  }
  if (current) chunks.push(current);
  return chunks;
}

function sessionFromStore(sessions, sessionID) {
  if (!sessionID) return null;
  if (typeof sessions?.get === 'function') return sessions.get(sessionID) || null;
  return sessions?.[sessionID] || null;
}

function signalName(signal) {
  if (typeof signal === 'string') return signal;
  if (Number.isInteger(signal) && signal !== 0) return String(signal);
  return '';
}

function workspaceError(result) {
  const codeMap = {
    SESSION_WORKSPACE_PATH_REQUIRED: 'TERMINAL_INVALID_REQUEST',
    SESSION_WORKSPACE_NOT_FOUND: 'WORKSPACE_NOT_FOUND',
    SESSION_WORKSPACE_NOT_DIRECTORY: 'WORKSPACE_NOT_DIRECTORY',
    SESSION_WORKSPACE_NOT_ALLOWED: 'WORKSPACE_DENIED',
  };
  return {
    code: codeMap[result?.code] || 'WORKSPACE_DENIED',
    message: result?.message || 'Workspace is not available',
  };
}

class BoundedKeyedSendScheduler {
  constructor(send, options = {}) {
    this._send = send;
    this._maxConcurrent = Math.max(1, Number(options.maxConcurrent || 1));
    this._maxPending = Math.max(0, Number(options.maxPending || 0));
    this._active = 0;
    this._pendingCount = 0;
    this._queues = new Map();
    this._activeKeys = new Set();
    this._activeTasks = new Map();
    this._closed = false;
  }

  enqueue(task) {
    if (this._closed || this._pendingCount >= this._maxPending) return false;
    const key = String(task.key || 'global');
    const queue = this._queues.get(key) || [];
    queue.push(task);
    this._queues.set(key, queue);
    this._pendingCount += 1;
    this._pump();
    return true;
  }

  _pump() {
    if (this._closed) return;
    while (this._active < this._maxConcurrent) {
      const nextKey = [...this._queues.keys()].find(key => (
        !this._activeKeys.has(key) && (this._queues.get(key)?.length || 0) > 0
      ));
      if (!nextKey) break;
      const queue = this._queues.get(nextKey);
      const task = queue.shift();
      this._pendingCount -= 1;
      if (queue.length === 0) this._queues.delete(nextKey);
      this._active += 1;
      this._activeKeys.add(nextKey);
      this._activeTasks.set(nextKey, task);
      let sendPromise;
      try {
        sendPromise = Promise.resolve(this._send(task.to, task.ccType, task.payload));
      } catch (error) {
        sendPromise = Promise.reject(error);
      }
      sendPromise.then(
        () => task.onSent?.(),
        error => task.onFailure?.(error)
      ).catch(error => {
        console.error(`[WorkspacePTY] send callback failed: ${error.message}`);
      }).finally(() => {
        this._active = Math.max(0, this._active - 1);
        this._activeKeys.delete(nextKey);
        this._activeTasks.delete(nextKey);
        if (!this._closed) this._pump();
      });
    }
  }

  _notifyDropped(task) {
    try {
      task.onDropped?.();
    } catch (error) {
      console.error(`[WorkspacePTY] send drop callback failed: ${error.message}`);
    }
  }

  close() {
    this._closed = true;
    for (const queue of this._queues.values()) {
      for (const task of queue) this._notifyDropped(task);
    }
    this._queues.clear();
    this._pendingCount = 0;
  }

  dropKey(key) {
    const normalizedKey = String(key || 'global');
    const queue = this._queues.get(normalizedKey);
    if (!queue) return 0;
    this._queues.delete(normalizedKey);
    this._pendingCount = Math.max(0, this._pendingCount - queue.length);
    for (const task of queue) this._notifyDropped(task);
    return queue.length;
  }

  dropRecipient(recipient) {
    let dropped = 0;
    for (const [key, queue] of [...this._queues.entries()]) {
      const kept = [];
      for (const task of queue) {
        if (task.to === recipient) {
          dropped += 1;
          this._notifyDropped(task);
        } else {
          kept.push(task);
        }
      }
      if (kept.length > 0) this._queues.set(key, kept);
      else this._queues.delete(key);
    }
    this._pendingCount = Math.max(0, this._pendingCount - dropped);
    return dropped;
  }

  activeForRecipient(recipient) {
    return [...this._activeTasks.values()].filter(task => task.to === recipient).length;
  }

  status() {
    return {
      active: this._active,
      pending: this._pendingCount,
    };
  }
}

class WorkspacePtyManager {
  constructor(options = {}) {
    this.imClient = options.imClient;
    this.sessions = options.sessions;
    this.pairedClientIDs = options.pairedClientIDs || new Set();
    this.agentID = String(options.agentID || this.imClient?.userID || '');
    this.workspaceDiscoveryOptions = options.workspaceDiscoveryOptions || {};
    this.now = options.now || Date.now;
    this.killProcess = options.killProcess || process.kill.bind(process);
    const injectedPty = Object.prototype.hasOwnProperty.call(options, 'ptyModule');
    this.pty = injectedPty ? options.ptyModule : null;
    this.ptyUnavailableReason = injectedPty
      ? (options.ptyUnavailableReason || 'node_pty_unavailable')
      : 'node_pty_probe_pending';
    this._ptyProbePending = !injectedPty;
    this._ptyProbePromise = injectedPty
      ? Promise.resolve()
      : loadSharedNodePtyStatusAsync().then(status => {
        this.pty = status.module;
        this.ptyUnavailableReason = status.reason || 'node_pty_unavailable';
        this._ptyProbePending = false;
      });
    this.platformAllowed = options.platformAllowed !== false && !isNativeWindowsLimited(options);
    this.keepaliveIntervalMs = Number(options.keepaliveIntervalMs || DEFAULT_KEEPALIVE_INTERVAL_MS);
    this.leaseTimeoutMs = Number(options.leaseTimeoutMs || DEFAULT_LEASE_TIMEOUT_MS);
    this.idleTimeoutMs = Number(options.idleTimeoutMs || DEFAULT_IDLE_TIMEOUT_MS);
    this.transportGraceMs = Number(options.transportGraceMs || DEFAULT_TRANSPORT_GRACE_MS);
    this.shutdownGraceMs = Number(options.shutdownGraceMs || DEFAULT_SHUTDOWN_GRACE_MS);
    this.replayMaxBytes = Number(options.replayMaxBytes || DEFAULT_REPLAY_MAX_BYTES);
    this.outputChunkBytes = Number(options.outputChunkBytes || DEFAULT_OUTPUT_CHUNK_BYTES);
    this.maxInputBytes = Number(options.maxInputBytes || DEFAULT_MAX_INPUT_BYTES);
    this.maxInputQueueItems = Number(options.maxInputQueueItems || DEFAULT_MAX_INPUT_QUEUE_ITEMS);
    this.maxInputQueueBytes = Number(options.maxInputQueueBytes || DEFAULT_MAX_INPUT_QUEUE_BYTES);
    this.maxClientPtys = Number(options.maxClientPtys || DEFAULT_MAX_CLIENT_PTYS);
    this.maxAgentPtys = Number(options.maxAgentPtys || DEFAULT_MAX_AGENT_PTYS);
    this.maxPendingOutputEvents = Number(
      options.maxPendingOutputEvents || DEFAULT_MAX_PENDING_OUTPUT_EVENTS
    );
    this.maxPendingOutputBytes = Number(
      options.maxPendingOutputBytes || DEFAULT_MAX_PENDING_OUTPUT_BYTES
    );
    this.maxDeliveryFailures = Math.max(
      2,
      Number(options.maxDeliveryFailures || DEFAULT_MAX_DELIVERY_FAILURES)
    );
    this.terminationConfirmMs = Math.max(
      1,
      Number(options.terminationConfirmMs || DEFAULT_TERMINATION_CONFIRM_MS)
    );
    this._entries = new Map();
    this._closing = new Map();
    this._tombstones = new Map();
    this._shuttingDown = false;
    this._transportDisconnectedAt = null;
    this._sendScheduler = new BoundedKeyedSendScheduler(
      (to, ccType, payload) => this.imClient.sendCustomMessage(to, ccType, payload),
      {
        maxConcurrent: options.maxConcurrentSends || DEFAULT_MAX_CONCURRENT_SENDS,
        maxPending: options.maxPendingSends || DEFAULT_MAX_PENDING_SENDS,
      }
    );
    this._emergencyScheduler = new BoundedKeyedSendScheduler(
      (to, ccType, payload) => this.imClient.sendCustomMessage(to, ccType, payload),
      {
        maxConcurrent: options.maxConcurrentEmergencySends
          || DEFAULT_MAX_CONCURRENT_EMERGENCY_SENDS,
        maxPending: options.maxPendingEmergencySends || DEFAULT_MAX_PENDING_EMERGENCY_SENDS,
      }
    );
    const sweepIntervalMs = Math.max(50, Number(options.sweepIntervalMs || 1_000));
    this._sweepTimer = setInterval(() => {
      this.sweepNow().catch(error => {
        console.error(`[WorkspacePTY] lifecycle sweep failed: ${error.message}`);
      });
    }, sweepIntervalMs);
    this._sweepTimer.unref?.();
  }

  capability() {
    if (!this.platformAllowed) {
      return {
        terminal_workspace_pty: false,
        terminal_workspace_pty_status: 'unavailable',
        terminal_workspace_pty_reason: 'platform_unsupported',
      };
    }
    if (this._ptyProbePending || !this.pty || typeof this.pty.spawn !== 'function') {
      return {
        terminal_workspace_pty: false,
        terminal_workspace_pty_status: 'unavailable',
        terminal_workspace_pty_reason: this.ptyUnavailableReason,
      };
    }
    if (this._shuttingDown) {
      return {
        terminal_workspace_pty: false,
        terminal_workspace_pty_status: 'unavailable',
        terminal_workspace_pty_reason: 'manager_shutting_down',
      };
    }
    return {
      terminal_workspace_pty: true,
      terminal_workspace_pty_status: 'available',
      terminal_workspace_pty_reason: '',
    };
  }

  activeCount() {
    return this._entries.size;
  }

  async ready() {
    await this._ptyProbePromise;
    return this.capability();
  }

  resourceStatus() {
    let pendingOutputEvents = 0;
    let pendingInputItems = 0;
    for (const entry of this._entries.values()) {
      pendingOutputEvents += entry.pendingOutputEvents;
      pendingInputItems += entry.inputQueue.length;
    }
    const normal = this._sendScheduler.status();
    const emergency = this._emergencyScheduler.status();
    return {
      active_terminals: this._entries.size,
      closing_terminals: this._closing.size,
      active_sends: normal.active,
      pending_sends: normal.pending,
      active_emergency_sends: emergency.active,
      pending_emergency_sends: emergency.pending,
      pending_output_events: pendingOutputEvents,
      pending_input_items: pendingInputItems,
      timers: (this._sweepTimer ? 1 : 0)
        + [...this._closing.values()].filter(entry => entry.killTimer).length,
      replay_bytes: [...this._entries.values()].reduce((sum, entry) => sum + entry.replayBytes, 0),
    };
  }

  async handle(from, data = {}, reply) {
    if (reply) data = { ...data, [LOCAL_REPLY]: reply };
    switch (data.cc_type) {
      case 'terminal_pty_open':
        return this._handleOpen(from, data);
      case 'terminal_pty_input':
        return this._handleInput(from, data);
      case 'terminal_pty_resize':
        return this._handleResize(from, data);
      case 'terminal_pty_interrupt':
        return this._handleInterrupt(from, data);
      case 'terminal_pty_close':
        return this._handleClose(from, data);
      case 'terminal_pty_keepalive':
        return this._handleKeepalive(from, data);
      case 'terminal_pty_attach':
        return this._handleAttach(from, data);
      default:
        return false;
    }
  }

  _log(level, action, entry, data = {}) {
    logUploader.collect(level, `[WorkspacePTY] ${action}`, {
      tag: 'WorkspacePTY',
      terminal_id: entry?.terminalID || data.terminal_id || '',
      session_id: entry?.sessionID || data.session_id || '',
      request_id: data.request_id || '',
      trace_id: data.trace_id || entry?.traceID || '',
      client_id: entry?.ownerClientID || data.client_id || '',
      ...data,
    });
  }

  _isPaired(from) {
    return !!from && this.pairedClientIDs.has(from);
  }

  _responseKey(terminalID) {
    return `terminal:${terminalID || 'unknown'}`;
  }

  _queueMessage(to, ccType, payload, options = {}) {
    const scheduler = options.emergency ? this._emergencyScheduler : this._sendScheduler;
    return scheduler.enqueue({
      key: options.key || this._responseKey(payload.terminal_id),
      to,
      ccType,
      payload,
      onSent: options.onSent,
      onFailure: options.onFailure,
      onDropped: options.onDropped,
    });
  }

  _queueDirect(to, ccType, data, payload, callbacks = {}) {
    const normalizedCallbacks = typeof callbacks === 'function'
      ? { onFailure: callbacks }
      : callbacks;
    const message = {
      request_id: data.request_id || '',
      trace_id: data.trace_id || '',
      ...payload,
    };
    if (data[LOCAL_REPLY]) {
      data[LOCAL_REPLY](ccType, message);
      normalizedCallbacks.onSent?.();
      return true;
    }
    const options = {
      key: this._responseKey(data.terminal_id),
      onSent: normalizedCallbacks.onSent,
      onFailure: normalizedCallbacks.onFailure,
      onDropped: normalizedCallbacks.onDropped,
    };
    if (this._queueMessage(to, ccType, message, options)) return true;
    return this._queueMessage(to, ccType, message, {
      ...options,
      emergency: true,
    });
  }

  _directError(from, responseType, data, code, message) {
    this._queueDirect(from, responseType, data, {
      status: 'error',
      terminal_id: data.terminal_id || '',
      code,
      message,
    });
    return true;
  }

  _nextSeq(entry) {
    entry.terminalSeq += 1;
    return entry.terminalSeq;
  }

  _eventPayload(entry, payload = {}) {
    return {
      trace_id: entry.traceID,
      terminal_id: entry.terminalID,
      terminal_seq: this._nextSeq(entry),
      ...(entry.sessionID ? { session_id: entry.sessionID } : {}),
      workspace_id: entry.workspaceID,
      workspace_path: entry.workspacePath,
      ...payload,
    };
  }

  _appendReplay(entry, ccType, payload) {
    const bytes = byteLength(JSON.stringify({ cc_type: ccType, ...payload }));
    entry.replay.push({ ccType, payload: { ...payload }, bytes });
    entry.replayBytes += bytes;
    while (entry.replayBytes > this.replayMaxBytes && entry.replay.length > 0) {
      const removed = entry.replay.shift();
      entry.replayBytes -= removed.bytes;
    }
  }

  _emit(entry, ccType, payload = {}, options = {}) {
    if ((entry.finalized && !options.allowAfterFinalize) || entry.suppressClientEvents) return false;
    const eventPayload = options.prebuilt || this._eventPayload(entry, payload);
    if (!options.skipReplay) this._appendReplay(entry, ccType, eventPayload);
    if (this._transportDisconnectedAt !== null || entry.deliveryPaused) return true;
    if (!options.emergency) {
      const bytes = byteLength(JSON.stringify(eventPayload));
      if (entry.pendingOutputEvents >= this.maxPendingOutputEvents
          || entry.pendingOutputBytes + bytes > this.maxPendingOutputBytes) {
        this._handleBackpressure(entry, 'terminal output queue limit reached');
        return false;
      }
      entry.pendingOutputEvents += 1;
      entry.pendingOutputBytes += bytes;
      const accepted = this._queueMessage(entry.ownerClientID, ccType, eventPayload, {
        key: this._responseKey(entry.terminalID),
        onSent: () => {
          entry.pendingOutputEvents = Math.max(0, entry.pendingOutputEvents - 1);
          entry.pendingOutputBytes = Math.max(0, entry.pendingOutputBytes - bytes);
        },
        onFailure: (error) => {
          entry.pendingOutputEvents = Math.max(0, entry.pendingOutputEvents - 1);
          entry.pendingOutputBytes = Math.max(0, entry.pendingOutputBytes - bytes);
          this._handleDeliveryFailure(entry, error?.message || 'IM send failed');
        },
        onDropped: () => {
          entry.pendingOutputEvents = Math.max(0, entry.pendingOutputEvents - 1);
          entry.pendingOutputBytes = Math.max(0, entry.pendingOutputBytes - bytes);
        },
      });
      if (!accepted) {
        entry.pendingOutputEvents = Math.max(0, entry.pendingOutputEvents - 1);
        entry.pendingOutputBytes = Math.max(0, entry.pendingOutputBytes - bytes);
        this._handleBackpressure(entry, 'global PTY send queue limit reached');
      }
      return accepted;
    }
    return this._queueMessage(entry.ownerClientID, ccType, eventPayload, {
      emergency: true,
      key: this._responseKey(entry.terminalID),
    });
  }

  _emitOutput(entry, data) {
    if (!data || entry.state !== 'running') return;
    entry.lastActivityAt = this.now();
    for (const chunk of splitUtf8(data, this.outputChunkBytes)) {
      if (entry.state !== 'running') break;
      this._emit(entry, 'terminal_pty_output', {
        data: chunk,
        replay: false,
      });
    }
  }

  _emitAsyncError(entry, data, code, message) {
    const from = data._from || '';
    if (data[LOCAL_REPLY]) {
      return this._directError(from, 'terminal_pty_error', data, code, message);
    }
    const terminalID = data.terminal_id || '';
    const ownedEntry = entry?.ownerClientID === from ? entry : null;
    const tombstone = !ownedEntry ? this._tombstones.get(terminalID) : null;
    const ownedTombstone = tombstone?.ownerClientID === from ? tombstone : null;
    const terminalSeq = ownedEntry
      ? this._nextSeq(ownedEntry)
      : ((ownedTombstone?.terminalSeq || 0) + 1);
    if (ownedTombstone) ownedTombstone.terminalSeq = terminalSeq;
    const payload = {
      trace_id: data.trace_id || '',
      terminal_id: terminalID,
      terminal_seq: terminalSeq,
      request_id: data.request_id || '',
      code,
      message,
      ...(ownedEntry?.sessionID ? { session_id: ownedEntry.sessionID } : {}),
    };
    if (ownedEntry) this._appendReplay(ownedEntry, 'terminal_pty_error', payload);
    return this._queueMessage(from, 'terminal_pty_error', payload, {
      key: this._responseKey(terminalID),
    });
  }

  _validateOpenAuthorization(from, data, workspace) {
    if (this._shuttingDown) {
      return {
        code: 'TERMINAL_PTY_UNAVAILABLE',
        message: 'Persistent workspace PTY manager is shutting down',
      };
    }
    if (!this._isPaired(from) || !this.agentID || data.agent_id !== this.agentID) {
      return {
        code: 'TERMINAL_FORBIDDEN',
        message: 'Sender or Agent identity is not authorized',
      };
    }
    if (!data.session_id) return { session: null };
    const session = sessionFromStore(this.sessions, data.session_id);
    if (!session) {
      return { code: 'SESSION_NOT_FOUND', message: 'Bound Session was not found' };
    }
    if (session.clientID !== from) {
      return { code: 'SESSION_FORBIDDEN', message: 'Bound Session belongs to another client' };
    }
    if (session.projectMode !== 'remote_workspace'
        || session.workspaceRestricted !== true
        || session.workspaceID !== workspace.workspaceID
        || session.workspacePath !== workspace.workspacePath) {
      return {
        code: 'SESSION_WORKSPACE_MISMATCH',
        message: 'Bound Session does not identify the same remote workspace',
      };
    }
    return { session };
  }

  async _handleOpen(from, data) {
    if (!this._isPaired(from) || !this.agentID || data.agent_id !== this.agentID) {
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        'TERMINAL_FORBIDDEN',
        'Sender or Agent identity is not authorized'
      );
    }
    const existingAccess = this._preauthorizeEntry(from, data);
    if (existingAccess.blocked) {
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        existingAccess.code,
        existingAccess.message
      );
    }
    if (!validRequestCorrelation(data)
        || !validIdentifier(data.terminal_id)
        || !validIdentifier(data.workspace_id)
        || typeof data.workspace_path !== 'string'
        || !data.workspace_path.trim()
        || data.pty_protocol_version !== PTY_PROTOCOL_VERSION) {
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        'TERMINAL_INVALID_REQUEST',
        'Open request fields or PTY protocol version are invalid'
      );
    }
    await this._ptyProbePromise;
    const capability = this.capability();
    if (!capability.terminal_workspace_pty) {
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        'TERMINAL_PTY_UNAVAILABLE',
        `Persistent workspace PTY is unavailable: ${capability.terminal_workspace_pty_reason}`
      );
    }
    if (!Number.isInteger(data.cols) || data.cols < MIN_COLS || data.cols > MAX_COLS
        || !Number.isInteger(data.rows) || data.rows < MIN_ROWS || data.rows > MAX_ROWS) {
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        'TERMINAL_INVALID_SIZE',
        `PTY size must be cols ${MIN_COLS}-${MAX_COLS}, rows ${MIN_ROWS}-${MAX_ROWS}`
      );
    }

    const workspace = await resolveRemoteWorkspace(
      data.workspace_path,
      this.workspaceDiscoveryOptions
    );
    if (!workspace.ok) {
      const error = workspaceError(workspace);
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        error.code,
        error.message
      );
    }
    if (workspace.workspaceID !== data.workspace_id) {
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        'WORKSPACE_MISMATCH',
        'Workspace ID and canonical path do not identify the same Agent workspace'
      );
    }

    const authorization = this._validateOpenAuthorization(from, data, workspace);
    if (authorization.code) {
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        authorization.code,
        authorization.message
      );
    }

    const existing = this._entries.get(data.terminal_id);
    if (existing) {
      const sameBinding = existing.ownerClientID === from
        && existing.workspaceID === workspace.workspaceID
        && existing.workspacePath === workspace.workspacePath
        && existing.sessionID === (data.session_id || '');
      if (!sameBinding) {
        return this._directError(
          from,
          'terminal_pty_open_response',
          data,
          'TERMINAL_CONFLICT',
          'Terminal ID already exists with another binding'
        );
      }
      existing.leaseExpiresAt = this.now() + this.leaseTimeoutMs;
      this._sendOpenResponse(existing, from, data);
      return true;
    }
    if (this._tombstones.has(data.terminal_id) || this._closing.has(data.terminal_id)) {
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        'TERMINAL_CONFLICT',
        'Terminal ID was already used by a recent PTY'
      );
    }
    const allLive = this._entries.size + this._closing.size;
    const clientLive = [...this._entries.values(), ...this._closing.values()]
      .filter(entry => entry.ownerClientID === from).length;
    if (allLive >= this.maxAgentPtys || clientLive >= this.maxClientPtys) {
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        'TERMINAL_LIMIT_REACHED',
        'Persistent PTY limit reached'
      );
    }

    const shell = process.env.SHELL
      || (process.platform === 'win32' ? 'powershell.exe' : '/bin/bash');
    const args = process.platform === 'win32' ? [] : ['-l'];
    let proc;
    try {
      proc = this.pty.spawn(shell, args, {
        name: 'xterm-256color',
        cols: data.cols,
        rows: data.rows,
        cwd: workspace.workspacePath,
        env: {
          ...process.env,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
        },
      });
    } catch (error) {
      this._log('ERROR', 'spawn_failed', null, {
        request_id: data.request_id,
        trace_id: data.trace_id,
        terminal_id: data.terminal_id,
        error: error.message,
      });
      return this._directError(
        from,
        'terminal_pty_open_response',
        data,
        'TERMINAL_PTY_UNAVAILABLE',
        `Unable to start workspace PTY: ${error.message}`
      );
    }

    const now = this.now();
    const entry = {
      terminalID: data.terminal_id,
      ownerClientID: from,
      agentID: this.agentID,
      workspaceID: workspace.workspaceID,
      workspacePath: workspace.workspacePath,
      sessionID: data.session_id || '',
      traceID: data.trace_id,
      proc,
      cols: data.cols,
      rows: data.rows,
      state: 'opening',
      terminalSeq: 0,
      lastInputSeq: 0,
      lastActivityAt: now,
      leaseExpiresAt: now + this.leaseTimeoutMs,
      replay: [],
      replayBytes: 0,
      inputQueue: [],
      inputQueueBytes: 0,
      inputDrainScheduled: false,
      pendingOutputEvents: 0,
      pendingOutputBytes: 0,
      openingOutput: [],
      outputDisposable: null,
      exitDisposable: null,
      killTimer: null,
      terminationTimer: null,
      exitEmitted: false,
      finalized: false,
      backpressure: false,
      suppressClientEvents: false,
      deliveryPaused: false,
      deliveryFailureCount: 0,
      openResponseFailureCount: 0,
      openAcknowledged: false,
      openStateEmitted: false,
      attachInProgress: null,
    };
    this._entries.set(entry.terminalID, entry);
    entry.outputDisposable = proc.onData(dataChunk => {
      if (entry.state === 'opening') {
        const openingBytes = entry.openingOutput.reduce((sum, value) => sum + byteLength(value), 0);
        if (openingBytes + byteLength(dataChunk) > this.maxPendingOutputBytes) {
          this._handleBackpressure(entry, 'PTY produced too much output while opening');
          return;
        }
        entry.openingOutput.push(String(dataChunk));
        return;
      }
      this._emitOutput(entry, dataChunk);
    });
    entry.exitDisposable = proc.onExit(({ exitCode, signal }) => {
      this._handleProcessExit(entry, exitCode, signal);
    });

    this._sendOpenResponse(entry, from, data);
    this._log('INFO', 'opened', entry, { request_id: data.request_id });
    return true;
  }

  _openSuccess(entry) {
    return {
      status: 'ok',
      terminal_id: entry.terminalID,
      ...(entry.sessionID ? { session_id: entry.sessionID } : {}),
      agent_id: entry.agentID,
      workspace_id: entry.workspaceID,
      workspace_path: entry.workspacePath,
      cols: entry.cols,
      rows: entry.rows,
      pty_protocol_version: PTY_PROTOCOL_VERSION,
      terminal_seq: entry.terminalSeq,
      lease_timeout_ms: this.leaseTimeoutMs,
      idle_timeout_ms: this.idleTimeoutMs,
    };
  }

  _sendOpenResponse(entry, from, data) {
    if (!entry || entry.finalized || entry.suppressClientEvents) return false;
    entry.awaitingOpenAck = true;
    const queued = this._queueDirect(
      from,
      'terminal_pty_open_response',
      data,
      this._openSuccess(entry),
      {
        onSent: () => this._handleOpenResponseSent(entry),
        onFailure: error => this._handleOpenResponseFailure(
          entry,
          error?.message || 'Open response send failed'
        ),
      }
    );
    if (!queued) this._handleOpenResponseFailure(entry, 'Unable to queue PTY open response');
    return queued;
  }

  _handleOpenResponseSent(entry) {
    if (!entry || entry.finalized || entry.suppressClientEvents) return;
    entry.awaitingOpenAck = false;
    entry.openAcknowledged = true;
    entry.openResponseFailureCount = 0;
    entry.deliveryPaused = false;
    if (entry.state !== 'opening') return;
    entry.state = 'running';
    if (!entry.openStateEmitted) {
      entry.openStateEmitted = true;
      this._emit(entry, 'terminal_pty_state', {
        state: 'running',
        reason: 'opened',
      });
    }
    for (const openingChunk of entry.openingOutput.splice(0)) this._emitOutput(entry, openingChunk);
    this._scheduleInputDrain(entry);
  }

  _handleOpenResponseFailure(entry, message) {
    if (!entry || entry.finalized || entry.suppressClientEvents) return;
    entry.awaitingOpenAck = true;
    entry.deliveryPaused = true;
    entry.openResponseFailureCount += 1;
    this._log('WARN', 'open_response_failed', entry, {
      failure_count: entry.openResponseFailureCount,
      error: message,
    });
    if (entry.openResponseFailureCount >= this.maxDeliveryFailures) {
      this._handleBackpressure(entry, `repeated open response failure: ${message}`);
    }
  }

  _preauthorizeEntry(from, data) {
    if (!this._isPaired(from)) {
      return {
        entry: null,
        blocked: true,
        code: 'TERMINAL_FORBIDDEN',
        message: 'Sender is not paired with this Agent',
      };
    }
    const entry = typeof data.terminal_id === 'string'
      ? this._entries.get(data.terminal_id)
      : null;
    if (entry && entry.ownerClientID !== from) {
      return {
        entry: null,
        blocked: true,
        code: 'TERMINAL_FORBIDDEN',
        message: 'Terminal belongs to another client',
      };
    }
    return { entry, blocked: false };
  }

  _notFoundAccess() {
    return {
      entry: null,
      code: 'TERMINAL_NOT_FOUND',
      message: 'Terminal was not found',
    };
  }

  async _handleInput(from, data) {
    data._from = from;
    const access = this._preauthorizeEntry(from, data);
    if (access.blocked) {
      this._emitAsyncError(null, data, access.code, access.message);
      return true;
    }
    if (data[LOCAL_REPLY] && data.input_seq === undefined) {
      data.input_seq = (access.entry?.lastInputSeq || 0) + 1;
    }
    if (!validIdentifier(data.trace_id)
        || !validIdentifier(data.terminal_id)
        || !Number.isSafeInteger(data.input_seq)
        || data.input_seq <= 0
        || typeof data.data !== 'string'
        || byteLength(data.data) > this.maxInputBytes) {
      this._emitAsyncError(
        this._entries.get(data.terminal_id),
        data,
        'TERMINAL_INVALID_REQUEST',
        'PTY input request is invalid'
      );
      return true;
    }
    if (!access.entry) {
      const missing = this._notFoundAccess();
      this._emitAsyncError(null, data, missing.code, missing.message);
      return true;
    }
    const entry = access.entry;
    if (data.input_seq <= entry.lastInputSeq) {
      data[LOCAL_REPLY]?.('terminal_pty_input_response', { input_seq: data.input_seq, duplicate: true });
      return true;
    }
    const bytes = byteLength(data.data);
    if (entry.inputQueue.length >= this.maxInputQueueItems
        || entry.inputQueueBytes + bytes > this.maxInputQueueBytes) {
      this._emitAsyncError(
        entry,
        data,
        'TERMINAL_INVALID_REQUEST',
        'PTY input queue is full'
      );
      return true;
    }
    entry.lastInputSeq = data.input_seq;
    entry.inputQueue.push({
      data: data.data,
      bytes,
      requestID: data.request_id || '',
      traceID: data.trace_id,
    });
    entry.inputQueueBytes += bytes;
    this._scheduleInputDrain(entry);
    data[LOCAL_REPLY]?.('terminal_pty_input_response', { input_seq: data.input_seq });
    return true;
  }

  _scheduleInputDrain(entry) {
    if (entry.inputDrainScheduled) return;
    entry.inputDrainScheduled = true;
    queueMicrotask(() => {
      entry.inputDrainScheduled = false;
      while (entry.state === 'running' && entry.inputQueue.length > 0) {
        const input = entry.inputQueue.shift();
        entry.inputQueueBytes -= input.bytes;
        try {
          entry.proc.write(input.data);
          entry.lastActivityAt = this.now();
        } catch (error) {
          this._emitAsyncError(entry, {
            _from: entry.ownerClientID,
            terminal_id: entry.terminalID,
            request_id: input.requestID,
            trace_id: input.traceID,
          }, 'TERMINAL_NOT_FOUND', error.message);
          this._initiateClose(entry, 'process_exit');
          break;
        }
      }
    });
  }

  async _handleResize(from, data) {
    const access = this._preauthorizeEntry(from, data);
    if (access.blocked) {
      return this._directError(
        from,
        'terminal_pty_resize_response',
        data,
        access.code,
        access.message
      );
    }
    if (!validRequestCorrelation(data) || !validIdentifier(data.terminal_id)) {
      return this._directError(
        from,
        'terminal_pty_resize_response',
        data,
        'TERMINAL_INVALID_REQUEST',
        'Resize request correlation or Terminal ID is invalid'
      );
    }
    if (!access.entry) {
      const missing = this._notFoundAccess();
      return this._directError(
        from,
        'terminal_pty_resize_response',
        data,
        missing.code,
        missing.message
      );
    }
    if (!Number.isInteger(data.cols) || data.cols < MIN_COLS || data.cols > MAX_COLS
        || !Number.isInteger(data.rows) || data.rows < MIN_ROWS || data.rows > MAX_ROWS) {
      return this._directError(
        from,
        'terminal_pty_resize_response',
        data,
        'TERMINAL_INVALID_SIZE',
        `PTY size must be cols ${MIN_COLS}-${MAX_COLS}, rows ${MIN_ROWS}-${MAX_ROWS}`
      );
    }
    try {
      access.entry.proc.resize(data.cols, data.rows);
      access.entry.cols = data.cols;
      access.entry.rows = data.rows;
      this._queueDirect(from, 'terminal_pty_resize_response', data, {
        status: 'ok',
        terminal_id: data.terminal_id,
        cols: data.cols,
        rows: data.rows,
      });
    } catch (error) {
      this._directError(
        from,
        'terminal_pty_resize_response',
        data,
        'TERMINAL_NOT_FOUND',
        error.message
      );
    }
    return true;
  }

  async _handleInterrupt(from, data) {
    const access = this._preauthorizeEntry(from, data);
    if (access.blocked) {
      return this._directError(
        from,
        'terminal_pty_interrupt_response',
        data,
        access.code,
        access.message
      );
    }
    if (!validRequestCorrelation(data) || !validIdentifier(data.terminal_id)) {
      return this._directError(
        from,
        'terminal_pty_interrupt_response',
        data,
        'TERMINAL_INVALID_REQUEST',
        'Interrupt request correlation or Terminal ID is invalid'
      );
    }
    if (!access.entry) {
      const missing = this._notFoundAccess();
      return this._directError(
        from,
        'terminal_pty_interrupt_response',
        data,
        missing.code,
        missing.message
      );
    }
    try {
      access.entry.proc.write('\x03');
      access.entry.lastActivityAt = this.now();
      this._queueDirect(from, 'terminal_pty_interrupt_response', data, {
        status: 'ok',
        terminal_id: data.terminal_id,
      });
    } catch (error) {
      this._directError(
        from,
        'terminal_pty_interrupt_response',
        data,
        'TERMINAL_NOT_FOUND',
        error.message
      );
    }
    return true;
  }

  async _handleClose(from, data) {
    const access = this._preauthorizeEntry(from, data);
    if (access.blocked) {
      return this._directError(
        from,
        'terminal_pty_close_response',
        data,
        access.code,
        access.message
      );
    }
    if (!validRequestCorrelation(data) || !validIdentifier(data.terminal_id)) {
      return this._directError(
        from,
        'terminal_pty_close_response',
        data,
        'TERMINAL_INVALID_REQUEST',
        'Close request correlation or Terminal ID is invalid'
      );
    }
    const entry = access.entry;
    if (!entry) {
      const closing = this._closing.get(data.terminal_id);
      if (closing && closing.ownerClientID === from && this._isPaired(from)) {
        this._queueDirect(from, 'terminal_pty_close_response', data, {
          status: 'ok',
          terminal_id: data.terminal_id,
          already_closed: true,
        });
        return true;
      }
      const tombstone = this._tombstones.get(data.terminal_id);
      if (tombstone && tombstone.ownerClientID === from && this._isPaired(from)) {
        this._queueDirect(from, 'terminal_pty_close_response', data, {
          status: 'ok',
          terminal_id: data.terminal_id,
          already_closed: true,
        });
        return true;
      }
      return this._directError(
        from,
        'terminal_pty_close_response',
        data,
        'TERMINAL_NOT_FOUND',
        'Terminal was not found'
      );
    }
    this._queueDirect(from, 'terminal_pty_close_response', data, {
      status: 'ok',
      terminal_id: data.terminal_id,
    });
    this._initiateClose(entry, 'client_close', {
      requestID: data.request_id,
      requestTraceID: data.trace_id,
    });
    return true;
  }

  async _handleKeepalive(from, data) {
    data._from = from;
    const access = this._preauthorizeEntry(from, data);
    if (access.blocked) {
      this._emitAsyncError(null, data, access.code, access.message);
      return true;
    }
    if (!validIdentifier(data.trace_id) || !validIdentifier(data.terminal_id)) {
      this._emitAsyncError(
        this._entries.get(data.terminal_id),
        data,
        'TERMINAL_INVALID_REQUEST',
        'Keepalive request is invalid'
      );
      return true;
    }
    if (!access.entry) {
      const missing = this._notFoundAccess();
      this._emitAsyncError(null, data, missing.code, missing.message);
      return true;
    }
    if (this.now() > access.entry.leaseExpiresAt) {
      this._emitAsyncError(access.entry, data, 'TERMINAL_LEASE_EXPIRED', 'Terminal lease expired');
      this._initiateClose(access.entry, 'lease_expired');
      return true;
    }
    access.entry.leaseExpiresAt = this.now() + this.leaseTimeoutMs;
    data[LOCAL_REPLY]?.('terminal_pty_keepalive_response', { lease_timeout_ms: this.leaseTimeoutMs });
    return true;
  }

  async _handleAttach(from, data) {
    const access = this._preauthorizeEntry(from, data);
    if (access.blocked) {
      return this._directError(
        from,
        'terminal_pty_attach_response',
        data,
        access.code,
        access.message
      );
    }
    if (data[LOCAL_REPLY] && data.last_terminal_seq === undefined) {
      data.last_terminal_seq = access.entry?.terminalSeq || 0;
    }
    if (!validRequestCorrelation(data)
        || !validIdentifier(data.terminal_id)
        || !Number.isSafeInteger(Number(data.last_terminal_seq))
        || Number(data.last_terminal_seq) < 0) {
      return this._directError(
        from,
        'terminal_pty_attach_response',
        data,
        'TERMINAL_INVALID_REQUEST',
        'Attach request is invalid'
      );
    }
    const entry = access.entry;
    if (!entry) {
      const tombstone = this._tombstones.get(data.terminal_id);
      const ownedTombstone = tombstone?.ownerClientID === from ? tombstone : null;
      return this._directError(
        from,
        'terminal_pty_attach_response',
        data,
        ownedTombstone?.reason === 'lease_expired'
          ? 'TERMINAL_LEASE_EXPIRED'
          : 'TERMINAL_NOT_FOUND',
        ownedTombstone?.reason === 'lease_expired'
          ? 'Terminal lease expired'
          : 'Terminal was not found'
      );
    }
    if ((data.session_id || '') !== entry.sessionID) {
      return this._directError(
        from,
        'terminal_pty_attach_response',
        data,
        'TERMINAL_CONFLICT',
        'Attach Session binding does not match the Terminal'
      );
    }
    if (this.now() > entry.leaseExpiresAt) {
      this._initiateClose(entry, 'lease_expired');
      return this._directError(
        from,
        'terminal_pty_attach_response',
        data,
        'TERMINAL_LEASE_EXPIRED',
        'Terminal lease expired'
      );
    }
    if (entry.state !== 'running') {
      return this._directError(
        from,
        'terminal_pty_attach_response',
        data,
        'TERMINAL_NOT_READY',
        'Terminal is not ready for attach'
      );
    }
    if (entry.attachInProgress) {
      return this._directError(
        from,
        'terminal_pty_attach_response',
        data,
        'TERMINAL_ATTACH_IN_PROGRESS',
        'Another attach is catching up; retry this request'
      );
    }
    entry.leaseExpiresAt = this.now() + this.leaseTimeoutMs;
    const lastSeq = Number(data.last_terminal_seq);
    const firstAvailableSeq = entry.replay[0]?.payload?.terminal_seq ?? (entry.terminalSeq + 1);
    const replayTruncated = lastSeq < firstAvailableSeq - 1;
    const attach = {
      from,
      data: { ...data },
      cursor: replayTruncated ? firstAvailableSeq - 1 : lastSeq,
      replayFromSeq: null,
      replayTruncated,
      firstAvailableSeq,
      deliveredAny: false,
    };
    entry.attachInProgress = attach;
    entry.deliveryPaused = true;
    this._continueAttachCatchup(entry, attach);
    return true;
  }

  _continueAttachCatchup(entry, attach) {
    if (!entry
        || entry.finalized
        || entry.suppressClientEvents
        || entry.attachInProgress !== attach) {
      return;
    }
    for (const next of entry.replay) {
      const nextSeq = next.payload.terminal_seq;
      if (nextSeq <= attach.cursor) continue;
      if (nextSeq > attach.cursor + 1) {
        if (!attach.deliveredAny) {
          attach.replayTruncated = true;
          attach.firstAvailableSeq = nextSeq;
          attach.cursor = nextSeq - 1;
        } else {
          this._failAttachCatchup(
            entry,
            attach,
            'Replay was truncated while attach was catching up',
            true
          );
          return;
        }
      }
      if (attach.replayFromSeq === null) attach.replayFromSeq = nextSeq;
      // Local callers collect the bounded replay synchronously, so no other
      // subscriber sees it and live delivery resumes in the same turn.
      if (attach.data[LOCAL_REPLY]) {
        attach.data[LOCAL_REPLY](next.ccType, { ...next.payload, replay: true });
        attach.cursor = nextSeq;
        attach.deliveredAny = true;
        continue;
      }
      const accepted = this._queueMessage(attach.from, next.ccType, {
        ...next.payload,
        replay: true,
      }, {
        key: this._responseKey(entry.terminalID),
        onSent: () => {
          if (entry.attachInProgress !== attach) return;
          attach.cursor = nextSeq;
          attach.deliveredAny = true;
          this._continueAttachCatchup(entry, attach);
        },
        onFailure: error => this._failAttachCatchup(
          entry,
          attach,
          error?.message || 'Replay send failed',
          false
        ),
        onDropped: () => this._failAttachCatchup(
          entry,
          attach,
          'Replay send was dropped',
          false
        ),
      });
      if (!accepted) {
        this._failAttachCatchup(
          entry,
          attach,
          'Replay exceeds the bounded IM send queue',
          true
        );
      }
      return;
    }

    if (entry.terminalSeq > attach.cursor) {
      this._failAttachCatchup(
        entry,
        attach,
        'Replay tail advanced beyond the retained buffer',
        true
      );
      return;
    }

    const responseQueued = this._queueDirect(
      attach.from,
      'terminal_pty_attach_response',
      attach.data,
      {
        status: 'ok',
        terminal_id: entry.terminalID,
        workspace_id: entry.workspaceID,
        workspace_path: entry.workspacePath,
        terminal_seq: attach.cursor,
        replay_from_seq: attach.replayFromSeq ?? (attach.cursor + 1),
        replay_truncated: attach.replayTruncated,
        ...(attach.replayTruncated
          ? { first_available_seq: attach.firstAvailableSeq }
          : {}),
      },
      {
        onFailure: error => this._handleDeliveryFailure(
          entry,
          error?.message || 'Attach response send failed'
        ),
      }
    );
    if (!responseQueued) {
      this._failAttachCatchup(entry, attach, 'Attach response could not be queued', true);
      return;
    }

    // Queue the response while delivery is paused, then atomically switch to live delivery.
    entry.attachInProgress = null;
    entry.deliveryPaused = false;
    entry.deliveryFailureCount = 0;
    this._emit(entry, 'terminal_pty_state', {
      state: 'running',
      reason: 'attached',
    });
  }

  _failAttachCatchup(entry, attach, message, closeForBackpressure) {
    if (!entry || entry.finalized || entry.attachInProgress !== attach) return;
    entry.attachInProgress = null;
    entry.deliveryPaused = true;
    if (closeForBackpressure) {
      this._handleBackpressure(entry, message);
    } else {
      this._handleDeliveryFailure(entry, message);
    }
    if (entry.finalized || entry.suppressClientEvents) return;
    this._queueDirect(attach.from, 'terminal_pty_attach_response', attach.data, {
      status: 'error',
      terminal_id: entry.terminalID,
      code: closeForBackpressure
        ? 'TERMINAL_OUTPUT_BACKPRESSURE'
        : 'TERMINAL_DELIVERY_RETRY_REQUIRED',
      message,
    });
  }

  _handleDeliveryFailure(entry, message) {
    if (!entry || entry.finalized || entry.suppressClientEvents) return;
    entry.deliveryPaused = true;
    if (this._transportDisconnectedAt !== null) {
      this._log('WARN', 'delivery_paused_offline', entry, { error: message });
      return;
    }
    entry.deliveryFailureCount += 1;
    this._log('WARN', 'delivery_failed', entry, {
      failure_count: entry.deliveryFailureCount,
      error: message,
    });
    if (entry.deliveryFailureCount >= this.maxDeliveryFailures) {
      this._handleBackpressure(entry, `repeated IM delivery failure: ${message}`);
    }
  }

  _handleBackpressure(entry, message) {
    if (!entry || entry.backpressure || entry.finalized) return;
    entry.backpressure = true;
    this._sendScheduler.dropKey(this._responseKey(entry.terminalID));
    entry.pendingOutputEvents = 0;
    entry.pendingOutputBytes = 0;
    const errorPayload = this._eventPayload(entry, {
      code: 'TERMINAL_OUTPUT_BACKPRESSURE',
      message: `PTY output cannot be delivered reliably: ${message}`,
    });
    this._appendReplay(entry, 'terminal_pty_error', errorPayload);
    this._queueMessage(entry.ownerClientID, 'terminal_pty_error', errorPayload, {
      emergency: true,
      key: this._responseKey(entry.terminalID),
    });
    this._initiateClose(entry, 'output_backpressure', { emergency: true });
  }

  _handleProcessExit(entry, exitCode, signal) {
    if (!entry || entry.finalized) return;
    if (entry.killTimer) clearTimeout(entry.killTimer);
    if (entry.terminationTimer) clearTimeout(entry.terminationTimer);
    entry.killTimer = null;
    entry.terminationTimer = null;
    const reason = entry.closeReason || 'process_exit';
    this._emitExit(entry, reason, exitCode, signal, entry.backpressure);
    this._finalizeEntry(entry, reason);
  }

  _signalEntry(entry, signal) {
    if (!entry?.proc) return;
    if (process.platform !== 'win32' && Number.isInteger(entry.proc.pid) && entry.proc.pid > 0) {
      try {
        this.killProcess(-entry.proc.pid, signal);
        return;
      } catch {}
    }
    try { entry.proc.kill(signal); } catch {}
  }

  _emitExit(entry, reason, exitCode = -1, signal = '', emergency = false) {
    if (entry.exitEmitted || entry.suppressClientEvents) return;
    entry.exitEmitted = true;
    const payload = this._eventPayload(entry, {
      exit_code: Number.isInteger(exitCode) ? exitCode : -1,
      signal: signalName(signal),
      reason,
    });
    this._appendReplay(entry, 'terminal_pty_exit', payload);
    this._queueMessage(entry.ownerClientID, 'terminal_pty_exit', payload, {
      emergency,
      key: this._responseKey(entry.terminalID),
    });
  }

  _initiateClose(entry, reason, options = {}) {
    if (!entry || entry.finalized || entry.state === 'closing') return;
    entry.state = 'closing';
    entry.closeReason = reason;
    entry.closeRequestID = options.requestID || entry.closeRequestID || '';
    entry.closeTraceID = options.requestTraceID || entry.closeTraceID || '';
    if (options.suppressClientEvents) entry.suppressClientEvents = true;
    entry.attachInProgress = null;
    this._entries.delete(entry.terminalID);
    this._closing.set(entry.terminalID, entry);
    entry.inputQueue.length = 0;
    entry.inputQueueBytes = 0;
    entry.pendingOutputEvents = 0;
    entry.pendingOutputBytes = 0;
    try { entry.outputDisposable?.dispose?.(); } catch {}
    entry.outputDisposable = null;
    this._signalEntry(entry, 'SIGTERM');
    const graceMs = options.graceMs ?? this.shutdownGraceMs;
    const forceKill = () => {
      if (entry.finalized) return;
      entry.killTimer = null;
      this._signalEntry(entry, 'SIGKILL');
      entry.terminationTimer = setTimeout(() => {
        entry.terminationTimer = null;
        this._handleTerminationUnconfirmed(entry);
      }, this.terminationConfirmMs);
      entry.terminationTimer.unref?.();
    };
    if (graceMs <= 0) forceKill();
    else {
      entry.killTimer = setTimeout(forceKill, graceMs);
      entry.killTimer.unref?.();
    }
  }

  _handleTerminationUnconfirmed(entry) {
    if (!entry || entry.finalized) return;
    if (!entry.terminationUnconfirmedNotified && !entry.suppressClientEvents) {
      this._emitAsyncError(entry, {
        _from: entry.ownerClientID,
        terminal_id: entry.terminalID,
        request_id: entry.closeRequestID || '',
        trace_id: entry.closeTraceID || entry.traceID,
      }, 'TERMINAL_TERMINATION_UNCONFIRMED', 'PTY process termination could not be confirmed');
    }
    if (!entry.terminationUnconfirmedNotified) {
      entry.terminationUnconfirmedNotified = true;
      entry.state = 'termination_unconfirmed';
      this._log('ERROR', 'termination_unconfirmed', entry, {
        request_id: entry.closeRequestID || '',
        trace_id: entry.closeTraceID || entry.traceID,
      });
    }
  }

  _rememberTombstone(entry, reason) {
    this._tombstones.delete(entry.terminalID);
    this._tombstones.set(entry.terminalID, {
      terminalID: entry.terminalID,
      ownerClientID: entry.ownerClientID,
      workspaceID: entry.workspaceID,
      sessionID: entry.sessionID,
      traceID: entry.traceID,
      terminalSeq: entry.terminalSeq,
      reason,
    });
    while (this._tombstones.size > MAX_TOMBSTONES) {
      this._tombstones.delete(this._tombstones.keys().next().value);
    }
  }

  _finalizeEntry(entry, reason) {
    if (!entry || entry.finalized) return;
    entry.finalized = true;
    entry.state = 'exited';
    if (entry.killTimer) clearTimeout(entry.killTimer);
    if (entry.terminationTimer) clearTimeout(entry.terminationTimer);
    entry.killTimer = null;
    entry.terminationTimer = null;
    try { entry.outputDisposable?.dispose?.(); } catch {}
    try { entry.exitDisposable?.dispose?.(); } catch {}
    entry.outputDisposable = null;
    entry.exitDisposable = null;
    entry.inputQueue.length = 0;
    entry.openingOutput.length = 0;
    entry.attachInProgress = null;
    entry.replay.length = 0;
    entry.replayBytes = 0;
    this._entries.delete(entry.terminalID);
    this._closing.delete(entry.terminalID);
    this._rememberTombstone(entry, reason);
    this._log('INFO', 'closed', entry, { reason });
  }

  async closeBySession(sessionID, reason = 'session_deleted') {
    for (const entry of [...this._entries.values()]) {
      if (entry.sessionID === sessionID) this._initiateClose(entry, reason);
    }
  }

  async closeByClient(clientID, reason = 'client_unpaired') {
    const normalDropped = this._sendScheduler.dropRecipient(clientID);
    const emergencyDropped = this._emergencyScheduler.dropRecipient(clientID);
    const entries = [...this._entries.values(), ...this._closing.values()]
      .filter(entry => entry.ownerClientID === clientID);
    for (const entry of entries) {
      entry.suppressClientEvents = true;
      entry.deliveryPaused = true;
      entry.replay.length = 0;
      entry.replayBytes = 0;
      entry.openingOutput.length = 0;
      entry.pendingOutputEvents = 0;
      entry.pendingOutputBytes = 0;
      if (entry.state !== 'closing') {
        this._initiateClose(entry, reason, { suppressClientEvents: true });
      }
    }
    this._log('INFO', 'client_delivery_revoked', null, {
      client_id: clientID,
      dropped_normal: normalDropped,
      dropped_emergency: emergencyDropped,
      active_sends_uncancellable: this._sendScheduler.activeForRecipient(clientID)
        + this._emergencyScheduler.activeForRecipient(clientID),
    });
  }

  setTransportConnected(connected) {
    if (connected) {
      this._transportDisconnectedAt = null;
    } else if (this._transportDisconnectedAt === null) {
      this._transportDisconnectedAt = this.now();
      for (const entry of this._entries.values()) {
        entry.deliveryPaused = true;
        this._sendScheduler.dropKey(this._responseKey(entry.terminalID));
        this._emergencyScheduler.dropKey(this._responseKey(entry.terminalID));
        entry.pendingOutputEvents = 0;
        entry.pendingOutputBytes = 0;
      }
    }
  }

  async sweepNow() {
    if (this._shuttingDown) return;
    const now = this.now();
    if (this._transportDisconnectedAt !== null
        && now - this._transportDisconnectedAt >= this.transportGraceMs) {
      for (const entry of [...this._entries.values()]) {
        this._initiateClose(entry, 'transport_lost');
      }
      this._transportDisconnectedAt = null;
      return;
    }
    for (const entry of [...this._entries.values()]) {
      if (!this._isPaired(entry.ownerClientID)) {
        await this.closeByClient(entry.ownerClientID, 'client_unpaired');
      } else if (now > entry.leaseExpiresAt) {
        this._initiateClose(entry, 'lease_expired');
      } else if (now - entry.lastActivityAt >= this.idleTimeoutMs) {
        this._initiateClose(entry, 'idle_timeout');
      }
    }
  }

  async shutdown(options = {}) {
    if (this._shuttingDown) return;
    this._shuttingDown = true;
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._sweepTimer = null;
    const graceMs = options.graceMs ?? this.shutdownGraceMs;
    for (const entry of [...this._entries.values()]) {
      this._initiateClose(entry, 'agent_shutdown', { graceMs });
    }
    if (this._closing.size > 0) {
      const deadline = Date.now() + graceMs + this.terminationConfirmMs + 100;
      while (this._closing.size > 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    for (const entry of [...this._closing.values()]) {
      this._handleTerminationUnconfirmed(entry);
    }
    this._sendScheduler.close();
    this._emergencyScheduler.close();
    this._tombstones.clear();
  }
}

module.exports = {
  WorkspacePtyManager,
  PTY_PROTOCOL_VERSION,
  validPtyIdentifier: validIdentifier,
  splitUtf8,
};
