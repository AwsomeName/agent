const logUploader = require('./log-uploader');
const { diagnosticFields, diagnosticSuffix } = require('./claude-diagnostics');
const { envMs, killProcessGroup } = require('./claude-process');

function firstOutputTimeoutMs(route = {}) {
  const fallback = route.provider_route === 'glm_litellm_local_proxy'
    ? 3 * 60 * 1000
    : 45 * 1000;
  return envMs('CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS', fallback);
}

function isUserVisibleClaudeEvent(event) {
  const type = event?.type;
  if (!type || type === 'system') return false;
  if (type === 'result' || type === 'error' || type === 'control_request' || type === 'sdk_control_request') return true;
  const content = Array.isArray(event.message?.content) ? event.message.content : [];
  return content.some((block) => {
    if (!block || typeof block !== 'object') return false;
    if (block.type === 'text') return String(block.text || '').trim().length > 0;
    if (block.type === 'tool_use' || block.type === 'tool_result') return true;
    return false;
  });
}

function isClaudeApiRetryEvent(event) {
  return event?.type === 'system' && String(event.subtype || '').toLowerCase() === 'api_retry';
}

function durationToMs(value, unit = '') {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const normalized = String(unit || '').toLowerCase();
  if (['h', 'hr', 'hour', 'hours', '小时'].includes(normalized)) return n * 60 * 60 * 1000;
  if (['m', 'min', 'mins', 'minute', 'minutes', '分钟'].includes(normalized)) return n * 60 * 1000;
  return n * 1000;
}

function inferBashMaxRuntimeMs(text = '') {
  const summary = String(text || '');
  const candidates = [];
  for (const match of summary.matchAll(/\btimeout\s+(?:--[^\s]+\s+)*(\d+(?:\.\d+)?)([smhd]?|sec|secs|second|seconds|min|mins|minute|minutes|hour|hours)?\b/gi)) {
    candidates.push(durationToMs(match[1], match[2]));
  }
  for (const match of summary.matchAll(/\b(?:ELAPSED|SECONDS|DURATION|TIMEOUT|NOW\s*-\s*START)[^\n;|&]{0,80}-(?:ge|gt)\s+(\d{2,6})\b/gi)) {
    candidates.push(durationToMs(match[1], 's'));
  }
  for (const match of summary.matchAll(/\b(\d+(?:\.\d+)?)\s*-\s*(?:min|minute|minutes)\b/gi)) {
    candidates.push(durationToMs(match[1], 'min'));
  }
  for (const match of summary.matchAll(/\b(?:max|maximum|最多|最长)\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|秒|m|min|mins|minute|minutes|分钟|h|hour|hours|小时)\b/gi)) {
    candidates.push(durationToMs(match[1], match[2]));
  }
  return Math.max(0, ...candidates.filter(ms => Number.isFinite(ms) && ms > 0));
}

function toolIdleTimeoutMsForEntry(entry = {}, baseMs = 60 * 1000) {
  const toolName = String(entry?.lastTool?.name || '');
  if (toolName !== 'Bash') return baseMs;
  const bashBaseMs = envMs('CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS', Math.max(baseMs, 10 * 60 * 1000));
  const maxMs = envMs('CHATCC_CLAUDE_MAX_TOOL_IDLE_TIMEOUT_MS', 2 * 60 * 60 * 1000);
  const inferredMs = inferBashMaxRuntimeMs([
    entry?.lastTool?.inputSummary || '',
    entry?.lastTask?.description || '',
    entry?.lastTask?.summary || '',
  ].filter(Boolean).join(' '));
  const bufferMs = Math.min(Math.max(baseMs, 60 * 1000), 3 * 60 * 1000);
  const timeoutMs = inferredMs > 0
    ? Math.max(bashBaseMs, inferredMs + bufferMs)
    : bashBaseMs;
  return Math.min(timeoutMs, maxMs);
}

function isPendingToolState(state) {
  return !!state && !['completed', 'failed', 'denied_by_user'].includes(state);
}

