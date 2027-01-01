const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { withStateFileLock } = require('../state-file-lock');
const { errorResult, failure, known } = require('./wire');

const DAY = 86400000;
const LIMIT = 4096;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function commit(file, records) {
  const tmp = file + '.' + crypto.randomUUID();
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(records));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    if (process.platform !== 'win32') {
      const dir = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

// This job receives only digests, timestamps and result identifiers. A worker
// restart between reserve and settle leaves a durable unknown outcome.
function transact({ stateDir, now, key, hash, outcome }) {
  const dir = path.join(stateDir, 'thread-receipts');
  const file = path.join(dir, 'receipts.json');
  if (!key && !fs.existsSync(file)) return null;
  return withStateFileLock(dir, () => {
    let records;
    try {
      records = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      records = [];
    }
    const live = records.filter(row => {
      if (!row.key || !row.hash || !Number.isFinite(row.at)) throw failure('INTERNAL');
      return row.at > now - DAY;
    });
    const existing = key && live.find(row => row.key === key);
    if (existing && existing.hash !== hash) return { error: { code: 'BAD_REQUEST' } };
    if (outcome) {
      if (!existing || existing.outcome) throw failure('OUTCOME_UNKNOWN');
      existing.outcome = outcome;
      existing.at = now;
    } else if (existing) {
      return existing.outcome || { error: { code: 'OUTCOME_UNKNOWN' } };
    } else if (key) {
      if (live.length >= LIMIT) return { error: { code: 'INTERNAL', retryable: true } };
      live.push({ key, hash, at: now });
    }
    if (key || live.length !== records.length) commit(file, live);
    return null;
  });
}

class Receipts {
  constructor(stateDir, worker, now) {
    this.pending = new Map();
    this.update = async fields => {
      const payload = { stateDir, now: now(), ...fields };
      return worker ? worker.run('thread_receipts', payload) : transact(payload);
    };
    if (worker) {
      const prune = () => this.update({}).catch(() => console.warn('[Threads] RECEIPT_CLEANUP_FAILED'));
      this.timer = setInterval(prune, 3600000);
      this.timer.unref?.();
    }
  }

  send(client, args, submit) {
    const key = digest([client, args.clientMessageId]);
    const hash = digest(args);
    const current = this.pending.get(key);
    if (current) {
      if (current.hash !== hash) throw failure('BAD_REQUEST');
      return current.promise;
    }
    const promise = this.execute(key, hash, submit).finally(() => this.pending.delete(key));
    this.pending.set(key, { hash, promise });
    return promise;
  }

  async execute(key, hash, submit) {
    let result = await this.update({ key, hash });
    if (!result) {
      try {
        const { thread_id, turn_id, delivery } = await submit();
        if (typeof thread_id !== 'string' || !thread_id || typeof turn_id !== 'string' || !turn_id
            || !['started', 'steered'].includes(delivery)) throw failure('OUTCOME_UNKNOWN');
        result = { data: { thread_id, turn_id, delivery } };
      } catch (error) {
        result = { error: errorResult(known(error) ? error : failure('OUTCOME_UNKNOWN')) };
      }
      try { await this.update({ key, hash, outcome: result }); }
      catch { throw failure('OUTCOME_UNKNOWN'); }
    }
    if (result.error) throw result.error;
    return result.data;
  }
}

module.exports = { Receipts, transact };
