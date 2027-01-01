const DEFAULT_MAX_CUSTOM_DATA_BYTES = 11 * 1024;
const configuredMaxCustomDataBytes = Number(process.env.CHATCC_IM_MAX_CUSTOM_DATA_BYTES || DEFAULT_MAX_CUSTOM_DATA_BYTES);
const MAX_CUSTOM_DATA_BYTES = Number.isFinite(configuredMaxCustomDataBytes) && configuredMaxCustomDataBytes > 0
  ? configuredMaxCustomDataBytes
  : DEFAULT_MAX_CUSTOM_DATA_BYTES;
const DEFAULT_TEXT_LIMIT_BYTES = 3000;
const TOOL_LARGE_FIELD_LIMIT_BYTES = 1200;
const TOOL_OUTPUT_LIMIT_BYTES = 3000;
const TOOL_PREVIEW_LIMIT_BYTES = 1200;
const TOOL_DIFF_LINE_LIMIT_BYTES = 240;
const TOOL_DIFF_MAX_LINES = 40;

const LARGE_TEXT_KEYS = new Set([
  'content',
  'old_string',
  'new_string',
  'replacement',
  'text',
  'prompt',
  'output',
  'stdout',
  'stderr',
]);

function utf8Bytes(value) {
  return Buffer.byteLength(String(value || ''), 'utf8');
}

function jsonBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function truncateUtf8(value, maxBytes) {
  const text = String(value || '');
  if (utf8Bytes(text) <= maxBytes) return { text, truncated: false, originalBytes: utf8Bytes(text) };
  let result = '';
  let bytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (bytes + charBytes > maxBytes) break;
    result += char;
    bytes += charBytes;
  }
  return { text: `${result}\n...[truncated ${utf8Bytes(text) - bytes} bytes]`, truncated: true, originalBytes: utf8Bytes(text) };
}

function sanitizeString(value, maxBytes = DEFAULT_TEXT_LIMIT_BYTES) {
  return truncateUtf8(value, maxBytes).text;
}

function sanitizeArray(value, options = {}) {
  const maxItems = options.maxItems || 20;
  const result = value.slice(0, maxItems).map(item => sanitizeValue(item, options));
  if (value.length > maxItems) result.push(`[truncated ${value.length - maxItems} items]`);
  return result;
}

function sanitizeObject(value, options = {}) {
  const result = {};
  for (const [key, raw] of Object.entries(value || {})) {
    if (typeof raw === 'string') {
      const limit = LARGE_TEXT_KEYS.has(key) ? (options.largeFieldLimitBytes || TOOL_LARGE_FIELD_LIMIT_BYTES) : (options.textLimitBytes || DEFAULT_TEXT_LIMIT_BYTES);
      const truncated = truncateUtf8(raw, limit);
      result[key] = truncated.text;
      if (truncated.truncated) {
        result[`${key}_truncated`] = true;
        result[`${key}_bytes`] = truncated.originalBytes;
      }
    } else {
      result[key] = sanitizeValue(raw, options);
    }
  }
  return result;
}

function sanitizeValue(value, options = {}) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeString(value, options.textLimitBytes || DEFAULT_TEXT_LIMIT_BYTES);
  if (Array.isArray(value)) return sanitizeArray(value, options);
  if (typeof value === 'object') return sanitizeObject(value, options);
  return value;
}

function sanitizeDiff(diff) {
  if (!Array.isArray(diff)) return diff;
  const visible = diff.slice(0, TOOL_DIFF_MAX_LINES).map(line => {
    if (!line || typeof line !== 'object') return line;
    const next = { ...line };
    if (typeof next.content === 'string') {
      const truncated = truncateUtf8(next.content, TOOL_DIFF_LINE_LIMIT_BYTES);
      next.content = truncated.text;
      if (truncated.truncated) next.content_truncated = true;
    }
    return next;
  });
  if (diff.length > TOOL_DIFF_MAX_LINES) {
    visible.push({ type: 'context', content: `...[truncated ${diff.length - TOOL_DIFF_MAX_LINES} diff lines]` });
  }
  return visible;
}

