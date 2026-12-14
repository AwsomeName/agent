const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { StreamBuffer, splitByUTF8Bytes } = require('./stream-buffer');
const { PERMISSION_MODES } = require('./constants');
const logUploader = require('./log-uploader');
const { getTraceId } = require('./trace');
const { getVersion } = require('./version');
const { streamEndPushOptions } = require('./push-options');
const { glmProxySdkSettingSources, glmProxySystemPrompt } = require('./glm-proxy-service');
const { controlAccepted, controlRejected } = require('./control-result');
const { prepareClaudeChildEnvAsync } = require('./claude-env');
const { buildRuntimePermissionProfile } = require('./runtime-permission-profile');
const {
  ClaudeBridge,
  __internal: {
    collectClaudeEnvDiagnostics,
    claudeRouteDiagnostics,
    classifyToolPolicy,
    diagnosticFields,
    diagnosticSuffix,
    enrichStreamEndPayload,
    firstOutputTimeoutMs,
    formatClaudeRouteDiagnostics,
    killProcessGroup,
    resolveClaudeCommand,
    resolveCommandPath,
    redactDiagnosticText,
    safeExecFile,
    summarizeToolInput,
    toolIdleTimeoutMsForEntry,
  },
} = require('./claude-bridge');
const {
  CLAUDE_CODE_PROTOCOL_PROFILES,
  MISSING_FINAL_AFTER_TOOL_TEXT,
  adapterProfileForClaudeCodeVersion,
  createReplyState,
  finalTextForClose,
  missingPostToolFinal,
  noteAssistantText,
  noteFinalResult,
  noteToolResult,
  noteToolUse,
  normalizeClaudeError,
  textHasVisibleContent,
} = require('./claude-adapter');

const SDK_ADAPTER_PROFILE = 'claude-agent-sdk';
const RESUME_RETRYABLE_STREAM_END_CODES = new Set([
  'CLAUDE_PROVIDER_RETRY_TIMEOUT',
  'CLAUDE_SDK_ERROR',
  'CLAUDE_SDK_FAILED',
]);

function envMs(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function sdkQuestionAnswerTimeoutMs() {
  return envMs('CHATCC_QUESTION_ANSWER_TIMEOUT_MS', 5 * 60 * 1000);
}

function isPendingSdkToolState(state) {
  return !!state && !['completed', 'failed', 'denied_by_user'].includes(state);
}

function isSdkApiRetrySummary(summary = {}) {
  return summary?.type === 'system' && String(summary.subtype || '').toLowerCase() === 'api_retry';
}

function markSdkProgress(entry, now = Date.now()) {
  if (!entry) return;
  entry.lastProgressAt = now;
  if (entry.lastApiRetryStartedAt) {
    entry.lastApiRetryEndedAt = now;
    entry.lastApiRetryStartedAt = null;
  }
}

function markSdkApiRetry(entry, summary = {}, now = Date.now()) {
  if (!entry) return;
  if (!entry.lastApiRetryStartedAt) entry.lastApiRetryStartedAt = now;
  entry.lastApiRetryAt = now;
  entry.lastApiRetrySummary = summary;
}

function activeSdkApiRetrySummary(entry = {}) {
  if (entry.lastApiRetryStartedAt) return entry.lastApiRetrySummary || entry.lastClaudeEvent || {};
  if (isSdkApiRetrySummary(entry.lastClaudeEvent)) return entry.lastClaudeEvent;
  return null;
}

function sdkTaskStatus(message = {}) {
  if (message.subtype === 'task_notification') return String(message.status || 'notification');
  if (message.subtype === 'task_progress') return 'progress';
  if (message.subtype === 'task_started') return 'started';
  return '';
}

function sdkTaskToolState(message = {}) {
  const status = sdkTaskStatus(message);
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'stopped') return 'failed';
  if (status === 'progress') return 'task_progress';
  if (status === 'started') return 'task_started';
  return status || 'task_event';
}

function sdkTaskUpdatedStatus(message = {}) {
  return String(message.patch?.status || 'updated');
}

function sdkToolProgressSummary(message = {}) {
  const toolName = String(message.tool_name || 'tool');
  const elapsed = Number(message.elapsed_time_seconds);
  if (Number.isFinite(elapsed)) return `${toolName} running ${Math.round(elapsed)}s`;
  return `${toolName} running`;
}

