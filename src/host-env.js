const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_BUFFER = 1024 * 1024;

const VOLATILE_KEYS = new Set([
  '_',
  'OLDPWD',
  'PWD',
  'SHLVL',
  'PROMPT_COMMAND',
  'PS1',
  'PS2',
  'PS3',
  'PS4',
]);

function currentUsername(baseEnv = process.env) {
  if (baseEnv.USER) return baseEnv.USER;
  if (baseEnv.LOGNAME) return baseEnv.LOGNAME;
  try { return os.userInfo().username; } catch { return ''; }
}

function isValidEnvKey(key) {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
}

function parseEnvNullOutput(buffer) {
  const env = {};
  const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || '');
  for (const chunk of text.split('\0')) {
    if (!chunk) continue;
    const match = chunk.match(/(?:^|\n)([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/);
    if (!match) continue;
    const key = match[1];
    if (!isValidEnvKey(key) || VOLATILE_KEYS.has(key) || key.startsWith('BASH_FUNC_')) continue;
    env[key] = match[2];
  }
  return env;
}

function parseDotEnvContent(content) {
  const env = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (!isValidEnvKey(key) || VOLATILE_KEYS.has(key)) continue;
    let value = line.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

function readAgentEnvFile(baseEnv = process.env, options = {}) {
  const home = baseEnv.HOME || os.homedir();
  const candidates = options.envFiles || [
    path.join(home, '.chatcc', 'agent.env'),
    path.join(home, '.config', 'chatcc', 'agent.env'),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      return {
        env: parseDotEnvContent(fs.readFileSync(file, 'utf8')),
        file,
      };
    } catch {
      // Ignore unreadable env files; the daemon should still start with shell env.
    }
  }
  return { env: {}, file: '' };
}

function shellCandidates(baseEnv = process.env, options = {}) {
  const candidates = [];
  const add = (shell) => {
    if (shell && !candidates.includes(shell)) candidates.push(shell);
  };
  add(options.shell);
  add(baseEnv.SHELL);
  try { add(os.userInfo().shell); } catch {}
  add('/bin/zsh');
  add('/bin/bash');
  add('/bin/sh');
  return candidates;
}

function loadHostShellEnv(baseEnv = process.env, options = {}) {
  const timeout = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const cwd = options.cwd || baseEnv.HOME || os.homedir();
  const command = options.command || 'env -0';
  const env = {
    ...baseEnv,
    HOME: baseEnv.HOME || os.homedir(),
    USER: currentUsername(baseEnv),
    LOGNAME: baseEnv.LOGNAME || currentUsername(baseEnv),
  };

  const attempts = [];
  for (const shell of shellCandidates(baseEnv, options)) {
    for (const args of [['-lic', command], ['-lc', command]]) {
      const result = spawnSync(shell, args, {
        cwd,
        env,
        encoding: 'buffer',
        timeout,
        maxBuffer: options.maxBuffer || DEFAULT_MAX_BUFFER,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      attempts.push({
        shell,
        args: args[0],
        status: result.status,
        signal: result.signal,
        error: result.error?.message || '',
      });
      const parsed = parseEnvNullOutput(result.stdout);
      if (Object.keys(parsed).length > 0) {
        return {
          env: parsed,
          source: `${shell} ${args[0]}`,
          attempts,
        };
      }
    }
  }

  return { env: {}, source: '', attempts };
}

function shouldPreserveBaseKey(key) {
  return key === 'NODE_ENV'
    || key === 'CHATCC_HOST_ENV_APPLIED'
    || key === 'CHATCC_HOST_ENV_FILE'
    || key.startsWith('CHATCC_');
}

function buildDaemonEnv(baseEnv = process.env, options = {}) {
  if (baseEnv.CHATCC_LOAD_HOST_ENV === '0') {
    return {
      env: { ...baseEnv, CHATCC_HOST_ENV_APPLIED: 'disabled' },
      source: 'disabled',
      addedKeys: [],
      changedKeys: [],
      attempts: [],
    };
  }

  const loader = options.loadHostEnv || loadHostShellEnv;
  const loaded = loader(baseEnv, options);
  const hostEnv = loaded.env || {};
  const agentEnv = options.readAgentEnvFile === false
    ? { env: {}, file: '' }
    : readAgentEnvFile(baseEnv, options);
  const merged = { ...baseEnv, ...hostEnv, ...(agentEnv.env || {}) };

  for (const [key, value] of Object.entries(baseEnv)) {
    if (shouldPreserveBaseKey(key)) merged[key] = value;
  }

  merged.CHATCC_HOST_ENV_APPLIED = loaded.source || 'none';
  merged.CHATCC_HOST_ENV_FILE = agentEnv.file || '';

  const addedKeys = [];
  const changedKeys = [];
  for (const [key, value] of Object.entries({ ...hostEnv, ...(agentEnv.env || {}) })) {
    if (shouldPreserveBaseKey(key)) continue;
    if (!(key in baseEnv)) addedKeys.push(key);
    else if (baseEnv[key] !== value) changedKeys.push(key);
  }

  return {
    env: merged,
    source: loaded.source || '',
    addedKeys: addedKeys.sort(),
    changedKeys: changedKeys.sort(),
    attempts: loaded.attempts || [],
    envFile: agentEnv.file || '',
  };
}

function applyHostDefaultEnv(baseEnv = process.env, options = {}) {
  if (baseEnv.CHATCC_HOST_ENV_APPLIED && baseEnv.CHATCC_HOST_ENV_APPLIED !== 'none') {
    return {
      env: baseEnv,
      source: baseEnv.CHATCC_HOST_ENV_APPLIED,
      addedKeys: [],
      changedKeys: [],
      attempts: [],
      skipped: true,
      envFile: baseEnv.CHATCC_HOST_ENV_FILE || '',
    };
  }
  const result = buildDaemonEnv(baseEnv, options);
  for (const [key, value] of Object.entries(result.env)) {
    process.env[key] = value;
  }
  return result;
}

function redactEnvKeyList(keys) {
  return keys
    .filter(key => !/(TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|AUTH|KEY)$/i.test(key))
    .slice(0, 80);
}

function hostEnvSummary(result) {
  if (!result) return 'host_env=unknown';
  return [
    `source=${result.source || 'none'}`,
    `env_file=${result.envFile || '-'}`,
    `added=${result.addedKeys?.length || 0}`,
    `changed=${result.changedKeys?.length || 0}`,
    `added_keys=${redactEnvKeyList(result.addedKeys || []).join(',') || '-'}`,
    `changed_keys=${redactEnvKeyList(result.changedKeys || []).join(',') || '-'}`,
  ].join(' ');
}

module.exports = {
  parseEnvNullOutput,
  parseDotEnvContent,
  readAgentEnvFile,
  loadHostShellEnv,
  buildDaemonEnv,
  applyHostDefaultEnv,
  hostEnvSummary,
};