function sanitizeAgentToolPayload(payload) {
  const next = { ...payload };
  if (next.input && typeof next.input === 'object') {
    next.input = sanitizeObject(next.input, {
      largeFieldLimitBytes: TOOL_LARGE_FIELD_LIMIT_BYTES,
      textLimitBytes: 1800,
      maxItems: 12,
    });
  }
  if (typeof next.output === 'string') next.output = sanitizeString(next.output, TOOL_OUTPUT_LIMIT_BYTES);
  if (typeof next.preview === 'string') next.preview = sanitizeString(next.preview, TOOL_PREVIEW_LIMIT_BYTES);
  if (typeof next.diff_preview === 'string') next.diff_preview = sanitizeString(next.diff_preview, TOOL_PREVIEW_LIMIT_BYTES);
  if (Array.isArray(next.diff)) next.diff = sanitizeDiff(next.diff);
  if (Array.isArray(next.resolved_paths)) next.resolved_paths = next.resolved_paths.slice(0, 20).map(p => sanitizeString(p, 700));
  return next;
}

function compactRuntimeCapabilities(capabilities) {
  if (!capabilities || typeof capabilities !== 'object') return capabilities;
  const compact = {};
  for (const [key, value] of Object.entries(capabilities)) {
    if (value === true) compact[key] = true;
  }
  return compact;
}

function compactRuntimeForList(runtime = {}) {
  return {
    id: runtime.id,
    label: runtime.label,
    version: runtime.version,
    capabilities: compactRuntimeCapabilities(runtime.capabilities),
    preflight_ok: runtime.preflight_ok,
  };
}

function compactRuntimeForDiagnostics(runtime = {}) {
  return {
    id: runtime.id,
    label: runtime.label,
    command: runtime.command,
    command_source: runtime.command_source,
    command_resolved_path: runtime.command_resolved_path,
    version: runtime.version,
    adapter: runtime.adapter,
    adapter_status: runtime.adapter_status,
    adapter_reason: runtime.adapter_reason,
    base_runtime: runtime.base_runtime,
    runtime_kind: runtime.runtime_kind,
    cli_mode: runtime.cli_mode,
    model: runtime.model,
    model_source: runtime.model_source,
    model_provider: runtime.model_provider,
    sandbox: runtime.sandbox,
    sandbox_source: runtime.sandbox_source,
    requested_sandbox: runtime.requested_sandbox,
    safety_policy: runtime.safety_policy,
    permission_model: runtime.permission_model,
    approval_mode: runtime.approval_mode,
    command_policy: runtime.command_policy,
    file_change_policy: runtime.file_change_policy,
    unsafe_sandbox_allowed: runtime.unsafe_sandbox_allowed,
    legacy_alias: runtime.legacy_alias,
    warning: runtime.warning,
    profile: runtime.profile,
    config_path: runtime.config_path,
    config_exists: runtime.config_exists,
    config_model: runtime.config_model,
    config_model_provider: runtime.config_model_provider,
    config_sandbox: runtime.config_sandbox,
    env_source: runtime.env_source,
    env_file: runtime.env_file,
    provider_env_keys_present: Array.isArray(runtime.provider_env_keys_present)
      ? runtime.provider_env_keys_present.slice(0, 12)
      : runtime.provider_env_keys_present,
    sensitive_env_keys_present: Array.isArray(runtime.sensitive_env_keys_present)
      ? runtime.sensitive_env_keys_present.slice(0, 8)
      : runtime.sensitive_env_keys_present,
    setting_warnings: Array.isArray(runtime.setting_warnings)
      ? runtime.setting_warnings.slice(0, 8)
      : runtime.setting_warnings,
    preflight_ok: runtime.preflight_ok,
    preflight_error: runtime.preflight_error,
    capabilities: compactRuntimeCapabilities(runtime.capabilities),
  };
}

function compactRuntimeForMinimalDiagnostics(runtime = {}) {
  return {
    id: runtime.id,
    label: runtime.label,
    command: runtime.command,
    command_resolved_path: runtime.command_resolved_path,
    version: runtime.version,
    adapter: runtime.adapter,
    adapter_status: runtime.adapter_status,
    runtime_kind: runtime.runtime_kind,
    cli_mode: runtime.cli_mode,
    model: runtime.model,
    sandbox: runtime.sandbox,
    preflight_ok: runtime.preflight_ok,
    preflight_error: runtime.preflight_error,
    capabilities: compactRuntimeCapabilities(runtime.capabilities),
  };
}

function compactSkillInventory(skillInventory) {
  if (!skillInventory || typeof skillInventory !== 'object') return skillInventory;
  return {
    version: skillInventory.version,
    roots: Array.isArray(skillInventory.roots) ? skillInventory.roots.slice(0, 6) : skillInventory.roots,
    skills: Array.isArray(skillInventory.skills)
      ? skillInventory.skills.slice(0, 30).map(skill => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        source: skill.source,
        install_path: skill.install_path,
        disable_model_invocation: skill.disable_model_invocation,
      }))
      : skillInventory.skills,
    disabled: skillInventory.disabled,
    reason: skillInventory.reason,
  };
}

