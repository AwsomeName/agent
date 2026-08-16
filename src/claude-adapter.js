const CHATCC_EVENT_TYPES = Object.freeze({
  CLAUDE_SESSION: 'claude_session',
  ASSISTANT_TEXT: 'assistant_text',
  TOOL_STARTED: 'tool_started',
  USER_QUESTION: 'user_question',
  TOOL_COMPLETED: 'tool_completed',
  TOOL_FAILED: 'tool_failed',
  FINAL_ANSWER: 'final_answer',
  FINAL_ERROR: 'final_error',
  PERMISSION_REQUEST: 'permission_request',
  QUESTION_PERMISSION_REQUEST: 'question_permission_request',
  UNSUPPORTED_CONTROL_REQUEST: 'unsupported_control_request',
  UNKNOWN: 'unknown',
});

const CLAUDE_CODE_PROTOCOL_PROFILES = Object.freeze({
  V2_1: 'claude-code-2.1.x',
  UNKNOWN: 'claude-code-unknown',
});

const MISSING_FINAL_AFTER_TOOL_TEXT = '工具执行已结束，但 Claude Code 没有返回工具后的最终总结正文。本次回复按异常结束处理，请重试或查看 Agent 日志中的 Claude 原始事件。';
const INVISIBLE_TEXT_PATTERN = /[\s\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2028-\u202f\u205f-\u206f\u2800\u3000\ufeff]+/g;

function textHasVisibleContent(text = '') {
  return String(text || '').replace(INVISIBLE_TEXT_PATTERN, '').length > 0;
}

function parseClaudeCodeVersion(version) {
  const raw = String(version || '').trim();
  const match = raw.match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!match) {
    return { raw, major: null, minor: null, patch: null };
  }
  return {
    raw,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function adapterProfileForClaudeCodeVersion(version) {
  const parsed = parseClaudeCodeVersion(version);
  if (parsed.major === 2 && parsed.minor === 1) return CLAUDE_CODE_PROTOCOL_PROFILES.V2_1;
  return CLAUDE_CODE_PROTOCOL_PROFILES.UNKNOWN;
}

function extractRuntimeMetadata(event = {}, extra = {}) {
  const claudeCodeVersion = String(
    event.claude_code_version
    || event.version
    || extra.claudeCodeVersion
    || ''
  );
  return {
    claude_code_version: claudeCodeVersion,
    adapter_profile: adapterProfileForClaudeCodeVersion(claudeCodeVersion),
    model: String(event.model || extra.model || ''),
    claude_session_id: String(event.session_id || extra.claudeSessionID || ''),
  };
}

function normalizeClaudeError(error) {
  const raw = String(error || 'Unknown error');
  const isInsufficientBalance =
    /\b(?:402|403)\b/.test(raw) && /(insufficient|balance|billing|credit|quota|额度|余额|账单)/i.test(raw)
    || /insufficient[\s\S]{0,80}balan[cc]e/i.test(raw)
    || /余额不足|账单|额度不足/.test(raw);
  const isOverloaded =
    /\b(429|529)\b/.test(raw) && /(overload|rate|busy|capacity|traffic|访问量|稍后再试|过大)/i.test(raw)
    || /模型当前访问量过大|请您稍后再试|overloaded|rate limit/i.test(raw);

  if (isInsufficientBalance) {
    return 'Claude API 余额不足或账单额度不可用。请在运行 Agent 的服务器上检查 Claude Code 登录账号/API Key 的 Billing/余额，充值或切换可用账号后再重试。';
  }

  if (isOverloaded) {
    return `Claude API 当前访问量过大或被限流，请稍后重试。原始错误：${raw}`;
  }

  return raw;
}

function isClaudeResultError(text) {
  return /^API Error:/i.test(String(text || '').trim());
}

function createReplyState({ requestID = '', msgID = '', sessionID = '' } = {}) {
  return {
    requestID,
    msgID,
    sessionID,
    sawAssistantText: false,
    sawTool: false,
    textSinceLastTool: false,
    finalResultText: '',
    runtimeMetadata: {
      claude_code_version: '',
      adapter_profile: CLAUDE_CODE_PROTOCOL_PROFILES.UNKNOWN,
      model: '',
      claude_session_id: '',
    },
    tools: new Map(),
  };
}

function mergeRuntimeMetadata(state, metadata = {}) {
  if (!state) return;
  state.runtimeMetadata = {
    ...(state.runtimeMetadata || {}),
    ...Object.fromEntries(
      Object.entries(metadata).filter(([, value]) => value !== undefined && value !== null && value !== '')
    ),
  };
  if (!state.runtimeMetadata.adapter_profile) {
    state.runtimeMetadata.adapter_profile = adapterProfileForClaudeCodeVersion(state.runtimeMetadata.claude_code_version);
  }
}

function noteAssistantText(state, text = '') {
  if (!state || !textHasVisibleContent(text)) return;
  state.sawAssistantText = true;
  state.textSinceLastTool = true;
}

function noteToolUse(state, toolUseID, toolName, input) {
  if (!state || !toolUseID) return;
  state.sawTool = true;
  state.textSinceLastTool = false;
  const previous = state.tools.get(toolUseID) || {};
  state.tools.set(toolUseID, {
    ...previous,
    toolUseID,
    toolName: toolName || previous.toolName || '',
    input: input || previous.input || {},
    state: previous.state || 'executing',
  });
}

function noteToolResult(state, toolUseID, isError = false) {
  if (!state || !toolUseID) return;
  state.sawTool = true;
  const previous = state.tools.get(toolUseID) || {};
  state.tools.set(toolUseID, {
    ...previous,
    toolUseID,
    state: isError ? 'failed' : 'completed',
  });
}

function noteFinalResult(state, text = '') {
  if (!state) return;
  if (textHasVisibleContent(text)) {
    state.finalResultText = text;
  }
}

function missingPostToolFinal(state) {
  if (!state) return false;
  return !!state.sawTool
    && state.textSinceLastTool === false
    && !textHasVisibleContent(state.finalResultText || '');
}

function finalTextForClose(code, activeEntry) {
  if (code !== 0) return '';
  if (textHasVisibleContent(activeEntry?.finalResultText || '')) return activeEntry.finalResultText;
  if (missingPostToolFinal(activeEntry?.replyState)) return MISSING_FINAL_AFTER_TOOL_TEXT;
  return '';
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(b => b?.type === 'text')
      .map(b => b.text || '')
      .join('\n');
  }
  return '';
}

