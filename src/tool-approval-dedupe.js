class RecentToolApprovalCache {
  constructor(options = {}) {
    this.ttlMs = Number.isFinite(options.ttlMs) ? options.ttlMs : 5 * 60 * 1000;
    this.maxEntries = Number.isFinite(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : 1000;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.entries = new Map();
  }

  key({ from = '', sessionID = '', toolUseID = '' } = {}) {
    return `${from}\u0000${sessionID}\u0000${toolUseID}`;
  }

  has(payload) {
    this.prune();
    const key = this.key(payload);
    const receipt = this.entries.get(key);
    if (!receipt || receipt.kind === 'terminal' || receipt.approved !== payload.approved) return false;
    receipt.timestamp = this.now();
    this.entries.delete(key);
    this.entries.set(key, receipt);
    return true;
  }

  getDecision(payload = {}) {
    this.prune();
    const key = this.key(payload);
    const receipt = this.entries.get(key);
    if (receipt) {
      receipt.timestamp = this.now();
      this.entries.delete(key);
      this.entries.set(key, receipt);
      return {
        found: true,
        ...(receipt.kind === 'terminal' ? { terminal: true } : {}),
        approved: receipt.approved,
        ...(receipt.result ? { result: receipt.result } : {}),
      };
    }
    return { found: false, approved: null };
  }

  mark(payload) {
    this.prune();
    const key = this.key(payload);
    this.entries.delete(key);
    this.entries.set(key, {
      kind: 'decision',
      approved: payload.approved === true,
      result: payload.result || null,
      timestamp: this.now(),
    });
    this.trim();
  }

  markTerminal(payload) {
    this.prune();
    const key = this.key(payload);
    this.entries.delete(key);
    this.entries.set(key, {
      kind: 'terminal',
      approved: null,
      result: payload.result || null,
      timestamp: this.now(),
    });
    this.trim();
  }

  trim() {
    while (this.entries.size > this.maxEntries) {
      for (const key of this.entries.keys()) {
        this.entries.delete(key);
        break;
      }
    }
  }

  prune() {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, receipt] of this.entries.entries()) {
      if (receipt.timestamp < cutoff) this.entries.delete(key);
    }
  }
}

module.exports = { RecentToolApprovalCache };
