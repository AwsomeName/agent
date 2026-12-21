const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonicalizeJCS } = require('./file-mutation-fingerprint');

const FILE_MUTATION_STATE_CORRUPT = 'FILE_IDEMPOTENCY_STATE_CORRUPT';
const STORE_VERSION = 1;
const LEDGER_MAGIC = Buffer.from('CCFMLG01', 'ascii');
const LEDGER_HEADER_BYTES = LEDGER_MAGIC.length + 36;
const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_ENTRY_BYTES = 32768;
const MAX_PART_ENTRY_BYTES = 491520;
const MAX_PART_RECORD_BYTES = 524288;
const MAX_CHECKPOINT_PARTS = 768;
const MAX_PENDING_INTENTS = 1000;
const MAX_PROTECTED_RECEIPTS = 10000;
const RECEIPT_RETENTION_MS = (30 * 24 * 60 * 60 * 1000) + (5 * 60 * 1000);
const RECOVERY_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const WITNESS_CONTRACT_VERSION = 1;
const MAX_PATH_BYTES = 4096;
const MAX_POST_IDENTITY_BYTES = 512;
const MAX_DURABILITY_ERROR_CODE_BYTES = 64;
const MAX_DURABILITY_ERROR_MESSAGE_BYTES = 512;
const MAX_TERMINAL_ERROR_CODE_BYTES = 64;
const MAX_TERMINAL_MESSAGE_BYTES = 1024;
const ZERO_HEAD = '0'.repeat(64);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const activeRetryTimers = new Set();
const RESPONSE_TYPE_BY_OPERATION = Object.freeze({
  write: 'file_write_response',
  create_file: 'file_create_response',
  create_directory: 'file_create_response',
  rename: 'file_rename_response',
  delete: 'file_delete_response',
});
const DETERMINISTIC_PREMUTATION_FAILURE_CODES = new Set([
  'FILE_ALREADY_EXISTS',
  'FILE_CONTENT_CONFLICT',
  'FILE_CROSS_DEVICE_RENAME',
  'FILE_ENTRY_LIMIT',
  'FILE_HARDLINK_DENIED',
  'FILE_MUTATION_NOT_APPLIED',
  'FILE_NOT_FOUND',
  'FILE_NOT_REGULAR',
  'FILE_RECURSIVE_REQUIRED',
  'FILE_RENAME_UNSUPPORTED',
  'FILE_SIZE_LIMIT',
  'FILE_SYMLINK_DENIED',
  'FILE_WORKSPACE_DENIED',
]);
const PREMUTATION_FAILURE_OPERATION = Object.freeze({
  FILE_CROSS_DEVICE_RENAME: 'rename',
  FILE_RENAME_UNSUPPORTED: 'rename',
});
const INTENT_RECOVERY_TERMINALS = Object.freeze({
  FILE_CONTENT_CONFLICT: 'unknown',
  FILE_OPERATION_EXPIRED: 'unchanged',
  FILE_MUTATION_STATE_UNCERTAIN: 'unknown',
});

function codedError(code, message, cause = null) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function corrupt(message, cause = null) {
  return codedError(FILE_MUTATION_STATE_CORRUPT, message, cause);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function canonicalHash(value) {
  return sha256(Buffer.from(canonicalizeJCS(value), 'utf8'));
}

function receiptCleanupAt(operation) {
  const expiresAt = Number(operation?.operation_expires_at);
  if (!Number.isSafeInteger(expiresAt)) return null;
  const ordinaryCleanupAt = expiresAt + RECEIPT_RETENTION_MS;
  const recoveryRecordedAt = Number(operation?.recovery_recorded_at);
  if (!Number.isSafeInteger(recoveryRecordedAt)) return ordinaryCleanupAt;
  return Math.max(
    ordinaryCleanupAt,
    recoveryRecordedAt + RECOVERY_RECEIPT_RETENTION_MS
  );
}

function withChecksum(value) {
  const base = { ...value };
  delete base.checksum;
  return { ...base, checksum: canonicalHash(base) };
}

function validateChecksummed(value, description) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw corrupt(`${description} is not an object`);
  }
  const base = { ...value };
  const checksum = base.checksum;
  delete base.checksum;
  if (!HASH_RE.test(checksum || '') || canonicalHash(base) !== checksum) {
    throw corrupt(`${description} checksum is invalid`);
  }
  return value;
}

function validateIdentityBinding(value, agentIDHash) {
  validateChecksummed(value, 'File mutation credential binding');
  if (value.version !== STORE_VERSION || value.agent_id_hash !== agentIDHash
    || !['first_upgrade_authorized', 'active'].includes(value.status)
    || !UUID_RE.test(value.provision_authorization_id || '')) {
    throw corrupt('File mutation credential binding is invalid');
  }
  if (value.status === 'active' && !UUID_RE.test(value.receipt_domain_id || '')) {
    throw corrupt('Active file mutation credential binding has no valid receipt domain');
  }
  if (value.status === 'first_upgrade_authorized' && value.receipt_domain_id !== undefined) {
    throw corrupt('First-upgrade authorization must not contain an active receipt domain');
  }
  return value;
}

function operationIndexDigest(operations) {
  const index = {};
  for (const key of [...operations.keys()].sort()) {
    const entry = operations.get(key);
    index[key] = {
      generation: entry.generation,
      fingerprint_sha256: entry.fingerprint_sha256,
      state: entry.state,
      result_hash: entry.state === 'receipt'
        ? canonicalHash(terminalReceiptFromOperation(entry))
        : '',
      location: entry.location || 'ledger',
    };
  }
  return canonicalHash(index);
}

function statePaths(stateDir) {
  const parent = path.dirname(stateDir);
  const name = path.basename(stateDir).replace(/[^A-Za-z0-9_.-]/g, '_');
  return {
    stateDir,
    ledgerDir: path.join(stateDir, 'ledger'),
    checkpointDir: path.join(stateDir, 'checkpoints'),
    provisioning: path.join(stateDir, 'provisioning.json'),
    index: path.join(stateDir, 'index.json'),
    manifest: path.join(stateDir, 'manifest.json'),
    identity: path.join(parent, `.${name}.file-mutation-domain.json`),
    guards: [
      path.join(parent, `.${name}.file-mutation-guard.main.json`),
      path.join(parent, `.${name}.file-mutation-guard.backup.json`),
      path.join(parent, `.${name}.file-mutation-guard.guard.json`),
    ],
  };
}

function ledgerName(number) {
  return `ledger-${String(number).padStart(6, '0')}.bin`;
}

function makeLedgerHeader(domainID) {
  return Buffer.concat([LEDGER_MAGIC, Buffer.from(domainID, 'ascii')]);
}

function planCheckpointParts(entrySizes, maxPartBytes = MAX_PART_ENTRY_BYTES) {
  if (!Array.isArray(entrySizes) || entrySizes.some(size => (
    !Number.isInteger(size) || size < 0 || size > MAX_ENTRY_BYTES
  ))) {
    throw codedError('FILE_INVALID_REQUEST', 'Invalid checkpoint entry size');
  }
  const totalEntryBytes = entrySizes.reduce((sum, size) => sum + size, 0);
  const totalWireBytes = totalEntryBytes + entrySizes.length + 1;
  const partCount = Math.max(1, Math.ceil(totalWireBytes / maxPartBytes));
  if (partCount > MAX_CHECKPOINT_PARTS) {
    throw codedError('FILE_MUTATION_FAILED', 'Checkpoint exceeds the part limit');
  }
  const parts = [];
  let remaining = totalWireBytes;
  for (let index = 0; index < partCount; index += 1) {
    const value = Math.min(maxPartBytes, remaining);
    parts.push(value);
    remaining -= value;
  }
  return {
    part_count: partCount,
    parts,
    total_entry_bytes: totalEntryBytes,
    total_wire_bytes: totalWireBytes,
  };
}

