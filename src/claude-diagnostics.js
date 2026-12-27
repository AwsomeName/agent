const os = require('os');
const path = require('path');
const { CLAUDE_CODE_PROTOCOL_PROFILES, MISSING_FINAL_AFTER_TOOL_TEXT } = require('./claude-adapter');
const { getVersion } = require('./version');

function isSecretEnvKey(key) {
  return /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE)/i.test(key);
}

function summarizeEnvValue(key, value) {
  if (value == null || value === '') return '';
  if (isSecretEnvKey(key)) return '<set>';

  if (/PROXY/i.test(key)) {
    try {
      const url = new URL(value);
      url.username = '';
      url.password = '';
      return url.toString();
    } catch {
      return '<set>';
    }
  }

  if (/PATH$/i.test(key)) {
    return String(value).split(path.delimiter).slice(0, 8).join(path.delimiter);
  }

  const text = String(value);
  return text.length > 240 ? text.slice(0, 240) + '...[truncated]' : text;
}

function collectClaudeEnvDiagnostics(env = process.env) {
  const interestingKeys = Object.keys(env)
    .filter(key => /(ANTHROPIC|CLAUDE|BIGMODEL|OPENAI|BASE_URL|API_BASE|PROXY|PATH|HOME|SHELL)/i.test(key))
    .sort();
  const diag = {};
  for (const key of interestingKeys) {
    diag[key] = summarizeEnvValue(key, env[key]);
  }
  return diag;
}

function claudeRouteDiagnostics({
  env = process.env,
  adapter = '',
  args = [],
  settingSources,
  providerEnvPolicy = '',
  settingsProviderConfigured = false,
  ignoredProviderEnvKeys = [],
  settingsProviderKeys = [],
  settingsProviderBaseUrl = '',
  settingsProviderModel = '',
} = {}) {
  const rawBaseUrl = String(env.ANTHROPIC_BASE_URL || '');
  const baseUrl = rawBaseUrl
    ? summarizeEnvValue('ANTHROPIC_BASE_URL', rawBaseUrl)
    : settingsProviderBaseUrl
      ? summarizeEnvValue('ANTHROPIC_BASE_URL', settingsProviderBaseUrl)
      : '';
  let resolvedSettingSources = Array.isArray(settingSources)
    ? settingSources.join(',')
    : String(settingSources || '');
  if (!resolvedSettingSources && Array.isArray(args)) {
    const idx = args.indexOf('--setting-sources');
    if (idx >= 0) resolvedSettingSources = String(args[idx + 1] || '');
  }
  const glmProxyEnabled = env.CHATCC_GLM_PROXY_ENABLED === '1'
    && /^https?:\/\/127\.0\.0\.1:\d+/.test(rawBaseUrl);
  const providerRoute = glmProxyEnabled
    ? 'glm_litellm_local_proxy'
    : settingsProviderConfigured
      ? 'claude_settings'
    : rawBaseUrl
      ? 'custom_anthropic_base_url'
      : 'default_anthropic';
  return {
    adapter,
    provider_route: providerRoute,
    glm_proxy_enabled: glmProxyEnabled ? '1' : '0',
    anthropic_base_url: baseUrl,
    setting_sources: resolvedSettingSources,
    provider_env_policy: providerEnvPolicy,
    settings_provider_configured: settingsProviderConfigured ? '1' : '0',
    ignored_provider_env_keys: ignoredProviderEnvKeys.join(','),
    settings_provider_keys: settingsProviderKeys.join(','),
    settings_provider_base_url: settingsProviderBaseUrl ? summarizeEnvValue('ANTHROPIC_BASE_URL', settingsProviderBaseUrl) : '',
    settings_provider_model: String(settingsProviderModel || ''),
    anthropic_model: String(
      env.ANTHROPIC_MODEL
      || env.ANTHROPIC_DEFAULT_SONNET_MODEL
      || env.ANTHROPIC_DEFAULT_OPUS_MODEL
      || env.ANTHROPIC_DEFAULT_HAIKU_MODEL
      || settingsProviderModel
      || ''
    ),
  };
}

function formatClaudeRouteDiagnostics(route = {}) {
  return [
    `adapter=${route.adapter || ''}`,
    `provider_route=${route.provider_route || ''}`,
    `glm_proxy_enabled=${route.glm_proxy_enabled || '0'}`,
    `anthropic_base_url=${route.anthropic_base_url || ''}`,
    `setting_sources=${route.setting_sources || ''}`,
    `provider_env_policy=${route.provider_env_policy || ''}`,
    `ignored_provider_env_keys=${route.ignored_provider_env_keys || ''}`,
    `settings_provider_base_url=${route.settings_provider_base_url || ''}`,
    `anthropic_model=${route.anthropic_model || ''}`,
  ].join(' ');
}

