const { buildDaemonEnv } = require('./host-env');
const { discoverRuntimeDescriptors } = require('./runtimes');

function parseRuntimeArgs(args = []) {
  const options = { json: false };
  for (const arg of args) {
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`Unknown runtimes option: ${arg}`);
    }
  }
  return options;
}

function withTemporaryEnv(nextEnv, fn) {
  const oldEnv = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (!(key in nextEnv)) delete process.env[key];
  }
  Object.assign(process.env, nextEnv);
  try {
    return fn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in oldEnv)) delete process.env[key];
    }
    Object.assign(process.env, oldEnv);
  }
}

function publicCapabilities(capabilities = {}) {
  return Object.entries(capabilities)
    .filter(([, enabled]) => enabled === true)
    .map(([name]) => name)
    .sort();
}

function metadataFromDiscovery(descriptor = {}) {
  const preflight = descriptor.preflight || {};
  const isAcp = descriptor.adapterInfo?.adapter === 'acp_v1'
    || descriptor.metadata?.adapter === 'acp_v1';
  return {
    ...(descriptor.metadata || {}),
    capabilities: {
      ...(descriptor.metadata?.capabilities || {}),
      ...(isAcp ? { session_resume: preflight.load_session === true } : {}),
    },
    preflight_ok: preflight.ok === true,
    preflight_error: preflight.ok ? '' : preflight.message || '',
    preflight_code: preflight.code || '',
    preflight_level: preflight.level || '',
    protocol_version: preflight.protocol_version
      || descriptor.metadata?.protocol_version
      || descriptor.adapterInfo?.protocolVersion
      || null,
    ...(isAcp ? { load_session: preflight.load_session === true } : {}),
  };
}

async function inspectRuntimes(options = {}) {
  const buildEnv = options.buildDaemonEnv || buildDaemonEnv;
  const envResult = buildEnv(options.baseEnv || process.env);
  const env = envResult.env || options.baseEnv || process.env;
  let metas;
  if (options.getRuntimeMetas) {
    metas = withTemporaryEnv(env, () => options.getRuntimeMetas({
      includeUnavailable: true,
      includeUnselectable: true,
    }));
  } else if (options.discoverRuntimeDescriptors) {
    const descriptors = await options.discoverRuntimeDescriptors({ env });
    metas = descriptors.map(metadataFromDiscovery);
  } else {
    const descriptors = await discoverRuntimeDescriptors({ env });
    metas = descriptors.map(metadataFromDiscovery);
  }
  return {
    env_source: envResult.source || env.CHATCC_HOST_ENV_APPLIED || '',
    env_file: envResult.envFile || env.CHATCC_HOST_ENV_FILE || '',
    count: metas.length,
    runtimes: metas.map(meta => ({
      id: meta.id,
      label: meta.label || meta.id,
      status: meta.preflight_ok === false ? 'missing' : 'ok',
      command: meta.command || '',
      command_source: meta.command_source || '',
      command_resolved_path: meta.command_resolved_path || '',
      version: meta.version || '',
      adapter: meta.adapter || '',
      adapter_status: meta.adapter_status || '',
      adapter_reason: meta.adapter_reason || '',
      ...(meta.adapter === 'codexhost' && {
        web_ready: meta.web_ready === true, external_ready: meta.external_ready === true,
      }),
      base_runtime: meta.base_runtime || '',
      runtime_kind: meta.runtime_kind || '',
      cli_mode: meta.cli_mode || '',
      model: meta.model || '',
      model_source: meta.model_source || '',
      sandbox: meta.sandbox || '',
      sandbox_source: meta.sandbox_source || '',
      unsafe_sandbox_allowed: !!meta.unsafe_sandbox_allowed,
      safety_policy: meta.safety_policy || '',
      permission_model: meta.permission_model || '',
      selectable: meta.selectable !== false,
      preflight_code: meta.preflight_code || '',
      preflight_level: meta.preflight_level || '',
      protocol_version: meta.protocol_version || null,
      load_session: meta.adapter === 'acp_v1' ? meta.load_session === true : undefined,
      config_path: meta.config_path || '',
      config_exists: meta.config_exists === undefined ? undefined : !!meta.config_exists,
      preflight_ok: meta.preflight_ok !== false,
      preflight_error: meta.preflight_error || '',
      provider_env_keys_present: meta.provider_env_keys_present || [],
      sensitive_env_keys_present: meta.sensitive_env_keys_present || [],
      setting_warnings: meta.setting_warnings || [],
      warning: meta.warning || '',
      legacy_alias: !!meta.legacy_alias,
      binary_candidates: Array.isArray(meta.binary_candidates) ? meta.binary_candidates : [],
      capabilities: publicCapabilities(meta.capabilities),
    })),
  };
}

function formatCandidate(candidate) {
  const selected = candidate.selected ? '*' : '-';
  const version = candidate.version ? ` version=${candidate.version}` : '';
  const error = candidate.error ? ` error=${candidate.error}` : '';
  return `      ${selected} ${candidate.command} [${candidate.source || 'unknown'}] executable=${candidate.executable ? 'yes' : 'no'}${version}${error}`;
}

