const fs = require('fs');
const os = require('os');
const path = require('path');
const { time } = require('./usage-collector');

// Read locally, extract only assistant usage. No transcript line is written or logged.
// Byte/line bounds also apply to malicious or unusually large transcripts.
async function backfillFile(run, file, options = {}) {
  if (!run?.store.enabled) return { disabled: true };
  const maxBytes = Math.min(options.maxBytes || 4 * 1024 * 1024, 8 * 1024 * 1024);
  const stat = await fs.promises.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Object.assign(new Error('USAGE_LOG_INVALID'), { code: 'USAGE_LOG_INVALID' });
  const start = options.offset || 0;
  if (!Number.isSafeInteger(start) || start < 0 || start > stat.size) throw Object.assign(new Error('USAGE_LOG_CURSOR_INVALID'), { code: 'USAGE_LOG_CURSOR_INVALID' });
  const end = Math.min(stat.size, start + maxBytes);
  if (end === start) return { next_offset: start, has_more: false, imported: 0, skipped: 0 };
  const stream = fs.createReadStream(file, { start, end: end - 1 });
  let pending = Buffer.alloc(0);
  let offset = start;
  let imported = 0;
  let skipped = 0;
  let dropping = false;
  for await (const chunk of stream) {
    pending = Buffer.concat([pending, chunk]);
    let newline;
    while ((newline = pending.indexOf(10)) >= 0) {
      const line = pending.subarray(0, newline);
      pending = pending.subarray(newline + 1);
      offset += newline + 1;
      if (dropping) { dropping = false; skipped++; continue; }
      try {
        const event = JSON.parse(line.toString('utf8'));
        if (event.type !== 'assistant') continue;
        const timestamp = time(event.timestamp);
        if (options.since && (!timestamp || timestamp < options.since)) continue;
        // Without a model response ID, repeat imports cannot be deduplicated safely.
        if (!event.message?.id) { skipped++; continue; }
        run.observe(event, 'log');
        imported++;
      } catch { skipped++; }
    }
    if (pending.length > 1024 * 1024) { offset += pending.length; pending = Buffer.alloc(0); dropping = true; }
  }
  if (dropping) { offset = end; skipped++; }
  // An incomplete last line remains at next_offset for the next pass.
  if (skipped) run.store.fault('USAGE_LOG_LINES_SKIPPED');
  return { next_offset: offset, has_more: offset < stat.size, imported, skipped };
}

async function backfillRun(run) {
  if (!run?.session || !run.context.cwd || !/^[A-Za-z0-9_-]+$/.test(run.session)) return;
  try {
    const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
    const cwd = path.resolve(run.context.cwd);
    const candidates = [...new Set([cwd.replace(/[^a-zA-Z0-9]/g, '-'), cwd.replace(/\//g, '-')])];
    let directory;
    for (const candidate of candidates) {
      const dir = path.join(root, candidate);
      if (fs.existsSync(path.join(dir, `${run.session}.jsonl`))) { directory = dir; break; }
    }
    if (!directory) { run.logCoverage.push('claude_logs_not_found'); return; }
    const files = [path.join(directory, `${run.session}.jsonl`)];
    const subdir = path.join(directory, run.session, 'subagents');
    try {
      const children = await fs.promises.readdir(subdir);
      for (const name of children.filter(name => /^agent-[A-Za-z0-9_-]+\.jsonl$/.test(name)).sort().slice(0, 32)) files.push(path.join(subdir, name));
      if (children.length > 32) run.store.fault('USAGE_LOG_FILE_LIMIT');
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    let remaining = 8 * 1024 * 1024;
    for (const file of files) {
      if (remaining <= 0) { run.store.fault('USAGE_LOG_BYTE_LIMIT'); break; }
      const result = await backfillFile(run, file, { since: run.started, maxBytes: remaining });
      remaining -= result.next_offset;
      if (result.has_more) run.store.fault('USAGE_LOG_BACKFILL_INCOMPLETE');
    }
    run.logCoverage.push('claude_log_backfill_bounded');
  } catch (e) { run.store.fault(e.code?.startsWith('USAGE_') ? e.code : 'USAGE_LOG_UNAVAILABLE'); }
}
module.exports = { backfillFile, backfillRun };
