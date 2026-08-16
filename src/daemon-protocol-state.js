const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATE_LOCK_PROTOCOL = 'bakery-v2-legacy-bridge';
const DAEMON_PROTOCOL_FILE = 'daemon-protocol.json';

function protocolPath(stateDir) {
  return path.join(path.resolve(stateDir), DAEMON_PROTOCOL_FILE);
}

function readDaemonProtocol(stateDir, options = {}) {
  const io = options.fs || fs;
  try {
    const value = JSON.parse(io.readFileSync(protocolPath(stateDir), 'utf8'));
    const pid = Number(value?.pid);
    if (!Number.isInteger(pid) || pid <= 0
        || typeof value?.owner_token !== 'string' || value.owner_token.length < 16
        || typeof value?.state_lock_protocol !== 'string') return null;
    return { ...value, pid };
  } catch {
    return null;
  }
}

function publishDaemonProtocol(stateDir, options = {}) {
  const io = options.fs || fs;
  const dir = path.resolve(stateDir);
  if (!io.existsSync(dir)) io.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pid = Number(options.pid || process.pid);
  const token = (options.randomUUID || crypto.randomUUID)();
  const targetPath = protocolPath(dir);
  const tempPath = `${targetPath}.${pid}.${token}.tmp`;
  let fd = null;
  try {
    fd = io.openSync(tempPath, 'wx', 0o600);
    io.writeFileSync(fd, JSON.stringify({
      version: 1,
      pid,
      owner_token: token,
      state_lock_protocol: STATE_LOCK_PROTOCOL,
      started_at: new Date().toISOString(),
    }), 'utf8');
    io.fsyncSync(fd);
    io.closeSync(fd);
    fd = null;
    io.renameSync(tempPath, targetPath);
    return { pid, token, path: targetPath };
  } finally {
    if (fd !== null) {
      try { io.closeSync(fd); } catch {}
    }
    try { io.unlinkSync(tempPath); } catch {}
  }
}

function assertDaemonLockProtocol(stateDir, daemonPID, options = {}) {
  const pid = Number(daemonPID);
  if (!Number.isInteger(pid) || pid <= 0) {
    const error = new Error('Cannot verify the running Agent lock protocol; restart the Agent before changing pairings');
    error.code = 'AGENT_LOCK_PROTOCOL_RESTART_REQUIRED';
    throw error;
  }
  const state = readDaemonProtocol(stateDir, options);
  if (state?.pid === pid && state.state_lock_protocol === STATE_LOCK_PROTOCOL) return state;
  const error = new Error('The running Agent uses an older state-lock protocol; finish active tasks and run "chatcc restart" before changing pairings');
  error.code = 'AGENT_LOCK_PROTOCOL_RESTART_REQUIRED';
  throw error;
}

module.exports = {
  DAEMON_PROTOCOL_FILE,
  STATE_LOCK_PROTOCOL,
  assertDaemonLockProtocol,
  publishDaemonProtocol,
  readDaemonProtocol,
};