function compactSdkValue(value, maxLen = 500) {
  if (value === undefined || value === null) return '';
  let text = '';
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  text = redactDiagnosticText(text).replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function sdkContentBlockDetail(block = {}) {
  const inputKeys = block.input && typeof block.input === 'object' && !Array.isArray(block.input)
    ? Object.keys(block.input).sort().join('|')
    : '';
  const contentTypes = Array.isArray(block.content)
    ? [...new Set(block.content.map(item => String(item?.type || '')).filter(Boolean))].join('|')
    : '';
  const detail = {
    type: String(block.type || ''),
    id: String(block.id || block.tool_use_id || ''),
    name: String(block.name || ''),
    text_chars: typeof block.text === 'string' ? String(block.text.length) : '',
    input_keys: inputKeys,
    content_types: contentTypes,
    is_error: block.is_error === undefined ? '' : String(!!block.is_error),
  };
  return Object.fromEntries(Object.entries(detail).filter(([, value]) => value));
}

function sdkEventDetail(message = {}) {
  const type = String(message.type || '');
  const content = Array.isArray(message?.message?.content) ? message.message.content : [];
  const contentTypes = [...new Set(content.map(block => String(block?.type || '')).filter(Boolean))].join('|');
  const toolNames = [...new Set(content
    .filter(block => block?.type === 'tool_use')
    .map(block => String(block?.name || ''))
    .filter(Boolean))].join('|');
  const textBlocks = content
    .filter(block => block?.type === 'text' && block.text)
    .map(block => block.text)
    .join('\n');
  const mayRecordContent = !['assistant', 'user', 'result'].includes(type);
  const errorValue = message.error !== undefined
    ? message.error
    : type === 'error' && typeof message.message === 'string'
      ? message.message
      : '';
  const detail = {
    status: String(message.status || message.patch?.status || message.rate_limit_info?.status || ''),
    level: String(message.level || ''),
    content_types: contentTypes,
    tool_names: toolNames,
    content: mayRecordContent ? compactSdkValue(message.content || message.text || textBlocks || '') : '',
    summary: mayRecordContent
      ? compactSdkValue(message.summary || message.patch?.description || message.patch?.error || '')
      : '',
    error: compactSdkValue(errorValue || message.rate_limit_info?.errorCode || ''),
    notification: mayRecordContent ? compactSdkValue(message.notification || '') : '',
    output: mayRecordContent && Array.isArray(message.output)
      ? compactSdkValue(message.output.join('\n'))
      : '',
  };
  return Object.fromEntries(Object.entries(detail).filter(([, value]) => value));
}

function sdkEventDetailText(detail = {}) {
  return Object.entries(detail)
    .filter(([, value]) => value)
    .map(([key, value]) => `${key}=${String(value).slice(0, 160)}`)
    .join('，');
}

function shouldLogSdkEvent(message = {}) {
  const type = String(message.type || '');
  const subtype = String(message.subtype || '');
  if (type === 'assistant' || type === 'user' || type === 'result') return false;
  if (type === 'keep_alive') return false;
  if (type === 'system' && ['thinking_tokens', 'session_state_changed'].includes(subtype)) return false;
  return true;
}

function sdkTimeoutDecision({
  entry = {},
  spawnStartedAt,
  now,
  firstOutputTimeoutMs,
  idleTimeoutMs,
  toolIdleTimeoutMs,
  totalTimeoutMs,
}) {
  const totalMs = now - spawnStartedAt;
  const progressIdleMs = now - (entry.lastProgressAt || spawnStartedAt);
  const visibleOutputReceived = !!(
    entry.replyState?.sawAssistantText
    || entry.replyState?.tools?.size
    || entry.lastToolResult
    || entry.lastTool
  );
  const pendingTool = isPendingSdkToolState(entry.lastTool?.state);
  const apiRetry = activeSdkApiRetrySummary(entry);
  const glmToolResultStall = entry.routeDiagnostics?.provider_route === 'glm_litellm_local_proxy'
    && !!entry.lastToolResult
    && !pendingTool;
  if (totalTimeoutMs > 0 && totalMs > totalTimeoutMs) {
    return {
      code: 'CLAUDE_TOTAL_TIMEOUT',
      action: 'abort',
      timeoutMs: totalTimeoutMs,
      error: `Claude SDK 本次回复超过 ${Math.round(totalTimeoutMs / 1000)} 秒仍未结束，已中止以避免会话无限卡住。${diagnosticSuffix(entry)}`,
    };
  }
  if (apiRetry) {
    const pendingToolTimeoutMs = pendingTool ? toolIdleTimeoutMsForEntry(entry, toolIdleTimeoutMs) : idleTimeoutMs;
    const timeoutMs = visibleOutputReceived
      ? pendingToolTimeoutMs
      : firstOutputTimeoutMs;
    const retryMs = now - (entry.lastApiRetryStartedAt || entry.lastApiRetryAt || entry.lastEventAt || spawnStartedAt);
    if (retryMs > timeoutMs) {
      return {
        code: 'CLAUDE_PROVIDER_RETRY_TIMEOUT',
        action: 'abort',
        timeoutMs,
        error: `Claude SDK 模型服务重试超过 ${Math.round(timeoutMs / 1000)} 秒没有恢复，已中止本次回复。${diagnosticSuffix(entry)}`,
      };
    }
  }
  if (!visibleOutputReceived && progressIdleMs > firstOutputTimeoutMs) {
    return {
      code: 'CLAUDE_FIRST_OUTPUT_TIMEOUT',
      action: 'warn',
      timeoutMs: firstOutputTimeoutMs,
      error: `Claude SDK 启动后 ${Math.round(firstOutputTimeoutMs / 1000)} 秒内没有用户可见回复，Agent 将继续等待；如需停止请点击停止按钮。${diagnosticSuffix(entry)}`,
    };
  }
  const pendingToolTimeoutMs = pendingTool ? toolIdleTimeoutMsForEntry(entry, toolIdleTimeoutMs) : idleTimeoutMs;
  const pendingToolIdleMs = now - (entry.lastTool?.at || entry.lastTask?.at || entry.lastProgressAt || spawnStartedAt);
  const idleMs = pendingTool ? pendingToolIdleMs : progressIdleMs;
  if (visibleOutputReceived && idleMs > pendingToolTimeoutMs) {
    const code = pendingTool
      ? 'CLAUDE_TOOL_IDLE_TIMEOUT'
      : glmToolResultStall
        ? 'CLAUDE_GLM_PROXY_TOOL_RESULT_STALL'
        : 'CLAUDE_IDLE_TIMEOUT';
    const timeoutMs = pendingTool ? pendingToolTimeoutMs : idleTimeoutMs;
    return {
      code,
      action: 'warn',
      timeoutMs,
      error: pendingTool
        ? `Claude SDK 工具执行超过 ${Math.round(timeoutMs / 1000)} 秒没有返回结果，Agent 将继续等待；如需停止请点击停止按钮。${diagnosticSuffix(entry)}`
        : glmToolResultStall
          ? `GLM 兼容模式下 Claude SDK 已收到工具结果，但模型/代理超过 ${Math.round(idleTimeoutMs / 1000)} 秒没有继续回复，Agent 将继续等待；如需停止请点击停止按钮。${diagnosticSuffix(entry)}`
        : `Claude SDK 已开始回复但超过 ${Math.round(idleTimeoutMs / 1000)} 秒没有新的有效内容，Agent 将继续等待；如需停止请点击停止按钮。${diagnosticSuffix(entry)}`,
    };
  }
  return null;
}

function sdkAbortStreamEndPayload(signal, entry = null) {
  const rawReason = signal?.reason instanceof Error
    ? signal.reason.message
    : String(signal?.reason || 'Claude SDK aborted');
  return {
    exit_code: 1,
    final_state: 'cancelled',
    code: 'CLAUDE_SDK_CANCELLED',
    error: `Claude SDK 本次回复已取消：${normalizeClaudeError(rawReason)}`,
    ...diagnosticFields(entry),
  };
}

function looksLikeAuthenticationFailure(payload = {}) {
  const text = [
    payload.code,
    payload.error,
    payload.last_api_retry_error,
    payload.last_rate_limit_error_code,
    payload.last_auth_output,
  ].filter(Boolean).join(' ');
  return /\b(401|unauthorized|authentication_failed|auth(?:entication)?\s*failed|invalid\s+(?:api\s*)?key)\b/i.test(text);
}

function shouldSuppressResumeFailureStreamEnd(payload = {}, claudeSessionId, options = {}, entry = {}) {
  if (!options.suppressResumeFailureStreamEnd) return false;
  if (!claudeSessionId) return false;
  if (Number(payload.exit_code || 0) === 0) return false;
  if (!RESUME_RETRYABLE_STREAM_END_CODES.has(String(payload.code || ''))) return false;
  if (entry?.replyState?.sawAssistantText) return false;
  if (
    payload.final_text
    || payload.segment_id
    || payload.last_tool_name
    || payload.last_tool_use_id
    || payload.last_tool_state
    || payload.last_tool_result_id
    || payload.last_task_id
  ) return false;
  return !looksLikeAuthenticationFailure(payload);
}

function nodeSupportsSdk() {
  const major = Number(String(process.versions.node || '0').split('.')[0]);
  return Number.isFinite(major) && major >= 18;
}

async function loadClaudeAgentSdk() {
  if (!nodeSupportsSdk()) {
    throw new Error(`Claude Agent SDK requires Node.js >= 18, current ${process.version}`);
  }
  return import('@anthropic-ai/claude-agent-sdk');
}

async function resolveClaudeSettingsForSdk(sdk, cwd, settingSources) {
  if (!sdk?.resolveSettings) return null;
  try {
    return await sdk.resolveSettings({
      cwd: cwd || process.cwd(),
      ...(settingSources ? { settingSources } : {}),
    });
  } catch (error) {
    console.warn('[SdkBridge] Failed to resolve Claude settings:', error.message);
    return null;
  }
}

async function contentBlocksForSdk(content, images = []) {
  const blocks = [{ type: 'text', text: content || '请分析图片' }];
  for (const imgPath of images) {
    try {
      const imgData = await fs.promises.readFile(imgPath);
      const ext = path.extname(imgPath).toLowerCase().replace('.', '') || 'png';
      const mediaType = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
      blocks.push({
        type: 'image',
        source: { type: 'base64', media_type: mediaType, data: imgData.toString('base64') },
      });
    } catch (error) {
      console.error('[SdkBridge] Failed to read image:', imgPath, error.message, error.stack);
    }
  }
  return blocks;
}

async function* singleUserPrompt(contentBlocks) {
  yield {
    type: 'user',
    message: {
      role: 'user',
      content: contentBlocks,
    },
    parent_tool_use_id: null,
  };
}

function sdkTextFromContent(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string' && textHasVisibleContent(block.text))
    .map(block => block.text)
    .join('');
}

function sdkToolResultText(block) {
  const content = block?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(item => {
        if (typeof item === 'string') return item;
        if (item?.type === 'text') return item.text || '';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function sdkRuntimeMetadata(message = {}, extra = {}) {
  const version = String(
    message.claude_code_version
    || message.claudeCodeVersion
    || extra.claudeCodeVersion
    || ''
  );
  return {
    claude_code_version: version,
    adapter_profile: version ? adapterProfileForClaudeCodeVersion(version) : SDK_ADAPTER_PROFILE,
    model: String(message.model || extra.model || ''),
    claude_session_id: String(message.session_id || extra.claudeSessionID || ''),
    agent_version: getVersion(),
    node_version: process.version,
    platform: os.platform(),
  };
}

function sdkPermissionSettings(permissions) {
  return buildRuntimePermissionProfile(permissions, 'claude-code-sdk').settings;
}

class ClaudeSdkBridge extends ClaudeBridge {
  constructor(imClient, options = {}) {
    super(imClient, options);
    this.adapterKind = 'sdk';
    this._sdkQuery = typeof options.sdkQuery === 'function' ? options.sdkQuery : null;
    this._suppressedResumeFailures = new Set();
    this._pendingSdkQuestionRequests = new Map();
  }

  consumeSuppressedResumeFailure(msgID) {
    if (!this._suppressedResumeFailures.has(msgID)) return false;
    this._suppressedResumeFailures.delete(msgID);
    return true;
  }

  resolveToolApproval(toolUseID, approved, from, sessionID) {
    const permKey = this._findPendingApprovalKey(this._pendingPermissionRequests, toolUseID, sessionID);
    const permReq = permKey ? this._pendingPermissionRequests.get(permKey) : null;
    if (permReq?.resolve) {
      if (permReq.replyTo && permReq.replyTo !== from) {
        console.warn(`[Security] sdk tool_approval rejected: ${from} is not the session owner (${permReq.replyTo})`);
        return controlRejected('CONTROL_SESSION_OWNER_MISMATCH');
      }
      if (sessionID && permReq.sessionID && permReq.sessionID !== sessionID) {
        console.warn(`[Security] sdk tool_approval rejected: session does not own tool_use_id=${toolUseID}`);
        return controlRejected('CONTROL_SESSION_MISMATCH');
      }
      permReq.settledByAppDecision = true;
      this._clearPendingPermissionRequest(permKey);
      const entry = this._activeProcesses.get(permReq.msgID);
      if (entry) {
        entry.lastControlRequest = {
          requestId: permReq.requestId,
          toolName: permReq.toolName || entry.lastControlRequest?.toolName || '',
          behavior: approved ? 'allow_sent' : 'deny_sent',
          at: Date.now(),
        };
        entry.lastTool = { ...(entry.lastTool || {}), state: approved ? 'approved_by_user' : 'denied_by_user', at: Date.now() };
      }
      permReq.resolve(approved
        ? { behavior: 'allow', updatedInput: permReq.toolInput || {}, toolUseID: permReq.runtimeToolID }
        : { behavior: 'deny', message: 'Tool execution denied by user', toolUseID: permReq.runtimeToolID });
      logUploader.collect('INFO', '[ChatTrace] sdk_runtime_permission_response_accepted', {
        tag: 'ChatTrace',
        request_id: entry?.requestID || '',
        trace_id: entry?.traceID || '',
        session_id: permReq.sessionID || '',
        msg_id: permReq.msgID || '',
        app_tool_use_id: permReq.toolUseID || '',
        runtime_tool_id: permReq.runtimeToolID || '',
        runtime_request_id: permReq.requestId || '',
        approved,
      });
      return controlAccepted();
    }
    return super.resolveToolApproval(toolUseID, approved, from, sessionID);
  }

  resolveQuestionAnswer(toolUseID, answers, from, sessionID, options = {}) {
    const questionKey = this._findPendingControlKey(this._pendingSdkQuestionRequests, toolUseID, sessionID);
    const pending = questionKey ? this._pendingSdkQuestionRequests.get(questionKey) : null;
    if (!pending) {
      const terminalResult = this._terminalQuestionAnswerResult(toolUseID, from, sessionID);
      if (terminalResult) return terminalResult;
      console.warn(`[SdkBridge] question_answer rejected: no pending SDK question for tool_use_id=${toolUseID}`);
      return controlRejected('CONTROL_NOT_PENDING');
    }
    if (pending.replyTo && pending.replyTo !== from) {
      console.warn(`[Security] sdk question_answer rejected: sender does not own tool_use_id=${toolUseID}`);
      return controlRejected('CONTROL_SESSION_OWNER_MISMATCH');
    }
    if (pending.sessionID && pending.sessionID !== sessionID) {
      console.warn(`[Security] sdk question_answer rejected: session does not own tool_use_id=${toolUseID}`);
      return controlRejected('CONTROL_SESSION_MISMATCH');
    }
    this._settleSdkQuestion(questionKey, {
      behavior: 'allow',
      toolUseID,
      updatedInput: {
        ...(pending.toolInput || {}),
        questions: pending.questions,
        answers: answers || {},
        annotations: {},
      },
    });
    this._rememberTerminalQuestion(pending, 'resolved', 'QUESTION_ANSWER_RESOLVED');
    this._sendQuestionStatus(pending, 'resolved', {
      reason_code: 'QUESTION_ANSWER_RESOLVED',
      resolution: 'original_turn',
      answer_request_id: options.requestID || '',
    });
    return controlAccepted();
  }

  _settleSdkQuestion(questionKey, decision) {
    const pending = this._pendingSdkQuestionRequests.get(questionKey);
    if (!pending) return false;
    this._pendingSdkQuestionRequests.delete(questionKey);
    if (pending.timer) clearTimeout(pending.timer);
    pending.resolve(decision);
    return true;
  }

  _settleSdkQuestionsForMessage(msgID, message = 'Claude SDK question was cancelled') {
    for (const [questionKey, pending] of this._pendingSdkQuestionRequests) {
      if (pending.msgID !== msgID) continue;
      const cancelled = message === 'Question cancelled by user';
      this._rememberTerminalQuestion(
        pending,
        cancelled ? 'cancelled' : 'ended',
        cancelled ? 'QUESTION_CANCELLED' : 'QUESTION_ENDED'
      );
      this._sendQuestionStatus(pending, cancelled ? 'cancelled' : 'ended', {
        reason_code: cancelled ? 'QUESTION_CANCELLED' : 'QUESTION_ENDED',
        resolution: 'none',
      });
      this._settleSdkQuestion(questionKey, {
        behavior: 'deny',
        message,
        toolUseID: pending.toolUseID,
      });
    }
  }

  _settlePendingControlsForMessage(msgID, options = {}) {
    const questionReason = options.reason === 'Cancelled by user'
      ? 'Question cancelled by user'
      : (options.reason || 'Claude SDK control request ended');
    this._settleSdkQuestionsForMessage(
      msgID,
      questionReason
    );
    const reason = options.reason || 'Claude SDK control request ended';
    for (const [key, pending] of this._pendingPermissionRequests) {
      if (pending.msgID !== msgID || typeof pending.resolve !== 'function') continue;
      const cancelled = options.reason === 'Cancelled by user';
      this._rememberTerminalToolApproval(
        pending,
        cancelled ? 'CONTROL_REQUEST_CANCELLED' : 'CONTROL_REQUEST_ENDED',
        cancelled ? '该工具审批请求已取消。' : '该工具审批请求已经结束。'
      );
      pending.requestPermissionCardClose?.(reason);
      this._clearPendingPermissionRequest(key);
      pending.resolve({
        behavior: 'deny',
        message: reason,
        toolUseID: pending.runtimeToolID,
      });
    }
    return super._settlePendingControlsForMessage(msgID, options);
  }

  cancelGeneration(sessionID, from, options = {}) {
    const targetRequestID = String(options.targetRequestID || '');
    const msgIDs = [...this._activeProcesses.entries()]
      .filter(([, entry]) => (
        entry.sessionID === sessionID
        && (!entry.replyTo || entry.replyTo === from)
        && (!targetRequestID || entry.requestID === targetRequestID)
      ))
      .map(([msgID]) => msgID);
    const cancelled = super.cancelGeneration(sessionID, from, options);
    if (cancelled) {
      for (const msgID of msgIDs) {
        this._settleSdkQuestionsForMessage(msgID, 'Question cancelled by user');
      }
    }
    return cancelled;
  }

  killAll() {
    for (const [questionKey, pending] of this._pendingSdkQuestionRequests) {
      this._settleSdkQuestion(questionKey, {
        behavior: 'deny',
        message: 'Agent shutting down',
        toolUseID: pending.toolUseID,
      });
    }
    return super.killAll();
  }

  _spawnClaude(msgID, replyTo, content, sessionID, options = {}) {
    return new Promise((resolve) => {
      this._runSdkClaude(msgID, replyTo, content, sessionID, options)
        .then(resolve)
        .catch(async (error) => {
          const entry = this._activeProcesses.get(msgID);
          console.error('[SdkBridge] Claude SDK failed:', error.message, error.stack);
          try {
            const payload = enrichStreamEndPayload({
              exit_code: 1,
              code: 'CLAUDE_SDK_FAILED',
              error: normalizeClaudeError(error.message || String(error)),
            }, entry);
            await this.imClient.sendCustomMessage(replyTo, 'stream_end', {
              msg_id: msgID,
              session_id: sessionID,
              request_id: options.requestId || msgID,
              ...payload,
            }, streamEndPushOptions(payload, sessionID, replyTo));
          } catch {}
          this._releaseToolIDs(entry);
          this._activeProcesses.delete(msgID);
          resolve(1);
        });
    });
  }

  async _runSdkClaude(msgID, replyTo, content, sessionID, options = {}) {
    const {
      cwd,
      claudeSessionId,
      images = [],
      onClaudeSessionId,
      onResumeFailed,
      onSessionTitle,
      workspaceRestricted = false,
      permissions = null,
      clientHistory = [],
      requestId = msgID,
      traceId = getTraceId() || requestId,
    } = options;

    const spawnStartedAt = Date.now();
    const permissionProfile = buildRuntimePermissionProfile(permissions, 'claude-code-sdk');
    const abortController = new AbortController();
    const claudeCommand = resolveClaudeCommand();
    const claudeCommandPath = await resolveCommandPath(claudeCommand);
    const claudeSpawnCommand = claudeCommandPath || claudeCommand;
    const claudeVersion = await safeExecFile(claudeSpawnCommand, ['--version']);
    const sdk = this._sdkQuery
      ? { query: this._sdkQuery, resolveSettings: this._resolveSettings }
      : await loadClaudeAgentSdk();
    const initialEnvPolicy = await prepareClaudeChildEnvAsync(process.env);
    const resolvedSettings = initialEnvPolicy.providerEnvPolicy === 'chatcc_glm_proxy'
      ? null
      : await resolveClaudeSettingsForSdk(sdk, cwd || process.cwd());
    const envPolicy = await prepareClaudeChildEnvAsync(process.env, { resolvedSettings });
    const claudeEnv = envPolicy.env;
    options.usageRun?.configure(claudeEnv);
    const settingSources = glmProxySdkSettingSources(claudeEnv);
    const glmSystemPrompt = glmProxySystemPrompt(claudeEnv);
    const claudeEnvDiag = collectClaudeEnvDiagnostics(claudeEnv);
    const routeDiag = claudeRouteDiagnostics({
      env: claudeEnv,
      adapter: 'sdk',
      settingSources,
      providerEnvPolicy: envPolicy.providerEnvPolicy,
      settingsProviderConfigured: envPolicy.settingsProviderConfigured,
      ignoredProviderEnvKeys: envPolicy.ignoredProviderEnvKeys,
      settingsProviderKeys: envPolicy.settingsProviderKeys,
      settingsProviderBaseUrl: envPolicy.settingsProviderBaseUrl,
      settingsProviderModel: envPolicy.settingsProviderModel,
    });
    let streamEndSent = false;

    const sendStreamEnd = async (payload) => {
      if (streamEndSent) return;
      const activeEntry = this._activeProcesses.get(msgID);
      const enrichedPayload = enrichStreamEndPayload(payload || {}, activeEntry);
      if (shouldSuppressResumeFailureStreamEnd(enrichedPayload, claudeSessionId, options, activeEntry)) {
        streamEndSent = true;
        this._suppressedResumeFailures.add(msgID);
        logUploader.collect('WARN', '[ChatTrace] sdk_resume_failure_stream_end_suppressed', {
          tag: 'ChatTrace',
          request_id: requestId,
          trace_id: traceId,
          session_id: sessionID,
          msg_id: msgID,
          exit_code: enrichedPayload.exit_code,
          code: enrichedPayload.code || '',
          error: enrichedPayload.error || '',
          adapter: 'sdk',
          critical: true,
          flushSoon: true,
        });
        return;
      }
      streamEndSent = true;
      await this.imClient.sendCustomMessage(
        replyTo,
        'stream_end',
        {
          msg_id: msgID,
          session_id: sessionID,
          request_id: requestId,
          ...enrichedPayload,
        },
        streamEndPushOptions(enrichedPayload, sessionID, replyTo)
      );
      logUploader.collect(enrichedPayload.exit_code === 0 ? 'INFO' : 'WARN', '[ChatTrace] sdk_stream_end_sent', {
        tag: 'ChatTrace',
        request_id: requestId,
        trace_id: traceId,
        session_id: sessionID,
        msg_id: msgID,
        exit_code: enrichedPayload.exit_code,
        final_state: enrichedPayload.final_state,
        error: enrichedPayload.error || '',
        adapter: 'sdk',
        critical: true,
        flushSoon: true,
      });
    };

    const procShim = {
      pid: null,
      stdin: { writable: false },
      kill: () => {
        abortController.abort(new Error('Cancelled by user'));
        return true;
      },
    };

    this._activeProcesses.set(msgID, {
      proc: procShim,
      abortController,
      replyTo,
      sessionID,
      requestID: requestId,
      cwd: cwd || process.cwd(),
      workspaceRestricted,
      usePermissionControl: true,
      sendStreamEnd,
      adapter: 'sdk',
      startedAt: Date.now(),
      finalResultText: '',
      textSinceLastTool: false,
      textSegmentIndex: 1,
      currentTextSegmentID: msgID,
      loggedTextSegments: new Set(),
      lastClaudeEvent: null,
      lastEventAt: Date.now(),
      lastProgressAt: Date.now(),
      lastApiRetryStartedAt: null,
      lastApiRetryAt: null,
      lastApiRetrySummary: null,
      lastTool: null,
      lastToolResult: null,
      lastControlRequest: null,
      toolMeta: new Map(),
      routeDiagnostics: routeDiag,
      replyState: createReplyState({ requestID: requestId, msgID, sessionID }),
      runtimeMetadata: {
        claude_code_version: claudeVersion || '',
        adapter_profile: claudeVersion
          ? adapterProfileForClaudeCodeVersion(claudeVersion)
          : SDK_ADAPTER_PROFILE,
        model: claudeEnv.ANTHROPIC_MODEL || claudeEnv.ANTHROPIC_DEFAULT_SONNET_MODEL || '',
        claude_session_id: '',
        agent_version: getVersion(),
        node_version: process.version,
        platform: os.platform(),
      },
    });

    let safeContent = content || '请分析图片';
    const fallbackContext = claudeSessionId ? '' : this._formatClientHistory(clientHistory);
    if (fallbackContext) {
      safeContent = `${fallbackContext}\n\nCurrent user message:\n${safeContent}`;
    }
    console.log('[Bridge] Claude SDK route:', formatClaudeRouteDiagnostics(routeDiag));
    logUploader.collect('INFO', '[ChatTrace] claude_sdk_query_prepare', {
      tag: 'ChatTrace',
      request_id: requestId,
      trace_id: traceId,
      session_id: sessionID,
      msg_id: msgID,
      claude_command: claudeCommand,
      claude_spawn_command: claudeSpawnCommand,
      claude_command_path: claudeCommandPath || '',
      claude_version: claudeVersion || '',
      claude_env: JSON.stringify(claudeEnvDiag),
      ...routeDiag,
      cwd: cwd || process.cwd(),
      resume: !!claudeSessionId,
      image_count: images.length,
      adapter: 'sdk',
      critical: true,
      flushSoon: true,
    });
    await this.imClient.sendCustomMessage(replyTo, 'agent_status', {
      msg_id: msgID,
      session_id: sessionID,
      request_id: requestId,
      status: 'thinking',
      code: 'SDK_QUERY_START',
      message: 'Claude SDK query started',
    }).catch(() => {});

    const streamBuffer = new StreamBuffer(async (delta, meta = null) => {
      await this.imClient.sendCustomMessage(replyTo, 'agent_text', {
        msg_id: meta?.segment_id || msgID,
        session_id: sessionID,
        request_id: requestId,
        content: delta,
        ...(meta?.phase ? { phase: meta.phase } : {}),
      });
    });

    const query = this._sdkQuery || sdk.query;
    let exitCode = 0;
    let sawResult = false;
    let sdkError = null;

    const sdkFirstOutputTimeoutMs = firstOutputTimeoutMs(routeDiag);
    const idleTimeoutMs = envMs('CHATCC_CLAUDE_IDLE_TIMEOUT_MS', 75 * 1000);
    const toolIdleTimeoutMs = envMs('CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS', 60 * 1000);
    const totalTimeoutMs = envMs('CHATCC_CLAUDE_TOTAL_TIMEOUT_MS', 0);
    const timeoutInterval = Math.max(
      250,
      Math.min(5000, Math.floor(Math.min(sdkFirstOutputTimeoutMs, idleTimeoutMs, toolIdleTimeoutMs) / 2))
    );
    let timeoutSent = false;
    const timeoutWarningsSent = new Set();
    const timeoutCheck = setInterval(async () => {
      if (timeoutSent) return;
      const entry = this._activeProcesses.get(msgID);
      if (!entry) return;
      const now = Date.now();
      const decision = sdkTimeoutDecision({
        entry,
        spawnStartedAt,
        now,
        firstOutputTimeoutMs: sdkFirstOutputTimeoutMs,
        idleTimeoutMs,
        toolIdleTimeoutMs,
        totalTimeoutMs,
      });
      if (!decision) return;
      const diagnostics = diagnosticFields(entry);
      if (decision.action === 'warn') {
        if (timeoutWarningsSent.has(decision.code)) return;
        timeoutWarningsSent.add(decision.code);
        logUploader.collect('WARN', `[ChatTrace] sdk_${decision.code.toLowerCase()}_warning`, {
          tag: 'ChatTrace',
          request_id: requestId,
          trace_id: traceId,
          session_id: sessionID,
          msg_id: msgID,
          timeout_ms: decision.timeoutMs,
          ...diagnostics,
          critical: true,
          flushSoon: true,
        });
        await this.imClient.sendCustomMessage(replyTo, 'agent_status', {
          msg_id: msgID,
          session_id: sessionID,
          request_id: requestId,
          status: 'long_running',
          code: decision.code,
          message: decision.error,
          timeout_ms: decision.timeoutMs,
          ...diagnostics,
        }).catch(() => {});
        return;
      }
      timeoutSent = true;
      logUploader.collect('ERROR', `[ChatTrace] sdk_${decision.code.toLowerCase()}`, {
        tag: 'ChatTrace',
        request_id: requestId,
        trace_id: traceId,
        session_id: sessionID,
        msg_id: msgID,
        timeout_ms: decision.timeoutMs,
        ...diagnostics,
        critical: true,
        flushSoon: true,
      });
      abortController.abort(new Error(decision.error));
      await sendStreamEnd({ exit_code: 1, code: decision.code, error: decision.error, ...diagnostics }).catch(() => {});
    }, timeoutInterval);
    timeoutCheck.unref?.();

    try {
      const stream = query({
        prompt: singleUserPrompt(await contentBlocksForSdk(safeContent, images)),
        options: {
          pathToClaudeCodeExecutable: claudeSpawnCommand,
          cwd: cwd || process.cwd(),
          env: claudeEnv,
          settingSources,
          ...(glmSystemPrompt ? {
            systemPrompt: {
              type: 'preset',
              preset: 'claude_code',
              append: glmSystemPrompt,
            },
          } : {}),
          abortController,
          ...(options.usageRun ? { includePartialMessages: true } : {}),
          resume: claudeSessionId || undefined,
          permissionMode: permissionProfile.permissionMode || 'default',
          ...(permissionProfile.settings ? { settings: permissionProfile.settings } : {}),
          ...(permissionProfile.allowDangerouslySkipPermissions
            ? { allowDangerouslySkipPermissions: true }
            : {}),
          canUseTool: (toolName, toolInput, permissionOptions) => this._sdkCanUseTool({
            toolName,
            toolInput,
            permissionOptions,
            replyTo,
            msgID,
            sessionID,
            cwd: cwd || process.cwd(),
            workspaceRestricted,
            permissions,
            sendStreamEnd,
            requestId,
          }),
        },
      });

      for await (const message of stream) {
        options.usageRun?.observe(message);
        const entry = this._activeProcesses.get(msgID);
        if (entry) {
          const summary = this._summarizeSdkMessage(message);
          entry.lastClaudeEvent = summary;
          entry.lastEventAt = Date.now();
          if (isSdkApiRetrySummary(summary)) markSdkApiRetry(entry, summary, entry.lastEventAt);
        }
        await this._handleSdkMessage(message, {
          replyTo,
          msgID,
          streamBuffer,
          sessionID,
          onClaudeSessionId,
          onSessionTitle,
          cwd: cwd || process.cwd(),
          workspaceRestricted,
          permissions,
          sendStreamEnd,
          requestId,
        });
        if (message?.type === 'result') {
          sawResult = true;
          if (message.is_error || message.subtype === 'error') exitCode = 1;
        }
      }
    } catch (error) {
      sdkError = error;
      exitCode = 1;
    } finally {
      clearInterval(timeoutCheck);
      for (const imgPath of images) {
        try { fs.unlinkSync(imgPath); } catch {}
      }
    }

    const activeEntry = this._activeProcesses.get(msgID);
    this._settlePendingControlsForMessage(msgID, {
      reason: abortController.signal.aborted
        ? 'Claude SDK query was cancelled'
        : 'Claude SDK query ended before approval was answered',
    });
    this._toolUseBlockQueue.delete(msgID);
    this._askedQuestionIds.delete(msgID);
    await streamBuffer.end();

    if (sdkError && !abortController.signal.aborted) {
      await sendStreamEnd({
        exit_code: 1,
        code: 'CLAUDE_SDK_ERROR',
        error: normalizeClaudeError(sdkError.message || String(sdkError)),
        ...diagnosticFields(activeEntry),
      }).catch(() => {});
    } else if (abortController.signal.aborted && exitCode !== 0) {
      await sendStreamEnd(sdkAbortStreamEndPayload(abortController.signal, activeEntry)).catch(() => {});
    } else {
      const missingFinal = exitCode === 0 && missingPostToolFinal(activeEntry?.replyState);
      const finalSourceText = finalTextForClose(exitCode, activeEntry);
      const finalText = exitCode === 0 && finalSourceText ? splitByUTF8Bytes(finalSourceText)[0] : '';
      const finalSegmentID = activeEntry?.currentTextSegmentID || msgID;
      if (missingFinal && finalText) {
        await this._sendMissingFinalAgentText(replyTo, msgID, sessionID, requestId, finalSegmentID, finalText);
      }
      if (!sawResult && exitCode === 0 && !finalText) {
        await this._sendMissingFinalAgentText(
          replyTo,
          msgID,
          sessionID,
          requestId,
          finalSegmentID,
          MISSING_FINAL_AFTER_TOOL_TEXT
        );
      }
      await sendStreamEnd({
        exit_code: exitCode,
        ...(finalText ? {
          final_text: finalText,
          segment_id: finalSegmentID,
          phase: (activeEntry?.textSegmentIndex || 1) > 1 ? 'post_tool' : 'initial',
          final_text_truncated: Buffer.byteLength(finalSourceText, 'utf8') > Buffer.byteLength(finalText, 'utf8'),
        } : {}),
      }).catch(() => {});
    }

    if (exitCode !== 0 && claudeSessionId && onResumeFailed) {
      onResumeFailed();
    }
    this._releaseToolIDs(activeEntry);
    this._activeProcesses.delete(msgID);
    if (options.usageRun && abortController.signal.aborted) options.usageRun.outcome = 'interrupted';
    logUploader.collect(exitCode === 0 ? 'INFO' : 'WARN', '[ChatTrace] ended claude sdk', {
      tag: 'ChatTrace',
      request_id: requestId,
      trace_id: traceId,
      session_id: sessionID,
      msg_id: msgID,
      exit_code: exitCode,
      duration_ms: Date.now() - spawnStartedAt,
      adapter: 'sdk',
      critical: true,
      flushSoon: true,
    });
    return exitCode;
  }

  async _sdkCanUseTool(context) {
    const {
      toolName,
      toolInput = {},
      permissionOptions = {},
      replyTo,
      msgID,
      sessionID,
      cwd,
      workspaceRestricted,
      permissions,
      sendStreamEnd,
      requestId,
    } = context;
    const runtimeToolUseID = permissionOptions.toolUseID || crypto.randomUUID();
    const controlRequestID = permissionOptions.requestId || runtimeToolUseID;
    const appToolUseID = this._appToolUseID(msgID, runtimeToolUseID, controlRequestID);
    const toolUseID = toolName === 'AskUserQuestion' ? runtimeToolUseID : appToolUseID;
    const entry = this._activeProcesses.get(msgID);
    const inputSummary = summarizeToolInput(toolName, toolInput);
    const resolvedPaths = this._resolvedToolPaths(toolName, toolInput, cwd);

    if (entry) {
      const now = Date.now();
      entry.lastControlRequest = { requestId: controlRequestID, toolName: toolName || '', behavior: 'received', at: Date.now() };
      entry.lastTool = {
        id: toolUseID,
        name: toolName || '',
        state: 'permission_requested',
        inputSummary,
        resolvedPaths,
        at: now,
      };
      markSdkProgress(entry, now);
    }

    if (toolName === 'AskUserQuestion') {
      const questions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
      const questionKey = this._controlKey(sessionID, toolUseID);
      const alreadyDisplayed = this._askedQuestionIds.get(msgID)?.has(toolUseID) === true;
      if (entry) {
        entry.lastControlRequest = {
          requestId: controlRequestID,
          toolName,
          behavior: 'waiting_question_answer',
          at: Date.now(),
        };
        entry.lastTool = { ...(entry.lastTool || {}), state: 'waiting_question_answer', at: Date.now() };
      }
      const decisionPromise = new Promise((resolve) => {
        const timeoutMs = sdkQuestionAnswerTimeoutMs();
        const timer = setTimeout(() => {
          const pending = this._pendingSdkQuestionRequests.get(questionKey);
          if (!pending) return;
          this._pendingSdkQuestionRequests.delete(questionKey);
          this._rememberTerminalQuestion(pending, 'expired', 'QUESTION_ANSWER_TIMEOUT');
          this._sendQuestionStatus(pending, 'expired', {
            reason_code: 'QUESTION_ANSWER_TIMEOUT',
            resolution: 'none',
            expired_at: new Date().toISOString(),
          });
          const active = this._activeProcesses.get(msgID);
          const error = `等待用户选择超过 ${Math.round(timeoutMs / 1000)} 秒，已中止本次回复。`;
          sendStreamEnd?.({
            exit_code: 1,
            code: 'QUESTION_ANSWER_TIMEOUT',
            error,
            ...diagnosticFields(active),
          }).catch(() => {});
          active?.abortController?.abort(new Error(error));
          resolve({ behavior: 'deny', message: 'Question answer timeout', toolUseID });
        }, timeoutMs);
        timer.unref?.();
        this._pendingSdkQuestionRequests.set(questionKey, {
          toolUseID,
          controlRequestID,
          msgID,
          requestId,
          replyTo,
          sessionID,
          questions,
          toolInput,
          permissions,
          turnRequestID: requestId,
          resolve,
          timer,
        });
      });
      const displayed = await this._sendUserQuestion(replyTo, msgID, sessionID, requestId, toolUseID, questions);
      if (!displayed && !alreadyDisplayed) {
        const error = 'Claude 的选择问题未能发送到 App，本次回复已中止。';
        sendStreamEnd?.({
          exit_code: 1,
          code: 'QUESTION_DELIVERY_FAILED',
          error,
          ...diagnosticFields(entry),
        }).catch(() => {});
        entry?.abortController?.abort(new Error(error));
        this._settleSdkQuestion(questionKey, {
          behavior: 'deny',
          message: 'Question could not be delivered to the App',
          toolUseID,
        });
      }
      return decisionPromise;
    }

    const pendingKey = this._controlKey(sessionID, appToolUseID);
    let permissionCardSendStarted = false;
    let permissionCardSendSettled = false;
    let permissionCardTerminalRequested = false;
    let permissionCardTerminalOutput = 'Runtime permission request ended.';
    let terminalCardSent = false;
    const closeVisiblePermissionCard = async () => {
      if (!permissionCardSendStarted || !permissionCardTerminalRequested || terminalCardSent) return;
      terminalCardSent = true;
      await this.imClient.sendCustomMessage(replyTo, 'agent_tool', {
        msg_id: msgID,
        session_id: sessionID,
        request_id: requestId,
        trace_id: entry?.traceID || '',
        traceId: entry?.traceID || '',
        tool: toolName,
        input: toolInput,
        tool_use_id: appToolUseID,
        state: 'failed',
        requires_approval: false,
        output: permissionCardTerminalOutput,
      }).catch((error) => {
        console.warn(`[SdkBridge] failed to close ended permission card: ${error.message || String(error)}`);
      });
    };
    const requestPermissionCardClose = (reason) => {
      permissionCardTerminalRequested = true;
      if (reason) permissionCardTerminalOutput = String(reason);
      return permissionCardSendSettled ? closeVisiblePermissionCard() : Promise.resolve();
    };
    let pendingRecord;
    const decisionPromise = new Promise((resolve) => {
      const settleOnRuntimeAbort = () => {
        const pending = this._clearPendingPermissionRequest(pendingKey);
        if (!pending) return;
        void requestPermissionCardClose('Runtime permission request ended.');
        this._rememberTerminalToolApproval(
          pending,
          'CONTROL_REQUEST_ENDED',
          'Runtime permission request has ended.'
        );
        resolve({ behavior: 'deny', message: 'Runtime permission request ended', toolUseID: runtimeToolUseID });
      };
      permissionOptions.signal?.addEventListener?.('abort', settleOnRuntimeAbort, { once: true });
      pendingRecord = {
        requestId: controlRequestID,
        msgID,
        replyTo,
        sessionID,
        resolve,
        toolName,
        toolInput,
        toolUseID: appToolUseID,
        runtimeToolID: runtimeToolUseID,
        abortSignal: permissionOptions.signal,
        abortListener: settleOnRuntimeAbort,
        requestPermissionCardClose,
        settledByAppDecision: false,
      };
      this._pendingPermissionRequests.set(pendingKey, pendingRecord);
      if (permissionOptions.signal?.aborted) settleOnRuntimeAbort();
    });

    if (this._pendingPermissionRequests.get(pendingKey) !== pendingRecord) {
      return decisionPromise;
    }

    if (entry) {
      const now = Date.now();
      entry.lastControlRequest = {
        requestId: controlRequestID,
        toolName: toolName || '',
        behavior: 'waiting_client_approval',
        at: now,
      };
      entry.lastTool = { ...(entry.lastTool || {}), state: 'waiting_client_approval', at: now };
      markSdkProgress(entry, now);
    }

    try {
      permissionCardSendStarted = true;
      await this.imClient.sendCustomMessage(replyTo, 'agent_tool', {
        msg_id: msgID,
        session_id: sessionID,
        request_id: requestId,
        trace_id: entry?.traceID || '',
        traceId: entry?.traceID || '',
        tool: toolName,
        input: toolInput,
        tool_use_id: appToolUseID,
        state: 'pending',
        requires_approval: true,
        ...(resolvedPaths.length > 0 ? { resolved_paths: resolvedPaths } : {}),
        ...(permissionOptions.description ? { approval_reason: permissionOptions.description } : {}),
      });
      permissionCardSendSettled = true;
      if (this._pendingPermissionRequests.get(pendingKey) !== pendingRecord) {
        await closeVisiblePermissionCard();
        return decisionPromise;
      }
      logUploader.collect('INFO', '[ChatTrace] sdk_runtime_permission_forwarded', {
        tag: 'ChatTrace',
        request_id: requestId,
        trace_id: entry?.traceID || '',
        session_id: sessionID,
        msg_id: msgID,
        app_tool_use_id: appToolUseID,
        runtime_tool_id: runtimeToolUseID,
        runtime_request_id: controlRequestID,
        tool_name: toolName || '',
      });
    } catch (error) {
      permissionCardSendSettled = true;
      const message = `Tool approval request could not be delivered: ${error.message || String(error)}`;
      const pending = this._clearPendingPermissionRequest(pendingKey);
      if (pendingRecord.settledByAppDecision) return decisionPromise;
      await requestPermissionCardClose(message);
      if (pending) {
        this._rememberTerminalToolApproval(
          pending,
          'CONTROL_CARD_DELIVERY_FAILED',
          '工具审批卡片发送失败，请求已经结束。'
        );
      }
      pending?.resolve?.({ behavior: 'deny', message, toolUseID: runtimeToolUseID });
      entry?.abortController?.abort(new Error(message));
      return decisionPromise;
    }
    return decisionPromise;
  }

  async _handleSdkMessage(message, context) {
    const { onClaudeSessionId, msgID } = context;
    this._recordSdkEventTrace(message, context);
    switch (message?.type) {
      // Partial events are consumed by the usage observer. Existing assistant
      // handling remains the sole owner of visible text/tool content.
      case 'stream_event':
        break;
      case 'system':
        if (message.subtype === 'init') {
          this._handleSystemEvent({
            session_id: message.session_id,
            runtimeMetadata: sdkRuntimeMetadata(message),
          }, onClaudeSessionId, msgID);
        } else if (['task_started', 'task_progress', 'task_notification', 'background_tasks_changed'].includes(message.subtype)) {
          await this._handleSdkTaskMessage(message, context);
        } else if (message.subtype === 'task_updated') {
          await this._handleSdkTaskUpdatedMessage(message, context);
        } else if (message.subtype === 'permission_denied') {
          await this._handleSdkPermissionDeniedMessage(message, context);
        } else if (message.subtype === 'control_request_progress') {
          this._handleSdkControlProgressMessage(message, context);
        }
        break;
      case 'tool_progress':
        this._handleSdkToolProgressMessage(message, context);
        break;
      case 'tool_use_summary':
        this._handleSdkToolUseSummaryMessage(message, context);
        break;
      case 'rate_limit_event':
        this._handleSdkRateLimitMessage(message, context);
        break;
      case 'auth_status':
        this._handleSdkAuthStatusMessage(message, context);
        break;
      case 'assistant':
        await this._handleSdkAssistantMessage(message, context);
        break;
      case 'user':
        await this._handleSdkUserMessage(message, context);
        break;
      case 'result':
        await this._handleSdkResultMessage(message, context);
        break;
      case 'error':
        await this._handleSdkErrorMessage(message, context);
        break;
      default:
        await this._handleSdkUnknownMessage(message, context);
        break;
    }
  }

  _recordSdkEventTrace(message, context = {}) {
    const { msgID, sessionID, requestId } = context;
    const entry = msgID ? this._activeProcesses.get(msgID) : null;
    const detail = sdkEventDetail(message);
    if (entry) {
      entry.lastSdkEventDetail = {
        type: String(message?.type || ''),
        subtype: String(message?.subtype || ''),
        ...detail,
        at: Date.now(),
      };
    }
    if (!shouldLogSdkEvent(message)) return;
    const type = String(message?.type || '');
    const subtype = String(message?.subtype || '');
    const detailText = sdkEventDetailText(detail);
    const traceKey = `${type}/${subtype}/${detailText}`;
    const now = Date.now();
    if (entry) {
      const lastTrace = entry.lastSdkTraceLog || {};
      if (lastTrace.key === traceKey && now - lastTrace.at < 5000) return;
      entry.lastSdkTraceLog = { key: traceKey, at: now };
    }
    const line = `[SdkTrace] event type=${type}${subtype ? `/${subtype}` : ''}${detailText ? ` ${detailText}` : ''}`;
    console.log(line);
    logUploader.collect('INFO', '[ChatTrace] sdk_event_trace', {
      tag: 'ChatTrace',
      request_id: requestId || '',
      session_id: sessionID || '',
      msg_id: msgID || '',
      sdk_type: type,
      sdk_subtype: subtype,
      sdk_detail: detailText,
    });
  }

  async _handleSdkAssistantMessage(message, context) {
    const {
      replyTo,
      msgID,
      streamBuffer,
      sessionID,
      cwd,
      workspaceRestricted,
      permissions,
      sendStreamEnd,
      requestId,
    } = context;
    const content = Array.isArray(message?.message?.content) ? message.message.content : [];
    const entry = this._activeProcesses.get(msgID);
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') {
        if (!textHasVisibleContent(block.text)) {
          this._recordSdkAssistantContentBlock(block, context, 'ignored_visual_empty_text');
          continue;
        }
        if (entry) {
          markSdkProgress(entry);
          entry.textSinceLastTool = true;
          noteAssistantText(entry.replyState, block.text);
        }
        this._appendStreamText(streamBuffer, msgID, block.text);
      } else if (block?.type === 'tool_use') {
        if (entry) {
          markSdkProgress(entry);
          entry.textSinceLastTool = false;
          noteToolUse(entry.replyState, block.id, block.name, block.input || {});
        }
        if (block.name === 'AskUserQuestion') {
          await streamBuffer.flush();
          this._advanceTextSegmentAfterTool(msgID, 'user_question');
          await this._sendUserQuestion(replyTo, msgID, sessionID, requestId, block.id, block.input?.questions || []);
        } else {
          await this._handleToolUseBlock(
            { id: block.id, name: block.name, input: block.input || {} },
            replyTo,
            msgID,
            streamBuffer,
            sessionID,
            cwd,
            workspaceRestricted,
            permissions,
            true,
            sendStreamEnd,
            requestId
          );
        }
      } else {
        this._recordSdkAssistantContentBlock(block, context, 'non_app_bubble_block');
      }
    }
  }

  _recordSdkAssistantContentBlock(block = {}, context = {}, reason = 'non_app_bubble_block') {
    const { msgID, sessionID, requestId } = context;
    const entry = msgID ? this._activeProcesses.get(msgID) : null;
    const detail = sdkContentBlockDetail(block);
    const record = {
      reason,
      ...detail,
      at: Date.now(),
    };
    if (entry) entry.lastSdkAssistantBlockDetail = record;
    logUploader.collect('INFO', '[ChatTrace] sdk_assistant_block_diagnostic', {
      tag: 'ChatTrace',
      request_id: requestId || '',
      session_id: sessionID || '',
      msg_id: msgID || '',
      sdk_block_type: detail.type || 'unknown',
      sdk_block_reason: reason,
      sdk_block_detail: sdkEventDetailText(detail),
    });
  }

  async _handleSdkUserMessage(message, context) {
    const {
      replyTo,
      msgID,
      streamBuffer,
      sessionID,
      requestId,
    } = context;
    const content = Array.isArray(message?.message?.content) ? message.message.content : [];
    for (const block of content) {
      if (block?.type !== 'tool_result') continue;
      const entry = this._activeProcesses.get(msgID);
      if (entry) {
        markSdkProgress(entry);
        noteToolResult(entry.replyState, block.tool_use_id, !!block.is_error);
        entry.lastToolResult = { id: block.tool_use_id || '', isError: !!block.is_error, at: Date.now() };
        entry.lastTool = {
          ...(entry.lastTool || {}),
          id: block.tool_use_id || entry.lastTool?.id || '',
          state: block.is_error ? 'failed' : 'completed',
          at: Date.now(),
        };
      }
      await this._handleNormalizedToolResult({
        type: block.is_error ? 'tool_failed' : 'tool_completed',
        toolUseID: block.tool_use_id,
        output: sdkToolResultText(block),
      }, replyTo, msgID, streamBuffer, sessionID, requestId);
    }
  }

  async _handleSdkTaskMessage(message, context) {
    const { msgID } = context;
    const entry = this._activeProcesses.get(msgID);
    if (!entry) return;
    if (message.subtype === 'background_tasks_changed') {
      entry.backgroundTasks = Array.isArray(message.tasks) ? message.tasks : [];
      return;
    }
    const toolUseID = String(message.tool_use_id || '');
    const status = sdkTaskStatus(message);
    const now = Date.now();
    markSdkProgress(entry, now);
    entry.lastTask = {
      id: String(message.task_id || ''),
      toolUseID,
      status,
      taskType: String(message.task_type || ''),
      description: String(message.description || ''),
      summary: String(message.summary || ''),
      outputFile: String(message.output_file || ''),
      at: now,
    };
    if (toolUseID) {
      entry.lastTool = {
        ...(entry.lastTool || {}),
        id: toolUseID,
        state: sdkTaskToolState(message),
        inputSummary: entry.lastTool?.inputSummary || String(message.description || message.summary || ''),
        at: now,
      };
      if (message.subtype === 'task_notification') {
        entry.lastToolResult = {
          id: toolUseID,
          isError: status !== 'completed',
          at: now,
        };
      }
    }
  }

  async _handleSdkTaskUpdatedMessage(message, context) {
    const { msgID } = context;
    const entry = this._activeProcesses.get(msgID);
    if (!entry) return;
    const taskID = String(message.task_id || '');
    const prior = entry.lastTask?.id === taskID ? entry.lastTask : {};
    const status = sdkTaskUpdatedStatus(message);
    const now = Date.now();
    markSdkProgress(entry, now);
    entry.lastTask = {
      ...prior,
      id: taskID,
      status,
      description: String(message.patch?.description || prior.description || ''),
      summary: String(message.patch?.error || prior.summary || ''),
      at: now,
    };
    if (prior.toolUseID) {
      entry.lastTool = {
        ...(entry.lastTool || {}),
        id: prior.toolUseID,
        state: status === 'completed' ? 'completed' : (['failed', 'killed'].includes(status) ? 'failed' : `task_${status}`),
        inputSummary: entry.lastTool?.inputSummary || entry.lastTask.description || '',
        at: now,
      };
      if (['completed', 'failed', 'killed'].includes(status)) {
        entry.lastToolResult = {
          id: prior.toolUseID,
          isError: status !== 'completed',
          at: now,
        };
      }
    }
  }

  _handleSdkToolProgressMessage(message, context) {
    const { msgID } = context;
    const entry = this._activeProcesses.get(msgID);
    if (!entry) return;
    const toolUseID = String(message.tool_use_id || '');
    const taskID = String(message.task_id || '');
    const now = Date.now();
    markSdkProgress(entry, now);
    entry.lastTool = {
      ...(entry.lastTool || {}),
      id: toolUseID || entry.lastTool?.id || '',
      name: String(message.tool_name || entry.lastTool?.name || ''),
      state: 'tool_progress',
      inputSummary: entry.lastTool?.inputSummary || sdkToolProgressSummary(message),
      at: now,
    };
    if (taskID) {
      entry.lastTask = {
        ...(entry.lastTask || {}),
        id: taskID,
        toolUseID: toolUseID || entry.lastTask?.toolUseID || '',
        status: 'progress',
        description: sdkToolProgressSummary(message),
        at: now,
      };
    }
  }

  _handleSdkToolUseSummaryMessage(message, context) {
    const { msgID } = context;
    const entry = this._activeProcesses.get(msgID);
    if (!entry) return;
    const summary = String(message.summary || '');
    const ids = Array.isArray(message.preceding_tool_use_ids) ? message.preceding_tool_use_ids.map(String) : [];
    markSdkProgress(entry);
    entry.lastToolUseSummary = {
      summary,
      precedingToolUseIDs: ids,
      at: Date.now(),
    };
    if (ids.length > 0) {
      entry.lastTool = {
        ...(entry.lastTool || {}),
        id: ids[ids.length - 1],
        state: 'summarized',
        inputSummary: entry.lastTool?.inputSummary || summary,
        at: Date.now(),
      };
    }
  }

  async _handleSdkPermissionDeniedMessage(message, context) {
    const { msgID } = context;
    const entry = this._activeProcesses.get(msgID);
    if (!entry) return;
    const toolUseID = String(message.tool_use_id || '');
    markSdkProgress(entry);
    entry.lastTool = {
      ...(entry.lastTool || {}),
      id: toolUseID || entry.lastTool?.id || '',
      name: String(message.tool_name || entry.lastTool?.name || ''),
      state: 'permission_denied',
      inputSummary: String(message.decision_reason || message.message || entry.lastTool?.inputSummary || ''),
      at: Date.now(),
    };
    if (toolUseID) {
      entry.lastToolResult = {
        id: toolUseID,
        isError: true,
        at: Date.now(),
      };
    }
  }

  _handleSdkControlProgressMessage(message, context) {
    const { msgID } = context;
    const entry = this._activeProcesses.get(msgID);
    if (!entry) return;
    const now = Date.now();
    const status = String(message.status || 'unknown');
    entry.lastControlRequest = {
      ...(entry.lastControlRequest || {}),
      requestId: String(message.request_id || entry.lastControlRequest?.requestId || ''),
      behavior: `progress_${status}`,
      at: now,
    };
    if (status.toLowerCase() === 'api_retry') {
      markSdkApiRetry(entry, {
        type: 'system',
        subtype: 'api_retry',
        api_retry_error_status: message.error_status === undefined ? '' : String(message.error_status),
        api_retry_error: message.error === undefined ? '' : redactDiagnosticText(message.error),
      }, now);
    }
  }

  _handleSdkRateLimitMessage(message, context) {
    const { msgID } = context;
    const entry = this._activeProcesses.get(msgID);
    if (!entry) return;
    entry.lastRateLimit = {
      status: String(message.rate_limit_info?.status || ''),
      type: String(message.rate_limit_info?.rateLimitType || ''),
      errorCode: String(message.rate_limit_info?.errorCode || ''),
      at: Date.now(),
    };
  }

  _handleSdkAuthStatusMessage(message, context) {
    const { msgID } = context;
    const entry = this._activeProcesses.get(msgID);
    if (!entry) return;
    entry.lastAuthStatus = {
      isAuthenticating: !!message.isAuthenticating,
      output: Array.isArray(message.output) ? message.output.join('\n').slice(0, 500) : '',
      at: Date.now(),
    };
  }

  async _handleSdkResultMessage(message, context) {
    const {
      streamBuffer,
      onSessionTitle,
      msgID,
    } = context;
    const entry = this._activeProcesses.get(msgID);
    const resultText = typeof message.result === 'string' ? message.result : '';
    const resultHasVisibleText = textHasVisibleContent(resultText);
    const hasStreamedText = streamBuffer.hasReceivedContent();
    if (entry) {
      markSdkProgress(entry);
      entry.finalResultText = resultHasVisibleText ? resultText : (entry.finalResultText || '');
      entry.runtimeMetadata = {
        ...(entry.runtimeMetadata || {}),
        ...sdkRuntimeMetadata(message, {
          claudeCodeVersion: entry.runtimeMetadata?.claude_code_version,
          model: entry.runtimeMetadata?.model,
          claudeSessionID: entry.runtimeMetadata?.claude_session_id,
        }),
        adapter_profile: SDK_ADAPTER_PROFILE,
      };
      if (resultHasVisibleText) noteFinalResult(entry.replyState, resultText);
    }
    if (resultHasVisibleText && (!hasStreamedText || entry?.textSinceLastTool === false)) {
      this._appendStreamText(streamBuffer, msgID, resultText);
      if (entry) {
        entry.textSinceLastTool = true;
        noteAssistantText(entry.replyState, resultText);
      }
    }
    await streamBuffer.flush();
    if (onSessionTitle && resultHasVisibleText) {
      const firstLine = resultText.split('\n').find(line => line.trim()) || '';
      const title = firstLine.slice(0, 80).trim();
      if (title) onSessionTitle(title);
    }
  }

  async _handleSdkErrorMessage(message, context) {
    const { replyTo, msgID, sessionID, streamBuffer, sendStreamEnd, requestId } = context;
    markSdkProgress(this._activeProcesses.get(msgID));
    await this._handleNormalizedFinalError({
      error: normalizeClaudeError(message.error || message.message || 'Unknown Claude SDK error'),
      rawError: message.error || message.message || '',
    }, replyTo, msgID, sessionID, streamBuffer, sendStreamEnd, requestId);
  }

  async _handleSdkUnknownMessage(message, context) {
    const text = sdkTextFromContent(message?.message?.content || message?.content || []);
    if (!text) return;
    const { streamBuffer, msgID } = context;
    const entry = this._activeProcesses.get(msgID);
    if (entry) {
      markSdkProgress(entry);
      entry.textSinceLastTool = true;
      noteAssistantText(entry.replyState, text);
    }
    this._appendStreamText(streamBuffer, msgID, text);
  }

  _summarizeSdkMessage(message = {}) {
    const content = Array.isArray(message?.message?.content) ? message.message.content : [];
    const toolUse = content.find(block => block?.type === 'tool_use');
    const toolResult = content.find(block => block?.type === 'tool_result');
    return {
      type: String(message.type || ''),
      subtype: String(message.subtype || ''),
      role: String(message.message?.role || ''),
      tool_name: String(toolUse?.name || ''),
      tool_use_id: String(toolUse?.id || toolResult?.tool_use_id || ''),
      task_id: String(message.task_id || ''),
      task_tool_use_id: String(message.tool_use_id || ''),
      task_status: sdkTaskStatus(message) || sdkTaskUpdatedStatus(message),
      task_type: String(message.task_type || ''),
      task_description: String(message.description || message.patch?.description || ''),
      task_summary: String(message.summary || message.patch?.error || ''),
      control_request_id: String(message.request_id || ''),
      sdk_detail: sdkEventDetailText(sdkEventDetail(message)),
      api_retry_attempt: message.attempt === undefined ? '' : String(message.attempt),
      api_retry_max_retries: message.max_retries === undefined ? '' : String(message.max_retries),
      api_retry_error_status: message.error_status === undefined ? '' : String(message.error_status),
      api_retry_error: message.error === undefined ? '' : redactDiagnosticText(message.error),
      sdk: true,
    };
  }
}

module.exports = {
  ClaudeSdkBridge,
  __testing: {
    contentBlocksForSdk,
    sdkPermissionSettings,
    nodeSupportsSdk,
    isSdkApiRetrySummary,
    sdkTimeoutDecision,
    shouldSuppressResumeFailureStreamEnd,
    sdkAbortStreamEndPayload,
    sdkTaskStatus,
    sdkTaskToolState,
    sdkTaskUpdatedStatus,
    sdkToolProgressSummary,
    sdkContentBlockDetail,
    sdkEventDetail,
    sdkEventDetailText,
    shouldLogSdkEvent,
  },
};
