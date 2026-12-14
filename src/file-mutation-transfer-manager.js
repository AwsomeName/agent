const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  canonicalizeJCS,
  validateOperationIdentity,
} = require('./file-mutation-fingerprint');

const TRANSFER_REQUEST_TYPES = Object.freeze([
  'file_mutation_begin_request',
  'file_mutation_chunk_request',
  'file_mutation_status_request',
  'file_mutation_commit_request',
  'file_mutation_abort_request',
]);
const RESPONSE_BY_REQUEST = Object.freeze({
  file_mutation_begin_request: 'file_mutation_begin_response',
  file_mutation_chunk_request: 'file_mutation_chunk_response',
  file_mutation_status_request: 'file_mutation_status_response',
  file_mutation_commit_request: 'file_mutation_commit_response',
  file_mutation_abort_request: 'file_mutation_abort_response',
});
const COMMON_FIELDS = Object.freeze([
  'cc_type',
  'v',
  'min_v',
  'sender',
  'mutation_v',
  'request_id',
  'trace_id',
  'operation_id',
  'operation_created_at',
  'operation_expires_at',
  'transfer_id',
  'agent_id',
  'authorization_scope',
  'session_id',
  'workspace_id',
  'workspace_path',
  'path',
]);
const FIELDS_BY_REQUEST = Object.freeze({
  file_mutation_begin_request: [
    'operation_fingerprint',
    'operation',
    'encoding',
    'total_bytes',
    'content_sha256',
    'expected_sha256',
    'expected_file_identity',
    'overwrite',
    'chunk_size',
    'chunk_count',
  ],
  file_mutation_chunk_request: [
    'operation_fingerprint',
    'chunk_index',
    'chunk_count',
    'decoded_bytes',
    'chunk_sha256',
    'content_base64',
  ],
  file_mutation_status_request: ['operation_fingerprint'],
  file_mutation_commit_request: ['operation_fingerprint'],
  file_mutation_abort_request: ['operation_fingerprint'],
});
const TRANSFER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const CHUNK_BYTES = 4096;
const MAX_CHUNKS = 512;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_MARKDOWN_BYTES = 256 * 1024;
const TRANSFER_TTL_MS = 10 * 60 * 1000;
const OPERATION_SKEW_MS = 5 * 60 * 1000;
const TOMBSTONE_TTL_MS = 30 * 60 * 1000;
const MAX_TRANSFERS_PER_CLIENT = 2;
const MAX_TRANSFERS_GLOBAL = 8;
const MAX_STAGED_PER_CLIENT = 4 * 1024 * 1024;
const MAX_STAGED_GLOBAL = 16 * 1024 * 1024;

function codedError(code, message, options = {}) {
  const error = new Error(message);
  error.code = code;
  error.retryable = options.retryable === true;
  error.diskState = options.diskState || 'unchanged';
  error.state = options.state || 'unknown';
  return error;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function strictBase64(value) {
  if (typeof value !== 'string'
    || value.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw codedError('FILE_ENCODING_INVALID', 'content_base64 is not canonical Base64');
  }
  return Buffer.from(value, 'base64');
}

function validateID(value, name) {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > 128) {
    throw codedError('FILE_INVALID_REQUEST', `${name} is invalid`);
  }
}