function normalizeControlRequest(event) {
  const req = event?.request || {};
  const controlRequestID = event?.request_id || req.request_id || '';
  const toolInput = req.tool_input || req.input || {};
  const normalizedRequest = {
    ...req,
    request_id: controlRequestID,
    tool_name: req.tool_name || '',
    tool_input: toolInput,
  };
  return { req, controlRequestID, toolInput, normalizedRequest };
}

function controlRequestToEvents(event, context) {
  const { req, controlRequestID, toolInput, normalizedRequest } = normalizeControlRequest(event);
  const msgID = context.msgID;
  const sessionID = context.sessionID;
  const requestID = context.requestID;

  if (req?.subtype === 'permission') {
    return [{
      type: CHATCC_EVENT_TYPES.PERMISSION_REQUEST,
      msgID,
      sessionID,
      requestID,
      controlRequestID,
      request: normalizedRequest,
    }];
  }

  if (req?.subtype === 'can_use_tool') {
    if (req.tool_name === 'AskUserQuestion') {
      return [{
        type: CHATCC_EVENT_TYPES.QUESTION_PERMISSION_REQUEST,
        msgID,
        sessionID,
        requestID,
        controlRequestID,
        toolUseID: req.tool_use_id,
        questions: toolInput.questions || req.questions || [],
      }];
    }

    return [{
      type: CHATCC_EVENT_TYPES.PERMISSION_REQUEST,
      msgID,
      sessionID,
      requestID,
      controlRequestID,
      request: normalizedRequest,
    }];
  }

  if (controlRequestID) {
    return [{
      type: CHATCC_EVENT_TYPES.UNSUPPORTED_CONTROL_REQUEST,
      msgID,
      sessionID,
      requestID,
      controlRequestID,
      controlSubtype: req?.subtype || '',
      request: normalizedRequest,
    }];
  }

  return [];
}

function fallbackTextFromUnknownEvent(event) {
  if (!event || typeof event !== 'object') return '';
  if (typeof event.text === 'string') return event.text;
  if (typeof event.delta === 'string') return event.delta;
  if (typeof event.content === 'string') return event.content;

  const content = event.message?.content;
  if (Array.isArray(content)) {
    return content
      .filter(block => block?.type === 'text' && block.text)
      .map(block => block.text)
      .join('\n');
  }

  return '';
}

