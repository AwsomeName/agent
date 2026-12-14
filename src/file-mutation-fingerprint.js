const crypto = require('crypto');

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function invalid(message) {
  const error = new Error(message);
  error.code = 'FILE_INVALID_REQUEST';
  return error;
}

function assertValidUnicode(value, field = 'string') {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw invalid(`${field} contains an unpaired Unicode surrogate`);
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw invalid(`${field} contains an unpaired Unicode surrogate`);
    }
  }
}

function canonicalizeJCS(value) {
  const seen = new Set();

  function serialize(item) {
    if (item === null) return 'null';
    if (typeof item === 'string') {
      assertValidUnicode(item);
      return JSON.stringify(item);
    }
    if (typeof item === 'boolean') return item ? 'true' : 'false';
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) throw invalid('JCS numbers must be finite');
      return JSON.stringify(item);
    }
    if (typeof item !== 'object') {
      throw invalid(`Value of type ${typeof item} is outside the JSON data model`);
    }
    if (seen.has(item)) throw invalid('JCS input must not contain cycles');
    seen.add(item);
    try {
      if (Array.isArray(item)) {
        return `[${item.map(entry => serialize(entry)).join(',')}]`;
      }
      const prototype = Object.getPrototypeOf(item);
      if (prototype !== Object.prototype && prototype !== null) {
        throw invalid('JCS objects must be plain JSON objects');
      }
      const keys = Object.keys(item).sort();
      return `{${keys.map(key => {
        assertValidUnicode(key, 'object member name');
        const entry = item[key];
        if (entry === undefined) {
          throw invalid(`JCS object member ${key} is undefined`);
        }
        return `${JSON.stringify(key)}:${serialize(entry)}`;
      }).join(',')}}`;
    } finally {
      seen.delete(item);
    }
  }

  return serialize(value);
}

function requireOpaque(value, field) {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalid(`${field} must be a non-empty string`);
  }
  assertValidUnicode(value, field);
  return value;
}

function requireNFCPath(value, field) {
  requireOpaque(value, field);
  if (value.normalize('NFC') !== value) {
    throw invalid(`${field} must already use Unicode NFC`);
  }
  return value;
}

function requireSafeInteger(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalid(`${field} must be a non-negative JSON safe integer`);
  }
  return value;
}

function requireBoolean(value, field) {
  if (typeof value !== 'boolean') throw invalid(`${field} must be a boolean`);
  return value;
}

function requireSHA256(value, field) {
  if (typeof value !== 'string' || !SHA256_RE.test(value)) {
    throw invalid(`${field} must be a lowercase SHA-256 digest`);
  }
  return value;
}

function validateOperationIdentity(input, options = {}) {
  const operationID = requireOpaque(input.operation_id, 'operation_id');
  if (!UUID_V7_RE.test(operationID)) {
    throw invalid('operation_id must be a canonical lowercase UUIDv7');
  }
  const createdAt = requireSafeInteger(input.operation_created_at, 'operation_created_at');
  const expiresAt = requireSafeInteger(input.operation_expires_at, 'operation_expires_at');
  const uuidTimestamp = Number.parseInt(operationID.replaceAll('-', '').slice(0, 12), 16);
  if (uuidTimestamp !== createdAt) {
    throw invalid('operation_created_at must equal the UUIDv7 timestamp');
  }
  if (expiresAt !== createdAt + DAY_MS) {
    throw invalid('operation_expires_at must be exactly 24 hours after creation');
  }
  const now = Number(options.now ?? Date.now());
  if (Number.isFinite(now) && createdAt > now + 300000) {
    throw invalid('operation_created_at exceeds the five-minute clock-skew allowance');
  }
}

function authorizationObject(authorization) {
  if (authorization?.scope === 'paired_workspace_markdown') {
    return {
      actual_sender: requireOpaque(authorization.actual_sender, 'authorization.actual_sender'),
      agent_id: requireOpaque(authorization.agent_id, 'authorization.agent_id'),
      scope: 'paired_workspace_markdown',
      workspace_id: requireOpaque(authorization.workspace_id, 'authorization.workspace_id'),
      workspace_path: requireNFCPath(
        authorization.workspace_path,
        'authorization.workspace_path'
      ),
    };
  }
  if (authorization?.scope === 'paired_workspace') {
    return {
      actual_sender: requireOpaque(authorization.actual_sender, 'authorization.actual_sender'),
      agent_id: requireOpaque(authorization.agent_id, 'authorization.agent_id'),
      scope: 'paired_workspace',
      workspace_id: requireOpaque(authorization.workspace_id, 'authorization.workspace_id'),
      workspace_path: requireNFCPath(
        authorization.workspace_path,
        'authorization.workspace_path'
      ),
    };
  }
  return {
    actual_sender: requireOpaque(authorization?.actual_sender, 'authorization.actual_sender'),
    agent_id: requireOpaque(authorization?.agent_id, 'authorization.agent_id'),
    session_id: requireOpaque(authorization?.session_id, 'authorization.session_id'),
    workspace_id: requireOpaque(authorization?.workspace_id, 'authorization.workspace_id'),
  };
}

