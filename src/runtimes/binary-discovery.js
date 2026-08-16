const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function canExecute(file, options = {}) {
  try {
    const platform = options.platform || process.platform;
    fs.accessSync(file, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathEntries(env = process.env) {
  return String(env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean);
}

function windowsCommandNames(command, env = process.env) {
  const ext = path.extname(command);
  if (ext) return [command];
  const pathExt = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map(item => item.trim())
    .filter(Boolean);
  return [command, ...pathExt.map(extname => command + extname.toLowerCase()), ...pathExt.map(extname => command + extname.toUpperCase())];
}

function commandNames(command, env = process.env, options = {}) {
  return (options.platform || process.platform) === 'win32'
    ? windowsCommandNames(command, env)
    : [command];
}

function resolveExecutable(command, env = process.env, options = {}) {
  if (!command) return '';
  const platform = options.platform || process.platform;
  if (path.isAbsolute(command)) {
    if (canExecute(command, { platform })) return command;
    if (platform === 'win32' && !path.extname(command)) {
      const dir = path.dirname(command);
      const base = path.basename(command);
      for (const name of commandNames(base, env, { platform })) {
        const candidate = path.join(dir, name);
        if (canExecute(candidate, { platform })) return candidate;
      }
    }
    return '';
  }
  for (const dir of pathEntries(env)) {
    for (const name of commandNames(command, env, { platform })) {
      const candidate = path.join(dir, name);
      if (canExecute(candidate, { platform })) return candidate;
    }
  }
  return '';
}

function safeVersion(command, args = ['--version'], timeoutMs = 5000) {
  if (!command) return '';
  try {
    return execFileSync(command, args, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: timeoutMs,
    }).trim();
  } catch {
    return '';
  }
}

function uniqueCandidates(candidates) {
  const seen = new Set();
  return candidates.filter((candidate) => {
    const key = candidate.resolved_path || candidate.command;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function discoverCommandCandidates({
  commandName,
  env = process.env,
  explicitKeys = [],
  extraPaths = [],
  versionArgs = ['--version'],
  versionTimeoutMs = 5000,
  includeVersions = true,
  platform = process.platform,
} = {}) {
  const candidates = [];
  const add = ({ command, source, explicit = false, includeMissing = false }) => {
    if (!command) return;
    const resolvedPath = resolveExecutable(command, env, { platform });
    const executable = !!resolvedPath;
    if (!executable && !includeMissing) return;
    candidates.push({
      command: resolvedPath || command,
      source,
      explicit,
      executable,
      resolved_path: resolvedPath,
      version: executable && includeVersions
        ? safeVersion(resolvedPath || command, versionArgs, versionTimeoutMs)
        : '',
      error: executable ? '' : `Not executable: ${command}`,
    });
  };

  for (const key of explicitKeys) {
    if (env[key]) add({ command: env[key], source: key, explicit: true, includeMissing: true });
  }

  for (const dir of pathEntries(env)) {
    add({ command: path.join(dir, commandName), source: 'path' });
  }

  for (const item of extraPaths) {
    if (typeof item === 'string') {
      add({ command: item, source: 'bundled', includeMissing: true });
    } else {
      add({ command: item.path, source: item.source || 'bundled', includeMissing: true });
    }
  }

  return uniqueCandidates(candidates);
}

function selectCommandCandidate(candidates, fallbackCommand, fallbackSource = 'path') {
  const explicit = candidates.find(candidate => candidate.explicit);
  const executable = candidates.find(candidate => candidate.executable);
  const selected = explicit || executable || {
    command: fallbackCommand,
    source: fallbackSource,
    explicit: false,
    executable: false,
    resolved_path: '',
    version: '',
    error: `Not executable: ${fallbackCommand}`,
  };

  return {
    selected,
    candidates: candidates.length > 0 ? candidates : [selected],
  };
}

function markSelectedCandidates(candidates, selected) {
  const selectedKey = selected.resolved_path || selected.command;
  return candidates.map((candidate) => ({
    ...candidate,
    selected: (candidate.resolved_path || candidate.command) === selectedKey,
  }));
}

module.exports = {
  canExecute,
  commandNames,
  discoverCommandCandidates,
  markSelectedCandidates,
  resolveExecutable,
  safeVersion,
  selectCommandCandidate,
};
