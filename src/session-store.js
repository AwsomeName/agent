const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hydrateSessionRuntime } = require('./runtime-session');

function normalizeSessionID(value) {
  return String(value || '').trim();
}

function hasUsableWorkspace(session = {}) {
  return !!String(session.workspacePath || '').trim();
}

function normalizeSessionData(session = {}) {
  const next = hydrateSessionRuntime(session);
  if (typeof next.workspacePath === 'string') {
    next.workspacePath = next.workspacePath.trim();
  }
  if (typeof next.workspaceID === 'string') {
    next.workspaceID = next.workspaceID.trim();
  }
  if (typeof next.projectMode === 'string') {
    next.projectMode = next.projectMode.trim();
  }
  if (next.projectMode === 'remote_workspace') {
    next.workspaceRestricted = true;
  }
  return next;
}

class SessionStore {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.maxSessions = options.maxSessions || 50;
    this.ttlDays = options.ttlDays || 30;
    this.data = Object.create(null);
    this._flushTimer = null;
    this._flushDelayMs = options.flushDelayMs ?? 2000;
    this._fs = options.fsPromises || fs.promises;
    this._writeAttempts = Math.max(1, Number(options.writeAttempts || 3));
    this._retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? 50));
    this._writeTail = Promise.resolve(true);
    this._version = 0;
    this._persistedVersion = 0;
    this._lastWriteError = null;
    this._tmpPath = `${this.filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    this._shuttingDown = false;
    this._shutdownComplete = false;
    this._shutdownPromise = null;

    this._load();
    this._cleanup();
  }

  _load() {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        // L1: use a prototype-less object so session_id like '__proto__' is harmless
        const safe = Object.create(null);
        let changed = false;
        for (const key of Object.keys(parsed)) {
          const normalizedKey = normalizeSessionID(key);
          const session = normalizeSessionData(parsed[key]);
          if (!normalizedKey || !hasUsableWorkspace(session)) {
            changed = true;
            continue;
          }
          if (safe[normalizedKey]) {
            const existingTs = safe[normalizedKey].lastActiveAt || safe[normalizedKey].createdAt || 0;
            const nextTs = session.lastActiveAt || session.createdAt || 0;
            if (nextTs <= existingTs) {
              changed = true;
              continue;
            }
          }
          safe[normalizedKey] = session;
          if (normalizedKey !== key) changed = true;
        }
        this.data = safe;
        if (changed) {
          this._version += 1;
          this._scheduleFlush();
        }
      }
    } catch {
      try {
        fs.renameSync(this.filePath, this.filePath + '.broken');
        console.warn('[SessionStore] Corrupted file renamed to .broken');
      } catch {}
    }
  }

  _cleanup() {
    const now = Date.now();
    const ttlMs = this.ttlDays * 86400000;
    let changed = false;

    for (const [id, sess] of Object.entries(this.data)) {
      const lastActive = sess.lastActiveAt || sess.createdAt || 0;
      if (now - lastActive > ttlMs) {
        delete this.data[id];
        changed = true;
      }
    }

    const entries = Object.entries(this.data);
    if (entries.length > this.maxSessions) {
      entries.sort((a, b) => (a[1].lastActiveAt || a[1].createdAt || 0) - (b[1].lastActiveAt || b[1].createdAt || 0));
      const toRemove = entries.length - this.maxSessions;
      for (let i = 0; i < toRemove; i++) {
        delete this.data[entries[i][0]];
      }
      changed = true;
    }

    if (changed) {
      this._version += 1;
      this.flush();
    }
  }

  get(sessionID) {
    return this.data[sessionID];
  }

  set(sessionID, data) {
    if (this._shutdownComplete) {
      console.warn('[SessionStore] Ignored set after shutdown completed');
      return false;
    }
    const normalizedSessionID = normalizeSessionID(sessionID);
    if (!normalizedSessionID) {
      console.warn('[SessionStore] Ignored session with empty id');
      return;
    }
    const session = normalizeSessionData(data);
    if (!hasUsableWorkspace(session)) {
      console.warn(`[SessionStore] Ignored session ${normalizedSessionID} with empty workspace`);
      return;
    }
    this.data[normalizedSessionID] = session;
    this._version += 1;

    const entries = Object.entries(this.data);
    if (entries.length > this.maxSessions) {
      entries.sort((a, b) => (a[1].lastActiveAt || a[1].createdAt || 0) - (b[1].lastActiveAt || b[1].createdAt || 0));
      delete this.data[entries[0][0]];
      console.log(`[SessionStore] Evicted oldest session ${entries[0][0]}`);
    }

    this._scheduleFlush();
    return true;
  }

  async delete(sessionID) {
    if (this._shutdownComplete) return false;
    if (sessionID in this.data) {
      delete this.data[sessionID];
      this._version += 1;
      // Deletes must be durable immediately. If the agent is restarted before
      // the normal debounced flush fires, a removed chat session can reappear
      // from the old sessions.json on the next sync.
      return await this.flush();
    }
    return false;
  }

  getAll() {
    return { ...this.data };
  }

  flush(options = {}) {
    if (this._shutdownComplete && options.allowDuringShutdown !== true) {
      return Promise.resolve(this._persistedVersion >= this._version);
    }
    const scheduleRetry = options.scheduleRetry !== false && !this._shuttingDown;
    const attempts = Math.max(1, Number(options.attempts || this._writeAttempts));
    const retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? this._retryDelayMs));
    const deadlineAt = Number(options.deadlineAt || 0);
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    const version = this._version;
    const snapshot = JSON.stringify(this.data, null, 2);
    const write = this._writeTail.then(() => this._writeSnapshotWithRetry(snapshot, version, {
      attempts,
      retryDelayMs,
      deadlineAt,
    }));
    this._writeTail = write.catch((error) => {
      this._recordWriteError(error, version);
      console.warn('[SessionStore] Write failed:', error.message, error.stack);
      if (scheduleRetry && !this._shuttingDown) this._scheduleFlush();
      return false;
    });
    return this._writeTail;
  }

  flushForShutdown(options = {}) {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._shuttingDown = true;
    this._clearFlushTimer();

    const attempts = Math.max(1, Number(options.attempts || this._writeAttempts));
    const retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? this._retryDelayMs));
    const timeoutMs = Math.max(1, Number(options.timeoutMs || 5000));
    const deadlineAt = Date.now() + timeoutMs;

    this._shutdownPromise = (async () => {
      while (true) {
        const queuedWrite = this.flush({
          scheduleRetry: false,
          attempts,
          retryDelayMs,
          deadlineAt,
          allowDuringShutdown: true,
        });
        const result = await queuedWrite;

        // A mutation or flush can be queued while an older disk operation is
        // awaited. Shutdown is complete only after the actual tail is stable.
        if (queuedWrite !== this._writeTail) continue;
        if (result && this._persistedVersion >= this._version) return true;
        return false;
      }
    })().finally(() => {
      this._clearFlushTimer();
      this._shutdownComplete = true;
    });
    return this._shutdownPromise;
  }

  _scheduleFlush() {
    if (this._shuttingDown || this._shutdownComplete) return;
    if (this._flushTimer) clearTimeout(this._flushTimer);
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flush();
    }, this._flushDelayMs);
    this._flushTimer.unref?.();
  }

  _clearFlushTimer() {
    if (!this._flushTimer) return;
    clearTimeout(this._flushTimer);
    this._flushTimer = null;
  }

  _recordWriteError(error, version) {
    this._lastWriteError = {
      message: error.message,
      code: error.code || 'SESSION_STORE_WRITE_FAILED',
      at: Date.now(),
      version,
    };
  }

  async _writeSnapshotWithRetry(snapshot, version, options = {}) {
    const attempts = Math.max(1, Number(options.attempts || 1));
    const retryDelayMs = Math.max(0, Number(options.retryDelayMs || 0));
    const deadlineAt = Number(options.deadlineAt || 0);
    let lastError;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await this._writeSnapshot(snapshot, version);
      } catch (error) {
        lastError = error;
        if (attempt >= attempts) break;
        if (deadlineAt > 0 && Date.now() >= deadlineAt) break;
        if (retryDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        }
      }
    }
    throw lastError;
  }

  async _writeSnapshot(snapshot, version) {
    const dir = path.dirname(this.filePath);
    const tmp = this._tmpPath;
    let handle;
    try {
      await this._fs.mkdir(dir, { recursive: true, mode: 0o700 });
      handle = await this._fs.open(tmp, 'w', 0o600);
      await handle.writeFile(snapshot, 'utf-8');
      await handle.sync();
      await handle.close();
      handle = null;
      await this._fs.rename(tmp, this.filePath);
      await this._syncParentDirectory(dir);
      this._persistedVersion = Math.max(this._persistedVersion, version);
      this._lastWriteError = null;
      return true;
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await this._fs.unlink(tmp).catch(() => {});
      throw error;
    }
  }

  async _syncParentDirectory(dir) {
    let handle;
    try {
      handle = await this._fs.open(dir, 'r');
    } catch (error) {
      throw error;
    }

    let syncError = null;
    try {
      await handle.sync();
    } catch (error) {
      const unsupported = ['EINVAL', 'EISDIR', 'ENOTSUP'].includes(error.code)
        || (process.platform === 'win32' && error.code === 'EPERM');
      if (!unsupported) syncError = error;
    }

    let closeError = null;
    try {
      await handle.close();
    } catch (error) {
      closeError = error;
    }

    if (syncError) {
      if (closeError) syncError.directoryCloseError = closeError;
      throw syncError;
    }
    if (closeError) throw closeError;
  }

  persistenceStatus() {
    return {
      version: this._version,
      persistedVersion: this._persistedVersion,
      pending: this._persistedVersion < this._version,
      lastError: this._lastWriteError ? { ...this._lastWriteError } : null,
    };
  }
}

module.exports = { SessionStore };