const SERVER_META_CORE_FIELDS = Object.freeze([
  'model_usage',
  'cc_type', 'v', 'min_v', 'sender', 'seq',
  'trace_id', 'traceId', 'request_id', 'agent_id', 'client_id',
  'hostname', 'os', 'platform_mode',
  'agentVersion', 'agent_version',
  'protocolVersion', 'protocol_version', 'minProtocolVersion', 'min_protocol_version',
  'runtime', 'runtime_label',
  'runtime_capabilities', 'capabilities', 'capability_map',
  'terminal_workspace_pty_status', 'terminal_workspace_pty_reason',
  'file_mutation_protocol_version', 'file_mutation_fingerprint_version',
  'file_mutation_status', 'file_mutation_reason', 'file_mutation_limits',
  'file_create_status', 'file_create_reason',
  'file_rename_status', 'file_rename_reason',
  'file_markdown_inline_max_bytes', 'file_markdown_chunked_max_bytes',
]);

function compactServerMetaPayload(envelope, maxBytes = MAX_CUSTOM_DATA_BYTES) {
  const base = {
    ...envelope,
    runtimes: Array.isArray(envelope.runtimes)
      ? envelope.runtimes.map(compactRuntimeForList)
      : envelope.runtimes,
    runtime_inventory: envelope.runtime_inventory && typeof envelope.runtime_inventory === 'object'
      ? {
        version: envelope.runtime_inventory.version,
        runtimes: Array.isArray(envelope.runtime_inventory.runtimes)
          ? envelope.runtime_inventory.runtimes.map(compactRuntimeForDiagnostics)
          : envelope.runtime_inventory.runtimes,
      }
      : envelope.runtime_inventory,
    skill_inventory: compactSkillInventory(envelope.skill_inventory),
  };
  delete base.binary_candidates;

  if (jsonBytes(base) <= maxBytes) return base;

  const smaller = {
    ...base,
    payload_truncated: true,
    payload_truncation_reason: 'server_meta_compacted',
    runtime_inventory: base.runtime_inventory && typeof base.runtime_inventory === 'object'
      ? {
        version: base.runtime_inventory.version,
        runtimes: Array.isArray(envelope.runtime_inventory?.runtimes)
          ? envelope.runtime_inventory.runtimes.map(compactRuntimeForMinimalDiagnostics)
          : base.runtime_inventory.runtimes,
      }
      : base.runtime_inventory,
    suggestedWorkspaces: Array.isArray(base.suggestedWorkspaces) ? base.suggestedWorkspaces.slice(0, 8) : base.suggestedWorkspaces,
    skill_inventory: base.skill_inventory && typeof base.skill_inventory === 'object'
      ? {
        ...base.skill_inventory,
        skills: Array.isArray(base.skill_inventory.skills) ? base.skill_inventory.skills.slice(0, 12) : base.skill_inventory.skills,
      }
      : base.skill_inventory,
  };
  if (jsonBytes(smaller) <= maxBytes) return smaller;

  const minimal = {
    ...smaller,
    runtime_inventory: smaller.runtime_inventory && typeof smaller.runtime_inventory === 'object'
      ? {
        version: smaller.runtime_inventory.version,
        runtimes: Array.isArray(smaller.runtime_inventory.runtimes)
          ? smaller.runtime_inventory.runtimes.map(runtime => ({
            id: runtime.id,
            label: runtime.label,
            version: runtime.version,
            preflight_ok: runtime.preflight_ok,
            preflight_error: runtime.preflight_error,
          }))
          : smaller.runtime_inventory.runtimes,
      }
      : smaller.runtime_inventory,
    skill_inventory: smaller.skill_inventory && typeof smaller.skill_inventory === 'object'
      ? {
        version: smaller.skill_inventory.version,
        disabled: smaller.skill_inventory.disabled,
        reason: smaller.skill_inventory.reason,
      }
      : smaller.skill_inventory,
  };
  if (jsonBytes(minimal) <= maxBytes) return minimal;

  const core = Object.fromEntries(
    SERVER_META_CORE_FIELDS
      .filter(key => Object.prototype.hasOwnProperty.call(base, key))
      .map(key => [key, base[key]])
  );
  core.payload_truncated = true;
  core.payload_truncation_reason = 'server_meta_core_only';
  return core;
}

