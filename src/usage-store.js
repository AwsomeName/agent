// Usage facts have their own retention boundary. Never store runtime content here.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { withStateFileLock } = require('./state-file-lock');

function hash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
function usageError(code) { return Object.assign(new Error(code), { code }); }
function syncDir(dir) {
  let fd;
  try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd); }
  catch (e) {
    if (!['EINVAL', 'EISDIR', 'ENOTSUP'].includes(e.code) && !(process.platform === 'win32' && e.code === 'EPERM')) throw e;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

class UsageStore {
  constructor(options = {}) {
    this.dir = options.dir || process.env.CHATCC_USAGE_DIR || path.join(os.homedir(), '.chatcc', 'usage-v1');
    this.file = path.join(this.dir, 'facts.jsonl');
    this.enabled = options.enabled ?? process.env.CHATCC_USAGE_ENABLED !== '0';
    this.logger = options.logger || console;
    this.entries = [];
    this.records = new Map();
    this.offset = 0;
    this.identity = null;
    this.inode = null;
    this.lastError = null;
    this.failures = 0;
    this.unsettled = 0;
  }

  fault(code = 'USAGE_COLLECTION_FAILED') {
    // Never log an exception message: filesystem/runtime messages can contain secrets.
    const safeCode = /^[A-Z][A-Z0-9_]{0,70}$/.test(code) ? code : 'USAGE_COLLECTION_FAILED';
    this.failures += 1;
    this.lastError = { code: safeCode, at: new Date().toISOString() };
    if (this.failures === 1 || this.failures % 100 === 0) this.logger.warn?.(`[Usage] ${safeCode}`);
  }

  _locked(fn) {
    return withStateFileLock(this.dir, () => { this._refresh(); return fn(); }, { timeoutMs: 200, logger: { warn() {} } });
  }

  _refresh() {
    if (!fs.existsSync(this.file)) {
      if (this.identity) throw usageError('USAGE_HISTORY_MISSING');
      const header = { version: 1, source_id: crypto.randomUUID(), created_at: new Date().toISOString() };
      const tmp = path.join(this.dir, `.init-${crypto.randomUUID()}`);
      let fd;
      try {
        fd = fs.openSync(tmp, 'wx', 0o600);
        fs.writeFileSync(fd, `${JSON.stringify(header)}\n`);
        fs.fsyncSync(fd);
      } finally { if (fd !== undefined) fs.closeSync(fd); }
      fs.renameSync(tmp, this.file);
      syncDir(this.dir);
    }
    const stat = fs.statSync(this.file);
    const inode = `${stat.dev}:${stat.ino}`;
    if (this.inode && (inode !== this.inode || stat.size < this.offset)) throw usageError('USAGE_HISTORY_REPLACED');
    this.inode = inode;
    const fd = fs.openSync(this.file, 'r');
    let pending = Buffer.alloc(0);
    let position = this.offset;
    try {
      while (position < stat.size) {
        const buf = Buffer.alloc(Math.min(65536, stat.size - position));
        const read = fs.readSync(fd, buf, 0, buf.length, position);
        if (!read) throw usageError('USAGE_JOURNAL_CORRUPT');
        position += read;
        pending = Buffer.concat([pending, buf.subarray(0, read)]);
        let end;
        while ((end = pending.indexOf(10)) >= 0) {
          const line = pending.subarray(0, end);
          if (line.length > 16384) throw usageError('USAGE_JOURNAL_CORRUPT');
          let entry;
          try { entry = JSON.parse(line.toString('utf8')); } catch { throw usageError('USAGE_JOURNAL_CORRUPT'); }
          if (!this.identity) {
            if (entry.version !== 1 || !/^[a-f0-9-]{36}$/.test(entry.source_id || '') || !entry.created_at) throw usageError('USAGE_JOURNAL_CORRUPT');
            this.identity = entry;
          } else {
            const { checksum, ...payload } = entry;
            const prev = this.entries[this.entries.length - 1]?.checksum || hash(stable(this.identity));
            if (payload.sequence !== this.entries.length + 1 || payload.previous !== prev || hash(stable(payload)) !== checksum
                || payload.record?.source_id !== this.identity.source_id) throw usageError('USAGE_JOURNAL_CORRUPT');
            const current = this.records.get(payload.record.record_id);
            if (payload.record.revision !== (current?.record.revision || 0) + 1) throw usageError('USAGE_JOURNAL_CORRUPT');
            if (current?.record.data_source === 'runtime_lifecycle' && current.record.status === 'running') this.unsettled--;
            if (payload.record.data_source === 'runtime_lifecycle' && payload.record.status === 'running') this.unsettled++;
            this.entries.push(entry);
            this.records.set(payload.record.record_id, entry);
          }
          this.offset += end + 1;
          pending = pending.subarray(end + 1);
        }
        if (pending.length > 16384) throw usageError('USAGE_JOURNAL_CORRUPT');
      }
      // A torn append is diagnostic and fail-closed. Never silently discard usage.
      if (pending.length) throw usageError('USAGE_JOURNAL_TORN_WRITE');
    } finally { fs.closeSync(fd); }
  }

  upsert(recordID, build, access = {}) {
    if (!this.enabled) return null;
    try {
      return this._locked(() => {
        const previous = this.records.get(recordID);
        const old = previous?.record || null;
        const value = build(old ? JSON.parse(JSON.stringify(old)) : null);
        if (!value) return old;
        const { source_id, record_id, revision, sequence, updated_at, ...fields } = value;
        const { source_id: s, record_id: r, revision: v, sequence: q, updated_at: u, ...oldFields } = old || {};
        if (old && stable(fields) === stable(oldFields)) return old;
        const next = { ...fields, schema_version: 1, source_id: this.identity.source_id, record_id: recordID, updated_at: new Date().toISOString(),
          revision: (old?.revision || 0) + 1, sequence: this.entries.length + 1 };
        const payload = { sequence: next.sequence, previous: this.entries[this.entries.length - 1]?.checksum || hash(stable(this.identity)),
          access: previous?.access || { owner: access.owner || null, project: access.project || null }, record: next };
        const entry = { ...payload, checksum: hash(stable(payload)) };
        const line = `${JSON.stringify(entry)}\n`;
        if (Buffer.byteLength(line) > 16384) throw usageError('USAGE_RECORD_TOO_LARGE');
        const fd = fs.openSync(this.file, 'a', 0o600);
        try { fs.writeFileSync(fd, line); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        // Replay commits in-memory state only after the durable append succeeded.
        this._refresh();
        return next;
      });
    } catch (e) { this.fault(e.code || 'USAGE_WRITE_FAILED'); return null; }
  }

  sync(request = {}, access = {}, maxBytes = 256 * 1024) {
    try {
      return this._locked(() => {
        if (request.version !== 1) throw usageError('USAGE_VERSION_UNSUPPORTED');
        const limit = request.limit === undefined ? 20 : Number(request.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw usageError('USAGE_LIMIT_INVALID');
        const filter = hash(stable(access));
        let after = 0;
        if (request.cursor !== undefined && request.cursor !== null) {
          let c;
          try {
            if (typeof request.cursor !== 'string' || request.cursor.length > 1024) throw new Error();
            c = JSON.parse(Buffer.from(request.cursor, 'base64url').toString('utf8'));
          } catch { throw usageError('USAGE_CURSOR_INVALID'); }
          if (c.source !== this.identity.source_id || c.filter !== filter || !Number.isSafeInteger(c.after)
              || c.after < 0 || c.after > this.entries.length
              || c.hash !== (this.entries[c.after - 1]?.checksum || hash(stable(this.identity)))) throw usageError('USAGE_CURSOR_INVALID');
          after = c.after;
        }
        const records = [];
        let bytes = 2;
        // Bound scanned entries as well as records; unrelated owners cannot force unbounded pages.
        const scanEnd = Math.min(this.entries.length, after + 1000);
        while (after < scanEnd && records.length < limit) {
          const entry = this.entries[after];
          const allowed = (!access.owner || entry.access.owner === access.owner)
            && (!access.project || entry.access.project === access.project);
          if (allowed) {
            const size = Buffer.byteLength(JSON.stringify(entry.record)) + 1;
            if (bytes + size > maxBytes) {
              if (!records.length) throw usageError('USAGE_PAGE_TOO_SMALL');
              break;
            }
            records.push(JSON.parse(JSON.stringify(entry.record)));
            bytes += size;
          }
          after++;
        }
        const cursor = { source: this.identity.source_id, filter, after,
          hash: this.entries[after - 1]?.checksum || hash(stable(this.identity)) };
        return { version: 1, source_id: this.identity.source_id, history_start: this.identity.created_at,
          records, next_cursor: Buffer.from(JSON.stringify(cursor)).toString('base64url'),
          has_more: after < this.entries.length, high_watermark: this.entries.length, health: this.health(false) };
      });
    } catch (e) {
      if (!['USAGE_CURSOR_INVALID', 'USAGE_LIMIT_INVALID', 'USAGE_VERSION_UNSUPPORTED'].includes(e.code)) this.fault(e.code || 'USAGE_SYNC_FAILED');
      throw usageError(e.code?.startsWith('USAGE_') ? e.code : 'USAGE_SYNC_FAILED');
    }
  }

  health(refresh = true) {
    if (refresh) {
      try { this._locked(() => {}); } catch (e) { this.fault(e.code || 'USAGE_READ_FAILED'); }
    }
    return { version: 1, collection_enabled: this.enabled, status: this.lastError ? 'degraded' : 'ok', unsettled_runs: this.unsettled,
      failures: this.failures, last_error: this.lastError, history_start: this.identity?.created_at || null,
      retention: 'no_automatic_deletion' };
  }
  capability() {
    return { version: 1, status: 'partial', collection_enabled: this.enabled, revisions: true,
      claude: 'observable_calls', codex: 'turn_summary', hidden_calls: 'unobservable' };
  }
}

let defaultStore;
function getUsageStore() { return defaultStore ||= new UsageStore(); }
module.exports = { UsageStore, getUsageStore, hash, stable, usageError };