function requireEncoding(value) {
  if (!['utf8', 'binary'].includes(value)) {
    throw invalid('encoding must be utf8 or binary');
  }
  return value;
}

function requireContentSize(value) {
  const size = requireSafeInteger(value, 'total_bytes');
  if (size > 2 * 1024 * 1024) throw invalid('total_bytes exceeds 2 MiB');
  return size;
}

function forbidPresent(input, fields, operation) {
  for (const field of fields) {
    if (input[field] !== undefined) {
      throw invalid(`${field} is forbidden for ${operation}`);
    }
  }
}

function buildFileMutationFingerprint(input, authorization, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('Mutation fingerprint input must be an object');
  }
  validateOperationIdentity(input, options);
  const operation = requireOpaque(input.operation, 'operation');
  const directWorkspace = authorization?.scope === 'paired_workspace';
  const markdownWorkspace = authorization?.scope === 'paired_workspace_markdown';
  if (directWorkspace && !['create_file', 'rename'].includes(operation)) {
    throw invalid('paired_workspace authorization only supports create_file or rename');
  }
  if (markdownWorkspace && operation !== 'write') {
    throw invalid('paired_workspace_markdown authorization only supports write');
  }
  const base = {
    authorization: authorizationObject(authorization),
    ...(markdownWorkspace
      ? {
        chunk_count: requireSafeInteger(input.chunk_count, 'chunk_count'),
        chunk_size: requireSafeInteger(input.chunk_size, 'chunk_size'),
      }
      : {}),
    fingerprint_v: markdownWorkspace ? 3 : directWorkspace ? 2 : 1,
    operation,
    operation_created_at: input.operation_created_at,
    operation_expires_at: input.operation_expires_at,
    operation_id: input.operation_id,
    overwrite: requireBoolean(input.overwrite, 'overwrite'),
    recursive: requireBoolean(input.recursive, 'recursive'),
    ...(markdownWorkspace
      ? { transfer_id: requireOpaque(input.transfer_id, 'transfer_id') }
      : {}),
  };

  if (markdownWorkspace
    && (base.chunk_size !== 4096 || base.chunk_count > 64)) {
    throw invalid('Markdown transfer chunk parameters are invalid');
  }

  if (operation !== 'delete' && (base.overwrite || base.recursive)) {
    throw invalid(`${operation} requires overwrite=false and recursive=false`);
  }
  if (base.overwrite) throw invalid('file mutation fingerprints do not support overwrite=true');

  switch (operation) {
    case 'write':
      forbidPresent(input, ['kind', 'source_path', 'destination_path'], operation);
      Object.assign(base, {
        path: requireNFCPath(input.path, 'path'),
        encoding: requireEncoding(input.encoding),
        total_bytes: requireContentSize(input.total_bytes),
        content_sha256: requireSHA256(input.content_sha256, 'content_sha256'),
        expected_sha256: requireSHA256(input.expected_sha256, 'expected_sha256'),
        ...(markdownWorkspace
          ? {
            expected_file_identity: requireSHA256(
              input.expected_file_identity,
              'expected_file_identity'
            ),
          }
          : {}),
      });
      break;
    case 'create_file':
      if (input.kind !== 'file') throw invalid('create_file requires kind=file');
      forbidPresent(input, ['expected_sha256', 'source_path', 'destination_path'], operation);
      Object.assign(base, {
        path: requireNFCPath(input.path, 'path'),
        kind: 'file',
        encoding: requireEncoding(input.encoding),
        total_bytes: requireContentSize(input.total_bytes),
        content_sha256: requireSHA256(input.content_sha256, 'content_sha256'),
      });
      break;
    case 'create_directory':
      if (input.kind !== 'directory') throw invalid('create_directory requires kind=directory');
      forbidPresent(input, [
        'encoding',
        'total_bytes',
        'content_sha256',
        'expected_sha256',
        'source_path',
        'destination_path',
      ], operation);
      Object.assign(base, {
        path: requireNFCPath(input.path, 'path'),
        kind: 'directory',
      });
      break;
    case 'rename':
      forbidPresent(input, [
        'path',
        'kind',
        'encoding',
        'total_bytes',
        'content_sha256',
        'expected_sha256',
      ], operation);
      Object.assign(base, {
        source_path: requireNFCPath(input.source_path, 'source_path'),
        destination_path: requireNFCPath(input.destination_path, 'destination_path'),
      });
      break;
    case 'delete':
      forbidPresent(input, [
        'kind',
        'encoding',
        'total_bytes',
        'content_sha256',
        'source_path',
        'destination_path',
      ], operation);
      base.path = requireNFCPath(input.path, 'path');
      if (input.expected_sha256 !== undefined) {
        base.expected_sha256 = requireSHA256(input.expected_sha256, 'expected_sha256');
      }
      break;
    default:
      throw invalid(`Unsupported fingerprint operation: ${operation}`);
  }

  const canonical = canonicalizeJCS(base);
  return {
    object: base,
    canonical,
    sha256: crypto.createHash('sha256').update(canonical, 'utf8').digest('hex'),
  };
}

module.exports = {
  DAY_MS,
  buildFileMutationFingerprint,
  canonicalizeJCS,
  validateOperationIdentity,
};