function capabilityProbeRuntimeSummary(runtimeProbe) {
  if (!runtimeProbe || typeof runtimeProbe !== 'object' || Array.isArray(runtimeProbe)) {
    return runtimeProbe;
  }
  return {
    version: runtimeProbe.version,
    env_source: runtimeProbe.env_source,
    env_file: runtimeProbe.env_file,
    refresh_state: runtimeProbe.refresh_state,
    checked_at: runtimeProbe.checked_at,
    stale: runtimeProbe.stale,
    count: runtimeProbe.count,
  };
}

const CAPABILITY_PROBE_CORE_FIELDS = Object.freeze([
  'model_usage',
  'cc_type', 'v', 'min_v', 'sender', 'seq',
  'trace_id', 'traceId', 'request_id', 'agent_id', 'client_id',
  'status', 'code', 'message', 'error',
  'agentVersion', 'agent_version',
  'protocolVersion', 'protocol_version', 'minProtocolVersion', 'min_protocol_version',
  'runtime', 'runtime_label',
  'capabilities', 'capability_map', 'capability_list',
  'terminal_workspace_pty_status', 'terminal_workspace_pty_reason',
  'file_mutation_protocol_version', 'file_mutation_fingerprint_version',
  'file_mutation_status', 'file_mutation_reason', 'file_mutation_limits',
  'file_create_status', 'file_create_reason',
  'file_rename_status', 'file_rename_reason',
  'file_markdown_inline_max_bytes', 'file_markdown_chunked_max_bytes',
]);

function compactCapabilityProbePayload(envelope, maxBytes = MAX_CUSTOM_DATA_BYTES) {
  const removedRuntimeDetails = Array.isArray(envelope.runtime_probe?.runtimes);
  const base = {
    ...envelope,
    capability_probe_complete: envelope.capability_probe_complete !== false,
    runtime_probe: capabilityProbeRuntimeSummary(envelope.runtime_probe),
    ...(removedRuntimeDetails ? {
      payload_truncated: true,
      payload_truncation_reason: 'capability_probe_runtime_details_removed',
    } : {}),
  };
  if (jsonBytes(base) <= maxBytes) return base;

  const core = Object.fromEntries(
    CAPABILITY_PROBE_CORE_FIELDS
      .filter(key => Object.prototype.hasOwnProperty.call(base, key))
      .map(key => [key, base[key]])
  );
  core.capability_probe_complete = base.capability_probe_complete !== false;
  core.runtime_probe = capabilityProbeRuntimeSummary(base.runtime_probe);
  core.payload_truncated = true;
  core.payload_truncation_reason = 'capability_probe_core_only';
  if (jsonBytes(core) <= maxBytes) return core;

  const wasAlreadyIncomplete = base.capability_probe_complete === false;
  const failure = {
    cc_type: envelope.cc_type,
    v: envelope.v,
    min_v: envelope.min_v,
    sender: envelope.sender,
    seq: envelope.seq,
    trace_id: envelope.trace_id,
    request_id: envelope.request_id,
    agentVersion: envelope.agentVersion,
    protocolVersion: envelope.protocolVersion,
    capability_probe_complete: false,
    status: 'error',
    code: wasAlreadyIncomplete && base.code ? base.code : 'CAPABILITY_PROBE_INCOMPLETE',
    message: wasAlreadyIncomplete && (base.message || base.error)
      ? (base.message || base.error)
      : 'Capability probe core fields exceed the IM payload budget',
    payload_truncated: true,
    payload_truncation_reason: 'capability_probe_core_exceeds_budget',
  };
  if (jsonBytes(failure) <= maxBytes) return failure;

  const minimumFailure = {
    cc_type: envelope.cc_type,
    v: envelope.v,
    min_v: envelope.min_v,
    request_id: envelope.request_id,
    trace_id: envelope.trace_id || envelope.traceId,
    agentVersion: envelope.agentVersion || envelope.agent_version,
    protocolVersion: envelope.protocolVersion || envelope.protocol_version,
    capability_probe_complete: false,
    status: 'error',
    code: wasAlreadyIncomplete && base.code ? base.code : 'CAPABILITY_PROBE_INCOMPLETE',
  };
  const minimumBytes = jsonBytes(minimumFailure);
  if (minimumBytes <= maxBytes) return minimumFailure;

  const error = new Error('Capability probe failure response exceeds IM custom payload budget');
  error.code = 'IM_CAPABILITY_PROBE_FAILURE_TOO_LARGE';
  error.request_id = envelope.request_id || '';
  error.trace_id = envelope.trace_id || envelope.traceId || '';
  error.agent_version = envelope.agentVersion || envelope.agent_version || '';
  error.protocol_version = envelope.protocolVersion || envelope.protocol_version || envelope.v || '';
  error.minimum_bytes = minimumBytes;
  error.max_bytes = maxBytes;
  throw error;
}

