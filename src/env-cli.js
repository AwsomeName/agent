const { execFileSync } = require('child_process');
const { buildDaemonEnv, hostEnvSummary } = require('./host-env');
const { resolveExecutable } = require('./runtimes/binary-discovery');
const { runtimeEnvSummary } = require('./runtime-env-diagnostics');

const SAFE_CHATCC_VALUE_PATTERN = /^(CHATCC_(RUNTIME|CODEX_MODEL|CODEX_SANDBOX|CODEX_PROFILE|CLAUDE_ADAPTER|LOAD_HOST_ENV|HOST_ENV_APPLIED|HOST_ENV_FILE|GLM_PROXY_ENABLED|GLM_PROXY_SETTING_SOURCES|CLAUDE_TEXT_INPUT_MODE|CODEX_ALLOW_UNSAFE_SANDBOX|CODEX_TIMEOUT_MS|CLAUDE_IDLE_TIMEOUT_MS|CLAUDE_TOTAL_TIMEOUT_MS|CLAUDE_FIRST_OUTPUT_TIMEOUT_MS|TOOL_APPROVAL_TIMEOUT_MS|QUESTION_ANSWER_TIMEOUT_MS))$/;
const SECRET_KEY_PATTERN = /(TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|API_KEY|KEY|HEADER)$/i;

function parseEnvArgs(args = []) {
  const options = { json: false };
  for (const arg of args) {
    if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown env option: ${arg}`);
  }
  return options;
}

function safeExec(command, args = [], env = process.env) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      env,
    }).trim();
  } catch {
    return '';
  }
}

function summarizeEnvKey(env, key) {
  if (!Object.prototype.hasOwnProperty.call(env, key) || String(env[key] || '') === '') return 'unset';
  if (SECRET_KEY_PATTERN.test(key)) return 'set';
  if (SAFE_CHATCC_VALUE_PATTERN.test(key)) return String(env[key]);
  if (key === 'PATH') return String(env[key]);
  return 'set';
}

function chatccKeySummary(env) {
  return Object.keys(env)
    .filter(key => key.startsWith('CHATCC_'))
    .sort()
    .map(key => ({ key, value: summarizeEnvKey(env, key) }));
}

function inspectNodeNpm(env = process.env) {
  const nodeFromPath = resolveExecutable('node', env);
  const npmFromPath = resolveExecutable('npm', env);
  return {
    process_exec_path: process.execPath,
    node_path: nodeFromPath || '',
    node_version: nodeFromPath ? safeExec(nodeFromPath, ['--version'], env) : '',
    npm_path: npmFromPath || '',
    npm_version: npmFromPath ? safeExec(npmFromPath, ['--version'], env) : '',
    npm_prefix_global: npmFromPath ? safeExec(npmFromPath, ['prefix', '-g'], env) : '',
  };
}

function inspectEnv(options = {}) {
  const baseEnv = options.baseEnv || process.env;
  const buildEnv = options.buildDaemonEnv || buildDaemonEnv;
  const envResult = buildEnv(baseEnv);
  const daemonEnv = envResult.env || baseEnv;
  const shellRuntimeSummary = runtimeEnvSummary(baseEnv);
  const daemonRuntimeSummary = runtimeEnvSummary(daemonEnv, envResult);

  return {
    shell: {
      path: baseEnv.PATH || '',
      node_npm: inspectNodeNpm(baseEnv),
      provider_env_keys_present: shellRuntimeSummary.provider_env_keys_present,
      sensitive_env_keys_present: shellRuntimeSummary.sensitive_env_keys_present,
      chatcc_env: chatccKeySummary(baseEnv),
    },
    daemon: {
      host_env_summary: hostEnvSummary(envResult),
      env_source: envResult.source || daemonEnv.CHATCC_HOST_ENV_APPLIED || '',
      env_file: envResult.envFile || daemonEnv.CHATCC_HOST_ENV_FILE || '',
      added_keys: envResult.addedKeys || [],
      changed_keys: envResult.changedKeys || [],
      path: daemonEnv.PATH || '',
      node_npm: inspectNodeNpm(daemonEnv),
      provider_env_keys_present: daemonRuntimeSummary.provider_env_keys_present,
      sensitive_env_keys_present: daemonRuntimeSummary.sensitive_env_keys_present,
      chatcc_env: chatccKeySummary(daemonEnv),
    },
  };
}

function formatKeyValues(items = []) {
  if (!items.length) return '    -';
  return items.map(item => `    ${item.key}: ${item.value}`).join('\n');
}

function formatList(items = []) {
  return items.length ? items.join(',') : '-';
}

function formatNodeNpm(info = {}) {
  return [
    `    process_exec_path: ${info.process_exec_path || '-'}`,
    `    node_path: ${info.node_path || '-'}`,
    `    node_version: ${info.node_version || '-'}`,
    `    npm_path: ${info.npm_path || '-'}`,
    `    npm_version: ${info.npm_version || '-'}`,
    `    npm_prefix_global: ${info.npm_prefix_global || '-'}`,
  ].join('\n');
}

function formatEnvReport(report) {
  return [
    'CCLink Agent Environment',
    '',
    'Current shell:',
    `  PATH: ${report.shell.path || '-'}`,
    '  Node/npm:',
    formatNodeNpm(report.shell.node_npm),
    `  provider_env_keys: ${formatList(report.shell.provider_env_keys_present)}`,
    `  sensitive_env_keys: ${formatList(report.shell.sensitive_env_keys_present)}`,
    '  CHATCC env:',
    formatKeyValues(report.shell.chatcc_env),
    '',
    'Daemon effective env:',
    `  host_env: ${report.daemon.host_env_summary}`,
    `  env_source: ${report.daemon.env_source || '-'}`,
    `  env_file: ${report.daemon.env_file || '-'}`,
    `  added_keys: ${formatList(report.daemon.added_keys)}`,
    `  changed_keys: ${formatList(report.daemon.changed_keys)}`,
    `  PATH: ${report.daemon.path || '-'}`,
    '  Node/npm:',
    formatNodeNpm(report.daemon.node_npm),
    `  provider_env_keys: ${formatList(report.daemon.provider_env_keys_present)}`,
    `  sensitive_env_keys: ${formatList(report.daemon.sensitive_env_keys_present)}`,
    '  CHATCC env:',
    formatKeyValues(report.daemon.chatcc_env),
  ].join('\n');
}

function runEnvCommand(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  try {
    const options = parseEnvArgs(args);
    if (options.help) {
      stdout.write('Usage: chatcc env [--json]\n');
      return 0;
    }
    const report = inspectEnv(deps);
    if (options.json) stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else stdout.write(`${formatEnvReport(report)}\n`);
    return 0;
  } catch (error) {
    stderr.write(`env failed: ${error.message}\n`);
    stderr.write('Usage: chatcc env [--json]\n');
    return 1;
  }
}

module.exports = {
  parseEnvArgs,
  inspectEnv,
  formatEnvReport,
  runEnvCommand,
  summarizeEnvKey,
};
