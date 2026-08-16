const fs = require('fs');
const path = require('path');

function todayStamp() {
  return new Date().toISOString().slice(0, 10);
}

function getLogFilePath(dir) {
  return path.join(dir, 'agent-' + todayStamp() + '.log');
}

function cleanupOldLogs(dir, maxDays) {
  if (maxDays === undefined) maxDays = 7;
  const cutoff = Date.now() - maxDays * 86400000;
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return 0; }

  let deleted = 0;
  for (const name of entries) {
    const m = name.match(/^agent-(\d{4}-\d{2}-\d{2})\.log$/);
    if (!m) continue;
    const fileTime = new Date(m[1] + 'T00:00:00').getTime();
    if (fileTime < cutoff) {
      try { fs.unlinkSync(path.join(dir, name)); deleted++; } catch {}
    }
  }
  return deleted;
}

function rotateLogStream(dir, oldStream) {
  if (oldStream && typeof oldStream.end === 'function') {
    oldStream.end();
  }
  cleanupOldLogs(dir);
  // L2: tighten log file permission to 0o600
  const newPath = getLogFilePath(dir);
  try { if (fs.existsSync(newPath)) fs.chmodSync(newPath, 0o600); } catch {}
  const newStream = fs.createWriteStream(newPath, { flags: 'a', mode: 0o600 });
  newStream.on('error', (e) => console.error(`[LogRotation] Write error: ${e.message}`));
  return newStream;
}

module.exports = { getLogFilePath, cleanupOldLogs, rotateLogStream };