function truncateStringField(payload, key, maxBytes) {
  if (typeof payload[key] !== 'string') return payload;
  const next = { ...payload };
  const truncated = truncateUtf8(next[key], maxBytes);
  next[key] = truncated.text;
  if (truncated.truncated) {
    next[`${key}_truncated`] = true;
    next[`${key}_bytes`] = truncated.originalBytes;
  }
  return next;
}

function sanitizeKnownPayload(envelope, maxBytes = MAX_CUSTOM_DATA_BYTES) {
  const ccType = String(envelope.cc_type || '');
  if (ccType === 'server_meta') return compactServerMetaPayload(envelope, maxBytes);
  if (ccType === 'capability_probe_response') {
    return compactCapabilityProbePayload(envelope, maxBytes);
  }
  if (ccType === 'agent_tool') return sanitizeAgentToolPayload(envelope);
  if (ccType === 'agent_text') return truncateStringField(envelope, 'content', 7000);
  if (ccType === 'stream_chunk') return truncateStringField(envelope, 'delta', 7000);
  if (ccType === 'terminal_output') return truncateStringField(envelope, 'content', 7000);
  if (ccType === 'file_read_response') return sanitizeObject(envelope, {
    largeFieldLimitBytes: 7000,
    textLimitBytes: 1200,
    maxItems: 200,
  });
  if (ccType === 'stream_end') {
    const next = { ...envelope };
    if (typeof next.final_text === 'string') next.final_text = sanitizeString(next.final_text, 7000);
    if (typeof next.error === 'string') next.error = sanitizeString(next.error, 1800);
    if (typeof next.last_sdk_event_detail === 'string') next.last_sdk_event_detail = sanitizeString(next.last_sdk_event_detail, 800);
    return next;
  }
  if (ccType === 'agent_status' || ccType === 'error' || ccType.endsWith('_error')) {
    const next = { ...envelope };
    if (typeof next.message === 'string') next.message = sanitizeString(next.message, 1600);
    if (typeof next.error === 'string') next.error = sanitizeString(next.error, 1600);
    return next;
  }
  return envelope;
}

function emergencyShrink(envelope, maxBytes = MAX_CUSTOM_DATA_BYTES) {
  if (jsonBytes(envelope) <= maxBytes) return envelope;
  const keep = {
    cc_type: envelope.cc_type,
    v: envelope.v,
    min_v: envelope.min_v,
    sender: envelope.sender,
    seq: envelope.seq,
    trace_id: envelope.trace_id,
    msg_id: envelope.msg_id,
    session_id: envelope.session_id,
    request_id: envelope.request_id,
    active_request_id: envelope.active_request_id,
    runtime_session_id: envelope.runtime_session_id,
    tool_use_id: envelope.tool_use_id,
    tool: envelope.tool,
    tool_kind: envelope.tool_kind,
    title: typeof envelope.title === 'string' ? sanitizeString(envelope.title, 200) : envelope.title,
    summary: typeof envelope.summary === 'string' ? sanitizeString(envelope.summary, 400) : envelope.summary,
    state: envelope.state,
    exit_code: envelope.exit_code,
    code: envelope.code,
    final_state: envelope.final_state,
    payload_truncated: true,
    payload_truncation_reason: 'im_custom_payload_budget',
  };
  if (envelope.cc_type === 'server_meta' && envelope.capabilities?.codexhost_threads_v1) {
    keep.capabilities = { codexhost_threads_v1: true };
  }
  if (envelope.input && typeof envelope.input === 'object') {
    keep.input = sanitizeObject(envelope.input, { largeFieldLimitBytes: 300, textLimitBytes: 500, maxItems: 5 });
  }
  if (typeof envelope.error === 'string') keep.error = sanitizeString(envelope.error, 700);
  if (typeof envelope.message === 'string') keep.message = sanitizeString(envelope.message, 700);
  if (typeof envelope.summary === 'string') keep.summary = sanitizeString(envelope.summary, 500);
  if (typeof envelope.preview === 'string') keep.preview = sanitizeString(envelope.preview, 500);
  if (typeof envelope.output === 'string') keep.output = sanitizeString(envelope.output, 700);
  if (Array.isArray(envelope.resolved_paths)) keep.resolved_paths = envelope.resolved_paths.slice(0, 5).map(p => sanitizeString(p, 300));
  return keep;
}

