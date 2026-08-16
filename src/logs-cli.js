const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { getLogFilePath } = require('./log-rotation');

const DEFAULT_TAIL = 200;

function parseLogsArgs(args = []) {
  const options = { tail: DEFAULT_TAIL, follow: false, grep: '' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--follow' || arg === '-f') {
      options.follow = true;
    } else if (arg === '--tail' || arg === '-n') {
      const value = Number(args[++i]);
      if (!Number.isInteger(value) || value <= 0) throw new Error('--tail must be a positive integer');
      options.tail = value;
    } else if (arg.startsWith('--tail=')) {
      const value = Number(arg.slice('--tail='.length));
      if (!Number.isInteger(value) || value <= 0) throw new Error('--tail must be a positive integer');
      options.tail = value;
    } else if (arg === '--grep') {
      const value = args[++i];
      if (!value) throw new Error('--grep requires a pattern');
      options.grep = value;
    } else if (arg.startsWith('--grep=')) {
      const value = arg.slice('--grep='.length);
      if (!value) throw new Error('--grep requires a pattern');
      options.grep = value;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`Unknown logs option: ${arg}`);
    }
  }
  return options;
}

function listLogFiles(chatccDir) {
  let entries = [];
  try { entries = fs.readdirSync(chatccDir); } catch { return []; }
  return entries
    .filter(name => /^agent-\d{4}-\d{2}-\d{2}\.log$/.test(name))
    .map(name => {
      const file = path.join(chatccDir, name);
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(file).mtimeMs; } catch {}
      return { file, name, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
}

function resolveLogFile(chatccDir) {
  const current = getLogFilePath(chatccDir);
  if (fs.existsSync(current)) return { file: current, source: 'current' };
  const latest = listLogFiles(chatccDir)[0];
  if (latest) return { file: latest.file, source: 'latest' };
  return { file: current, source: 'none' };
}

function tailLines(text, count) {
  const lines = String(text || '').split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-count);
}

function filterLines(lines, grep) {
  if (!grep) return lines;
  return lines.filter(line => line.includes(grep));
}

function readTail(file, options) {
  const raw = fs.readFileSync(file, 'utf-8');
  return filterLines(tailLines(raw, options.tail), options.grep);
}

function followLog(file, options, deps = {}) {
  const childSpawn = deps.spawn || spawn;
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const child = childSpawn('tail', ['-n', String(options.tail), '-f', file], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let remainder = '';
  child.stdout.on('data', (chunk) => {
    remainder += chunk.toString('utf8');
    const lines = remainder.split(/\r?\n/);
    remainder = lines.pop() || '';
    for (const line of filterLines(lines, options.grep)) stdout.write(`${line}\n`);
  });
  child.stderr.on('data', chunk => stderr.write(chunk));
  child.on('error', error => stderr.write(`logs follow failed: ${error.message}\n`));
  return child;
}

function inspectLogs(options = {}) {
  const chatccDir = options.chatccDir || path.join(os.homedir(), '.chatcc');
  const resolved = resolveLogFile(chatccDir);
  const files = listLogFiles(chatccDir).map(item => item.file);
  return {
    chatcc_dir: chatccDir,
    file: resolved.file,
    source: resolved.source,
    exists: fs.existsSync(resolved.file),
    available_logs: files,
  };
}

function runLogsCommand(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  try {
    const options = parseLogsArgs(args);
    if (options.help) {
      stdout.write('Usage: chatcc logs [--tail N] [--follow] [--grep PATTERN]\n');
      return 0;
    }
    const info = inspectLogs(deps);
    stdout.write(`CCLink Agent Logs\n`);
    stdout.write(`  file: ${info.file}\n`);
    stdout.write(`  source: ${info.source}\n`);
    stdout.write(`  exists: ${info.exists ? 'yes' : 'no'}\n`);
    if (!info.exists) {
      stdout.write('  No Agent logs found yet. Start the Agent with `chatcc start`, then retry.\n');
      return 1;
    }
    stdout.write(`  tail: ${options.tail}\n`);
    if (options.grep) stdout.write(`  grep: ${options.grep}\n`);
    if (options.follow) stdout.write('  follow: yes\n');
    stdout.write('\n');

    if (options.follow) {
      followLog(info.file, options, deps);
      return null;
    }

    const lines = readTail(info.file, options);
    if (!lines.length) {
      stdout.write(options.grep ? 'No matching log lines.\n' : 'Log file is empty.\n');
    } else {
      stdout.write(`${lines.join('\n')}\n`);
    }
    return 0;
  } catch (error) {
    stderr.write(`logs failed: ${error.message}\n`);
    stderr.write('Usage: chatcc logs [--tail N] [--follow] [--grep PATTERN]\n');
    return 1;
  }
}

module.exports = {
  DEFAULT_TAIL,
  parseLogsArgs,
  inspectLogs,
  readTail,
  runLogsCommand,
};
