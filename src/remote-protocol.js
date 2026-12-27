const crypto = require('crypto');
const { CURRENT_PROTOCOL_VERSION, MIN_PROTOCOL_VERSION } = require('./constants');

const REMOTE_PROTOCOL_VERSION = 1;
const REMOTE_MIN_PROTOCOL_VERSION = 1;
const REMOTE_PRODUCT = 'cclink.studio';
const REMOTE_PROTOCOL = 'cclink.studio.remote';

const REMOTE_CAPABILITIES = Object.freeze({
  SERVER_META: 'server_meta',
  CAPABILITY_PROBE: 'capability_probe',
  FILE_TREE: 'file_tree',
  FILE_READ: 'file_read',
  FILE_WRITE: 'file_write',
  FILE_CREATE: 'file_create',
  FILE_RENAME: 'file_rename',
  FILE_DELETE: 'file_delete',
  FILE_SEARCH: 'file_search',
  TERMINAL_COMMAND: 'terminal_command',
  TERMINAL_PTY: 'terminal_pty',
  RUNTIME_PROBE: 'runtime_probe',
  RUNTIME_SESSION_STREAM: 'runtime_session_stream',
  USAGE_SUBSCRIPTIONS: 'usage_subscriptions',
  VERBOSE_PROTOCOL_LOG: 'verbose_protocol_log',
  PROTOCOL_COMPAT_CHECK: 'protocol_compat_check',
});

const REMOTE_EVENT_TYPES = Object.freeze([
  'text',
  'thinking',
  'tool_use',
  'tool_result',
  'command_started',
  'command_completed',
  'file_change_started',
  'file_change_completed',
  'approval_request',
  'error',
]);

const REMOTE_ERROR_CODES = Object.freeze({
  AUTH_REQUIRED: 'REMOTE_AUTH_REQUIRED',
  TOKEN_INVALID: 'REMOTE_TOKEN_INVALID',
  TOKEN_EXPIRED: 'REMOTE_TOKEN_EXPIRED',
  SCOPE_DENIED: 'REMOTE_SCOPE_DENIED',
  CAPABILITY_DENIED: 'REMOTE_CAPABILITY_DENIED',
  PATH_INVALID: 'REMOTE_PATH_INVALID',
  PATH_DENIED: 'REMOTE_PATH_DENIED',
  NOT_FOUND: 'REMOTE_NOT_FOUND',
  CONFLICT: 'REMOTE_CONFLICT',
  TOO_LARGE: 'REMOTE_TOO_LARGE',
  BAD_REQUEST: 'REMOTE_BAD_REQUEST',
  RUNTIME_UNAVAILABLE: 'REMOTE_RUNTIME_UNAVAILABLE',
  RUNTIME_SESSION_ID_MISSING: 'REMOTE_RUNTIME_SESSION_ID_MISSING',
  TERMINAL_DENIED: 'REMOTE_TERMINAL_DENIED',
  TERMINAL_PTY_UNAVAILABLE: 'REMOTE_TERMINAL_PTY_UNAVAILABLE',
  PROTOCOL_INCOMPATIBLE: 'REMOTE_PROTOCOL_INCOMPATIBLE',
  INTERNAL: 'REMOTE_INTERNAL',
});

class RemoteProtocolError extends Error {
  constructor(code, message, details = {}, status = 400) {
    super(message);
    this.name = 'RemoteProtocolError';
    this.code = code || REMOTE_ERROR_CODES.INTERNAL;
    this.details = details || {};
    this.status = status;
  }
}

function traceId(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : crypto.randomUUID();
}

function baseEnvelope(traceID) {
  return {
    product: REMOTE_PRODUCT,
    protocol: REMOTE_PROTOCOL,
    protocol_version: REMOTE_PROTOCOL_VERSION,
    min_protocol_version: REMOTE_MIN_PROTOCOL_VERSION,
    chatcc_im_protocol_version: CURRENT_PROTOCOL_VERSION,
    chatcc_min_im_protocol_version: MIN_PROTOCOL_VERSION,
    trace_id: traceId(traceID),
  };
}

function okEnvelope(traceID, payload = {}) {
  return {
    ...baseEnvelope(traceID),
    ok: true,
    ...payload,
  };
}

function errorEnvelope(traceID, error, extra = {}) {
  const err = error instanceof RemoteProtocolError
    ? error
    : new RemoteProtocolError(REMOTE_ERROR_CODES.INTERNAL, error?.message || 'Remote runtime error', {}, 500);
  return {
    ...baseEnvelope(traceID),
    ok: false,
    error: {
      code: err.code,
      message: err.message,
      ...(err.details && Object.keys(err.details).length ? { details: err.details } : {}),
    },
    ...extra,
  };
}