function coreTextField(ccType) {
  if (ccType === 'stream_chunk') return 'delta';
  if (ccType === 'agent_text') return 'content';
  if (ccType === 'stream_end') return 'final_text';
  return null;
}

function fitCoreTextPayload(envelope, key, maxBytes) {
  const original = envelope[key];
  if (typeof original !== 'string' || jsonBytes(envelope) <= maxBytes) return envelope;
  let base = {
    ...envelope,
    [key]: '',
    [`${key}_truncated`]: true,
    [`${key}_bytes`]: Buffer.byteLength(original, 'utf8'),
    payload_truncated: true,
    payload_truncation_reason: 'im_custom_payload_budget',
  };
  if (jsonBytes(base) > maxBytes) {
    base = emergencyShrink(base, maxBytes);
    base[key] = '';
    base[`${key}_truncated`] = true;
    base[`${key}_bytes`] = Buffer.byteLength(original, 'utf8');
  }
  let low = 0;
  let high = Buffer.byteLength(original, 'utf8');
  let best = '';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidateText = truncateUtf8(original, mid).text;
    const candidate = { ...base, [key]: candidateText };
    if (jsonBytes(candidate) <= maxBytes) {
      best = candidateText;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const fitted = { ...base, [key]: best };
  if (original.length > 0 && best.length === 0) {
    const error = new Error(`IM payload budget cannot preserve ${key}`);
    error.code = 'IM_CORE_TEXT_PAYLOAD_TOO_LARGE';
    throw error;
  }
  if (jsonBytes(fitted) > maxBytes) {
    const error = new Error(`Payload remains over budget after shrinking ${key}`);
    error.code = 'IM_PAYLOAD_BUDGET_EXCEEDED';
    throw error;
  }
  return fitted;
}

function sanitizeOutgoingCustomMessage(envelope, maxBytes = MAX_CUSTOM_DATA_BYTES) {
  if (envelope.cc_type === 'thread_response' || envelope.cc_type === 'thread_event') {
    if (jsonBytes(envelope) > Math.min(maxBytes, 11 * 1024)) {
      throw Object.assign(new Error('Thread frame exceeds IM budget'), { code: 'IM_PAYLOAD_BUDGET_EXCEEDED' });
    }
    return envelope;
  }
  // The router can send a correlated error if the complete list cannot fit.
  if (envelope.cc_type === 'usage_subscriptions_response' && jsonBytes(envelope) > maxBytes) {
    const error = new Error('Subscription response exceeds the transport budget');
    error.code = 'USAGE_SUBSCRIPTIONS_TOO_LARGE';
    throw error;
  }
  // A usage page and its cursor are one transaction. Never shrink/drop records
  // while returning a success-shaped page that could advance the client cursor.
  if (envelope.cc_type === 'usage_sync_response' && jsonBytes(envelope) > maxBytes) {
    const error = new Error('Usage sync page exceeds the transport budget');
    error.code = 'USAGE_PAGE_TOO_LARGE';
    throw error;
  }
  const known = sanitizeKnownPayload(envelope, maxBytes);
  const coreKey = coreTextField(String(known.cc_type || ''));
  if (coreKey && typeof known[coreKey] === 'string') {
    return fitCoreTextPayload(known, coreKey, maxBytes);
  }
  const withFlag = jsonBytes(known) <= maxBytes
    ? known
    : { ...known, payload_truncated: true, payload_truncation_reason: 'im_custom_payload_budget' };
  const shrunk = emergencyShrink(withFlag, maxBytes);
  if (jsonBytes(shrunk) > maxBytes) {
    const error = new Error(`IM custom payload cannot fit budget: cc_type=${envelope.cc_type || ''}`);
    error.code = 'IM_PAYLOAD_BUDGET_EXCEEDED';
    throw error;
  }
  return shrunk;
}

module.exports = {
  MAX_CUSTOM_DATA_BYTES,
  sanitizeOutgoingCustomMessage,
  jsonBytes,
  truncateUtf8,
};
