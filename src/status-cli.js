const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { getLogFilePath } = require('./log-rotation');
const { getVersion } = require('./version');
const { CLAUDE_CODE_RUNTIME_ID } = require('./runtimes');
const { inspectSessions } = require('./session-cli');
const { inspectRuntimes } = require('./runtime-cli');

function chatccDir(options = {}) {
  return options.chatccDir || path.join(options.home || os.homedir(), '.chatcc');
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, data: null, error: '' };
  try {
    return { exists: true, data: JSON.parse(fs.readFileSync(filePath, 'utf-8')), error: '' };
  } catch (error) {
    return { exists: true, data: null, error: error.message };
  }
}

function readPidFile(dir) {
  try {
    const value = parseInt(fs.readFileSync(path.join(dir, 'agent.pid'), 'utf-8').trim(), 10);
    return Number.isInteger(value) ? value : null;
  } catch {
    return null;
  }
}

function isProcessRunning(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function processUptime(pid, now = Date.now()) {
  if (!pid) return '';
  try {
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf-8' }).trim();
    const ms = now - new Date(started).getTime();
    if (!Number.isFinite(ms) || ms < 0) return '';
    const d = Math.floor(ms / 86400000);
    const h = Math.floor((ms % 86400000) / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  } catch {
    return '';
  }
}

function credentialStatus(dir, now = Date.now()) {
  const file = path.join(dir, 'credentials.json');
  const parsed = readJsonIfExists(file);
  if (!parsed.exists) return { status: 'missing', file, expires_at: '', days_remaining: null, tcb_env: '', agent_im_user_id: '' };
  if (parsed.error || !parsed.data) return { status: 'invalid_json', file, error: parsed.error, expires_at: '', days_remaining: null, tcb_env: '', agent_im_user_id: '' };
  const expiresAt = parsed.data.expires_at || '';
  const expiry = expiresAt ? new Date(expiresAt).getTime() : NaN;
  const days = Number.isFinite(expiry) ? Math.ceil((expiry - now) / 86400000) : null;
  const status = days === null ? 'missing_expiry' : days <= 0 ? 'expired' : days <= 1 ? 'expiring' : 'valid';
  return {
    status,
    file,
    expires_at: expiresAt,
    days_remaining: days,
    tcb_env: parsed.data.tcb_env || '',
    agent_im_user_id: parsed.data.agent_im_user_id || '',
  };
}

function pairedClientCount(dir) {
  const ids = new Set();
  const errors = [];
  let latestPairedAt = '';
  for (const file of ['paired-clients.json', 'paired-client.json']) {
    const parsed = readJsonIfExists(path.join(dir, file));
    if (!parsed.exists) continue;
    if (parsed.error) {
      errors.push(`${file}: ${parsed.error}`);
      continue;
    }
    if (Array.isArray(parsed.data?.clients)) {
      parsed.data.clients.forEach(client => {
        if (client?.client_id) ids.add(String(client.client_id));
        if (client?.paired_at && (!latestPairedAt || new Date(client.paired_at) > new Date(latestPairedAt))) {
          latestPairedAt = String(client.paired_at);
        }
      });
    } else if (parsed.data?.client_id) {
      ids.add(String(parsed.data.client_id));
      if (parsed.data.paired_at && (!latestPairedAt || new Date(parsed.data.paired_at) > new Date(latestPairedAt))) {
        latestPairedAt = String(parsed.data.paired_at);
      }
    }
  }
  return { count: ids.size, errors, latest_paired_at: latestPairedAt };
}

function cloudContactStatus(dir) {
  const parsed = readJsonIfExists(path.join(dir, 'cloud-ping.json'));
  if (!parsed.exists) return { last_ok_at: '', server_time: '', error: '' };
  if (parsed.error || !parsed.data) return { last_ok_at: '', server_time: '', error: parsed.error || 'invalid_json' };
  return {
    last_ok_at: parsed.data.last_ok_at || '',
    server_time: parsed.data.server_time || '',
    error: '',
  };
}

function logStatus(dir) {
  const file = getLogFilePath(dir);
  const exists = fs.existsSync(file);
  let writable = false;
  try {
    if (exists) fs.accessSync(file, fs.constants.W_OK);
    else fs.accessSync(dir, fs.constants.W_OK);
    writable = true;
  } catch {}
  return { file, exists, writable };
}

async function inspectStatus(options = {}) {
  const dir = chatccDir(options);
  const now = options.now || Date.now();
  const pid = readPidFile(dir);
  const running = options.isRunning ? options.isRunning(pid) : isProcessRunning(pid);
  const paired = pairedClientCount(dir);
  const credentials = credentialStatus(dir, now);
  let sessions = { count: 0, error: '' };
  try {
    const sessionReport = inspectSessions({ chatccDir: dir, limit: 0, now });
    sessions = { count: sessionReport.count, error: '' };
  } catch (error) {
    sessions = { count: 0, error: error.message };
  }

  let runtimes = [];
  let runtimeError = '';
  try {
    const runtimeReport = await (options.inspectRuntimes || inspectRuntimes)({
      baseEnv: options.baseEnv || process.env,
    });
    runtimes = runtimeReport.runtimes.map(runtime => ({
      id: runtime.id,
      status: runtime.status,
      version: runtime.version,
      path: runtime.command_resolved_path || runtime.command,
      adapter: runtime.adapter,
      preflight_error: runtime.preflight_error,
    }));
  } catch (error) {
    runtimeError = error.message;
  }

  return {
    version: getVersion(),
    daemon: {
      status: running ? 'running' : pid ? 'stopped_stale_pid' : 'stopped',
      pid,
      uptime: running ? processUptime(pid, now) : '',
    },
    credentials,
    paired_clients: paired,
    pairing: {
      status: paired.count > 0 && ['valid', 'expiring'].includes(credentials.status)
        ? 'paired'
        : paired.count > 0
          ? 'local_clients_with_invalid_credentials'
          : 'not_paired',
      latest_paired_at: paired.latest_paired_at || '',
    },
    cloud: cloudContactStatus(dir),
    sessions,
    default_runtime: (options.baseEnv || process.env).CHATCC_RUNTIME || CLAUDE_CODE_RUNTIME_ID,
    runtimes,
    runtime_error: runtimeError,
    log: logStatus(dir),
  };
}

function formatStatusReport(report) {
  const lines = [];
  const credentials = report.credentials || { status: 'unknown', days_remaining: null, tcb_env: '' };
  const pairedClients = report.paired_clients || { count: 0, errors: [] };
  const pairing = report.pairing || {
    status: pairedClients.count > 0 ? 'paired_unknown' : 'not_paired',
    latest_paired_at: '',
  };
  const cloud = report.cloud || { last_ok_at: '', error: '' };
  const sessions = report.sessions || { count: 0, error: '' };
  const log = report.log || { file: '', exists: false, writable: false };
  const runtimes = Array.isArray(report.runtimes) ? report.runtimes : [];
  lines.push('CCLink Agent Status');
  lines.push(`  version: ${report.version}`);
  lines.push(`  daemon: ${report.daemon.status}${report.daemon.pid ? ` (PID ${report.daemon.pid})` : ''}${report.daemon.uptime ? ` uptime=${report.daemon.uptime}` : ''}`);
  lines.push(`  credentials: ${credentials.status}${credentials.days_remaining != null ? ` (${credentials.days_remaining}d remaining)` : ''}`);
  if (credentials.tcb_env) lines.push(`  tcb_env: ${credentials.tcb_env}`);
  lines.push(`  paired_clients: ${pairedClients.count}`);
  lines.push(`  pairing: ${pairing.status}${pairing.latest_paired_at ? ` latest_paired_at=${pairing.latest_paired_at}` : ''}`);
  lines.push(`  cloud_last_ok: ${cloud.last_ok_at || 'never'}${cloud.error ? ` error=${cloud.error}` : ''}`);
  if (pairedClients.errors.length) lines.push(`  paired_client_errors: ${pairedClients.errors.join('; ')}`);
  lines.push(`  local_sessions: ${sessions.count}${sessions.error ? ` error=${sessions.error}` : ''}`);
  lines.push(`  default_runtime: ${report.default_runtime}`);
  lines.push(`  log: ${log.file} writable=${log.writable ? 'yes' : 'no'} exists=${log.exists ? 'yes' : 'no'}`);
  if (report.runtime_error) lines.push(`  runtime_error: ${report.runtime_error}`);
  if (runtimes.length) {
    lines.push('  runtimes:');
    for (const runtime of runtimes) {
      const details = [runtime.version, runtime.adapter, runtime.path].filter(Boolean).join(' | ');
      lines.push(`    - ${runtime.id}: ${runtime.status}${details ? ` (${details})` : ''}`);
      if (runtime.preflight_error) lines.push(`      error: ${runtime.preflight_error}`);
    }
  }

  const nextSteps = [];
  if (report.daemon.status !== 'running') nextSteps.push('run `chatcc start` or `chatcc restart` after pairing');
  if (credentials.status !== 'valid' && credentials.status !== 'expiring') nextSteps.push('run `chatcc pair` with a fresh App Setup Code');
  if (pairedClients.count === 0) nextSteps.push('pair at least one App client with `chatcc pair`');
  if (!log.writable) nextSteps.push('fix ~/.chatcc log directory/file permissions');
  if (runtimes.some(runtime => runtime.status !== 'ok')) nextSteps.push('run `chatcc runtimes` and fix missing runtime binaries');
  if (nextSteps.length) {
    lines.push('  next_steps:');
    nextSteps.forEach(step => lines.push(`    - ${step}`));
  }

  return lines.join('\n');
}

async function runStatusCommand(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = args.includes('--json');
  const help = args.includes('--help') || args.includes('-h');
  const unknown = args.find(arg => !['--json', '--help', '-h'].includes(arg));
  if (help) {
    stdout.write('Usage: chatcc status [--json]\n');
    return 0;
  }
  if (unknown) {
    stderr.write(`status failed: unknown option ${unknown}\n`);
    stderr.write('Usage: chatcc status [--json]\n');
    return 1;
  }
  const report = await inspectStatus(deps);
  stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : `${formatStatusReport(report)}\n`);
  return 0;
}

module.exports = {
  inspectStatus,
  formatStatusReport,
  runStatusCommand,
};