function protocolCompatibilityCheck(peer = {}) {
  const version = Number(peer.protocol_version || peer.v || 0);
  const minVersion = Number(peer.min_protocol_version || peer.min_v || 0);
  if (!version) {
    return {
      compatible: false,
      reason: 'missing_protocol_version',
      required: {
        protocol_version: REMOTE_PROTOCOL_VERSION,
        min_protocol_version: REMOTE_MIN_PROTOCOL_VERSION,
      },
    };
  }
  if (version < REMOTE_MIN_PROTOCOL_VERSION) {
    return {
      compatible: false,
      reason: 'peer_too_old',
      received: { protocol_version: version, min_protocol_version: minVersion },
      required: {
        protocol_version: REMOTE_MIN_PROTOCOL_VERSION,
        min_protocol_version: REMOTE_MIN_PROTOCOL_VERSION,
      },
    };
  }
  if (minVersion > REMOTE_PROTOCOL_VERSION) {
    return {
      compatible: false,
      reason: 'agent_too_old',
      received: { protocol_version: version, min_protocol_version: minVersion },
      required: {
        protocol_version: minVersion,
        min_protocol_version: minVersion,
      },
    };
  }
  return {
    compatible: true,
    received: { protocol_version: version, min_protocol_version: minVersion || 0 },
    selected_protocol_version: Math.min(version, REMOTE_PROTOCOL_VERSION),
  };
}

function mapImEventToRemoteEvent(ccType, payload = {}) {
  const base = {
    request_id: payload.request_id || '',
    session_id: payload.session_id || '',
    runtime: payload.runtime || payload.runtime_id || '',
    runtime_session_id: payload.runtime_session_id || payload.claude_session_id || '',
    raw_type: ccType,
    raw_payload: payload,
  };
  switch (ccType) {
    case 'stream_start':
      return { ...base, type: 'thinking', state: 'started' };
    case 'agent_status':
      return { ...base, type: 'thinking', state: payload.status || payload.code || 'status', message: payload.message || '' };
    case 'stream_chunk':
      return { ...base, type: 'text', delta: payload.delta || payload.content || '', chunk: true };
    case 'agent_text':
      return { ...base, type: 'text', text: payload.content || payload.text || '' };
    case 'agent_tool': {
      const toolName = payload.tool_name || payload.tool || '';
      if (payload.requires_approval === true || payload.state === 'pending') {
        return {
          ...base,
          type: 'approval_request',
          tool_use_id: payload.tool_use_id || '',
          tool_name: toolName,
          input: payload.input || {},
          reason: payload.approval_reason || '',
          expires_at: payload.expires_at || null,
        };
      }
      if (payload.codex_item_type === 'command_execution' || toolName === 'command_execution') {
        return {
          ...base,
          type: payload.state === 'executing' ? 'command_started' : 'command_completed',
          tool_use_id: payload.tool_use_id || '',
          command: payload.input?.command || '',
          output: payload.output || '',
          exit_code: payload.exit_code ?? null,
          state: payload.state || '',
        };
      }
      if (payload.codex_item_type === 'file_change' || toolName === 'file_change') {
        return {
          ...base,
          type: payload.state === 'executing' ? 'file_change_started' : 'file_change_completed',
          tool_use_id: payload.tool_use_id || '',
          changes: payload.input?.changes || [],
          state: payload.state || '',
        };
      }
      if (payload.state === 'completed' || payload.state === 'failed' || payload.state === 'denied') {
        return {
          ...base,
          type: 'tool_result',
          tool_use_id: payload.tool_use_id || '',
          tool_name: toolName,
          output: payload.output || '',
          state: payload.state || '',
          error: payload.state === 'failed' || payload.state === 'denied',
        };
      }
      return {
        ...base,
        type: 'tool_use',
        tool_use_id: payload.tool_use_id || '',
        tool_name: toolName,
        input: payload.input || {},
        state: payload.state || '',
      };
    }
    case 'user_question':
      return {
        ...base,
        type: 'approval_request',
        subtype: 'question',
        tool_use_id: payload.tool_use_id || '',
        questions: payload.questions || [],
      };
    case 'stream_end':
      if (payload.exit_code && Number(payload.exit_code) !== 0) {
        return {
          ...base,
          type: 'error',
          code: payload.code || 'RUNTIME_ERROR',
          message: payload.error || payload.final_text || 'Runtime failed',
          final: true,
        };
      }
      return {
        ...base,
        type: 'thinking',
        state: 'completed',
        final: true,
        final_text: payload.final_text || '',
        exit_code: payload.exit_code ?? 0,
      };
    case 'error':
      return {
        ...base,
        type: 'error',
        code: payload.code || payload.type || 'AGENT_ERROR',
        message: payload.message || payload.error || 'Agent error',
      };
    default:
      return {
        ...base,
        type: 'thinking',
        state: 'diagnostic',
        event: payload,
      };
  }
}

module.exports = {
  REMOTE_PRODUCT,
  REMOTE_PROTOCOL,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_MIN_PROTOCOL_VERSION,
  REMOTE_CAPABILITIES,
  REMOTE_EVENT_TYPES,
  REMOTE_ERROR_CODES,
  RemoteProtocolError,
  traceId,
  baseEnvelope,
  okEnvelope,
  errorEnvelope,
  protocolCompatibilityCheck,
  mapImEventToRemoteEvent,
};
