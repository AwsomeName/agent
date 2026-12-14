const { CURRENT_PROTOCOL_VERSION, MIN_PROTOCOL_VERSION } = require('./constants');

function protocolCompatibilityError(data = {}, options = {}) {
  const current = Number(options.current ?? CURRENT_PROTOCOL_VERSION);
  const min = Number(options.min ?? MIN_PROTOCOL_VERSION);
  const version = data.v;
  const minVersion = data.min_v;

  // Legacy clients that do not send v/min_v are still accepted by v1.
  if (version === undefined) return null;

  if (Number(version) < min) {
    return {
      request_id: data.request_id || '',
      session_id: data.session_id || '',
      reason: 'sender_too_old',
      agent_version: current,
      min_version: min,
      received_version: Number(version),
      received: {
        protocol_version: Number(version),
        min_protocol_version: Number(minVersion || 0),
      },
      required: {
        protocol_version: min,
        min_protocol_version: min,
      },
      message: `Protocol version ${version} is no longer supported`,
    };
  }

  if (minVersion !== undefined && Number(minVersion) > current) {
    return {
      request_id: data.request_id || '',
      session_id: data.session_id || '',
      reason: 'receiver_too_old',
      agent_version: current,
      required_version: Number(minVersion),
      received: {
        protocol_version: Number(version || 0),
        min_protocol_version: Number(minVersion),
      },
      required: {
        protocol_version: Number(minVersion),
        min_protocol_version: Number(minVersion),
      },
      message: `Agent too old (client requires v${minVersion}), please upgrade`,
    };
  }

  return null;
}

function requiredCapabilityForMessage(data = {}) {
  switch (data.cc_type) {
    case 'terminal_command':
      return data.advanced_mode === true ? 'terminal_pty' : 'terminal_basic';
    case 'terminal_input':
    case 'terminal_cancel':
      return 'terminal_basic';
    case 'terminal_pty_open':
    case 'terminal_pty_input':
    case 'terminal_pty_resize':
    case 'terminal_pty_interrupt':
    case 'terminal_pty_close':
    case 'terminal_pty_keepalive':
    case 'terminal_pty_attach':
      return 'terminal_workspace_pty';
    case 'file_tree_request':
    case 'file_search_request':
      return 'file_tree';
    case 'file_mkdir_request':
      return 'file_mkdir';
    case 'file_read_request':
      return 'file_read';
    case 'file_download_request':
      return 'file_download';
    case 'file_markdown_open_v3_request':
      return 'file_markdown_open_v3';
    case 'file_markdown_save_v3_request':
      return 'file_markdown_save_v3';
    case 'file_markdown_open_v4_request':
      return 'file_markdown_open_v4';
    case 'file_write_request':
      return 'file_write';
    case 'file_create_request':
      return 'file_create';
    case 'file_rename_request':
      return 'file_rename';
    case 'file_delete_request':
      return 'file_delete';
    case 'file_mutation_begin_request':
    case 'file_mutation_chunk_request':
    case 'file_mutation_status_request':
    case 'file_mutation_commit_request':
    case 'file_mutation_abort_request':
      return 'file_mutation_chunked';
    case 'user_text':
    case 'user_text_chunk':
      if (Array.isArray(data.images) && data.images.length > 0) return 'image_input';
      return null;
    case 'session_create':
      if (data.runtime && data.runtime !== 'claude_code') return 'runtime_select';
      return null;
    case 'skill_probe_request':
      return 'skill_probe';
    case 'workspace_list_request':
      return 'workspace_list';
    default:
      return typeof data.requires_capability === 'string' && data.requires_capability
        ? data.requires_capability
        : null;
  }
}

function featureSupportError(data = {}, capabilities = {}) {
  const feature = requiredCapabilityForMessage(data);
  if (!feature || capabilities[feature] === true) return null;

  return {
    ccType: 'error',
    payload: {
      request_id: data.request_id || '',
      session_id: data.session_id || '',
      type: 'feature_not_supported',
      code: 'FEATURE_NOT_SUPPORTED',
      feature,
      original_type: data.cc_type || '',
      message: `Agent does not support required capability: ${feature}`,
    },
  };
}

function senderSummary(data = {}) {
  const sender = data.sender && typeof data.sender === 'object' ? data.sender : {};
  const caps = Array.isArray(sender.capabilities) ? sender.capabilities : [];
  return {
    kind: sender.kind || '',
    version: sender.version || '',
    platform: sender.platform || '',
    protocol_version: sender.protocol_version ?? data.v ?? '',
    min_protocol_version: sender.min_protocol_version ?? data.min_v ?? '',
    capability_count: caps.length,
    capabilities: caps,
  };
}

module.exports = {
  protocolCompatibilityError,
  requiredCapabilityForMessage,
  featureSupportError,
  senderSummary,
};
