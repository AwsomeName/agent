const fs = require('fs');
const path = require('path');

const DEFAULT_BLOCK_SIZE = 1024;
const STATE_VERSION = 3;

function normalizeOddHighWater(value) {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric < 0) return -1;
  return numeric % 2 === 0 ? numeric + 1 : numeric;
}

function codedError(code, message, cause = null) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function reservationError(error) {
  return codedError(
    'SEQ_RESERVATION_FAILED',
    `Unable to reserve IM sequence range: ${error.message}`,
    error
  );
}

function normalizeIdentity(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function readText(io, filePath) {
  return io.readFileSync(filePath, 'utf-8');
}

function parseState(raw) {
  const parsed = JSON.parse(raw);
  const persisted = parsed.high_water ?? parsed.seq;
  const isProvisionedFloor = parsed.version === STATE_VERSION
    && parsed.state === 'provisioned'
    && persisted === -1;
  const highWater = isProvisionedFloor ? -1 : normalizeOddHighWater(persisted);
  if (highWater < 0 && !isProvisionedFloor) {
    throw new Error('Invalid sequence high-water mark');
  }
  const identity = normalizeIdentity(parsed.agent_id);
  if (parsed.version === STATE_VERSION && !identity) {
    throw new Error('Missing sequence identity');
  }
  return {
    version: Number(parsed.version || 1),
    identity,
    highWater,
    legacy: !identity,
  };
}

function readValidStates(io, filePath) {
  const stateFiles = [filePath, filePath + '.bak', filePath + '.guard'];
  const validStates = [];
  for (const statePath of stateFiles) {
    if (!io.existsSync(statePath)) continue;
    try {
      validStates.push(parseState(readText(io, statePath)));
    } catch {}
  }
  return validStates;
}

/**
 * Persistent odd sequence allocator bound to one Agent IM identity.
 *
 * Construction is recovery-only. A new sequence domain must be created by
 * SeqStore.provision() while committing a newly paired Agent identity.
 */
class SeqStore {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.blockSize = Math.max(1, Number(options.blockSize || DEFAULT_BLOCK_SIZE));
    this.fs = options.fs || fs;
    this.logger = options.logger || console;
    this.credentialsFile = options.credentialsFile
      || path.join(path.dirname(filePath), 'credentials.json');
    this.identity = normalizeIdentity(options.identity) || this._readCredentialIdentity();
    this.seq = -1;
    this.reservedThrough = -1;
    this._recoveryError = null;

    if (!this.identity) {
      this._setRecoveryError('Agent identity is unavailable; refusing to open a sequence domain');
    } else {
      this._load();
    }
    if (this._recoveryError) throw this._recoveryError;
    try {
      this._reserveBlock();
    } catch {
      // Keep the control process alive. next() retries the reservation and
      // fails the outbound send explicitly if storage is still unavailable.
    }
  }

  static inspect(filePath, identityValue, options = {}) {
    const identity = normalizeIdentity(identityValue);
    if (!identity) return { recoverable: false, high_water: null, replicas: 0 };
    const matching = readValidStates(options.fs || fs, filePath).filter(state => (
      state.identity === identity || state.legacy
    ));
    return {
      recoverable: matching.length > 0,
      high_water: matching.length > 0
        ? Math.max(...matching.map(state => state.highWater))
        : null,
      replicas: matching.length,
    };
  }

  static provision(filePath, identityValue, options = {}) {
    const identity = normalizeIdentity(identityValue);
    if (!identity) {
      throw codedError('SEQ_PROVISION_INVALID_IDENTITY', 'Agent IM identity is required');
    }

    const io = options.fs || fs;
    const activeIdentity = normalizeIdentity(options.activeIdentity);
    const validStates = readValidStates(io, filePath);

    const matching = validStates.filter(state => (
      state.identity === identity || (state.legacy && activeIdentity === identity)
    ));
    if (matching.length > 0) {
      return {
        identity,
        status: 'existing',
        high_water: Math.max(...matching.map(state => state.highWater)),
      };
    }

    if (activeIdentity === identity) {
      throw codedError(
        'SEQ_PROVISION_IDENTITY_REUSE',
        `Sequence state for active Agent identity ${identity} is missing or corrupt; a new Agent identity is required`
      );
    }

    const writer = Object.create(SeqStore.prototype);
    writer.filePath = filePath;
    writer.fs = io;
    writer.identity = identity;
    try {
      writer._ensureParentDirectory();
      writer._writeHighWater(-1, 'provisioned');
    } catch (error) {
      throw codedError(
        'SEQ_PROVISION_FAILED',
        `Unable to provision sequence state for Agent identity ${identity}: ${error.message}`,
        error
      );
    }

    return { identity, status: 'created', high_water: -1 };
  }

  _readCredentialIdentity() {
    if (!this.fs.existsSync(this.credentialsFile)) return '';
    try {
      const credentials = JSON.parse(readText(this.fs, this.credentialsFile));
      const identity = normalizeIdentity(credentials.agent_im_user_id);
      const domainIdentity = normalizeIdentity(credentials.seq_domain_id);
      if (domainIdentity && domainIdentity !== identity) return '';
      return identity;
    } catch {
      return '';
    }
  }

  _load() {
    const stateFiles = [
      { source: 'main', path: this.filePath },
      { source: 'backup', path: this.filePath + '.bak' },
      { source: 'guard', path: this.filePath + '.guard' },
    ];
    const existing = stateFiles.filter(state => this.fs.existsSync(state.path));
    if (existing.length === 0) {
      this._setRecoveryError(
        `Sequence state is missing for active Agent identity ${this.identity}; explicit re-pairing with a new Agent identity is required`
      );
      return;
    }

    const candidates = [];
    let mainParseError = null;
    let sawIdentityMismatch = false;
    for (const state of existing) {
      try {
        const parsed = parseState(readText(this.fs, state.path));
        if (!parsed.legacy && parsed.identity !== this.identity) {
          sawIdentityMismatch = true;
          continue;
        }
        candidates.push({ ...state, ...parsed });
      } catch (error) {
        if (state.source === 'main') mainParseError = error;
      }
    }

    if (mainParseError) {
      try {
        this.fs.renameSync(this.filePath, this.filePath + '.broken');
        this._syncParentDirectory(path.dirname(this.filePath));
      } catch {}
    }

    if (candidates.length === 0) {
      const reason = sawIdentityMismatch
        ? `Sequence state belongs to a different Agent identity than ${this.identity}`
        : `Sequence state is corrupt in all available replicas for Agent identity ${this.identity}`;
      this._setRecoveryError(reason);
      return;
    }

    const recovered = candidates.reduce((highest, candidate) => (
      candidate.highWater > highest.highWater ? candidate : highest
    ));
    this.seq = recovered.highWater;
    this.reservedThrough = recovered.highWater;
    if (recovered.source !== 'main' || mainParseError || recovered.legacy) {
      this.logger.warn?.(
        `[SeqStore] Recovered high_water=${recovered.highWater} from ${recovered.source}`
      );
    }
  }

  _setRecoveryError(message, cause = null) {
    const recoveryError = codedError('SEQ_STATE_CORRUPT', message, cause);
    this.logger.error?.(`[SeqStore] ${message}; outbound messages are blocked to prevent sequence reuse`);
    this._recoveryError = recoveryError;
  }

  next() {
    if (this._recoveryError) throw this._recoveryError;
    const candidate = this.seq + 2;
    if (candidate > this.reservedThrough) {
      this._reserveBlock();
    }
    this.seq = candidate;
    return this.seq;
  }

  flush() {
    return this.reservedThrough;
  }

  snapshot() {
    return {
      current: this.seq,
      reserved_through: this.reservedThrough,
      remaining: this.reservedThrough < this.seq
        ? 0
        : Math.floor((this.reservedThrough - this.seq) / 2),
      block_size: this.blockSize,
      recovery_error: this._recoveryError?.code || '',
    };
  }

  _reserveBlock() {
    if (this._recoveryError) throw this._recoveryError;
    const highWater = this.seq + (2 * this.blockSize);
    try {
      this._writeHighWater(highWater, 'active');
      this.reservedThrough = highWater;
    } catch (error) {
      const wrapped = reservationError(error);
      this.logger.error?.(`[SeqStore] Reservation failed high_water=${highWater}: ${error.message}`);
      throw wrapped;
    }
  }

  _ensureParentDirectory() {
    const dir = path.dirname(this.filePath);
    if (!this.fs.existsSync(dir)) {
      this.fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      this._syncParentDirectory(dir);
      this._syncParentDirectory(path.dirname(dir));
    }
  }

  _writeHighWater(highWater, state = 'active') {
    this._ensureParentDirectory();
    const payload = JSON.stringify({
      version: STATE_VERSION,
      agent_id: this.identity,
      state,
      high_water: highWater,
    });
    this._writeAtomic(this.filePath + '.guard', payload);
    this._writeAtomic(this.filePath + '.bak', payload);
    this._writeAtomic(this.filePath, payload);
  }

  _writeAtomic(targetPath, payload) {
    const tmp = targetPath + '.tmp';
    let fd = null;
    try {
      fd = this.fs.openSync(tmp, 'w', 0o600);
      this.fs.writeFileSync(fd, payload, 'utf-8');
      this.fs.fsyncSync(fd);
      this.fs.closeSync(fd);
      fd = null;
      this.fs.renameSync(tmp, targetPath);
      this._syncParentDirectory(path.dirname(targetPath));
    } catch (error) {
      if (fd !== null) {
        try { this.fs.closeSync(fd); } catch {}
      }
      try { this.fs.unlinkSync(tmp); } catch {}
      throw error;
    }
  }

  _syncParentDirectory(dir) {
    let fd = null;
    try {
      fd = this.fs.openSync(dir, 'r');
      this.fs.fsyncSync(fd);
    } catch (error) {
      if (!['EINVAL', 'EISDIR', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error;
    } finally {
      if (fd !== null) {
        try { this.fs.closeSync(fd); } catch {}
      }
    }
  }
}

module.exports = {
  DEFAULT_BLOCK_SIZE,
  STATE_VERSION,
  normalizeOddHighWater,
  SeqStore,
};