function redactDiagnosticText(value) {
  return String(value || '')
    .replace(/(token|secret|password|passwd|apikey|api_key|authorization)["']?\s*[:=]\s*"?[^\s"',}]+/gi, '$1=***')
    .replace(/\b(sk|pk|ak)-[A-Za-z0-9_-]{12,}\b/g, '$1-***')
    .replace(/https?:\/\/[^\s"'<>]*[?&](?:token|signature|sign|sig|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=[^\s"'<>]+/gi, '[redacted_signed_url]');
}

function summarizeToolInput(toolName, input = {}) {
  const tool = String(toolName || '');
  const obj = input && typeof input === 'object' ? input : {};
  let summary = '';
  if (tool === 'Bash') {
    summary = obj.command || '';
  } else if (['Read', 'Write', 'Edit', 'MultiEdit'].includes(tool)) {
    summary = obj.file_path || obj.path || '';
  } else if (tool === 'Glob') {
    summary = [obj.path, obj.pattern].filter(Boolean).join(' ');
  } else if (tool === 'Grep') {
    summary = [obj.path, obj.pattern].filter(Boolean).join(' ');
  } else if (tool === 'WebSearch') {
    summary = obj.query || '';
  } else if (tool === 'WebFetch') {
    summary = obj.url || obj.prompt || '';
  } else {
    try { summary = JSON.stringify(obj); } catch { summary = String(obj || ''); }
  }
  const redacted = redactDiagnosticText(summary).replace(/\s+/g, ' ').trim();
  return redacted.length > 500 ? `${redacted.slice(0, 500)}...[truncated]` : redacted;
}

function summarizeClaudeEvent(event) {
  if (!event || typeof event !== 'object') return { type: '', subtype: '' };
  const message = event.message || {};
  const content = Array.isArray(message.content) ? message.content : [];
  const toolUse = content.find(block => block?.type === 'tool_use');
  const toolResult = content.find(block => block?.type === 'tool_result');
  const request = event.request || {};
  return {
    type: String(event.type || ''),
    subtype: String(event.subtype || request.subtype || ''),
    role: String(message.role || ''),
    tool_name: String(toolUse?.name || request.tool_name || ''),
    tool_use_id: String(toolUse?.id || toolResult?.tool_use_id || request.tool_use_id || ''),
    control_request_id: String(event.request_id || request.request_id || ''),
    api_retry_attempt: event.attempt === undefined ? '' : String(event.attempt),
    api_retry_max_retries: event.max_retries === undefined ? '' : String(event.max_retries),
    api_retry_error_status: event.error_status === undefined ? '' : String(event.error_status),
    api_retry_error: event.error === undefined ? '' : redactDiagnosticText(event.error),
  };
}

function diagnosticFields(entry = {}) {
  const last = entry.lastClaudeEvent || {};
  const lastApiRetry = entry.lastApiRetrySummary || {};
  const tool = entry.lastTool || {};
  const control = entry.lastControlRequest || {};
  const result = entry.lastToolResult || {};
  const task = entry.lastTask || {};
  const rateLimit = entry.lastRateLimit || {};
  const authStatus = entry.lastAuthStatus || {};
  const toolUseSummary = entry.lastToolUseSummary || {};
  const sdkEventDetail = entry.lastSdkEventDetail || {};
  const route = entry.routeDiagnostics || {};
  return {
    provider_route: route.provider_route || '',
    glm_proxy_enabled: route.glm_proxy_enabled || '',
    anthropic_base_url: route.anthropic_base_url || '',
    setting_sources: route.setting_sources || '',
    last_event_type: last.type || '',
    last_event_subtype: last.subtype || '',
    last_event_role: last.role || '',
    last_event_age_ms: entry.lastEventAt ? Date.now() - entry.lastEventAt : '',
    last_api_retry_attempt: last.api_retry_attempt || lastApiRetry.api_retry_attempt || '',
    last_api_retry_max_retries: last.api_retry_max_retries || lastApiRetry.api_retry_max_retries || '',
    last_api_retry_error_status: last.api_retry_error_status || lastApiRetry.api_retry_error_status || '',
    last_api_retry_error: last.api_retry_error || lastApiRetry.api_retry_error || '',
    last_tool_name: tool.name || last.tool_name || '',
    last_tool_use_id: tool.id || last.tool_use_id || '',
    last_tool_state: tool.state || '',
    last_tool_age_ms: tool.at ? Date.now() - tool.at : '',
    last_tool_result_id: result.id || '',
    last_tool_result_error: result.isError === undefined ? '' : String(result.isError),
    last_task_id: task.id || '',
    last_task_tool_use_id: task.toolUseID || '',
    last_task_status: task.status || '',
    last_task_type: task.taskType || '',
    last_task_description: task.description || '',
    last_task_summary: task.summary || '',
    last_task_output_file: task.outputFile || '',
    last_task_age_ms: task.at ? Date.now() - task.at : '',
    last_rate_limit_status: rateLimit.status || '',
    last_rate_limit_type: rateLimit.type || '',
    last_rate_limit_error_code: rateLimit.errorCode || '',
    last_auth_status: authStatus.isAuthenticating === undefined ? '' : String(authStatus.isAuthenticating),
    last_auth_output: authStatus.output || '',
    last_tool_use_summary: toolUseSummary.summary || '',
    last_sdk_event_type: sdkEventDetail.type || '',
    last_sdk_event_subtype: sdkEventDetail.subtype || '',
    last_sdk_event_status: sdkEventDetail.status || '',
    last_sdk_event_level: sdkEventDetail.level || '',
    last_sdk_event_detail: [
      sdkEventDetail.content && `content=${sdkEventDetail.content}`,
      sdkEventDetail.summary && `summary=${sdkEventDetail.summary}`,
      sdkEventDetail.error && `error=${sdkEventDetail.error}`,
      sdkEventDetail.notification && `notification=${sdkEventDetail.notification}`,
      sdkEventDetail.output && `output=${sdkEventDetail.output}`,
    ].filter(Boolean).join('，'),
    last_sdk_event_age_ms: sdkEventDetail.at ? Date.now() - sdkEventDetail.at : '',
    last_control_request_id: control.requestId || last.control_request_id || '',
    last_control_tool: control.toolName || '',
    last_control_behavior: control.behavior || '',
    last_control_age_ms: control.at ? Date.now() - control.at : '',
  };
}

function runtimeMetadataForStreamEnd(entry = {}) {
  const metadata = entry.runtimeMetadata || {};
  return {
    claude_code_version: metadata.claude_code_version || '',
    adapter_profile: metadata.adapter_profile || CLAUDE_CODE_PROTOCOL_PROFILES.UNKNOWN,
    claude_model: metadata.model || '',
    agent_version: metadata.agent_version || getVersion(),
    node_version: metadata.node_version || process.version,
    platform: metadata.platform || os.platform(),
  };
}

function finalStateForStreamEnd(payload = {}, entry = {}) {
  if (payload.final_state) return payload.final_state;
  if (payload.exit_code !== 0) return 'final_error';
  if (String(payload.final_text || '') === MISSING_FINAL_AFTER_TOOL_TEXT) return 'missing_final_diagnostic';
  if (String(payload.final_text || '').trim()) return 'final_text';
  if (entry?.replyState?.sawAssistantText) return 'final_text';
  return 'missing_final_diagnostic';
}

function enrichStreamEndPayload(payload = {}, entry = {}) {
  return {
    final_state: finalStateForStreamEnd(payload, entry),
    ...runtimeMetadataForStreamEnd(entry),
    ...payload,
  };
}

function diagnosticSuffix(entry = {}) {
  const fields = diagnosticFields(entry);
  const parts = [
    fields.last_event_type && `last_event=${fields.last_event_type}${fields.last_event_subtype ? `/${fields.last_event_subtype}` : ''}`,
    fields.last_api_retry_error_status && `api_retry_status=${fields.last_api_retry_error_status}`,
    fields.last_api_retry_error && `api_retry_error=${fields.last_api_retry_error.slice(0, 160)}`,
    fields.provider_route && `provider_route=${fields.provider_route}`,
    fields.last_tool_name && `last_tool=${fields.last_tool_name}`,
    fields.last_tool_state && `tool_state=${fields.last_tool_state}`,
    fields.last_tool_use_id && `tool_id=${fields.last_tool_use_id}`,
    fields.last_task_id && `task_id=${fields.last_task_id}`,
    fields.last_task_status && `task_status=${fields.last_task_status}`,
    fields.last_task_description && `task=${fields.last_task_description.slice(0, 160)}`,
    fields.last_rate_limit_status && `rate_limit=${fields.last_rate_limit_status}`,
    fields.last_rate_limit_error_code && `rate_limit_error=${fields.last_rate_limit_error_code}`,
    fields.last_auth_output && `auth=${fields.last_auth_output.slice(0, 160)}`,
    fields.last_tool_use_summary && `tool_summary=${fields.last_tool_use_summary.slice(0, 160)}`,
    fields.last_sdk_event_type && `sdk_event=${fields.last_sdk_event_type}${fields.last_sdk_event_subtype ? `/${fields.last_sdk_event_subtype}` : ''}`,
    fields.last_sdk_event_status && `sdk_status=${fields.last_sdk_event_status}`,
    fields.last_sdk_event_detail && `sdk_detail=${fields.last_sdk_event_detail.slice(0, 160)}`,
    fields.last_control_request_id && `control_id=${fields.last_control_request_id}`,
    fields.last_control_behavior && `control=${fields.last_control_behavior}`,
  ].filter(Boolean);
  return parts.length ? `（${parts.join('，')}）` : '';
}

module.exports = {
  collectClaudeEnvDiagnostics,
  claudeRouteDiagnostics,
  formatClaudeRouteDiagnostics,
  redactDiagnosticText,
  summarizeToolInput,
  summarizeClaudeEvent,
  diagnosticFields,
  diagnosticSuffix,
  enrichStreamEndPayload,
};