// Only visible progress resets idle time. Quiet phases warn once and keep running.
// Startup API retries and an explicitly configured total limit have separate failure paths.
function startClaudeTurnMonitor({ activeEntry, getActiveEntry, sendStatus }) {
  const {
    requestID: requestId, traceID: traceId, sessionID, msgID, routeDiagnostics: routeDiag, sendStreamEnd, proc,
  } = activeEntry;
  const CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = firstOutputTimeoutMs(routeDiag);
  const CLAUDE_API_RETRY_STARTUP_TIMEOUT_MS = envMs('CHATCC_CLAUDE_API_RETRY_STARTUP_TIMEOUT_MS', 3 * 60 * 1000);
  const CLAUDE_IDLE_TIMEOUT_MS = envMs('CHATCC_CLAUDE_IDLE_TIMEOUT_MS', 75 * 1000);
  const CLAUDE_TOOL_IDLE_TIMEOUT_MS = envMs('CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS', 60 * 1000);
  const CLAUDE_TOTAL_TIMEOUT_MS = envMs('CHATCC_CLAUDE_TOTAL_TIMEOUT_MS', 0);
  const startedAt = Date.now();
  let lastVisibleOutput = startedAt;
  let visibleOutputReceived = false;
  let apiRetryDuringStartup = false;
  const timeoutWarningsSent = new Set();

  function observe(event) {
    if (isUserVisibleClaudeEvent(event)) {
      lastVisibleOutput = Date.now();
      visibleOutputReceived = true;
    }
    if (!visibleOutputReceived && isClaudeApiRetryEvent(event)) {
      apiRetryDuringStartup = true;
    }
  }

  const sendLongRunningWarning = async (code, timeoutMs, message, diagnostics) => {
    if (!activeEntry.acceptRuntimeEvents || activeEntry.protocolTerminalSeen) return;
    if (timeoutWarningsSent.has(code)) return;
    timeoutWarningsSent.add(code);
    logUploader.collect('WARN', `[ChatTrace] cli_${code.toLowerCase()}_warning`, {
      tag: 'ChatTrace',
      request_id: requestId,
      trace_id: traceId,
      session_id: sessionID,
      msg_id: msgID,
      timeout_ms: timeoutMs,
      ...diagnostics,
      critical: true,
      flushSoon: true,
    });
    await sendStatus({
      msg_id: msgID,
      session_id: sessionID,
      request_id: requestId,
      status: 'long_running',
      code,
      message,
      timeout_ms: timeoutMs,
      ...diagnostics,
    }).catch(() => {});
  };

  function stop() {
    clearInterval(timeoutCheck);
  }

  const timeoutInterval = Math.min(
    30000,
    Math.max(10, Math.floor(Math.min(CLAUDE_FIRST_OUTPUT_TIMEOUT_MS, CLAUDE_IDLE_TIMEOUT_MS, CLAUDE_TOOL_IDLE_TIMEOUT_MS) / 2))
  );
  const timeoutCheck = setInterval(async () => {
    if (activeEntry.protocolTerminalSeen || activeEntry.terminalSettlement) {
      stop();
      return;
    }
    const now = Date.now();
    const totalMs = now - startedAt;
    const idleMs = now - lastVisibleOutput;
    if (CLAUDE_TOTAL_TIMEOUT_MS > 0 && totalMs > CLAUDE_TOTAL_TIMEOUT_MS) {
      stop();
      const current = getActiveEntry();
      const diagnostics = diagnosticFields(current);
      const error = `Claude 本次回复超过 ${Math.round(CLAUDE_TOTAL_TIMEOUT_MS / 1000)} 秒仍未结束，已中止以避免会话无限卡住。${diagnosticSuffix(current)}`;
      console.error(`[Bridge] Claude total timeout (${CLAUDE_TOTAL_TIMEOUT_MS / 1000}s), killing ${msgID}`, diagnosticSuffix(current));
      logUploader.collect('ERROR', '[ChatTrace] claude_total_timeout', {
        tag: 'ChatTrace',
        request_id: requestId,
        trace_id: traceId,
        session_id: sessionID,
        msg_id: msgID,
        timeout_ms: CLAUDE_TOTAL_TIMEOUT_MS,
        ...diagnostics,
        critical: true,
        flushSoon: true,
      });
      try { await sendStreamEnd({ exit_code: 1, code: 'CLAUDE_TOTAL_TIMEOUT', error, ...diagnostics }); } catch {}
      try { killProcessGroup(proc, 'SIGKILL'); } catch {}
    } else if (!visibleOutputReceived && !apiRetryDuringStartup && idleMs > CLAUDE_FIRST_OUTPUT_TIMEOUT_MS) {
      const current = getActiveEntry();
      const diagnostics = diagnosticFields(current);
      const warning = `Claude 启动后 ${Math.round(CLAUDE_FIRST_OUTPUT_TIMEOUT_MS / 1000)} 秒内没有用户可见回复，Agent 将继续等待；如需停止请点击停止按钮。${diagnosticSuffix(current)}`;
      await sendLongRunningWarning('CLAUDE_FIRST_OUTPUT_TIMEOUT', CLAUDE_FIRST_OUTPUT_TIMEOUT_MS, warning, diagnostics);
    } else if (!visibleOutputReceived && apiRetryDuringStartup && totalMs > CLAUDE_API_RETRY_STARTUP_TIMEOUT_MS) {
      stop();
      const current = getActiveEntry();
      const diagnostics = diagnosticFields(current);
      const status = diagnostics.last_api_retry_error_status ? ` ${diagnostics.last_api_retry_error_status}` : '';
      const retryError = diagnostics.last_api_retry_error ? `：${diagnostics.last_api_retry_error}` : '';
      const error = `Claude Code 已连接上游模型/API，但持续收到可重试错误${status}${retryError}，${Math.round(CLAUDE_API_RETRY_STARTUP_TIMEOUT_MS / 1000)} 秒内没有用户可见回复，已中止。请检查模型网关、账号额度、限流或模型可用性。${diagnosticSuffix(current)}`;
      console.error(`[Bridge] Claude startup API retry timeout (${CLAUDE_API_RETRY_STARTUP_TIMEOUT_MS / 1000}s), killing ${msgID}`, diagnosticSuffix(current));
      logUploader.collect('ERROR', '[ChatTrace] claude_startup_api_retry_timeout', {
        tag: 'ChatTrace',
        request_id: requestId,
        trace_id: traceId,
        session_id: sessionID,
        msg_id: msgID,
        timeout_ms: CLAUDE_API_RETRY_STARTUP_TIMEOUT_MS,
        ...diagnostics,
        critical: true,
        flushSoon: true,
      });
      try { await sendStreamEnd({ exit_code: 1, code: 'CLAUDE_STARTUP_API_RETRY_TIMEOUT', error, ...diagnostics }); } catch {}
      try { killProcessGroup(proc, 'SIGKILL'); } catch {}
    } else if (visibleOutputReceived) {
      const current = getActiveEntry();
      const diagnostics = diagnosticFields(current);
      const pendingTool = isPendingToolState(current?.lastTool?.state);
      const timeoutMs = pendingTool ? toolIdleTimeoutMsForEntry(current, CLAUDE_TOOL_IDLE_TIMEOUT_MS) : CLAUDE_IDLE_TIMEOUT_MS;
      if (idleMs <= timeoutMs) return;
      const code = pendingTool ? 'CLAUDE_TOOL_IDLE_TIMEOUT' : 'CLAUDE_IDLE_TIMEOUT';
      const warning = pendingTool
        ? `Claude 工具执行超过 ${Math.round(timeoutMs / 1000)} 秒没有返回结果，Agent 将继续等待；如需停止请点击停止按钮。${diagnosticSuffix(current)}`
        : `Claude 已开始回复但超过 ${Math.round(CLAUDE_IDLE_TIMEOUT_MS / 1000)} 秒没有新的有效内容，Agent 将继续等待；如需停止请点击停止按钮。${diagnosticSuffix(current)}`;
      await sendLongRunningWarning(code, timeoutMs, warning, diagnostics);
    }
  }, timeoutInterval);
  timeoutCheck.unref?.();

  return { observe, stop };
}

module.exports = {
  firstOutputTimeoutMs,
  inferBashMaxRuntimeMs,
  toolIdleTimeoutMsForEntry,
  startClaudeTurnMonitor,
};
