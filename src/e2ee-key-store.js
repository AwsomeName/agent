const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { E2EE_CAPABILITY, deriveKeys } = require('./e2ee-protocol');
const { withStateFileLock } = require('./state-file-lock');

const STORE_VERSION = 1;
const DEFAULT_FILE = path.join(os.homedir(), '.chatcc', 'e2ee-keys.json');
const VALID_RECORD_STATES = new Set([
  'legacy', 'pending', 'negotiating', 'verified', 'unavailable', 'repair_required',
]);

function syncDirectory(io, dir) {
  let fd = null;
  try {
    fd = io.openSync(dir, 'r');
    io.fsyncSync(fd);
  } catch (error) {
    if (!['EINVAL', 'EISDIR', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error;
  } finally {
    if (fd !== null) {
      try { io.closeSync(fd); } catch {}
    }
  }
}

class E2EEKeyStore {
  constructor(filePath = DEFAULT_FILE, options = {}) {
    this.filePath = filePath;
    this.io = options.fs || fs;
    this.now = options.now || (() => new Date().toISOString());
    this.randomUUID = options.randomUUID || crypto.randomUUID;
    this.randomBytes = options.randomBytes || crypto.randomBytes;
    this._tempSerial = 0;
  }

  _empty() {
    return { version: STORE_VERSION, clients: {} };
  }

  _writeFile(filePath, state) {
    const dir = path.dirname(filePath);
    if (!this.io.existsSync(dir)) this.io.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this._tempSerial += 1;
    const tmp = `${filePath}.${process.pid}.${this._tempSerial}.${this.randomUUID()}.tmp`;
    let fd = null;
    try {
      fd = this.io.openSync(tmp, 'w', 0o600);
      this.io.writeFileSync(fd, JSON.stringify(state, null, 2), 'utf8');
      this.io.fsyncSync(fd);
      this.io.closeSync(fd);
      fd = null;
      this.io.renameSync(tmp, filePath);
      try { this.io.chmodSync(filePath, 0o600); } catch {}
      syncDirectory(this.io, dir);
    } catch (error) {
      if (fd !== null) {
        try { this.io.closeSync(fd); } catch {}
      }
      try { this.io.unlinkSync(tmp); } catch {}
      throw error;
    }
  }

  _withMutationLock(callback) {
    return withStateFileLock(path.dirname(this.filePath), callback, { fs: this.io });
  }

  _read() {
    if (!this.io.existsSync(this.filePath)) return this._empty();
    try {
      const parsed = JSON.parse(this.io.readFileSync(this.filePath, 'utf8'));
      if (parsed?.version !== STORE_VERSION || !parsed.clients
          || typeof parsed.clients !== 'object' || Array.isArray(parsed.clients)) {
        throw new Error('invalid schema');
      }
      return parsed;
    } catch (cause) {
      const error = new Error('Agent E2EE key store is unreadable');
      error.code = 'E2EE_KEY_STORE_CORRUPT';
      error.cause = cause;
      throw error;
    }
  }

  _write(state) {
    this._writeFile(this.filePath, state);
  }

  get(clientID) {
    if (!clientID) return null;
    return this._read().clients[clientID] || null;
  }

  stateFor(clientID) {
    try {
      const record = this.get(clientID);
      if (!record) return 'legacy';
      if (record.capability !== E2EE_CAPABILITY) return 'unavailable';
      const recordState = record.state || 'unavailable';
      if (recordState === 'repair_required') return 'unavailable';
      return VALID_RECORD_STATES.has(recordState) ? recordState : 'unavailable';
    } catch (error) {
      if (error.code === 'E2EE_KEY_STORE_CORRUPT') return 'unavailable';
      throw error;
    }
  }

  stagePairing(clientID, setupCode) {
    if (!clientID) {
      const error = new Error('Cannot stage E2EE without a paired client ID');
      error.code = 'E2EE_CLIENT_ID_MISSING';
      throw error;
    }
    return this._withMutationLock(() => {
      const derived = deriveKeys(setupCode);
      const state = this._read();
      const previous = state.clients[clientID] || null;
      state.clients[clientID] = {
        state: 'pending',
        ever_verified: previous?.ever_verified === true,
        capability: E2EE_CAPABILITY,
        key_id: derived.keyID,
        app_to_agent_key: derived.appToAgentKey.toString('base64'),
        agent_to_app_key: derived.agentToAppKey.toString('base64'),
        created_at: this.now(),
        verified_at: previous?.verified_at || null,
        handshake: null,
      };
      this._write(state);
      return { keyID: derived.keyID, state: 'pending' };
    });
  }

  beginHandshake(clientID) {
    return this._withMutationLock(() => {
      const state = this._read();
      const record = state.clients[clientID];
      if (!record) return null;
      // Any record not bound to the current plaintext-HMAC handshake capability
      // must prove the key again before text-field encryption can resume.
      if (record.capability !== E2EE_CAPABILITY) {
        record.capability = E2EE_CAPABILITY;
        record.state = 'pending';
        record.handshake = null;
      }
      if (record.state === 'unavailable' || record.state === 'repair_required') return null;
      if (record.state === 'verified' && record.handshake?.challenge_app) {
        return { mode: 'ready', record };
      }
      if (record.state === 'negotiating' && record.handshake?.handshake_id
          && record.handshake?.challenge_agent) {
        return { mode: 'offer', record };
      }
      // stagePairing is an explicit, user-authorized key rotation. A pairing that
      // was verified in the past must still be allowed to negotiate the newly
      // staged key; ever_verified is only an anti-downgrade marker when no valid
      // replacement key has been staged.
      record.state = 'negotiating';
      record.handshake = {
        handshake_id: this.randomUUID(),
        challenge_agent: this.randomBytes(32).toString('base64'),
        challenge_app: null,
        offered_at: this.now(),
      };
      this._write(state);
      return { mode: 'offer', record };
    });
  }

  verifyAck(clientID, ack) {
    return this._withMutationLock(() => {
      const state = this._read();
      const record = state.clients[clientID];
      const handshake = record?.handshake;
      if (!record || record.state !== 'negotiating' || !handshake
          || ack.handshake_id !== handshake.handshake_id
          || ack.challenge_agent !== handshake.challenge_agent
          || typeof ack.challenge_app !== 'string'
          || ack.challenge_app.length < 16) {
        const error = new Error('E2EE handshake acknowledgement mismatch');
        error.code = 'E2EE_HANDSHAKE_MISMATCH';
        throw error;
      }
      handshake.challenge_app = ack.challenge_app;
      record.state = 'verified';
      record.ever_verified = true;
      record.verified_at = this.now();
      this._write(state);
      return record;
    });
  }

  fallbackUnverifiedNegotiation(clientID, handshakeID) {
    return this._withMutationLock(() => {
      const state = this._read();
      const record = state.clients[clientID];
      if (!record || record.state !== 'negotiating'
          || record.handshake?.handshake_id !== handshakeID) return false;
      record.state = 'unavailable';
      record.unavailable_reason = 'handshake_timeout';
      this._write(state);
      return true;
    });
  }

  markUnavailable(clientID, reason = 'key_error') {
    return this._withMutationLock(() => {
      const state = this._read();
      const record = state.clients[clientID];
      if (!record) return false;
      record.state = 'unavailable';
      record.unavailable_reason = reason;
      record.ever_verified = record.ever_verified === true;
      this._write(state);
      return true;
    });
  }

  removeClient(clientID) {
    return this._withMutationLock(() => {
      const state = this._read();
      const existed = !!state.clients[clientID];
      if (existed) {
        delete state.clients[clientID];
        this._write(state);
      }
      return existed;
    });
  }

  retryPendingCleanup() {
    return [];
  }

  keyMaterial(record, direction) {
    if (!record) return null;
    const encoded = direction === 'app_to_agent'
      ? record.app_to_agent_key
      : record.agent_to_app_key;
    const key = Buffer.from(String(encoded || ''), 'base64');
    return key.length === 32 ? key : null;
  }

  handshakeMatches(clientID, handshakeID, requiredState) {
    try {
      const record = this.get(clientID);
      return !!record
        && record.state === requiredState
        && record.handshake?.handshake_id === handshakeID;
    } catch {
      return false;
    }
  }
}

let defaultStore = null;
function getDefaultE2EEKeyStore() {
  if (!defaultStore) defaultStore = new E2EEKeyStore();
  return defaultStore;
}

module.exports = {
  STORE_VERSION,
  DEFAULT_FILE,
  VALID_RECORD_STATES,
  E2EEKeyStore,
  getDefaultE2EEKeyStore,
};