function validateTransferEnvelope(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || !TRANSFER_REQUEST_TYPES.includes(data.cc_type)) {
    throw codedError('FILE_INVALID_REQUEST', 'File transfer request is invalid');
  }
  validateID(data.request_id, 'request_id');
  validateID(data.trace_id, 'trace_id');
  validateID(data.agent_id, 'agent_id');
  if (data.mutation_v === 1) validateID(data.session_id, 'session_id');
  validateID(data.workspace_id, 'workspace_id');
  validateOperationIdentity(data);
  if (data.workspace_path !== undefined
    && (typeof data.workspace_path !== 'string' || !data.workspace_path)) {
    throw codedError('FILE_INVALID_REQUEST', 'workspace_path is invalid');
  }
  if (data.v !== 2 || data.min_v !== 2 || ![1, 3].includes(data.mutation_v)) {
    throw codedError('FILE_INVALID_REQUEST', 'File transfer protocol version is invalid');
  }
  if (data.sender !== undefined
    && (!data.sender || typeof data.sender !== 'object' || Array.isArray(data.sender))) {
    throw codedError('FILE_INVALID_REQUEST', 'File transfer sender envelope is invalid');
  }
  const allowed = new Set([...COMMON_FIELDS, ...FIELDS_BY_REQUEST[data.cc_type]]);
  for (const field of Object.keys(data)) {
    if (!allowed.has(field)) {
      throw codedError('FILE_INVALID_REQUEST', `Unexpected file transfer field: ${field}`);
    }
  }
  if (!TRANSFER_ID_RE.test(data.transfer_id || '')) {
    throw codedError('FILE_INVALID_REQUEST', 'transfer_id must be a canonical UUID v4');
  }
  if (data.mutation_v === 3) {
    if (data.authorization_scope !== 'paired_workspace_markdown'
      || data.session_id !== undefined
      || typeof data.path !== 'string' || !data.path
      || typeof data.workspace_path !== 'string' || !data.workspace_path
      || data.operation !== undefined && data.operation !== 'write'
      || path.isAbsolute(data.path)
      || path.normalize(data.path) !== data.path
      || path.extname(data.path).toLowerCase() !== '.md') {
      throw codedError('FILE_INVALID_REQUEST', 'Markdown transfer authorization is invalid');
    }
  } else if (data.authorization_scope !== undefined) {
    throw codedError('FILE_INVALID_REQUEST', 'Session transfer forbids authorization_scope');
  } else if (data.cc_type !== 'file_mutation_begin_request' && data.path !== undefined) {
    throw codedError('FILE_INVALID_REQUEST', 'Unexpected file transfer field: path');
  }
  if (data.cc_type === 'file_mutation_begin_request') {
    if (!['write', 'create_file'].includes(data.operation)
      || !['utf8', 'binary'].includes(data.encoding)
      || !Number.isInteger(data.total_bytes)
      || data.total_bytes < (data.mutation_v === 3 ? 0 : 1)
      || data.total_bytes > (data.mutation_v === 3 ? MAX_MARKDOWN_BYTES : MAX_FILE_BYTES)
      || data.chunk_size !== CHUNK_BYTES
      || data.chunk_count !== Math.ceil(data.total_bytes / CHUNK_BYTES)
      || data.chunk_count > (data.mutation_v === 3 ? 64 : MAX_CHUNKS)
      || !SHA256_RE.test(data.content_sha256 || '')) {
      throw codedError('FILE_INVALID_REQUEST', 'File transfer begin metadata is invalid');
    }
    if (data.operation === 'write') {
      if (!SHA256_RE.test(data.expected_sha256 || '') || data.overwrite !== undefined
        || (data.mutation_v === 3
          && (!SHA256_RE.test(data.expected_file_identity || '')
            || data.encoding !== 'utf8'))) {
        throw codedError('FILE_INVALID_REQUEST', 'Write transfer precondition is invalid');
      }
    } else if (data.overwrite !== false || data.expected_sha256 !== undefined) {
      throw codedError('FILE_INVALID_REQUEST', 'Create transfer precondition is invalid');
    }
    if (data.mutation_v === 3 && !SHA256_RE.test(data.operation_fingerprint || '')) {
      throw codedError('FILE_INVALID_REQUEST', 'Markdown begin fingerprint is invalid');
    }
    if (data.mutation_v === 1 && data.operation_fingerprint !== undefined) {
      throw codedError('FILE_INVALID_REQUEST', 'Session begin forbids operation_fingerprint');
    }
  } else {
    if (!SHA256_RE.test(data.operation_fingerprint || '')) {
      throw codedError('FILE_INVALID_REQUEST', 'operation_fingerprint is invalid');
    }
    if (data.cc_type === 'file_mutation_chunk_request') {
      if (!Number.isInteger(data.chunk_index)
        || data.chunk_index < 0
        || !Number.isInteger(data.chunk_count)
        || data.chunk_count < 1
        || data.chunk_count > (data.mutation_v === 3 ? 64 : MAX_CHUNKS)
        || !Number.isInteger(data.decoded_bytes)
        || data.decoded_bytes < 1
        || data.decoded_bytes > CHUNK_BYTES
        || !SHA256_RE.test(data.chunk_sha256 || '')) {
        throw codedError('FILE_INVALID_REQUEST', 'File transfer chunk metadata is invalid');
      }
    }
  }
}

async function syncDirectory(io, directory) {
  let handle = null;
  let primary = null;
  try {
    handle = await io.open(directory, 'r');
    await handle.sync();
  } catch (error) {
    primary = error;
  }
  try {
    await handle?.close();
  } catch (error) {
    if (!primary) primary = error;
  }
  if (primary) throw primary;
}