function formatRuntimesReport(report) {
  const lines = [];
  lines.push('CCLink Agent Runtimes');
  lines.push(`  env_source: ${report.env_source || '-'}`);
  lines.push(`  env_file: ${report.env_file || '-'}`);
  lines.push(`  count: ${report.count}`);
  lines.push('');

  for (const runtime of report.runtimes) {
    lines.push(`- ${runtime.id} (${runtime.label})`);
    lines.push(`    status: ${runtime.status}`);
    lines.push(`    command: ${runtime.command || '-'}`);
    lines.push(`    source: ${runtime.command_source || '-'}`);
    lines.push(`    path: ${runtime.command_resolved_path || '-'}`);
    lines.push(`    version: ${runtime.version || '-'}`);
    if (runtime.adapter) lines.push(`    adapter: ${runtime.adapter} (${runtime.adapter_status || '-'})`);
    if (runtime.adapter_reason) lines.push(`    adapter_reason: ${runtime.adapter_reason}`);
    if (runtime.adapter === 'codexhost') {
      lines.push(`    Web (interactive): ${runtime.web_ready ? 'ready' : 'unavailable'}`);
      lines.push(`    External HTTP (turn-based): ${runtime.external_ready ? 'ready' : 'unavailable'}`);
    }
    if (runtime.base_runtime) lines.push(`    base_runtime: ${runtime.base_runtime}`);
    if (runtime.runtime_kind) lines.push(`    kind: ${runtime.runtime_kind}`);
    if (runtime.cli_mode) lines.push(`    cli_mode: ${runtime.cli_mode}`);
    if (runtime.model) lines.push(`    model: ${runtime.model} (${runtime.model_source || '-'})`);
    if (runtime.sandbox) lines.push(`    sandbox: ${runtime.sandbox} (${runtime.sandbox_source || '-'})`);
    if (runtime.safety_policy) lines.push(`    safety_policy: ${runtime.safety_policy}`);
    if (runtime.permission_model) lines.push(`    permission_model: ${runtime.permission_model}`);
    if (!runtime.selectable) lines.push('    selectable: no (diagnostic only)');
    if (runtime.preflight_code) lines.push(`    preflight_code: ${runtime.preflight_code}`);
    if (runtime.preflight_level) lines.push(`    preflight_level: ${runtime.preflight_level}`);
    if (runtime.protocol_version) lines.push(`    protocol_version: ${runtime.protocol_version}`);
    if (runtime.adapter === 'acp_v1') {
      lines.push(`    session_resume: ${runtime.load_session ? 'yes' : 'no'}`);
    }
    if (runtime.unsafe_sandbox_allowed) lines.push('    unsafe_sandbox_allowed: yes');
    if (runtime.legacy_alias) lines.push('    legacy_alias: yes');
    if (runtime.warning) lines.push(`    warning: ${runtime.warning}`);
    if (runtime.config_path) lines.push(`    config: ${runtime.config_path} exists=${runtime.config_exists ? 'yes' : 'no'}`);
    if (runtime.preflight_error) lines.push(`    preflight_error: ${runtime.preflight_error}`);
    if (runtime.provider_env_keys_present.length) lines.push(`    provider_env_keys: ${runtime.provider_env_keys_present.join(',')}`);
    if (runtime.sensitive_env_keys_present.length) lines.push(`    sensitive_env_keys: ${runtime.sensitive_env_keys_present.join(',')}`);
    if (runtime.setting_warnings.length) lines.push(`    warnings: ${runtime.setting_warnings.join(',')}`);
    lines.push(`    capabilities: ${runtime.capabilities.length ? runtime.capabilities.join(',') : '-'}`);
    if (runtime.binary_candidates.length) {
      lines.push('    binary_candidates:');
      for (const candidate of runtime.binary_candidates) lines.push(formatCandidate(candidate));
    }
    if (runtime.adapter === 'codexhost' && runtime.status !== 'ok') {
      lines.push('    next_step: start CodexHost and check local endpoint credentials.');
    } else if (runtime.status !== 'ok') {
      lines.push('    next_step: install the runtime or set the explicit binary env var, then run chatcc runtimes again.');
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

async function runRuntimesCommand(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  try {
    const options = parseRuntimeArgs(args);
    if (options.help) {
      stdout.write('Usage: chatcc runtimes [--json]\n');
      return 0;
    }
    const report = await inspectRuntimes(deps);
    if (options.json) stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else stdout.write(`${formatRuntimesReport(report)}\n`);
    return 0;
  } catch (error) {
    stderr.write(`runtimes failed: ${error.message}\n`);
    stderr.write('Usage: chatcc runtimes [--json]\n');
    return 1;
  }
}

module.exports = {
  parseRuntimeArgs,
  inspectRuntimes,
  metadataFromDiscovery,
  formatRuntimesReport,
  runRuntimesCommand,
};