function normalizeClaudeEvent(event, context = {}) {
  const state = context.replyState || null;
  const outputs = [];
  const msgID = context.msgID || state?.msgID || '';
  const sessionID = context.sessionID || state?.sessionID || '';
  const requestID = context.requestID || state?.requestID || msgID;

  switch (event?.type) {
    case 'system':
      {
        const runtimeMetadata = extractRuntimeMetadata(event);
        if (!event.session_id && !runtimeMetadata.claude_code_version && !runtimeMetadata.model) break;
        mergeRuntimeMetadata(state, runtimeMetadata);
        outputs.push({
          type: CHATCC_EVENT_TYPES.CLAUDE_SESSION,
          claudeSessionID: event.session_id,
          runtimeMetadata: state?.runtimeMetadata || runtimeMetadata,
          msgID,
          sessionID,
          requestID,
        });
      }
      break;

    case 'assistant': {
      const content = event.message?.content;
      if (!Array.isArray(content)) break;
      for (const block of content) {
        if (block?.type === 'text' && block.text) {
          noteAssistantText(state, block.text);
          outputs.push({
            type: CHATCC_EVENT_TYPES.ASSISTANT_TEXT,
            text: block.text,
            msgID,
            sessionID,
            requestID,
          });
        } else if (block?.type === 'tool_use' && block.id) {
          noteToolUse(state, block.id, block.name, block.input || {});
          if (block.name === 'AskUserQuestion') {
            outputs.push({
              type: CHATCC_EVENT_TYPES.USER_QUESTION,
              msgID,
              sessionID,
              requestID,
              toolUseID: block.id,
              questions: block.input?.questions || [],
            });
          } else {
            outputs.push({
              type: CHATCC_EVENT_TYPES.TOOL_STARTED,
              msgID,
              sessionID,
              requestID,
              toolUseID: block.id,
              tool: block.name,
              input: block.input || {},
            });
          }
        }
      }
      break;
    }

    case 'user': {
      const content = event.message?.content;
      if (!Array.isArray(content)) break;
      for (const block of content) {
        if (block?.type !== 'tool_result' || !block.tool_use_id) continue;
        const output = toolResultText(block.content);
        noteToolResult(state, block.tool_use_id, !!block.is_error);
        outputs.push({
          type: block.is_error ? CHATCC_EVENT_TYPES.TOOL_FAILED : CHATCC_EVENT_TYPES.TOOL_COMPLETED,
          msgID,
          sessionID,
          requestID,
          toolUseID: block.tool_use_id,
          output,
          isError: !!block.is_error,
        });
      }
      break;
    }

    case 'result': {
      const resultText = typeof event.result === 'string' ? event.result : '';
      if (isClaudeResultError(resultText)) {
        outputs.push({
          type: CHATCC_EVENT_TYPES.FINAL_ERROR,
          msgID,
          sessionID,
          requestID,
          error: normalizeClaudeError(resultText),
          rawError: resultText,
        });
      } else {
        noteFinalResult(state, resultText);
        outputs.push({
          type: CHATCC_EVENT_TYPES.FINAL_ANSWER,
          msgID,
          sessionID,
          requestID,
          text: resultText,
        });
      }
      break;
    }

    case 'error': {
      const rawError = event.error || event.message || 'Unknown error';
      outputs.push({
        type: CHATCC_EVENT_TYPES.FINAL_ERROR,
        msgID,
        sessionID,
        requestID,
        error: normalizeClaudeError(rawError),
        rawError,
      });
      break;
    }

    case 'sdk_control_request':
    case 'control_request': {
      outputs.push(...controlRequestToEvents(event, { msgID, sessionID, requestID }));
      break;
    }

    default: {
      const fallbackText = fallbackTextFromUnknownEvent(event);
      if (fallbackText) {
        noteAssistantText(state, fallbackText);
        outputs.push({
          type: CHATCC_EVENT_TYPES.ASSISTANT_TEXT,
          msgID,
          sessionID,
          requestID,
          text: fallbackText,
          fallback: true,
          originalType: event?.type || '',
        });
      } else {
        outputs.push({
          type: CHATCC_EVENT_TYPES.UNKNOWN,
          msgID,
          sessionID,
          requestID,
          originalType: event?.type || '',
          event,
        });
      }
      break;
    }
  }

  return outputs;
}

module.exports = {
  CHATCC_EVENT_TYPES,
  CLAUDE_CODE_PROTOCOL_PROFILES,
  MISSING_FINAL_AFTER_TOOL_TEXT,
  parseClaudeCodeVersion,
  adapterProfileForClaudeCodeVersion,
  extractRuntimeMetadata,
  mergeRuntimeMetadata,
  normalizeClaudeError,
  textHasVisibleContent,
  isClaudeResultError,
  createReplyState,
  noteAssistantText,
  noteToolUse,
  noteToolResult,
  noteFinalResult,
  missingPostToolFinal,
  finalTextForClose,
  normalizeClaudeEvent,
  toolResultText,
  normalizeControlRequest,
  fallbackTextFromUnknownEvent,
};
