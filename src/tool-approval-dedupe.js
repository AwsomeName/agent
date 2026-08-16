class RecentToolApprovalCache {
  constructor(options = {}) {
    this.ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : 5 * 60 * 1000;
    this.maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : 1000;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.entries = new Map();
  }

  key({ from = '', sessionID = '', toolUseID = '', approved = false } = {}) {
    return `${from}\u0000${sessionID}\u0000${toolUseID}\u0000${approved ? '1' : '0'}`;
  }

  has(payload) {
    this.prune();
    const key = this.key(payload);
    if (!this.entries.has(key)) return false;
    this.entries.set(key, this.now());
    return true;
  }

  getDecision(payload = {}) {
    this.prune();
    const approvedKey = this.key({ ...payload, approved: true });
    if (this.entries.has(approvedKey)) {
      this.entries.set(approvedKey, this.now());
      return { found: true, approved: true };
    }
    const deniedKey = this.key({ ...payload, approved: false });
    if (this.entries.has(deniedKey)) {
      this.entries.set(deniedKey, this.now());
      return { found: true, approved: false };
    }
    return { found: false, approved: null };
  }

  mark(payload) {
    this.prune();
    this.entries.set(this.key(payload), this.now());
    while (this.entries.size > this.maxEntries) {
      for (const key of this.entries.keys()) {
        this.entries.delete(key);
        break;
      }
    }
  }

  prune() {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, timestamp] of this.entries.entries()) {
      if (timestamp < cutoff) this.entries.delete(key);
    }
  }
}

module.exports = { RecentToolApprovalCache };