async function writeDurably(io, target, bytes) {
  const directory = path.dirname(target);
  const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let handle = null;
  try {
    handle = await io.open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    await io.rename(temporary, target);
    await syncDirectory(io, directory);
  } catch (error) {
    await handle?.close().catch(() => {});
    await io.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function ranges(indexes, count, includePresent) {
  const selected = [];
  const set = new Set(indexes);
  for (let index = 0; index < count; index += 1) {
    if (set.has(index) === includePresent) selected.push(index);
  }
  const result = [];
  for (const index of selected) {
    const tail = result[result.length - 1];
    if (tail && tail[1] + 1 === index) tail[1] = index;
    else result.push([index, index]);
  }
  return result;
}

function terminalResult(operation) {
  if (!operation || operation.state !== 'receipt' || operation.status !== 'ok') return null;
  return operation.result || null;
}

class FileMutationTransferManager {
  constructor(options = {}) {
    if (!options.executor) throw new TypeError('executor is required');
    if (!options.stateStore) throw new TypeError('stateStore is required');
    this.executor = options.executor;
    this.stateStore = options.stateStore;
    this.sessions = options.sessions;
    this.pairedClientIDs = options.pairedClientIDs;
    this.agentID = options.agentID;
    this.stateDir = options.stateDir;
    this.io = options.fsPromises || fs.promises;
    this.now = options.now || Date.now;
    this.tails = new Map();
    this.shuttingDown = false;
  }

  async initialize() {
    await this.io.mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    await syncDirectory(this.io, path.dirname(this.stateDir));
    await this._recoverCommittingManifests();
  }

  async handle(from, data) {
    try {
      validateTransferEnvelope(data);
    } catch (error) {
      return this._error(data, error, true);
    }
    const queueKey = data.cc_type === 'file_mutation_begin_request'
      ? '__begin_capacity__'
      : data.transfer_id;
    const run = this._enqueue(queueKey, () => this._handleLocked(from, data));
    try {
      return await run;
    } catch (error) {
      return this._error(data, error, false);
    }
  }

  _enqueue(queueKey, action) {
    const previous = this.tails.get(queueKey) || Promise.resolve();
    const run = previous.catch(() => {}).then(action);
    const tail = run.catch(() => {});
    this.tails.set(queueKey, tail);
    tail.finally(() => {
      if (this.tails.get(queueKey) === tail) this.tails.delete(queueKey);
    });
    return run;
  }

  async shutdown() {
    this.shuttingDown = true;
    await Promise.allSettled([...this.tails.values()]);
  }

  async _handleLocked(from, data) {
    if (this.shuttingDown) {
      throw codedError('FILE_MUTATION_UNAVAILABLE', 'File transfer service is shutting down');
    }
    const session = await this._authorize(from, data);
    await this._cleanupTombstones();
    if (data.cc_type !== 'file_mutation_begin_request') {
      const receipt = this._receiptFor(from, data);
      if (receipt) {
        await this._reconcileReceipt(data, receipt);
        return this._fromReceipt(data, receipt);
      }
    }
    switch (data.cc_type) {
      case 'file_mutation_begin_request':
        return this._begin(from, data, session);
      case 'file_mutation_chunk_request':
        return this._chunk(from, data);
      case 'file_mutation_status_request':
        return this._status(from, data);
      case 'file_mutation_commit_request':
        return this._commit(from, data);
      case 'file_mutation_abort_request':
        return this._abort(from, data);
      default:
        throw codedError('FILE_INVALID_REQUEST', 'Unsupported file transfer request');
    }
  }

  async _authorize(from, data) {
    if (!this.pairedClientIDs?.has(from)
      || data.agent_id !== this.agentID) {
      throw codedError('FILE_WORKSPACE_DENIED', 'File transfer sender is not authorized');
    }
    if (data.mutation_v === 3) {
      return this.executor.authorizeTransferRequest({
        ...data,
        operation: 'write',
        encoding: 'utf8',
      }, {
        actualSender: from,
        agentID: this.agentID,
      });
    }
    const session = this.sessions?.get(data.session_id);
    if (!session
      || session.clientID !== from
      || session.workspaceID !== data.workspace_id
      || session.projectMode !== 'remote_workspace'
      || session.workspaceRestricted !== true) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Remote workspace Session binding is invalid');
    }
    return session;
  }

  _authorization(from, data) {
    if (data.mutation_v === 3) {
      return {
        actual_sender: from,
        agent_id: data.agent_id,
        scope: 'paired_workspace_markdown',
        workspace_id: data.workspace_id,
        workspace_path: data.workspace_path,
      };
    }
    return {
      actual_sender: from,
      agent_id: data.agent_id,
      session_id: data.session_id,
      workspace_id: data.workspace_id,
    };
  }

  _operationKey(from, data) {
    const domain = sha256(Buffer.from(
      canonicalizeJCS(this._authorization(from, data)),
      'utf8'
    ));
    return `${domain}:${data.operation_id}`;
  }

  _receiptFor(from, data) {
    const operation = this.stateStore.getOperation(this._operationKey(from, data));
    if (!operation || operation.state !== 'receipt') return null;
    const requestedFingerprint = data.operation_fingerprint;
    if (requestedFingerprint && operation.fingerprint_sha256 !== requestedFingerprint) {
      throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Operation fingerprint differs');
    }
    return operation;
  }

  async _begin(from, data) {
    const logical = this._logicalRequest(data);
    const preview = await this.executor.prepareTransfer(logical, {
      actualSender: from,
      agentID: this.agentID,
    });
    if (preview.terminal) {
      if (preview.terminal.replayed && preview.terminal.status === 'ok') {
        return this._committed(data, preview.terminal.result || {
          operation: preview.terminal.operation,
          path: preview.terminal.path,
          kind: preview.terminal.kind,
          size: preview.terminal.size,
          sha256: preview.terminal.sha256,
          previous_sha256: preview.terminal.previous_sha256,
        });
      }
      return this._error(data, preview.terminal, false);
    }
    if (data.mutation_v === 3 && data.operation_fingerprint !== preview.fingerprint) {
      throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Markdown begin fingerprint differs');
    }
    const now = Number(this.now());
    const expiresAt = Math.min(now + TRANSFER_TTL_MS, data.operation_expires_at + OPERATION_SKEW_MS);
    if (expiresAt <= now) {
      throw codedError('FILE_OPERATION_EXPIRED', 'File mutation operation has expired', {
        state: 'expired',
      });
    }
    const existing = await this._load(data.transfer_id, { allowMissing: true });
    if (existing) {
      this._assertManifest(existing, from, data, preview.fingerprint);
      if (existing.state === 'aborted') {
        const error = codedError('FILE_TRANSFER_ABORTED', 'File transfer was aborted', {
          state: 'aborted',
        });
        error.replayed = true;
        throw error;
      }
      if (existing.state === 'expired') {
        throw codedError('FILE_TRANSFER_EXPIRED', 'File transfer expired', {
          state: 'expired',
        });
      }
      if (['conflict', 'uncertain', 'not_applied'].includes(existing.state)) {
        return this._terminalStateResponse(data, existing);
      }
      return this._beginResponse(data, existing);
    }
    await this._assertCapacity(from, data.total_bytes);
    const directory = this._transferDirectory(data.transfer_id);
    try {
      await this.io.mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const raced = await this._load(data.transfer_id);
      this._assertManifest(raced, from, data, preview.fingerprint);
      return this._beginResponse(data, raced);
    }
    await syncDirectory(this.io, this.stateDir);
    const manifest = {
      version: 1,
      transfer_id: data.transfer_id,
      sender: from,
      authorization: this._authorization(from, data),
      operation_key: preview.operationKey,
      operation_fingerprint: preview.fingerprint,
      logical_request: logical,
      accepted_at: now,
      expires_at: expiresAt,
      state: data.chunk_count === 0 ? 'ready' : 'receiving',
      received: {},
      tombstone_expires_at: null,
    };
    await this._save(manifest);
    return this._beginResponse(data, manifest);
  }

  async _chunk(from, data) {
    const manifest = await this._activeManifest(from, data);
    if (!['receiving', 'ready'].includes(manifest.state)) {
      return this._terminalStateResponse(data, manifest);
    }
    if (data.chunk_count !== manifest.logical_request.chunk_count
      || data.chunk_index >= data.chunk_count) {
      throw codedError('FILE_CHUNK_CONFLICT', 'Chunk index/count differs from begin metadata', {
        state: manifest.state,
      });
    }
    const expectedBytes = data.chunk_index === data.chunk_count - 1
      ? manifest.logical_request.total_bytes - (data.chunk_index * CHUNK_BYTES)
      : CHUNK_BYTES;
    const bytes = strictBase64(data.content_base64);
    if (bytes.length !== data.decoded_bytes
      || bytes.length !== expectedBytes
      || sha256(bytes) !== data.chunk_sha256) {
      throw codedError('FILE_CHUNK_CONFLICT', 'Chunk content differs from declared metadata', {
        state: manifest.state,
      });
    }
    const key = String(data.chunk_index);
    const prior = manifest.received[key];
    if (prior) {
      if (prior.bytes !== bytes.length || prior.sha256 !== data.chunk_sha256) {
        throw codedError('FILE_CHUNK_CONFLICT', 'Chunk index already contains different bytes', {
          state: manifest.state,
        });
      }
      return this._chunkResponse(data, manifest, false, true);
    }
    await writeDurably(this.io, this._chunkPath(data.transfer_id, data.chunk_index), bytes);
    manifest.received[key] = { bytes: bytes.length, sha256: data.chunk_sha256 };
    manifest.state = Object.keys(manifest.received).length === manifest.logical_request.chunk_count
      ? 'ready'
      : 'receiving';
    await this._save(manifest);
    return this._chunkResponse(data, manifest, true, false);
  }

  async _status(from, data) {
    const manifest = await this._activeManifest(from, data, { allowTerminal: true });
    if (manifest.state === 'committing') {
      return this._resumeCommitting(from, data, manifest);
    }
    return this._statusResponse(data, manifest, manifest.state !== 'receiving'
      && manifest.state !== 'ready'
      && manifest.state !== 'committing');
  }

  async _commit(from, data) {
    const manifest = await this._activeManifest(from, data, { allowTerminal: true });
    if (manifest.state === 'committed') return this._committed(data, manifest.result, true);
    if (manifest.state === 'aborted') {
      throw codedError('FILE_TRANSFER_ABORTED', 'File transfer was aborted', {
        state: 'aborted',
      });
    }
    if (manifest.state === 'committing') {
      return this._resumeCommitting(from, data, manifest);
    }
    if (['conflict', 'uncertain', 'not_applied'].includes(manifest.state)) {
      return this._terminalStateResponse(data, manifest);
    }
    const indexes = Object.keys(manifest.received).map(Number).sort((a, b) => a - b);
    if (indexes.length !== manifest.logical_request.chunk_count) {
      const error = codedError('FILE_CHUNKS_MISSING', 'File transfer has missing chunks', {
        retryable: true,
        state: 'receiving',
      });
      error.missingRanges = ranges(indexes, manifest.logical_request.chunk_count, false);
      throw error;
    }
    const content = await this._assembledContent(manifest);
    manifest.state = 'committing';
    await this._save(manifest);
    return this._executeCommitting(from, data, manifest, content);
  }

  async _resumeCommitting(from, data, manifest) {
    if (manifest.logical_request.mutation_v === 3
      && !this.stateStore.getOperation(manifest.operation_key)) {
      return this._settleCommittingError(data, manifest, {
        code: 'FILE_MUTATION_NOT_APPLIED',
        message: 'Markdown commit had no durable intent and was not applied',
        retryable: false,
        disk_state: 'unchanged',
      }, 'not_applied');
    }
    let content;
    try {
      content = await this._assembledContent(manifest);
    } catch (error) {
      return this._settleCommittingError(data, manifest, {
        code: error.code || 'FILE_TRANSFER_STATE_CORRUPT',
        message: error.message,
        retryable: false,
        disk_state: 'unknown',
      }, 'uncertain');
    }
    return this._executeCommitting(from, data, manifest, content);
  }

  async _assembledContent(manifest) {
    const chunks = [];
    for (let index = 0; index < manifest.logical_request.chunk_count; index += 1) {
      const bytes = await this.io.readFile(this._chunkPath(manifest.transfer_id, index));
      const recorded = manifest.received[String(index)];
      if (!recorded || bytes.length !== recorded.bytes || sha256(bytes) !== recorded.sha256) {
        throw codedError('FILE_TRANSFER_STATE_CORRUPT', 'Durable chunk content is corrupt', {
          diskState: 'unknown',
          state: 'uncertain',
        });
      }
      chunks.push(bytes);
    }
    const content = Buffer.concat(chunks);
    if (content.length !== manifest.logical_request.total_bytes
      || sha256(content) !== manifest.logical_request.content_sha256) {
      throw codedError('FILE_HASH_INVALID', 'Assembled transfer content hash is invalid', {
        diskState: 'unknown',
        state: 'uncertain',
      });
    }
    return content;
  }

  async _executeCommitting(from, data, manifest, content) {
    const internal = await this.executor.execute({
      ...manifest.logical_request,
      request_id: data.request_id,
      trace_id: data.trace_id,
      content_base64: content.toString('base64'),
    }, {
      actualSender: from,
      agentID: this.agentID,
    });
    if (internal.status !== 'ok') {
      if (manifest.logical_request.mutation_v === 3
        && (internal.code === 'FILE_MUTATION_READY'
          || internal.code === 'FILE_MUTATION_NOT_APPLIED')) {
        return this._settleCommittingError(data, manifest, {
          ...internal,
          code: 'FILE_MUTATION_NOT_APPLIED',
          message: 'Durable Markdown intent was proven not to have changed the file',
          retryable: false,
          disk_state: 'unchanged',
        }, 'not_applied');
      }
      if (internal.code === 'FILE_MUTATION_READY') {
        return this._settleCommittingError(data, manifest, internal, 'ready');
      }
      if (internal.code === 'FILE_CONTENT_CONFLICT'
        || (internal.disk_state === 'unchanged' && internal.retryable !== true)) {
        return this._settleCommittingError(data, manifest, internal, 'conflict');
      }
      return this._settleCommittingError(data, manifest, internal, 'uncertain');
    }
    manifest.state = 'committed';
    manifest.result = {
      operation: internal.operation,
      path: internal.path,
      ...(internal.kind ? { kind: internal.kind } : {}),
      ...(internal.size !== undefined ? { size: internal.size } : {}),
      ...(internal.sha256 ? { sha256: internal.sha256 } : {}),
      ...(internal.previous_sha256 ? { previous_sha256: internal.previous_sha256 } : {}),
    };
    manifest.committed_at = Number(this.now());
    manifest.tombstone_expires_at = manifest.committed_at + TOMBSTONE_TTL_MS;
    delete manifest.last_error;
    await this._save(manifest);
    await this._removeChunks(manifest);
    return this._committed(data, manifest.result, internal.replayed === true);
  }

  async _settleCommittingError(data, manifest, internal, state) {
    manifest.state = state;
    manifest.last_error = {
      code: internal.code || 'FILE_MUTATION_STATE_UNCERTAIN',
      message: internal.message || 'Markdown commit outcome is uncertain',
      retryable: state === 'ready',
      disk_state: internal.disk_state || 'unknown',
    };
    if (state !== 'ready') {
      manifest.terminal_at = Number(this.now());
      manifest.tombstone_expires_at = manifest.terminal_at + TOMBSTONE_TTL_MS;
    }
    await this._save(manifest);
    if (state !== 'ready') await this._removeChunks(manifest);
    const error = codedError(manifest.last_error.code, manifest.last_error.message, {
      retryable: state === 'ready',
      diskState: manifest.last_error.disk_state,
      state,
    });
    error.replayed = internal.replayed === true;
    return this._error(data, error, false);
  }

  async _abort(from, data) {
    const manifest = await this._activeManifest(from, data, { allowTerminal: true });
    if (manifest.state === 'committed') {
      const error = codedError(
        'FILE_OPERATION_ALREADY_COMMITTED',
        'The file mutation is already committed',
        { diskState: 'changed', state: 'committed' }
      );
      error.result = manifest.result;
      error.replayed = true;
      throw error;
    }
    if (manifest.state === 'aborted') {
      return this._abortResponse(data, true);
    }
    manifest.state = 'aborted';
    manifest.aborted_at = Number(this.now());
    manifest.tombstone_expires_at = manifest.aborted_at + TOMBSTONE_TTL_MS;
    await this._save(manifest);
    await this._removeChunks(manifest);
    return this._abortResponse(data, false);
  }

  async _activeManifest(from, data, options = {}) {
    const manifest = await this._load(data.transfer_id, { allowMissing: true });
    if (!manifest) {
      throw codedError('FILE_TRANSFER_NOT_FOUND', 'File transfer was not found', {
        state: 'unknown',
      });
    }
    this._assertManifest(manifest, from, data, data.operation_fingerprint);
    const now = Number(this.now());
    if (['committed', 'aborted', 'conflict', 'uncertain', 'not_applied'].includes(manifest.state)) {
      if (!options.allowTerminal) return manifest;
      return manifest;
    }
    if (now >= data.operation_expires_at + OPERATION_SKEW_MS
      || now >= manifest.expires_at) {
      manifest.state = 'expired';
      manifest.expired_at = now;
      manifest.tombstone_expires_at = now + TOMBSTONE_TTL_MS;
      await this._save(manifest);
      await this._removeChunks(manifest);
      throw codedError(
        now >= data.operation_expires_at + OPERATION_SKEW_MS
          ? 'FILE_OPERATION_EXPIRED'
          : 'FILE_TRANSFER_EXPIRED',
        'File transfer expired',
        { state: 'expired' }
      );
    }
    if (manifest.state === 'expired') {
      throw codedError('FILE_TRANSFER_EXPIRED', 'File transfer expired', {
        state: 'expired',
      });
    }
    return manifest;
  }

  _assertManifest(manifest, from, data, fingerprint) {
    if (manifest.sender !== from
      || manifest.logical_request.mutation_v !== data.mutation_v
      || manifest.authorization.agent_id !== data.agent_id
      || manifest.authorization.workspace_id !== data.workspace_id
      || manifest.logical_request.operation_id !== data.operation_id
      || manifest.logical_request.operation_created_at !== data.operation_created_at
      || manifest.logical_request.operation_expires_at !== data.operation_expires_at
      || manifest.operation_fingerprint !== fingerprint) {
      throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'File transfer identity differs');
    }
    if (data.mutation_v === 3) {
      if (manifest.authorization.scope !== 'paired_workspace_markdown'
        || manifest.authorization.workspace_path !== data.workspace_path
        || manifest.logical_request.workspace_path !== data.workspace_path
        || manifest.logical_request.path !== data.path
        || data.authorization_scope !== 'paired_workspace_markdown'
        || data.session_id !== undefined) {
        throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Markdown transfer identity differs');
      }
    } else if (manifest.authorization.session_id !== data.session_id) {
      throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Session transfer identity differs');
    }
  }

  _logicalRequest(data) {
    return {
      request_id: data.request_id,
      trace_id: data.trace_id,
      operation: data.operation,
      mutation_v: data.mutation_v,
      transfer_id: data.transfer_id,
      operation_id: data.operation_id,
      operation_created_at: data.operation_created_at,
      operation_expires_at: data.operation_expires_at,
      agent_id: data.agent_id,
      ...(data.mutation_v === 1 ? { session_id: data.session_id } : {}),
      ...(data.authorization_scope === undefined
        ? {}
        : { authorization_scope: data.authorization_scope }),
      workspace_id: data.workspace_id,
      ...(data.workspace_path === undefined ? {} : { workspace_path: data.workspace_path }),
      path: data.path,
      encoding: data.encoding,
      total_bytes: data.total_bytes,
      content_sha256: data.content_sha256,
      ...(data.operation === 'write'
        ? {
          expected_sha256: data.expected_sha256,
          ...(data.expected_file_identity === undefined
            ? {}
            : { expected_file_identity: data.expected_file_identity }),
        }
        : { kind: 'file', overwrite: false }),
      chunk_size: data.chunk_size,
      chunk_count: data.chunk_count,
    };
  }

  async _assertCapacity(sender, requestedBytes) {
    await this._expireActiveTransfers();
    const entries = await this.io.readdir(this.stateDir, { withFileTypes: true });
    let globalCount = 0;
    let clientCount = 0;
    let globalBytes = 0;
    let clientBytes = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !TRANSFER_ID_RE.test(entry.name)) continue;
      const manifest = await this._load(entry.name, { allowMissing: true });
      if (!manifest || !['receiving', 'ready', 'committing'].includes(manifest.state)) continue;
      globalCount += 1;
      globalBytes += manifest.logical_request.total_bytes;
      if (manifest.sender === sender) {
        clientCount += 1;
        clientBytes += manifest.logical_request.total_bytes;
      }
    }
    if (globalCount >= MAX_TRANSFERS_GLOBAL
      || clientCount >= MAX_TRANSFERS_PER_CLIENT
      || globalBytes + requestedBytes > MAX_STAGED_GLOBAL
      || clientBytes + requestedBytes > MAX_STAGED_PER_CLIENT) {
      throw codedError('FILE_TRANSFER_LIMIT', 'File transfer resource limit reached', {
        retryable: true,
      });
    }
  }

  async _expireActiveTransfers() {
    const entries = await this.io.readdir(this.stateDir, { withFileTypes: true });
    const now = Number(this.now());
    for (const entry of entries) {
      if (!entry.isDirectory() || !TRANSFER_ID_RE.test(entry.name)) continue;
      const candidate = await this._load(entry.name, { allowMissing: true });
      if (!candidate
        || !['receiving', 'ready'].includes(candidate.state)
        || !Number.isFinite(candidate.expires_at)
        || now < candidate.expires_at) continue;
      await this._enqueue(entry.name, async () => {
        const manifest = await this._load(entry.name, { allowMissing: true });
        if (!manifest
          || !['receiving', 'ready'].includes(manifest.state)
          || !Number.isFinite(manifest.expires_at)
          || now < manifest.expires_at) return;
        manifest.state = 'expired';
        manifest.expired_at = now;
        manifest.tombstone_expires_at = now + TOMBSTONE_TTL_MS;
        await this._save(manifest);
        await this._removeChunks(manifest);
      });
    }
  }

  async _cleanupTombstones() {
    const entries = await this.io.readdir(this.stateDir, { withFileTypes: true });
    const now = Number(this.now());
    for (const entry of entries) {
      if (!entry.isDirectory() || !TRANSFER_ID_RE.test(entry.name)) continue;
      const manifest = await this._load(entry.name, { allowMissing: true });
      if (!manifest
        || !['committed', 'aborted', 'expired', 'conflict', 'uncertain', 'not_applied'].includes(manifest.state)
        || !Number.isFinite(manifest.tombstone_expires_at)
        || now < manifest.tombstone_expires_at) {
        continue;
      }
      await this.io.rm(this._transferDirectory(entry.name), { recursive: true, force: true });
      await syncDirectory(this.io, this.stateDir);
    }
  }

  async _reconcileReceipt(data, receipt) {
    const manifest = await this._load(data.transfer_id, { allowMissing: true });
    if (!manifest || manifest.state === 'committed') return;
    const result = terminalResult(receipt);
    if (!result) return;
    manifest.state = 'committed';
    manifest.result = result;
    manifest.committed_at = Number(this.now());
    manifest.tombstone_expires_at = manifest.committed_at + TOMBSTONE_TTL_MS;
    await this._save(manifest);
    await this._removeChunks(manifest);
  }

  async _recoverCommittingManifests() {
    const entries = await this.io.readdir(this.stateDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !TRANSFER_ID_RE.test(entry.name)) continue;
      const manifest = await this._load(entry.name, { allowMissing: true });
      if (!manifest || manifest.state !== 'committing') continue;
      const logical = manifest.logical_request || {};
      if (logical.mutation_v !== 3) continue;
      const data = {
        cc_type: 'file_mutation_status_request',
        v: 2,
        min_v: 2,
        mutation_v: logical.mutation_v === 3 ? 3 : 1,
        request_id: logical.request_id || `recovery-${entry.name}`,
        trace_id: logical.trace_id || `recovery-${entry.name}`,
        operation_id: logical.operation_id,
        operation_created_at: logical.operation_created_at,
        operation_expires_at: logical.operation_expires_at,
        transfer_id: manifest.transfer_id,
        agent_id: logical.agent_id,
        workspace_id: logical.workspace_id,
        workspace_path: logical.workspace_path,
        path: logical.path,
        operation_fingerprint: manifest.operation_fingerprint,
        ...(logical.mutation_v === 3
          ? { authorization_scope: 'paired_workspace_markdown' }
          : { session_id: logical.session_id }),
      };
      try {
        if (this.stateStore.getOperation(manifest.operation_key)) {
          await this._authorize(manifest.sender, data);
        }
        await this._resumeCommitting(manifest.sender, data, manifest);
      } catch (error) {
        await this._settleCommittingError(data, manifest, {
          code: error.code || 'FILE_MUTATION_STATE_UNCERTAIN',
          message: error.message,
          retryable: false,
          disk_state: 'unknown',
        }, 'uncertain');
      }
    }
  }

  _transferDirectory(transferID) {
    if (!TRANSFER_ID_RE.test(transferID)) throw codedError('FILE_INVALID_REQUEST', 'Invalid transfer');
    return path.join(this.stateDir, transferID);
  }

  _manifestPath(transferID) {
    return path.join(this._transferDirectory(transferID), 'manifest.json');
  }

  _chunkPath(transferID, index) {
    return path.join(this._transferDirectory(transferID), `${String(index).padStart(3, '0')}.chunk`);
  }

  async _save(manifest) {
    const body = { ...manifest };
    delete body.checksum;
    body.checksum = sha256(Buffer.from(canonicalizeJCS(body), 'utf8'));
    await writeDurably(
      this.io,
      this._manifestPath(manifest.transfer_id),
      Buffer.from(canonicalizeJCS(body), 'utf8')
    );
  }

  async _load(transferID, options = {}) {
    let text;
    try {
      text = await this.io.readFile(this._manifestPath(transferID), 'utf8');
    } catch (error) {
      if (options.allowMissing && error.code === 'ENOENT') return null;
      throw error;
    }
    try {
      const manifest = JSON.parse(text);
      const checksum = manifest.checksum;
      delete manifest.checksum;
      if (!SHA256_RE.test(checksum || '')
        || sha256(Buffer.from(canonicalizeJCS(manifest), 'utf8')) !== checksum) {
        throw new Error('checksum mismatch');
      }
      manifest.checksum = checksum;
      return manifest;
    } catch (error) {
      throw codedError('FILE_TRANSFER_STATE_CORRUPT', 'File transfer manifest is corrupt', {
        diskState: 'unknown',
      });
    }
  }

  async _removeChunks(manifest) {
    for (const index of Object.keys(manifest.received || {})) {
      await this.io.rm(this._chunkPath(manifest.transfer_id, Number(index)), {
        force: true,
      }).catch(() => {});
    }
    await syncDirectory(this.io, this._transferDirectory(manifest.transfer_id)).catch(() => {});
  }

  _base(data, status, state, replayed, diskState) {
    const response = {
      cc_type: RESPONSE_BY_REQUEST[data.cc_type],
      v: 2,
      min_v: 2,
      mutation_v: data.mutation_v === 3 ? 3 : 1,
      request_id: data.request_id,
      trace_id: data.trace_id,
      operation_id: data.operation_id,
      operation_created_at: data.operation_created_at,
      operation_expires_at: data.operation_expires_at,
      transfer_id: TRANSFER_ID_RE.test(data.transfer_id || '') ? data.transfer_id : '',
      agent_id: data.agent_id,
      workspace_id: data.workspace_id,
      status,
      state,
      replayed,
      disk_state: diskState,
    };
    if (data.mutation_v === 3) {
      response.authorization_scope = 'paired_workspace_markdown';
      response.workspace_path = data.workspace_path;
      response.path = data.path;
      if (SHA256_RE.test(data.operation_fingerprint || '')) {
        response.operation_fingerprint = data.operation_fingerprint;
      }
    } else {
      response.session_id = data.session_id;
    }
    return response;
  }

  _error(data, error, minimal) {
    if (minimal) {
      return {
        cc_type: RESPONSE_BY_REQUEST[data?.cc_type],
        v: 2,
        min_v: 2,
        mutation_v: data?.mutation_v === 3 ? 3 : 1,
        request_id: typeof data?.request_id === 'string'
          && data.request_id
          && Buffer.byteLength(data.request_id, 'utf8') <= 128
          ? data.request_id
          : '',
        trace_id: typeof data?.trace_id === 'string'
          && Buffer.byteLength(data.trace_id, 'utf8') <= 128
          ? data.trace_id
          : '',
        transfer_id: TRANSFER_ID_RE.test(data?.transfer_id || '') ? data.transfer_id : '',
        status: 'error',
        state: 'unknown',
        code: String(error?.code || 'FILE_INVALID_REQUEST'),
        message: String(error?.message || 'File transfer envelope is invalid'),
        retryable: false,
        replayed: false,
        disk_state: 'unchanged',
      };
    }
    const response = {
      ...this._base(
        data,
        'error',
        error?.state || 'unknown',
        error?.replayed === true,
        error?.diskState || error?.disk_state || 'unchanged'
      ),
      code: String(error?.code || 'FILE_MUTATION_FAILED'),
      message: String(error?.message || 'File transfer failed'),
      retryable: error?.retryable === true,
    };
    if (error?.missingRanges) response.missing_ranges = error.missingRanges;
    if (error?.result) response.result = error.result;
    if (Number.isInteger(data?.chunk_index)) response.chunk_index = data.chunk_index;
    return response;
  }

  _beginResponse(data, manifest) {
    return {
      ...this._base(data, 'ok', manifest.state, false, 'unchanged'),
      operation_fingerprint: manifest.operation_fingerprint,
      chunk_size: CHUNK_BYTES,
      chunk_count: manifest.logical_request.chunk_count,
      total_bytes: manifest.logical_request.total_bytes,
      expires_at: manifest.expires_at,
    };
  }

  _chunkResponse(data, manifest, accepted, duplicate) {
    const received = Object.values(manifest.received);
    return {
      ...this._base(data, 'ok', manifest.state, false, 'unchanged'),
      chunk_index: data.chunk_index,
      accepted,
      duplicate,
      received_chunks: received.length,
      received_bytes: received.reduce((sum, item) => sum + item.bytes, 0),
    };
  }

  _statusResponse(data, manifest, replayed) {
    if (manifest.state === 'committed') return this._committed(data, manifest.result, true);
    if (manifest.state === 'aborted') return this._abortResponse(data, true);
    if (['conflict', 'uncertain', 'not_applied'].includes(manifest.state)) {
      return this._terminalStateResponse(data, manifest);
    }
    const indexes = Object.keys(manifest.received).map(Number).sort((a, b) => a - b);
    return {
      ...this._base(data, 'ok', manifest.state, replayed, 'unchanged'),
      chunk_count: manifest.logical_request.chunk_count,
      received_chunks: indexes.length,
      received_bytes: Object.values(manifest.received)
        .reduce((sum, item) => sum + item.bytes, 0),
      received_ranges: ranges(indexes, manifest.logical_request.chunk_count, true),
      missing_ranges: ranges(indexes, manifest.logical_request.chunk_count, false),
      total_bytes: manifest.logical_request.total_bytes,
      expires_at: manifest.expires_at,
    };
  }

  _committed(data, result, replayed = true) {
    return {
      ...this._base(data, 'ok', 'committed', replayed, 'changed'),
      result,
      ...(data.cc_type === 'file_mutation_chunk_request'
        ? { chunk_index: data.chunk_index, accepted: false, duplicate: true }
        : {}),
    };
  }

  _abortResponse(data, replayed) {
    return this._base(data, 'ok', 'aborted', replayed, 'unchanged');
  }

  _terminalStateResponse(data, manifest) {
    if (manifest.state === 'committed') return this._committed(data, manifest.result, true);
    if (manifest.state === 'aborted') {
      return this._error(data, codedError('FILE_TRANSFER_ABORTED', 'Transfer was aborted', {
        state: 'aborted',
      }), false);
    }
    if (['conflict', 'uncertain', 'not_applied'].includes(manifest.state)) {
      const error = codedError(
        manifest.last_error?.code || (manifest.state === 'conflict'
          ? 'FILE_CONTENT_CONFLICT'
          : manifest.state === 'not_applied'
            ? 'FILE_MUTATION_NOT_APPLIED'
            : 'FILE_MUTATION_STATE_UNCERTAIN'),
        manifest.last_error?.message || `Transfer ended in ${manifest.state}`,
        {
          diskState: manifest.last_error?.disk_state || 'unknown',
          state: manifest.state,
        }
      );
      error.replayed = true;
      return this._error(data, error, false);
    }
    return this._error(data, codedError('FILE_TRANSFER_EXPIRED', 'Transfer expired', {
      state: 'expired',
    }), false);
  }

  _fromReceipt(data, receipt) {
    const result = terminalResult(receipt);
    if (result) return this._committed(data, result, true);
    const error = codedError(
      receipt.code || 'FILE_MUTATION_FAILED',
      receipt.message || 'File mutation failed',
      {
        retryable: receipt.retryable === true,
        diskState: receipt.disk_state || 'unchanged',
        state: receipt.code === 'FILE_CONTENT_CONFLICT'
          ? 'conflict'
          : receipt.code === 'FILE_MUTATION_NOT_APPLIED'
            ? 'not_applied'
          : receipt.disk_state === 'changed'
            ? 'committed'
            : 'uncertain',
      }
    );
    error.replayed = true;
    return this._error(data, error, false);
  }
}

module.exports = {
  FileMutationTransferManager,
  RESPONSE_BY_REQUEST,
  TRANSFER_REQUEST_TYPES,
  validateTransferEnvelope,
};