async function syncDirectory(io, dir) {
  const handle = await io.open(dir, 'r');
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

async function writeFileDurably(io, target, data, mode = 0o600) {
  const dir = path.dirname(target);
  await io.mkdir(dir, { recursive: true, mode: 0o700 });
  const temporary = `${target}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let handle = null;
  let originalError = null;
  try {
    handle = await io.open(temporary, 'wx', mode);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await io.rename(temporary, target);
    await syncDirectory(io, dir);
  } catch (error) {
    originalError = error;
    if (handle) {
      try {
        await handle.close();
      } catch (closeError) {
        originalError.fileCloseError = closeError;
      }
    }
    try {
      await io.unlink(temporary);
    } catch {}
    throw originalError;
  }
}

async function appendDurably(io, target, data) {
  let handle = null;
  try {
    handle = await io.open(target, 'a', 0o600);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeError) {
        error.fileCloseError = closeError;
      }
    }
    throw error;
  }
}

function wait(delayMs) {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      activeRetryTimers.delete(timer);
      resolve();
    }, delayMs);
    activeRetryTimers.add(timer);
  });
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function assertPlainObject(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw codedError('FILE_INVALID_REQUEST', `${field} must be a plain object`);
  }
}

function assertExactKeys(value, required, optional, field) {
  assertPlainObject(value, field);
  const keys = Object.keys(value);
  const allowed = new Set([...required, ...optional]);
  const missing = required.filter(key => !Object.prototype.hasOwnProperty.call(value, key));
  const extra = keys.filter(key => !allowed.has(key));
  if (missing.length || extra.length) {
    throw codedError(
      'FILE_INVALID_REQUEST',
      `${field} has invalid fields (missing=${missing.join(',')}; extra=${extra.join(',')})`
    );
  }
}

function assertBoundedString(value, field, maxBytes, { allowEmpty = false, nfc = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    throw codedError('FILE_INVALID_REQUEST', `${field} must be a string`);
  }
  canonicalizeJCS(value);
  if (nfc && value.normalize('NFC') !== value) {
    throw codedError('FILE_INVALID_REQUEST', `${field} must use Unicode NFC`);
  }
  if (Buffer.byteLength(value, 'utf8') > maxBytes) {
    throw codedError('FILE_INVALID_REQUEST', `${field} exceeds its byte limit`);
  }
  return value;
}

function assertHash(value, field) {
  if (!HASH_RE.test(value || '')) {
    throw codedError('FILE_INVALID_REQUEST', `${field} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function assertSafeInteger(value, field, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw codedError('FILE_INVALID_REQUEST', `${field} must be a bounded non-negative integer`);
  }
  return value;
}

function assertStableErrorCode(value, field) {
  assertBoundedString(value, field, MAX_TERMINAL_ERROR_CODE_BYTES);
  if (!/^[A-Z][A-Z0-9_]*$/.test(value)) {
    throw codedError('FILE_INVALID_REQUEST', `${field} must be a stable uppercase error code`);
  }
  return value;
}

function maximumJcsEscapedString(rawUtf8Bytes) {
  return '\u0000'.repeat(rawUtf8Bytes);
}

function isDeterministicPremutationFailure(operation, code) {
  return DETERMINISTIC_PREMUTATION_FAILURE_CODES.has(code)
    && (!PREMUTATION_FAILURE_OPERATION[code]
      || PREMUTATION_FAILURE_OPERATION[code] === operation);
}

function operationKind(intent) {
  if (intent?.witness_contract_v !== WITNESS_CONTRACT_VERSION) {
    throw codedError(
      'FILE_INVALID_REQUEST',
      `witness_contract_v must be ${WITNESS_CONTRACT_VERSION}`
    );
  }
  const operation = intent?.fingerprint?.operation;
  if (!Object.prototype.hasOwnProperty.call(RESPONSE_TYPE_BY_OPERATION, operation)) {
    throw codedError('FILE_INVALID_REQUEST', 'Intent has no supported fingerprint operation');
  }
  return operation;
}

function assertOperationPaths(intent, operation) {
  const fingerprint = intent.fingerprint;
  if (operation === 'rename') {
    assertBoundedString(
      fingerprint.source_path,
      'fingerprint.source_path',
      MAX_PATH_BYTES,
      { nfc: true }
    );
    assertBoundedString(
      fingerprint.destination_path,
      'fingerprint.destination_path',
      MAX_PATH_BYTES,
      { nfc: true }
    );
    return;
  }
  assertBoundedString(fingerprint.path, 'fingerprint.path', MAX_PATH_BYTES, { nfc: true });
}

function assertWitnessBinding(current, witness, operation) {
  const bindings = [
    ['authorization_domain_hash', current.authorization_domain_hash],
    ['operation_id', current.operation_id],
    ['fingerprint_v', current.fingerprint_v],
    ['fingerprint_sha256', current.fingerprint_sha256],
    ['operation', operation],
  ];
  for (const [field, expected] of bindings) {
    if (witness[field] !== expected) {
      throw codedError(
        'FILE_IDEMPOTENCY_CONFLICT',
        `Applied witness ${field} does not match its durable intent`
      );
    }
  }
}

function validateObservedState(value, field) {
  assertPlainObject(value, field);
  if (value.exists === false) {
    assertExactKeys(value, ['exists', 'kind'], [], field);
    if (value.kind !== 'missing') {
      throw codedError('FILE_INVALID_REQUEST', `${field}.kind must be missing`);
    }
    return clone(value);
  }
  if (value.exists !== true || !['file', 'directory'].includes(value.kind)) {
    throw codedError('FILE_INVALID_REQUEST', `${field} has an invalid observed kind`);
  }
  if (value.kind === 'file') {
    assertExactKeys(
      value,
      ['exists', 'kind', 'post_identity', 'size', 'sha256'],
      [],
      field
    );
    assertSafeInteger(value.size, `${field}.size`, 2 * 1024 * 1024);
    assertHash(value.sha256, `${field}.sha256`);
  } else {
    assertExactKeys(value, ['exists', 'kind', 'post_identity'], [], field);
  }
  assertBoundedString(
    value.post_identity,
    `${field}.post_identity`,
    MAX_POST_IDENTITY_BYTES
  );
  return clone(value);
}

function validateResult(current, operation, result) {
  const fingerprint = current.fingerprint;
  assertPlainObject(result, 'witness.result');
  switch (operation) {
    case 'write':
      assertExactKeys(
        result,
        ['operation', 'path', 'size', 'sha256', 'previous_sha256'],
        [],
        'witness.result'
      );
      if (result.operation !== 'write' || result.path !== fingerprint.path) {
        throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Write result does not match its intent');
      }
      assertSafeInteger(result.size, 'witness.result.size', 2 * 1024 * 1024);
      assertHash(result.sha256, 'witness.result.sha256');
      assertHash(result.previous_sha256, 'witness.result.previous_sha256');
      if (result.size !== fingerprint.total_bytes
        || result.sha256 !== fingerprint.content_sha256
        || result.previous_sha256 !== fingerprint.expected_sha256) {
        throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Write result content differs from intent');
      }
      break;
    case 'create_file':
      assertExactKeys(
        result,
        ['operation', 'path', 'kind', 'size', 'sha256'],
        [],
        'witness.result'
      );
      if (result.operation !== 'create' || result.kind !== 'file'
        || result.path !== fingerprint.path) {
        throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Create-file result does not match its intent');
      }
      assertSafeInteger(result.size, 'witness.result.size', 2 * 1024 * 1024);
      assertHash(result.sha256, 'witness.result.sha256');
      if (result.size !== fingerprint.total_bytes || result.sha256 !== fingerprint.content_sha256) {
        throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Create-file content differs from intent');
      }
      break;
    case 'create_directory':
      assertExactKeys(result, ['operation', 'path', 'kind'], [], 'witness.result');
      if (result.operation !== 'create' || result.kind !== 'directory'
        || result.path !== fingerprint.path) {
        throw codedError(
          'FILE_IDEMPOTENCY_CONFLICT',
          'Create-directory result does not match its intent'
        );
      }
      break;
    case 'rename':
      assertExactKeys(
        result,
        ['operation', 'source_path', 'destination_path', 'kind'],
        [],
        'witness.result'
      );
      if (result.operation !== 'rename'
        || result.source_path !== fingerprint.source_path
        || result.destination_path !== fingerprint.destination_path
        || !['file', 'directory'].includes(result.kind)) {
        throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Rename result does not match its intent');
      }
      break;
    case 'delete':
      assertExactKeys(
        result,
        ['operation', 'path', 'kind', 'recursive', 'deleted_entries'],
        [],
        'witness.result'
      );
      if (result.operation !== 'delete' || result.path !== fingerprint.path
        || result.recursive !== fingerprint.recursive
        || !['file', 'directory'].includes(result.kind)) {
        throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Delete result does not match its intent');
      }
      assertSafeInteger(result.deleted_entries, 'witness.result.deleted_entries', 10000);
      if ((result.kind === 'file' && (result.recursive || result.deleted_entries !== 1))
        || (result.kind === 'directory' && (!result.recursive || result.deleted_entries < 1))) {
        throw codedError('FILE_INVALID_REQUEST', 'Delete result has inconsistent kind/count fields');
      }
      break;
    default:
      throw codedError('FILE_INVALID_REQUEST', 'Unsupported witness operation');
  }
  return clone(result);
}

function validateStableTerminal(current, terminal, origin) {
  const operation = operationKind(current);
  assertPlainObject(terminal, 'terminal');
  if (terminal.status === 'ok') {
    assertExactKeys(
      terminal,
      ['response_type', 'status', 'disk_state', 'result'],
      [],
      'terminal'
    );
    if (origin === 'pre_mutation') {
      throw codedError(
        'FILE_INVALID_REQUEST',
        'A pre-mutation terminal receipt cannot report success'
      );
    }
    if (terminal.disk_state !== 'changed') {
      throw codedError('FILE_INVALID_REQUEST', 'Successful mutation must report changed disk state');
    }
  } else if (terminal.status === 'error') {
    assertExactKeys(
      terminal,
      ['response_type', 'status', 'disk_state', 'code', 'message', 'retryable'],
      [],
      'terminal'
    );
    assertStableErrorCode(terminal.code, 'terminal.code');
    assertBoundedString(
      terminal.message,
      'terminal.message',
      MAX_TERMINAL_MESSAGE_BYTES,
      { allowEmpty: true }
    );
    if (typeof terminal.retryable !== 'boolean') {
      throw codedError('FILE_INVALID_REQUEST', 'terminal.retryable must be boolean');
    }
    if (origin === 'pre_mutation') {
      if (terminal.disk_state !== 'unchanged' || terminal.retryable
        || !isDeterministicPremutationFailure(operation, terminal.code)) {
        throw codedError(
          'FILE_INVALID_REQUEST',
          'Pre-mutation receipt must be a deterministic unchanged non-retryable failure'
        );
      }
    } else if (origin === 'intent_recovery') {
      if (terminal.retryable
        || INTENT_RECOVERY_TERMINALS[terminal.code] !== terminal.disk_state) {
        throw codedError(
          'FILE_INVALID_REQUEST',
          'Intent recovery receipt must be an approved non-retryable terminal state'
        );
      }
    } else if (!['changed', 'unknown'].includes(terminal.disk_state)) {
      throw codedError(
        'FILE_INVALID_REQUEST',
        'Post-mutation error must report changed or unknown disk state'
      );
    }
  } else {
    throw codedError('FILE_INVALID_REQUEST', 'terminal.status must be ok or error');
  }
  if (terminal.response_type !== RESPONSE_TYPE_BY_OPERATION[operation]) {
    throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Terminal response type differs from operation');
  }
  const normalized = {
    response_type: terminal.response_type,
    status: terminal.status,
    disk_state: terminal.disk_state,
  };
  if (terminal.status === 'ok') {
    normalized.result = validateResult(current, operation, terminal.result);
  } else {
    normalized.code = terminal.code;
    normalized.message = terminal.message;
    normalized.retryable = terminal.retryable;
  }
  return normalized;
}

function validatePostState(current, operation, terminal, postState) {
  if (operation === 'rename') {
    assertExactKeys(postState, ['source', 'destination'], [], 'witness.post_state');
    const source = validateObservedState(postState.source, 'witness.post_state.source');
    const destination = validateObservedState(
      postState.destination,
      'witness.post_state.destination'
    );
    const expectedKind = terminal.status === 'ok' ? terminal.result.kind : destination.kind;
    if (source.exists || destination.exists !== true || destination.kind !== expectedKind) {
      throw codedError('FILE_INVALID_REQUEST', 'Rename post-state is inconsistent');
    }
    return { source, destination };
  }
  assertExactKeys(postState, ['target'], [], 'witness.post_state');
  const target = validateObservedState(postState.target, 'witness.post_state.target');
  if (operation === 'delete') {
    if (target.exists) throw codedError('FILE_INVALID_REQUEST', 'Delete target still exists');
  } else if (operation === 'create_directory') {
    if (!target.exists || target.kind !== 'directory') {
      throw codedError('FILE_INVALID_REQUEST', 'Created directory post-state is inconsistent');
    }
  } else if (!target.exists || target.kind !== 'file'
    || target.size !== current.fingerprint.total_bytes
    || target.sha256 !== current.fingerprint.content_sha256) {
    throw codedError('FILE_INVALID_REQUEST', 'File post-state is inconsistent with result');
  }
  return { target };
}

function durabilityFieldsFor(operation) {
  switch (operation) {
    case 'write':
    case 'create_file':
      return ['file_fsync', 'parent_fsync'];
    case 'create_directory':
    case 'delete':
      return ['parent_fsync'];
    case 'rename':
      return ['source_parent_fsync', 'destination_parent_fsync'];
    default:
      return [];
  }
}

function validateDurability(operation, diskState, durability) {
  const statuses = durabilityFieldsFor(operation);
  const errorFields = diskState === 'unknown' ? ['error_code'] : [];
  const optional = diskState === 'unknown' ? ['error_message'] : [];
  assertExactKeys(
    durability,
    [...statuses, ...errorFields],
    optional,
    'witness.durability_evidence'
  );
  for (const field of statuses) {
    if (!['ok', 'failed'].includes(durability[field])) {
      throw codedError(
        'FILE_INVALID_REQUEST',
        `witness.durability_evidence.${field} must be ok or failed`
      );
    }
  }
  if (diskState === 'changed') {
    if (statuses.some(field => durability[field] !== 'ok')) {
      throw codedError('FILE_INVALID_REQUEST', 'Changed result requires successful durability');
    }
  } else {
    if (!statuses.some(field => durability[field] === 'failed')) {
      throw codedError('FILE_INVALID_REQUEST', 'Unknown result requires a failed durability step');
    }
    assertStableErrorCode(
      durability.error_code,
      'witness.durability_evidence.error_code'
    );
    if (durability.error_message !== undefined) {
      assertBoundedString(
        durability.error_message,
        'witness.durability_evidence.error_message',
        MAX_DURABILITY_ERROR_MESSAGE_BYTES
      );
    }
  }
  return clone(durability);
}

function validateAppliedWitness(current, witness) {
  const operation = operationKind(current);
  assertOperationPaths(current, operation);
  const commonKeys = [
    'witness_v',
    'authorization_domain_hash',
    'operation_id',
    'fingerprint_v',
    'fingerprint_sha256',
    'operation',
    'response_type',
    'status',
    'disk_state',
    'post_state',
    'durability_evidence',
  ];
  if (witness?.status === 'ok') {
    assertExactKeys(witness, [...commonKeys, 'result'], [], 'applied_witness');
  } else {
    assertExactKeys(
      witness,
      [...commonKeys, 'code', 'message', 'retryable'],
      [],
      'applied_witness'
    );
  }
  if (witness.witness_v !== WITNESS_CONTRACT_VERSION) {
    throw codedError('FILE_INVALID_REQUEST', 'Applied witness version is unsupported');
  }
  assertWitnessBinding(current, witness, operation);
  const terminalInput = {
    response_type: witness.response_type,
    status: witness.status,
    disk_state: witness.disk_state,
    ...(witness.status === 'ok'
      ? { result: witness.result }
      : {
        code: witness.code,
        message: witness.message,
        retryable: witness.retryable,
      }),
  };
  const terminal = validateStableTerminal(current, terminalInput, 'applied_witness');
  const normalized = {
    witness_v: WITNESS_CONTRACT_VERSION,
    authorization_domain_hash: witness.authorization_domain_hash,
    operation_id: witness.operation_id,
    fingerprint_v: witness.fingerprint_v,
    fingerprint_sha256: witness.fingerprint_sha256,
    operation,
    ...terminal,
    post_state: validatePostState(current, operation, terminal, witness.post_state),
    durability_evidence: validateDurability(
      operation,
      witness.disk_state,
      witness.durability_evidence
    ),
  };
  return normalized;
}

function maximumObservedFileState(size = 2 * 1024 * 1024, hash = 'f'.repeat(64)) {
  return {
    exists: true,
    kind: 'file',
    post_identity: maximumJcsEscapedString(MAX_POST_IDENTITY_BYTES),
    size,
    sha256: hash,
  };
}

function maximumDurability(operation, diskState) {
  const statuses = Object.fromEntries(durabilityFieldsFor(operation).map(field => [
    field,
    diskState === 'unknown' ? 'failed' : 'ok',
  ]));
  if (diskState === 'unknown') {
    return {
      ...statuses,
      error_code: 'E'.repeat(MAX_DURABILITY_ERROR_CODE_BYTES),
      error_message: maximumJcsEscapedString(MAX_DURABILITY_ERROR_MESSAGE_BYTES),
    };
  }
  return statuses;
}

function maximumSuccessResultAndPostState(intent) {
  const operation = operationKind(intent);
  assertOperationPaths(intent, operation);
  const fingerprint = intent.fingerprint;
  let result;
  let postState;
  switch (operation) {
    case 'write':
      result = {
        operation: 'write',
        path: fingerprint.path,
        size: fingerprint.total_bytes,
        sha256: fingerprint.content_sha256,
        previous_sha256: fingerprint.expected_sha256,
      };
      postState = {
        target: maximumObservedFileState(result.size, result.sha256),
      };
      break;
    case 'create_file':
      result = {
        operation: 'create',
        path: fingerprint.path,
        kind: 'file',
        size: fingerprint.total_bytes,
        sha256: fingerprint.content_sha256,
      };
      postState = {
        target: maximumObservedFileState(result.size, result.sha256),
      };
      break;
    case 'create_directory':
      result = { operation: 'create', path: fingerprint.path, kind: 'directory' };
      postState = {
        target: {
          exists: true,
          kind: 'directory',
          post_identity: maximumJcsEscapedString(MAX_POST_IDENTITY_BYTES),
        },
      };
      break;
    case 'rename':
      result = {
        operation: 'rename',
        source_path: fingerprint.source_path,
        destination_path: fingerprint.destination_path,
        kind: 'file',
      };
      postState = {
        source: { exists: false, kind: 'missing' },
        destination: maximumObservedFileState(),
      };
      break;
    case 'delete':
      result = {
        operation: 'delete',
        path: fingerprint.path,
        kind: fingerprint.recursive ? 'directory' : 'file',
        recursive: fingerprint.recursive,
        deleted_entries: fingerprint.recursive ? 10000 : 1,
      };
      postState = { target: { exists: false, kind: 'missing' } };
      break;
    default:
      throw codedError('FILE_INVALID_REQUEST', 'Unsupported witness operation');
  }
  return { result, postState };
}

function maximumTerminalError(intent, diskState) {
  const operation = operationKind(intent);
  return {
    response_type: RESPONSE_TYPE_BY_OPERATION[operation],
    status: 'error',
    disk_state: diskState,
    code: 'E'.repeat(MAX_TERMINAL_ERROR_CODE_BYTES),
    message: maximumJcsEscapedString(MAX_TERMINAL_MESSAGE_BYTES),
    retryable: false,
  };
}

function maximumWitnessForIntent(intent, variant = 'unknown_error') {
  const operation = operationKind(intent);
  const { result, postState } = maximumSuccessResultAndPostState(intent);
  const terminal = variant === 'success'
    ? {
      response_type: RESPONSE_TYPE_BY_OPERATION[operation],
      status: 'ok',
      disk_state: 'changed',
      result,
    }
    : maximumTerminalError(intent, variant === 'changed_error' ? 'changed' : 'unknown');
  return {
    witness_v: WITNESS_CONTRACT_VERSION,
    authorization_domain_hash: intent.authorization_domain_hash,
    operation_id: intent.operation_id,
    fingerprint_v: intent.fingerprint_v,
    fingerprint_sha256: intent.fingerprint_sha256,
    operation,
    ...terminal,
    post_state: postState,
    durability_evidence: maximumDurability(operation, terminal.disk_state),
  };
}

function terminalReceiptFromWitness(witness) {
  const terminal = {
    response_type: witness?.response_type,
    status: witness?.status,
    disk_state: witness?.disk_state,
  };
  if (witness?.status === 'ok') terminal.result = clone(witness.result);
  else {
    terminal.code = witness?.code;
    terminal.message = witness?.message;
    terminal.retryable = witness?.retryable;
  }
  return terminal;
}

function terminalReceiptFromOperation(operation) {
  const terminal = {
    response_type: operation?.response_type,
    status: operation?.status,
    disk_state: operation?.disk_state,
  };
  if (operation?.status === 'ok') terminal.result = clone(operation.result);
  else {
    terminal.code = operation?.code;
    terminal.message = operation?.message;
    terminal.retryable = operation?.retryable;
  }
  return terminal;
}

function appliedWitnessOperationState(current, witness, generation, location) {
  const {
    witness: _witness,
    state: _state,
    generation: _generation,
    location: _location,
    ...identityAndIntent
  } = current;
  return {
    ...clone(identityAndIntent),
    state: 'applied_witness',
    witness: clone(witness),
    generation,
    location,
  };
}

function terminalOperationState(current, receipt, generation, location) {
  const {
    intent: _intent,
    witness: _witness,
    state: _state,
    generation: _generation,
    location: _location,
    response_type: _responseType,
    status: _status,
    disk_state: _diskState,
    result: _result,
    code: _code,
    message: _message,
    retryable: _retryable,
    ...identity
  } = current;
  return {
    ...clone(identity),
    state: 'receipt',
    ...clone(receipt),
    generation,
    location,
  };
}

function normalizeIntentForAdmission(intent) {
  assertPlainObject(intent, 'intent');
  if (typeof intent.operation_key !== 'string' || !intent.operation_key) {
    throw codedError('FILE_INVALID_REQUEST', 'intent.operation_key is required');
  }
  assertBoundedString(intent.operation_key, 'intent.operation_key', 512);
  assertHash(intent.authorization_domain_hash, 'intent.authorization_domain_hash');
  if (!UUID_RE.test(intent.operation_id || '')) {
    throw codedError('FILE_INVALID_REQUEST', 'intent.operation_id must be a canonical UUID');
  }
  assertSafeInteger(intent.operation_created_at, 'intent.operation_created_at');
  assertSafeInteger(intent.operation_expires_at, 'intent.operation_expires_at');
  if (intent.operation_expires_at <= intent.operation_created_at) {
    throw codedError('FILE_INVALID_REQUEST', 'intent operation lifetime is invalid');
  }
  if (intent.fingerprint_v !== 1) {
    throw codedError('FILE_INVALID_REQUEST', 'intent.fingerprint_v must be 1');
  }
  assertHash(intent.fingerprint_sha256, 'intent.fingerprint_sha256');
  assertPlainObject(intent.fingerprint, 'intent.fingerprint');
  assertPlainObject(intent.intent, 'intent.intent');
  if (intent.applied_witness_template !== undefined
    || intent.terminal_receipt_template !== undefined) {
    throw codedError(
      'FILE_INVALID_REQUEST',
      'Value-bearing witness and receipt templates are not valid admission contracts'
    );
  }
  const operation = operationKind(intent);
  assertOperationPaths(intent, operation);
  canonicalizeJCS(intent);
  return clone(intent);
}

function checkpointEntryFor(operationKey, operation) {
  return {
    operation_key: operationKey,
    entry_type: operation.state === 'receipt' ? 'terminal_receipt' : 'pending_intent',
    operation: clone(operation),
  };
}

function checkpointEntryBytes(operationKey, operation) {
  return Buffer.byteLength(canonicalizeJCS(checkpointEntryFor(operationKey, operation)), 'utf8');
}

function planFileMutationAdmission(intent, currentGeneration = 0) {
  const normalized = normalizeIntentForAdmission(intent);
  const pendingState = {
    ...clone(normalized),
    state: 'intent',
    generation: currentGeneration + 1,
    location: 'ledger',
  };
  const witnessCandidates = ['success', 'changed_error', 'unknown_error'].map(variant => (
    validateAppliedWitness(normalized, maximumWitnessForIntent(normalized, variant))
  ));
  const witnessStates = witnessCandidates.map(witness => appliedWitnessOperationState(
    normalized,
    witness,
    currentGeneration + 2,
    'ledger'
  ));
  const terminalStates = witnessStates.map((state, index) => terminalOperationState(
    state,
    terminalReceiptFromWitness(witnessCandidates[index]),
    currentGeneration + 3,
    'ledger'
  ));
  const deterministicCode = [...DETERMINISTIC_PREMUTATION_FAILURE_CODES]
    .filter(code => isDeterministicPremutationFailure(operationKind(normalized), code))
    .sort((left, right) => right.length - left.length)[0];
  const preMutationTerminal = validateStableTerminal(normalized, {
    response_type: RESPONSE_TYPE_BY_OPERATION[operationKind(normalized)],
    status: 'error',
    disk_state: 'unchanged',
    code: deterministicCode,
    message: maximumJcsEscapedString(MAX_TERMINAL_MESSAGE_BYTES),
    retryable: false,
  }, 'pre_mutation');
  const preMutationTerminalState = terminalOperationState(
    pendingState,
    preMutationTerminal,
    currentGeneration + 2,
    'ledger'
  );
  const recoveryTerminalStates = Object.entries(INTENT_RECOVERY_TERMINALS).map(
    ([code, diskState]) => ({
      ...terminalOperationState(
        pendingState,
        validateStableTerminal(normalized, {
          response_type: RESPONSE_TYPE_BY_OPERATION[operationKind(normalized)],
          status: 'error',
          disk_state: diskState,
          code,
          message: maximumJcsEscapedString(MAX_TERMINAL_MESSAGE_BYTES),
          retryable: false,
        }, 'intent_recovery'),
        currentGeneration + 2,
        'ledger'
      ),
      recovery_recorded_at: Number.MAX_SAFE_INTEGER,
    })
  );
  const witnessSizes = witnessStates.map(state => (
    checkpointEntryBytes(normalized.operation_key, state)
  ));
  const terminalSizes = [
    ...terminalStates.map(state => checkpointEntryBytes(normalized.operation_key, state)),
    checkpointEntryBytes(normalized.operation_key, preMutationTerminalState),
    ...recoveryTerminalStates.map(state => checkpointEntryBytes(
      normalized.operation_key,
      state
    )),
  ];
  const maximumWitnessIndex = witnessSizes.indexOf(Math.max(...witnessSizes));
  const sizes = {
    pending: checkpointEntryBytes(normalized.operation_key, pendingState),
    maximum_witness: witnessSizes[maximumWitnessIndex],
    maximum_terminal: Math.max(...terminalSizes),
  };
  return {
    intent: normalized,
    maximum_witness: witnessCandidates[maximumWitnessIndex],
    sizes,
    max_entry_bytes: Math.max(...Object.values(sizes)),
  };
}

class FileMutationStateStore {
  constructor(options) {
    this.stateDir = options.stateDir;
    this.agentID = options.agentID;
    this.io = options.fsPromises || fs.promises;
    this.faultInjector = options.faultInjector || null;
    this.writeAttempts = Math.max(1, Number(options.writeAttempts || 3));
    this.retryDelayMs = Math.max(0, Number(options.retryDelayMs || 0));
    this.paths = statePaths(this.stateDir);
    this.identityBindingPath = options.identityBindingPath || '';
    this.maxPendingIntents = Number.isSafeInteger(options.maxPendingIntents)
      ? options.maxPendingIntents
      : MAX_PENDING_INTENTS;
    this.maxProtectedReceipts = Number.isSafeInteger(options.maxProtectedReceipts)
      ? options.maxProtectedReceipts
      : MAX_PROTECTED_RECEIPTS;
    this.domainID = '';
    this.agentIDHash = sha256(Buffer.from(this.agentID, 'utf8'));
    this.generation = 0;
    this.headHash = ZERO_HEAD;
    this.recordCount = 0;
    this.operations = new Map();
    this.records = [];
    this.guardGenerations = [0, 0, 0];
    this.activeCheckpoint = null;
    this.checkpointCandidate = null;
    this.compactedThroughGeneration = 0;
    this.previousCheckpointHash = '';
    this.partialTailTruncated = false;
    this.currentLedgerNumber = 1;
    this.ledgerPaths = [];
    this._tail = Promise.resolve();
    this._closed = false;
    this._needsRecovery = false;
  }

  static paths(stateDir) {
    return statePaths(stateDir);
  }

  static debugActiveRetryTimers() {
    return activeRetryTimers.size;
  }

  static async provision(options) {
    const store = new FileMutationStateStore(options);
    store._validateAgentID();
    const binding = await store._readIdentityBinding();
    if (binding.status === 'active') return FileMutationStateStore.open(options);

    const existingMarker = await store._readIdentityMarkerIfPresent();
    if (existingMarker) {
      if (existingMarker.version !== STORE_VERSION
        || existingMarker.agent_id_hash !== store.agentIDHash
        || existingMarker.provision_authorization_id !== binding.provision_authorization_id
        || !UUID_RE.test(existingMarker.receipt_domain_id || '')) {
        throw corrupt('Provisioned receipt identity does not match first-upgrade authorization');
      }
      await store._stage('provision:binding', async () => {
        await writeFileDurably(store.io, store.identityBindingPath, Buffer.from(canonicalizeJCS(
          withChecksum({
            version: STORE_VERSION,
            agent_id_hash: store.agentIDHash,
            status: 'active',
            provision_authorization_id: binding.provision_authorization_id,
            receipt_domain_id: existingMarker.receipt_domain_id,
          })
        ), 'utf8'));
      });
      return FileMutationStateStore.open(options);
    }

    const provisional = await store._readProvisioningMarkerIfPresent();
    if (provisional?.status === 'identity_committed') {
      throw corrupt('Committed receipt identity evidence is missing its identity marker');
    }
    if (provisional && (
      provisional.agent_id_hash !== store.agentIDHash
      || provisional.provision_authorization_id !== binding.provision_authorization_id
      || !UUID_RE.test(provisional.receipt_domain_id || '')
    )) {
      throw corrupt('Incomplete receipt provisioning belongs to another identity transaction');
    }
    if (!provisional && await store._hasReceiptStateArtifacts()) {
      throw corrupt('Receipt state exists without a trustworthy provisioning identity');
    }

    await store._discardUnactivatedState();
    store.domainID = provisional?.receipt_domain_id || crypto.randomUUID();
    await store._stage('provision:authorization', async () => {
      await writeFileDurably(store.io, store.paths.provisioning, Buffer.from(canonicalizeJCS(
        withChecksum({
          version: STORE_VERSION,
          agent_id_hash: store.agentIDHash,
          status: 'initializing',
          provision_authorization_id: binding.provision_authorization_id,
          receipt_domain_id: store.domainID,
        })
      ), 'utf8'));
    });
    await store.io.mkdir(store.paths.ledgerDir, { recursive: true, mode: 0o700 });
    await store.io.mkdir(store.paths.checkpointDir, { recursive: true, mode: 0o700 });
    const ledger = path.join(store.paths.ledgerDir, ledgerName(1));
    await store._stage('provision:ledger', async () => {
      await writeFileDurably(store.io, ledger, makeLedgerHeader(store.domainID));
    });
    store.ledgerPaths = [ledger];
    await store._stage('provision:index', async () => {
      await store._writeIndex();
    });
    await store._stage('provision:manifest', async () => {
      await store._writeManifest();
    });
    for (let index = 0; index < store.paths.guards.length; index += 1) {
      await store._stage(`provision:${['guard-main', 'guard-backup', 'guard-third'][index]}`, async () => {
        await store._writeGuard(index);
      });
    }
    await store._stage('provision:identity', async () => {
      await writeFileDurably(store.io, store.paths.identity, Buffer.from(canonicalizeJCS(withChecksum({
        version: STORE_VERSION,
        agent_id_hash: store.agentIDHash,
        receipt_domain_id: store.domainID,
        provision_authorization_id: binding.provision_authorization_id,
      })), 'utf8'));
    });
    await store._stage('provision:identity-commit', async () => {
      await writeFileDurably(store.io, store.paths.provisioning, Buffer.from(canonicalizeJCS(
        withChecksum({
          version: STORE_VERSION,
          agent_id_hash: store.agentIDHash,
          status: 'identity_committed',
          provision_authorization_id: binding.provision_authorization_id,
          receipt_domain_id: store.domainID,
        })
      ), 'utf8'));
    });
    await store._stage('provision:binding', async () => {
      await writeFileDurably(store.io, store.identityBindingPath, Buffer.from(canonicalizeJCS(
        withChecksum({
          version: STORE_VERSION,
          agent_id_hash: store.agentIDHash,
          status: 'active',
          provision_authorization_id: binding.provision_authorization_id,
          receipt_domain_id: store.domainID,
        })
      ), 'utf8'));
    });
    return store;
  }

  static async open(options) {
    const store = new FileMutationStateStore(options);
    store._validateAgentID();
    await store._recover();
    return store;
  }

  _validateAgentID() {
    if (typeof this.agentID !== 'string' || this.agentID.length === 0) {
      throw codedError('FILE_MUTATION_STATE_UNPROVISIONED', 'Agent identity is required');
    }
    if (typeof this.identityBindingPath !== 'string' || this.identityBindingPath.length === 0) {
      throw codedError(
        'FILE_MUTATION_STATE_UNPROVISIONED',
        'Explicit Agent credential binding is required'
      );
    }
  }

  async _readIdentityBinding() {
    let parsed;
    try {
      parsed = JSON.parse(await this.io.readFile(this.identityBindingPath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw codedError(
          'FILE_MUTATION_STATE_UNPROVISIONED',
          'File mutation receipt domain is not authorized by Agent credentials'
        );
      }
      throw corrupt('File mutation credential binding is unreadable', error);
    }
    try {
      return validateIdentityBinding(parsed, this.agentIDHash);
    } catch (error) {
      if (error.code === FILE_MUTATION_STATE_CORRUPT) throw error;
      throw corrupt('File mutation credential binding is invalid', error);
    }
  }

  async _readIdentityMarkerIfPresent() {
    let parsed;
    try {
      parsed = JSON.parse(await this.io.readFile(this.paths.identity, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw corrupt('Receipt identity marker is unreadable', error);
    }
    try {
      return validateChecksummed(parsed, 'Receipt identity marker');
    } catch (error) {
      if (error.code === FILE_MUTATION_STATE_CORRUPT) throw error;
      throw corrupt('Receipt identity marker is invalid', error);
    }
  }

  async _readProvisioningMarkerIfPresent() {
    let parsed;
    try {
      parsed = JSON.parse(await this.io.readFile(this.paths.provisioning, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw corrupt('Receipt provisioning marker is unreadable', error);
    }
    try {
      validateChecksummed(parsed, 'Receipt provisioning marker');
    } catch (error) {
      if (error.code === FILE_MUTATION_STATE_CORRUPT) throw error;
      throw corrupt('Receipt provisioning marker is invalid', error);
    }
    if (parsed.version !== STORE_VERSION
      || !['initializing', 'identity_committed'].includes(parsed.status)) {
      throw corrupt('Receipt provisioning marker fields are invalid');
    }
    return parsed;
  }

  async _hasReceiptStateArtifacts() {
    const targets = [this.stateDir, ...this.paths.guards];
    for (const target of targets) {
      try {
        await this.io.access(target);
        return true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw corrupt('Receipt state cannot be inspected', error);
      }
    }
    return false;
  }

  async _readJSONIfPresent(target) {
    try {
      return JSON.parse(await this.io.readFile(target, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async _discardUnactivatedState() {
    await this.io.rm(this.stateDir, { recursive: true, force: true });
    await this.io.rm(this.paths.identity, { force: true });
    for (const guard of this.paths.guards) await this.io.rm(guard, { force: true });
  }

  async _inject(stage, phase) {
    if (this.faultInjector) await this.faultInjector(stage, phase);
  }

  async _stage(stage, action, options = {}) {
    const attempts = options.retry === false ? 1 : this.writeAttempts;
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        await this._inject(stage, 'before');
        await action();
        await this._inject(stage, 'after');
        return;
      } catch (error) {
        lastError = error;
        if (error.simulatedCrash || attempt >= attempts) throw error;
        if (this.retryDelayMs > 0) await wait(this.retryDelayMs);
      }
    }
    throw lastError;
  }

  _enqueue(action) {
    if (this._closed) return Promise.reject(codedError('FILE_MUTATION_STORE_CLOSED', 'Store is closed'));
    if (this._needsRecovery) {
      return Promise.reject(codedError(
        FILE_MUTATION_STATE_CORRUPT,
        'A durable commit was interrupted; reopen the store before continuing'
      ));
    }
    const run = this._tail.then(action);
    this._tail = run.catch(() => {});
    return run;
  }

  async close() {
    this._closed = true;
    await this._tail;
  }

  snapshot() {
    return {
      status: this._needsRecovery ? 'recovery_required' : 'ready',
      receipt_domain_id: this.domainID,
      generation: this.generation,
      head_hash: this.headHash,
      record_count: this.recordCount,
      guards: [...this.guardGenerations],
      ledger_paths: [...this.ledgerPaths],
      partial_tail_truncated: this.partialTailTruncated,
      active_checkpoint: clone(this.activeCheckpoint),
      checkpoint_candidate: clone(this.checkpointCandidate),
    };
  }

  getOperation(operationKey) {
    return clone(this.operations.get(operationKey));
  }

  listPendingOperations() {
    return [...this.operations.values()]
      .filter(operation => operation.state === 'intent')
      .map(operation => clone(operation));
  }

  _checkpointEntry(operationKey, operation) {
    return checkpointEntryFor(operationKey, operation);
  }

  _assertCheckpointEntryFits(operationKey, operation) {
    const size = checkpointEntryBytes(operationKey, operation);
    if (size > MAX_ENTRY_BYTES) {
      throw codedError('FILE_INVALID_REQUEST', 'Operation cannot fit a 32 KiB checkpoint entry');
    }
  }

  _assertAdmissionCapacity() {
    let pending = 0;
    let receipts = 0;
    for (const operation of this.operations.values()) {
      if (operation.state === 'receipt') receipts += 1;
      else pending += 1;
    }
    if (pending >= this.maxPendingIntents) {
      throw codedError('FILE_MUTATION_FAILED', 'Pending file mutation limit reached');
    }
    if (receipts + pending >= this.maxProtectedReceipts) {
      throw codedError(
        'FILE_MUTATION_FAILED',
        'No terminal receipt capacity remains for another mutation'
      );
    }
  }

  _assertRecoveredCapacity(operations) {
    let pending = 0;
    let receipts = 0;
    for (const operation of operations.values()) {
      if (operation.state === 'receipt') receipts += 1;
      else pending += 1;
    }
    if (pending > this.maxPendingIntents
      || receipts > this.maxProtectedReceipts
      || receipts + pending > this.maxProtectedReceipts) {
      throw corrupt('Recovered mutation state exceeds its durable receipt reservations');
    }
  }

  appendIntent(intent) {
    return this._enqueue(async () => {
      const admission = planFileMutationAdmission(intent, this.generation);
      const normalized = admission.intent;
      if (this.operations.has(normalized.operation_key)) {
        throw codedError('FILE_IDEMPOTENCY_CONFLICT', 'Operation already exists');
      }
      this._assertAdmissionCapacity();
      if (admission.max_entry_bytes > MAX_ENTRY_BYTES) {
        throw codedError('FILE_INVALID_REQUEST', 'Operation cannot fit a 32 KiB checkpoint entry');
      }
      return this._commitRecord('intent', normalized);
    });
  }

  appendAppliedWitness(operationKey, witness) {
    return this._enqueue(async () => {
      const current = this.operations.get(operationKey);
      if (!current || current.state !== 'intent') {
        throw codedError('FILE_MUTATION_STATE_UNCERTAIN', 'A durable intent is required');
      }
      const normalizedWitness = validateAppliedWitness(current, witness);
      this._assertCheckpointEntryFits(operationKey, {
        ...appliedWitnessOperationState(
          current,
          normalizedWitness,
          this.generation + 1,
          'ledger'
        ),
      });
      return this._commitRecord('applied_witness', {
        operation_key: operationKey,
        witness: normalizedWitness,
      });
    });
  }

  appendReceipt(operationKey, receipt) {
    return this._enqueue(async () => {
      const current = this.operations.get(operationKey);
      if (current?.state === 'receipt') {
        const existingReceipt = terminalReceiptFromOperation(current);
        if (receipt !== undefined
          && canonicalizeJCS(receipt) !== canonicalizeJCS(existingReceipt)) {
          throw codedError(
            'FILE_IDEMPOTENCY_CONFLICT',
            'Receipt replay differs from the durable terminal receipt'
          );
        }
        return {
          generation: current.generation,
          head_hash: this.headHash,
          type: 'receipt',
          replayed: true,
        };
      }
      if (!current) {
        throw codedError('FILE_MUTATION_STATE_UNCERTAIN', 'A durable intent is required');
      }
      let expectedReceipt;
      if (current.state === 'intent') {
        if (receipt === undefined) {
          throw codedError(
            'FILE_MUTATION_STATE_UNCERTAIN',
            'A deterministic pre-mutation terminal failure is required'
          );
        }
        expectedReceipt = validateStableTerminal(current, receipt, 'pre_mutation');
      } else if (current.state === 'applied_witness') {
        expectedReceipt = terminalReceiptFromWitness(current.witness);
        if (receipt !== undefined
          && canonicalizeJCS(receipt) !== canonicalizeJCS(expectedReceipt)) {
          throw codedError(
            'FILE_IDEMPOTENCY_CONFLICT',
            'Terminal receipt does not match the durable applied witness'
          );
        }
      } else {
        throw codedError('FILE_MUTATION_STATE_UNCERTAIN', 'Operation cannot become terminal');
      }
      const terminalState = terminalOperationState(
        current,
        expectedReceipt,
        this.generation + 1,
        'ledger'
      );
      this._assertCheckpointEntryFits(operationKey, terminalState);
      return this._commitRecord('receipt', {
        operation_key: operationKey,
        receipt: expectedReceipt,
      });
    });
  }

  appendIntentRecoveryReceipt(operationKey, receipt, options = {}) {
    return this._enqueue(async () => {
      const current = this.operations.get(operationKey);
      if (current?.state === 'receipt') {
        const existingReceipt = terminalReceiptFromOperation(current);
        if (canonicalizeJCS(receipt) !== canonicalizeJCS(existingReceipt)) {
          throw codedError(
            'FILE_IDEMPOTENCY_CONFLICT',
            'Intent recovery replay differs from the durable terminal receipt'
          );
        }
        return {
          generation: current.generation,
          head_hash: this.headHash,
          type: 'receipt',
          replayed: true,
        };
      }
      if (!current || current.state !== 'intent') {
        throw codedError(
          'FILE_MUTATION_STATE_UNCERTAIN',
          'A durable intent is required for recovery'
        );
      }
      const expectedReceipt = validateStableTerminal(
        current,
        receipt,
        'intent_recovery'
      );
      const recordedAt = Number(options.recordedAt);
      if (!Number.isSafeInteger(recordedAt)
        || recordedAt < Number(current.operation_expires_at)) {
        throw codedError(
          'FILE_INVALID_REQUEST',
          'Intent recovery receipt requires a valid durable recording time'
        );
      }
      const terminalState = {
        ...terminalOperationState(
          current,
          expectedReceipt,
          this.generation + 1,
          'ledger'
        ),
        recovery_recorded_at: recordedAt,
      };
      this._assertCheckpointEntryFits(operationKey, terminalState);
      return this._commitRecord('receipt', {
        operation_key: operationKey,
        receipt: expectedReceipt,
        origin: 'intent_recovery',
        recovery_recorded_at: recordedAt,
      });
    });
  }

  _recordFor(type, payload) {
    const generation = this.generation + 1;
    return {
      version: STORE_VERSION,
      receipt_domain_id: this.domainID,
      generation,
      type,
      previous_head_hash: this.headHash,
      payload_hash: canonicalHash(payload),
      payload,
    };
  }

  _frameFor(record) {
    const bytes = Buffer.from(canonicalizeJCS(record), 'utf8');
    if (bytes.length > MAX_RECORD_BYTES) {
      throw codedError('FILE_MUTATION_FAILED', 'Ledger record exceeds 1 MiB');
    }
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    const digest = crypto.createHash('sha256').update(bytes).digest();
    return { bytes: Buffer.concat([length, bytes, digest]), headHash: digest.toString('hex') };
  }

  async _commitRecord(type, payload) {
    const record = this._recordFor(type, payload);
    const framed = this._frameFor(record);
    const nextOperations = new Map(this.operations);
    const checkpoint = {
      active: clone(this.activeCheckpoint),
      candidate: clone(this.checkpointCandidate),
    };
    this._applyRecord(record, framed.headHash, nextOperations, checkpoint, 'ledger');
    const nextRecords = [...this.records, { record, headHash: framed.headHash }];
    const nextState = {
      generation: record.generation,
      headHash: framed.headHash,
      recordCount: this.recordCount + 1,
      operations: nextOperations,
      records: nextRecords,
      activeCheckpoint: checkpoint.active,
      checkpointCandidate: checkpoint.candidate,
    };
    const ledger = path.join(this.paths.ledgerDir, ledgerName(this.currentLedgerNumber));

    let ledgerMayHaveChanged = false;
    try {
      const ledgerStage = `${type}:ledger`;
      await this._inject(ledgerStage, 'before');
      ledgerMayHaveChanged = true;
      try {
        await appendDurably(this.io, ledger, framed.bytes);
        await this._inject(ledgerStage, 'after');
      } catch (error) {
        throw error;
      }
      await this._stage(`${type}:index`, () => this._writeIndex(nextState));
      await this._stage(`${type}:manifest`, () => this._writeManifest(nextState));
      for (let index = 0; index < this.paths.guards.length; index += 1) {
        await this._stage(`${type}:${['guard-main', 'guard-backup', 'guard-third'][index]}`, () => (
          this._writeGuard(index, nextState)
        ));
      }
    } catch (error) {
      if (ledgerMayHaveChanged) this._needsRecovery = true;
      throw error;
    }

    this.generation = nextState.generation;
    this.headHash = nextState.headHash;
    this.recordCount = nextState.recordCount;
    this.operations = nextState.operations;
    this.records = nextState.records;
    this.activeCheckpoint = nextState.activeCheckpoint;
    this.checkpointCandidate = nextState.checkpointCandidate;
    this.guardGenerations = [this.generation, this.generation, this.generation];
    return { generation: this.generation, head_hash: this.headHash, type };
  }

  _applyRecord(record, headHash, operations, checkpoint, location) {
    const payload = record.payload;
    switch (record.type) {
      case 'intent': {
        if (operations.has(payload.operation_key)) throw corrupt('Duplicate operation intent');
        let admission;
        try {
          admission = planFileMutationAdmission(payload, record.generation - 1);
        } catch (error) {
          throw corrupt('Intent does not satisfy its witness admission contract', error);
        }
        if (admission.max_entry_bytes > MAX_ENTRY_BYTES) {
          throw corrupt('Intent exceeds its admitted checkpoint representation');
        }
        operations.set(payload.operation_key, {
          ...admission.intent,
          state: 'intent',
          generation: record.generation,
          location,
        });
        break;
      }
      case 'applied_witness': {
        const current = operations.get(payload.operation_key);
        if (!current || current.state !== 'intent') throw corrupt('Witness without pending intent');
        let normalizedWitness;
        try {
          normalizedWitness = validateAppliedWitness(current, payload.witness);
        } catch (error) {
          throw corrupt('Applied witness violates its admitted witness contract', error);
        }
        operations.set(payload.operation_key, appliedWitnessOperationState(
          current,
          normalizedWitness,
          record.generation,
          location
        ));
        break;
      }
      case 'receipt': {
        const current = operations.get(payload.operation_key);
        if (!current || !['intent', 'applied_witness'].includes(current.state)) {
          throw corrupt('Receipt without a valid predecessor');
        }
        if (payload.origin !== undefined && payload.origin !== 'intent_recovery') {
          throw corrupt('Receipt has an unknown origin');
        }
        if (current.state === 'applied_witness' && payload.origin !== undefined) {
          throw corrupt('Applied-witness receipt cannot change its origin');
        }
        let expectedReceipt;
        if (current.state === 'intent') {
          try {
            expectedReceipt = validateStableTerminal(
              current,
              payload.receipt,
              payload.origin === 'intent_recovery' ? 'intent_recovery' : 'pre_mutation'
            );
          } catch (error) {
            throw corrupt('Intent receipt is not an approved terminal failure', error);
          }
        } else {
          expectedReceipt = terminalReceiptFromWitness(current.witness);
        }
        if (canonicalizeJCS(payload.receipt) !== canonicalizeJCS(expectedReceipt)) {
          throw corrupt('Receipt differs from its durable applied witness');
        }
        const terminalState = terminalOperationState(
          current,
          expectedReceipt,
          record.generation,
          location
        );
        if (payload.origin === 'intent_recovery') {
          if (!Number.isSafeInteger(payload.recovery_recorded_at)
            || payload.recovery_recorded_at < Number(current.operation_expires_at)) {
            throw corrupt('Intent recovery receipt has an invalid recording time');
          }
          terminalState.recovery_recorded_at = payload.recovery_recorded_at;
        } else if (payload.recovery_recorded_at !== undefined) {
          throw corrupt('Ordinary receipt cannot carry a recovery recording time');
        }
        operations.set(payload.operation_key, terminalState);
        break;
      }
      case 'checkpoint_header': {
        if (checkpoint.candidate && !checkpoint.candidate.footer) {
          throw corrupt('Interleaved checkpoint header');
        }
        const expectedPreviousCheckpointHash = checkpoint.active?.footer_hash
          ?? checkpoint.expectedPreviousCheckpointHash
          ?? '';
        if (!UUID_RE.test(payload.checkpoint_id || '')
          || !Number.isSafeInteger(payload.included_through_generation)
          || payload.included_through_generation < 0
          || record.generation !== payload.included_through_generation + 1
          || !HASH_RE.test(payload.included_ledger_head || '')
          || record.previous_head_hash !== payload.included_ledger_head
          || !Number.isSafeInteger(payload.part_count)
          || payload.part_count < 1
          || payload.part_count > MAX_CHECKPOINT_PARTS
          || !Number.isSafeInteger(payload.protected_receipt_count)
          || payload.protected_receipt_count < 0
          || payload.protected_receipt_count > MAX_PROTECTED_RECEIPTS
          || !Number.isSafeInteger(payload.pending_intent_count)
          || payload.pending_intent_count < 0
          || payload.pending_intent_count > MAX_PENDING_INTENTS
          || payload.protected_receipt_count + payload.pending_intent_count
            > MAX_PROTECTED_RECEIPTS
          || !Number.isSafeInteger(payload.total_entry_bytes)
          || payload.total_entry_bytes < 0
          || !HASH_RE.test(payload.entries_digest || '')
          || !(payload.previous_checkpoint_hash === ''
            || HASH_RE.test(payload.previous_checkpoint_hash || ''))
          || payload.previous_checkpoint_hash !== expectedPreviousCheckpointHash
          || !(payload.retention_cleanup_before === null
            || (Number.isSafeInteger(payload.retention_cleanup_before)
              && payload.retention_cleanup_before >= 0))
          || !Number.isSafeInteger(payload.target_part_bytes)
          || payload.target_part_bytes < 256
          || payload.target_part_bytes > MAX_PART_ENTRY_BYTES) {
          throw corrupt('Checkpoint header fields are invalid');
        }
        checkpoint.candidate = {
          ...clone(payload),
          header_generation: record.generation,
          header_hash: headHash,
          completed_parts: [],
        };
        checkpoint.expectedPreviousCheckpointHash = null;
        break;
      }
      case 'checkpoint_part': {
        const candidate = checkpoint.candidate;
        if (!candidate || candidate.checkpoint_id !== payload.checkpoint_id) {
          throw corrupt('Checkpoint part does not match the active candidate');
        }
        const partIndex = candidate.completed_parts.length;
        const expectedPrevious = partIndex === 0
          ? ''
          : candidate.completed_parts[candidate.completed_parts.length - 1].part_hash;
        if (candidate.footer
          || payload.part_count !== candidate.part_count
          || payload.part_index !== partIndex
          || payload.previous_part_hash !== expectedPrevious
          || !Array.isArray(payload.entries)
          || payload.part_entries_digest !== canonicalHash(payload.entries)) {
          throw corrupt('Checkpoint part order is invalid');
        }
        const entryBytes = payload.entries.map(entry => {
          const size = Buffer.byteLength(canonicalizeJCS(entry), 'utf8');
          if (size > MAX_ENTRY_BYTES) throw corrupt('Checkpoint entry exceeds 32 KiB');
          return size;
        });
        const totalPartEntryBytes = entryBytes.reduce((sum, size) => sum + size, 0);
        if (totalPartEntryBytes > MAX_PART_ENTRY_BYTES
          || Buffer.byteLength(canonicalizeJCS(record), 'utf8') > MAX_PART_RECORD_BYTES) {
          throw corrupt('Checkpoint part exceeds its durable size limit');
        }
        candidate.completed_parts.push({
          part_index: payload.part_index,
          part_hash: headHash,
          entries: clone(payload.entries),
          part_entries_digest: payload.part_entries_digest,
          total_entry_bytes: totalPartEntryBytes,
        });
        break;
      }
      case 'checkpoint_footer': {
        const candidate = checkpoint.candidate;
        if (!candidate || candidate.checkpoint_id !== payload.checkpoint_id) {
          throw corrupt('Checkpoint footer does not match the candidate');
        }
        const orderedPartHashes = candidate.completed_parts.map(part => part.part_hash);
        if (candidate.footer
          || payload.part_count !== candidate.part_count
          || candidate.completed_parts.length !== payload.part_count) {
          throw corrupt('Checkpoint footer is missing parts');
        }
        const entries = candidate.completed_parts.flatMap(part => part.entries);
        const entriesDigest = canonicalHash(entries);
        const totalEntryBytes = entries.reduce(
          (sum, entry) => sum + Buffer.byteLength(canonicalizeJCS(entry), 'utf8'),
          0
        );
        const protectedReceiptCount = entries.filter(
          entry => entry?.entry_type === 'terminal_receipt'
        ).length;
        const pendingIntentCount = entries.filter(
          entry => entry?.entry_type === 'pending_intent'
        ).length;
        const operationKeys = entries.map(entry => entry?.operation_key);
        const sortedKeys = [...operationKeys].sort((left, right) => left.localeCompare(right));
        if (entries.some(entry => (
          !entry || typeof entry.operation_key !== 'string' || !entry.operation
          || !['terminal_receipt', 'pending_intent'].includes(entry.entry_type)
          || (entry.entry_type === 'terminal_receipt' && entry.operation.state !== 'receipt')
          || (entry.entry_type === 'pending_intent'
            && !['intent', 'applied_witness'].includes(entry.operation.state))
        ))
          || new Set(operationKeys).size !== operationKeys.length
          || operationKeys.some((key, index) => key !== sortedKeys[index])
          || entriesDigest !== payload.entries_digest
          || payload.entries_digest !== candidate.entries_digest
          || totalEntryBytes !== payload.total_entry_bytes
          || totalEntryBytes !== candidate.total_entry_bytes
          || protectedReceiptCount !== payload.protected_receipt_count
          || protectedReceiptCount !== candidate.protected_receipt_count
          || pendingIntentCount !== payload.pending_intent_count
          || pendingIntentCount !== candidate.pending_intent_count
          || payload.included_through_generation !== candidate.included_through_generation
          || canonicalizeJCS(payload.ordered_part_hashes) !== canonicalizeJCS(orderedPartHashes)
          || payload.parts_merkle_root !== canonicalHash(orderedPartHashes)) {
          throw corrupt('Checkpoint footer aggregate fields are invalid');
        }
        candidate.footer_generation = record.generation;
        candidate.footer_hash = headHash;
        candidate.footer = clone(payload);
        candidate.entries = entries;
        operations.clear();
        for (const entry of entries) {
          operations.set(entry.operation_key, {
            ...clone(entry.operation),
            location: `checkpoint:${candidate.checkpoint_id}`,
          });
        }
        checkpoint.active = {
          checkpoint_id: candidate.checkpoint_id,
          footer_generation: candidate.footer_generation,
          included_through_generation: candidate.included_through_generation,
          part_count: candidate.part_count,
          previous_checkpoint_hash: candidate.previous_checkpoint_hash,
          parts_merkle_root: candidate.footer.parts_merkle_root,
          entries_digest: candidate.footer.entries_digest,
          protected_receipt_count: candidate.protected_receipt_count,
          pending_intent_count: candidate.pending_intent_count,
          total_entry_bytes: candidate.total_entry_bytes,
          footer_hash: candidate.footer_hash,
        };
        break;
      }
      default:
        throw corrupt(`Unknown ledger record type: ${record.type}`);
    }
  }

  _indexObject(state = null) {
    const operations = state?.operations || this.operations;
    const generation = state?.generation ?? this.generation;
    const headHash = state?.headHash || this.headHash;
    const entries = {};
    for (const key of [...operations.keys()].sort()) {
      const value = operations.get(key);
      entries[key] = {
        generation: value.generation,
        fingerprint_sha256: value.fingerprint_sha256,
        state: value.state,
        result_hash: value.state === 'receipt'
          ? canonicalHash(terminalReceiptFromOperation(value))
          : '',
        location: value.location || 'ledger',
      };
    }
    return withChecksum({
      version: STORE_VERSION,
      receipt_domain_id: this.domainID,
      generation,
      head_hash: headHash,
      entries,
    });
  }

  _manifestObject(state = null) {
    const operations = state?.operations || this.operations;
    return withChecksum({
      version: STORE_VERSION,
      receipt_domain_id: this.domainID,
      generation: state?.generation ?? this.generation,
      head_hash: state?.headHash || this.headHash,
      record_count: state?.recordCount ?? this.recordCount,
      index_digest: operationIndexDigest(operations),
      compacted_through_generation: this.compactedThroughGeneration,
      previous_checkpoint_hash: this.previousCheckpointHash,
      active_checkpoint: clone(state?.activeCheckpoint ?? this.activeCheckpoint),
      checkpoint_candidate: clone(state?.checkpointCandidate ?? this.checkpointCandidate),
    });
  }

  _validateActiveManifest(manifest, activeCheckpoint) {
    if (!manifest || manifest.version !== STORE_VERSION
      || manifest.receipt_domain_id !== this.domainID
      || !activeCheckpoint
      || !manifest.active_checkpoint) {
      throw corrupt('Compacted ledger requires a complete active checkpoint manifest');
    }
    const active = manifest.active_checkpoint;
    const required = [
      'checkpoint_id',
      'footer_generation',
      'included_through_generation',
      'part_count',
      'previous_checkpoint_hash',
      'parts_merkle_root',
      'entries_digest',
      'protected_receipt_count',
      'pending_intent_count',
      'total_entry_bytes',
      'footer_hash',
    ];
    if (required.some(field => active[field] === undefined)
      || canonicalizeJCS(active) !== canonicalizeJCS(activeCheckpoint)) {
      throw corrupt('Active checkpoint manifest does not match the ledger checkpoint');
    }
  }

  _guardObject(state = null) {
    return withChecksum({
      version: STORE_VERSION,
      agent_id_hash: this.agentIDHash,
      receipt_domain_id: this.domainID,
      generation: state?.generation ?? this.generation,
      head_hash: state?.headHash || this.headHash,
    });
  }

  async _writeIndex(state = null) {
    await writeFileDurably(
      this.io,
      this.paths.index,
      Buffer.from(canonicalizeJCS(this._indexObject(state)), 'utf8')
    );
  }

  async _writeManifest(state = null) {
    await writeFileDurably(
      this.io,
      this.paths.manifest,
      Buffer.from(canonicalizeJCS(this._manifestObject(state)), 'utf8')
    );
  }

  async _writeGuard(index, state = null) {
    await writeFileDurably(
      this.io,
      this.paths.guards[index],
      Buffer.from(canonicalizeJCS(this._guardObject(state)), 'utf8')
    );
  }

  async _recover() {
    const binding = await this._readIdentityBinding();
    if (binding.status !== 'active') {
      throw codedError(
        'FILE_MUTATION_STATE_UNPROVISIONED',
        'File mutation receipt domain has not completed provisioning'
      );
    }
    let marker;
    try {
      marker = validateChecksummed(
        JSON.parse(await this.io.readFile(this.paths.identity, 'utf8')),
        'Receipt identity marker'
      );
    } catch (error) {
      if (error.code === 'ENOENT') {
        throw corrupt('Active Agent credentials have lost the receipt identity marker');
      }
      if (error.code === FILE_MUTATION_STATE_CORRUPT) throw error;
      throw corrupt('Receipt identity marker is unreadable', error);
    }
    if (marker.version !== STORE_VERSION || marker.agent_id_hash !== this.agentIDHash
      || marker.receipt_domain_id !== binding.receipt_domain_id
      || marker.provision_authorization_id !== binding.provision_authorization_id
      || !UUID_RE.test(marker.receipt_domain_id || '')) {
      throw corrupt('Receipt identity marker does not match the Agent identity');
    }
    this.domainID = marker.receipt_domain_id;

    const guards = [];
    for (let index = 0; index < this.paths.guards.length; index += 1) {
      try {
        const parsed = validateChecksummed(
          JSON.parse(await this.io.readFile(this.paths.guards[index], 'utf8')),
          `External guard ${index}`
        );
        if (parsed.version !== STORE_VERSION || parsed.agent_id_hash !== this.agentIDHash
          || parsed.receipt_domain_id !== this.domainID
          || !Number.isSafeInteger(parsed.generation) || parsed.generation < 0
          || !HASH_RE.test(parsed.head_hash || '')) {
          throw corrupt(`External guard ${index} has invalid identity or fields`);
        }
        guards.push({ index, ...parsed });
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== FILE_MUTATION_STATE_CORRUPT) {
          // Invalid JSON is an invalid replica; all-invalid is handled below.
        }
      }
    }
    if (guards.length === 0) throw corrupt('No valid external guard remains');
    for (let left = 0; left < guards.length; left += 1) {
      for (let right = left + 1; right < guards.length; right += 1) {
        if (guards[left].generation === guards[right].generation
          && guards[left].head_hash !== guards[right].head_hash) {
          throw corrupt('External guards disagree at the same generation');
        }
      }
    }
    const maximumGuard = guards.reduce((highest, item) => (
      item.generation > highest.generation ? item : highest
    ));

    let manifestHint = null;
    try {
      manifestHint = validateChecksummed(
        JSON.parse(await this.io.readFile(this.paths.manifest, 'utf8')),
        'File mutation manifest'
      );
    } catch (error) {
      if (error.code !== 'ENOENT') manifestHint = null;
    }

    const scanned = await this._scanLedger(manifestHint);
    this._assertRecoveredCapacity(scanned.operations);
    this.generation = scanned.generation;
    this.headHash = scanned.headHash;
    this.recordCount = scanned.recordCount;
    this.operations = scanned.operations;
    this.records = scanned.records;
    this.activeCheckpoint = scanned.activeCheckpoint;
    this.checkpointCandidate = scanned.checkpointCandidate;
    this.ledgerPaths = scanned.ledgerPaths;
    this.currentLedgerNumber = scanned.currentLedgerNumber;
    this.partialTailTruncated = scanned.partialTailTruncated;

    if (maximumGuard.generation > this.generation) {
      throw corrupt('External guard is ahead of the authoritative ledger');
    }
    if (maximumGuard.generation === this.generation
      && maximumGuard.head_hash !== this.headHash) {
      throw corrupt('Ledger head differs from the external high-water guard');
    }
    if (this.generation > maximumGuard.generation + 1) {
      throw corrupt('Ledger advanced by more than one unguarded generation');
    }
    if (this.generation === maximumGuard.generation + 1) {
      const previous = this.records[this.records.length - 2];
      const expectedPrevious = maximumGuard.generation === 0 ? ZERO_HEAD : previous?.headHash;
      if (expectedPrevious !== maximumGuard.head_hash) {
        throw corrupt('Recoverable next generation does not follow the guard head');
      }
    }

    await this._writeIndex();
    await this._writeManifest();
    for (let index = 0; index < this.paths.guards.length; index += 1) {
      await this._writeGuard(index);
    }
    this.guardGenerations = [this.generation, this.generation, this.generation];

    const unresolvedWitnesses = [...this.operations.entries()]
      .filter(([, value]) => value.state === 'applied_witness');
    for (const [operationKey] of unresolvedWitnesses) {
      await this.appendReceipt(operationKey);
    }

    if (this.checkpointCandidate?.footer) {
      await this._activateRecoveredCheckpoint();
    } else if (this.checkpointCandidate) {
      await this._resumeCheckpoint();
    }
  }

  async _scanLedger(manifestHint = null) {
    let names;
    try {
      names = (await this.io.readdir(this.paths.ledgerDir))
        .filter(name => /^ledger-\d{6}\.bin$/.test(name))
        .sort();
    } catch (error) {
      throw corrupt('Ledger directory is missing', error);
    }
    if (names.length === 0) throw corrupt('No authoritative ledger segment remains');

    let generation = 0;
    let headHash = ZERO_HEAD;
    let recordCount = 0;
    let records = [];
    let operations = new Map();
    let checkpoint = {
      active: null,
      candidate: null,
      expectedPreviousCheckpointHash:
        manifestHint?.active_checkpoint?.previous_checkpoint_hash ?? null,
    };
    let partialTailTruncated = false;
    let bootstrappedFromCheckpoint = false;
    const ledgerPaths = names.map(name => path.join(this.paths.ledgerDir, name));

    for (let segmentIndex = 0; segmentIndex < ledgerPaths.length; segmentIndex += 1) {
      const target = ledgerPaths[segmentIndex];
      let bytes;
      try {
        bytes = await this.io.readFile(target);
      } catch (error) {
        throw corrupt(`Ledger segment ${path.basename(target)} is unreadable`, error);
      }
      if (bytes.length < LEDGER_HEADER_BYTES
        || !bytes.subarray(0, LEDGER_MAGIC.length).equals(LEDGER_MAGIC)
        || bytes.subarray(LEDGER_MAGIC.length, LEDGER_HEADER_BYTES).toString('ascii') !== this.domainID) {
        throw corrupt(`Ledger segment ${path.basename(target)} has an invalid header`);
      }
      let offset = LEDGER_HEADER_BYTES;
      let lastGoodOffset = offset;
      while (offset < bytes.length) {
        const remaining = bytes.length - offset;
        if (remaining < 8) {
          if (segmentIndex !== ledgerPaths.length - 1) throw corrupt('Partial frame outside final EOF');
          partialTailTruncated = true;
          break;
        }
        const length = Number(bytes.readBigUInt64BE(offset));
        if (!Number.isSafeInteger(length) || length < 2 || length > MAX_RECORD_BYTES) {
          throw corrupt('Ledger frame has an invalid canonical length');
        }
        const frameBytes = 8 + length + 32;
        if (remaining < frameBytes) {
          if (segmentIndex !== ledgerPaths.length - 1) throw corrupt('Partial frame outside final EOF');
          partialTailTruncated = true;
          break;
        }
        const canonicalBytes = bytes.subarray(offset + 8, offset + 8 + length);
        const trailer = bytes.subarray(offset + 8 + length, offset + frameBytes);
        const actual = crypto.createHash('sha256').update(canonicalBytes).digest();
        if (!actual.equals(trailer)) throw corrupt('Complete ledger frame checksum is invalid');
        let record;
        try {
          record = JSON.parse(canonicalBytes.toString('utf8'));
        } catch (error) {
          throw corrupt('Complete ledger frame JSON is invalid', error);
        }
        if (canonicalizeJCS(record) !== canonicalBytes.toString('utf8')) {
          throw corrupt('Ledger record is not canonical JCS');
        }
        if (record.version !== STORE_VERSION || record.receipt_domain_id !== this.domainID
          || !Number.isSafeInteger(record.generation)
          || !HASH_RE.test(record.previous_head_hash || '')
          || canonicalHash(record.payload) !== record.payload_hash) {
          throw corrupt('Ledger record identity or payload hash is invalid');
        }

        if (recordCount === 0 && record.type === 'checkpoint_header' && record.generation > 1) {
          if (record.previous_head_hash !== record.payload.included_ledger_head
            || record.generation !== record.payload.included_through_generation + 1) {
            throw corrupt('Checkpoint ledger base is invalid');
          }
          generation = record.payload.included_through_generation;
          headHash = record.payload.included_ledger_head;
          bootstrappedFromCheckpoint = true;
        }
        if (record.generation !== generation + 1 || record.previous_head_hash !== headHash) {
          throw corrupt('Ledger generation or hash chain is broken');
        }
        const nextHead = trailer.toString('hex');
        this._applyRecord(record, nextHead, operations, checkpoint, 'ledger');
        generation = record.generation;
        headHash = nextHead;
        recordCount += 1;
        records.push({ record, headHash: nextHead });
        offset += frameBytes;
        lastGoodOffset = offset;
      }
      if (partialTailTruncated && segmentIndex === ledgerPaths.length - 1) {
        const handle = await this.io.open(target, 'r+');
        try {
          await handle.truncate(lastGoodOffset);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await syncDirectory(this.io, path.dirname(target));
      }
    }

    if (!checkpoint.candidate?.footer && bootstrappedFromCheckpoint) {
      throw corrupt('Checkpoint ledger is missing its complete footer');
    }
    if (bootstrappedFromCheckpoint) {
      this._validateActiveManifest(manifestHint, checkpoint.active);
    }

    return {
      generation,
      headHash,
      recordCount,
      records,
      operations,
      activeCheckpoint: checkpoint.active,
      checkpointCandidate: checkpoint.candidate,
      ledgerPaths,
      currentLedgerNumber: Number(names[names.length - 1].slice(7, 13)),
      partialTailTruncated,
    };
  }

  _checkpointEntries(retentionCleanupBefore = null) {
    return [...this.operations.entries()]
      .filter(([, operation]) => {
        if (retentionCleanupBefore === null || operation.state !== 'receipt') return true;
        const cleanupAt = receiptCleanupAt(operation);
        return cleanupAt === null || retentionCleanupBefore < cleanupAt;
      })
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([operationKey, operation]) => this._checkpointEntry(operationKey, operation));
  }

  createCheckpoint(options = {}) {
    return this._enqueue(() => this._createCheckpoint(options));
  }

  async _createCheckpoint(options = {}) {
    if ([...this.operations.values()].some(value => value.state === 'applied_witness')) {
      throw codedError('FILE_MUTATION_FAILED', 'Applied witnesses must become receipts before checkpoint');
    }
    const retentionCleanupBefore = options.retentionCleanupBefore === undefined
      ? null
      : Number(options.retentionCleanupBefore);
    if (retentionCleanupBefore !== null
      && (!Number.isSafeInteger(retentionCleanupBefore) || retentionCleanupBefore < 0)) {
      throw codedError('FILE_INVALID_REQUEST', 'Invalid receipt cleanup cutoff');
    }
    const entries = this._checkpointEntries(retentionCleanupBefore);
    const encoded = entries.map(entry => Buffer.byteLength(canonicalizeJCS(entry), 'utf8'));
    if (encoded.some(size => size > MAX_ENTRY_BYTES)) {
      throw codedError('FILE_MUTATION_FAILED', 'Checkpoint entry exceeds 32 KiB');
    }
    const targetPartBytes = Math.min(
      MAX_PART_ENTRY_BYTES,
      Math.max(256, Number(options.targetPartBytes || MAX_PART_ENTRY_BYTES))
    );
    const parts = [];
    let current = [];
    let currentBytes = 2;
    for (let index = 0; index < entries.length; index += 1) {
      const entryBytes = encoded[index] + (current.length > 0 ? 1 : 0);
      if (current.length > 0 && currentBytes + entryBytes > targetPartBytes) {
        parts.push(current);
        current = [];
        currentBytes = 2;
      }
      current.push(entries[index]);
      currentBytes += encoded[index] + (current.length > 1 ? 1 : 0);
    }
    if (current.length > 0 || parts.length === 0) parts.push(current);
    if (parts.length > MAX_CHECKPOINT_PARTS) {
      throw codedError('FILE_MUTATION_FAILED', 'Checkpoint exceeds 768 parts');
    }

    const oldSegments = [...this.ledgerPaths];
    const nextNumber = this.currentLedgerNumber + 1;
    const nextLedger = path.join(this.paths.ledgerDir, ledgerName(nextNumber));
    await writeFileDurably(this.io, nextLedger, makeLedgerHeader(this.domainID));
    this.currentLedgerNumber = nextNumber;
    this.ledgerPaths.push(nextLedger);

    const checkpointID = crypto.randomUUID();
    const entriesDigest = canonicalHash(entries);
    const totalEntryBytes = encoded.reduce((sum, size) => sum + size, 0);
    const protectedReceiptCount = entries.filter(entry => entry.entry_type === 'terminal_receipt').length;
    const pendingIntentCount = entries.length - protectedReceiptCount;
    const header = {
      checkpoint_id: checkpointID,
      previous_checkpoint_hash: this.activeCheckpoint?.footer_hash || '',
      included_through_generation: this.generation,
      included_ledger_head: this.headHash,
      part_count: parts.length,
      protected_receipt_count: protectedReceiptCount,
      pending_intent_count: pendingIntentCount,
      total_entry_bytes: totalEntryBytes,
      entries_digest: entriesDigest,
      retention_cleanup_before: retentionCleanupBefore,
      target_part_bytes: targetPartBytes,
    };
    await this._commitRecord('checkpoint_header', header);
    let previousPartHash = '';
    for (let index = 0; index < parts.length; index += 1) {
      const payload = {
        checkpoint_id: checkpointID,
        part_index: index,
        part_count: parts.length,
        previous_part_hash: previousPartHash,
        entries: parts[index],
        part_entries_digest: canonicalHash(parts[index]),
      };
      const committed = await this._commitRecord('checkpoint_part', payload);
      previousPartHash = committed.head_hash;
      const partRecordSize = Buffer.byteLength(canonicalizeJCS(this.records[this.records.length - 1].record), 'utf8');
      if (partRecordSize > MAX_PART_RECORD_BYTES) {
        throw codedError('FILE_MUTATION_FAILED', 'Complete checkpoint part exceeds 512 KiB');
      }
    }
    const footer = {
      checkpoint_id: checkpointID,
      part_count: parts.length,
      ordered_part_hashes: this.checkpointCandidate.completed_parts.map(part => part.part_hash),
      parts_merkle_root: canonicalHash(
        this.checkpointCandidate.completed_parts.map(part => part.part_hash)
      ),
      entries_digest: entriesDigest,
      total_entry_bytes: totalEntryBytes,
      included_through_generation: header.included_through_generation,
      protected_receipt_count: protectedReceiptCount,
      pending_intent_count: pendingIntentCount,
    };
    await this._commitRecord('checkpoint_footer', footer);
    await this._activateCheckpoint();

    let deleted = 0;
    for (const segment of oldSegments) {
      await this.io.unlink(segment);
      await syncDirectory(this.io, this.paths.ledgerDir);
      deleted += 1;
      await this._inject('checkpoint:delete-segment', 'after');
    }
    this.ledgerPaths = [nextLedger];
    return {
      checkpoint_id: checkpointID,
      part_count: parts.length,
      old_segments_deleted: deleted === oldSegments.length,
    };
  }

  async _activateCheckpoint() {
    const candidate = this.checkpointCandidate;
    if (!candidate?.footer) throw corrupt('Cannot activate an incomplete checkpoint');
    this.activeCheckpoint = {
      checkpoint_id: candidate.checkpoint_id,
      footer_generation: candidate.footer_generation,
      included_through_generation: candidate.included_through_generation,
      part_count: candidate.part_count,
      previous_checkpoint_hash: candidate.previous_checkpoint_hash,
      parts_merkle_root: candidate.footer.parts_merkle_root,
      entries_digest: candidate.footer.entries_digest,
      protected_receipt_count: candidate.protected_receipt_count,
      pending_intent_count: candidate.pending_intent_count,
      total_entry_bytes: candidate.total_entry_bytes,
      footer_hash: candidate.footer_hash,
    };
    this.previousCheckpointHash = candidate.footer_hash;
    this.compactedThroughGeneration = candidate.included_through_generation;
    this.checkpointCandidate = null;
    await this._stage('checkpoint:activation', () => this._writeManifest());
  }

  async _activateRecoveredCheckpoint() {
    await this._activateCheckpoint();
    await this._deleteCoveredSegments();
  }

  async _resumeCheckpoint() {
    // The metadata lock prevented interleaving, so the current operation map
    // deterministically reconstructs the same sorted checkpoint entries.
    const candidate = this.checkpointCandidate;
    const entries = this._checkpointEntries(candidate.retention_cleanup_before);
    if (canonicalHash(entries) !== candidate.entries_digest) {
      throw corrupt('Incomplete checkpoint cannot be deterministically resumed');
    }
    const targetPartBytes = candidate.target_part_bytes;
    const parts = [];
    let current = [];
    let currentBytes = 2;
    for (const entry of entries) {
      const size = Buffer.byteLength(canonicalizeJCS(entry), 'utf8');
      if (current.length && currentBytes + size + 1 > targetPartBytes) {
        parts.push(current);
        current = [];
        currentBytes = 2;
      }
      current.push(entry);
      currentBytes += size + (current.length > 1 ? 1 : 0);
    }
    if (current.length || parts.length === 0) parts.push(current);
    if (parts.length !== candidate.part_count) throw corrupt('Checkpoint part plan changed');
    let previousPartHash = candidate.completed_parts[candidate.completed_parts.length - 1]?.part_hash || '';
    for (let index = candidate.completed_parts.length; index < parts.length; index += 1) {
      const committed = await this._commitRecord('checkpoint_part', {
        checkpoint_id: candidate.checkpoint_id,
        part_index: index,
        part_count: parts.length,
        previous_part_hash: previousPartHash,
        entries: parts[index],
        part_entries_digest: canonicalHash(parts[index]),
      });
      previousPartHash = committed.head_hash;
    }
    await this._commitRecord('checkpoint_footer', {
      checkpoint_id: candidate.checkpoint_id,
      part_count: parts.length,
      ordered_part_hashes: this.checkpointCandidate.completed_parts.map(part => part.part_hash),
      parts_merkle_root: canonicalHash(
        this.checkpointCandidate.completed_parts.map(part => part.part_hash)
      ),
      entries_digest: candidate.entries_digest,
      total_entry_bytes: candidate.total_entry_bytes,
      included_through_generation: candidate.included_through_generation,
      protected_receipt_count: candidate.protected_receipt_count,
      pending_intent_count: candidate.pending_intent_count,
    });
    await this._activateCheckpoint();
    await this._deleteCoveredSegments();
  }

  async _deleteCoveredSegments() {
    const current = path.join(this.paths.ledgerDir, ledgerName(this.currentLedgerNumber));
    for (const ledger of [...this.ledgerPaths]) {
      if (ledger === current) continue;
      await this.io.rm(ledger, { force: true });
      await syncDirectory(this.io, this.paths.ledgerDir);
    }
    this.ledgerPaths = [current];
  }

  cleanupExpiredReceipts(now = Date.now()) {
    return this._enqueue(async () => {
      const eligible = [];
      for (const [operationKey, operation] of this.operations.entries()) {
        if (operation.state !== 'receipt') continue;
        const cleanupAt = receiptCleanupAt(operation);
        if (cleanupAt !== null && now >= cleanupAt) {
          eligible.push(operationKey);
        }
      }
      if (eligible.length === 0) return { removed: 0 };
      await this._createCheckpoint({ retentionCleanupBefore: now });
      return { removed: eligible.length };
    });
  }

}

module.exports = {
  FILE_MUTATION_STATE_CORRUPT,
  FileMutationStateStore,
  MAX_CHECKPOINT_PARTS,
  MAX_ENTRY_BYTES,
  MAX_PART_ENTRY_BYTES,
  MAX_PART_RECORD_BYTES,
  MAX_PENDING_INTENTS,
  MAX_PROTECTED_RECEIPTS,
  RECEIPT_RETENTION_MS,
  receiptCleanupAt,
  WITNESS_CONTRACT_VERSION,
  planCheckpointParts,
  planFileMutationAdmission,
};
