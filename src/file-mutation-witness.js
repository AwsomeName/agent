const crypto = require('crypto');
const { RESPONSE_TYPE, codedError, safeMessage } = require('./file-mutation-outcome');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isMissing(error) {
  return error?.code === 'ENOENT';
}

function observedIdentity(stat) {
  const mtime = typeof stat.mtimeNs === 'bigint'
    ? stat.mtimeNs.toString()
    : String(Math.trunc(Number(stat.mtimeMs || 0) * 1000000));
  return [
    `dev=${String(stat.dev)}`,
    `ino=${String(stat.ino)}`,
    `mode=${String(stat.mode)}`,
    `size=${String(stat.size)}`,
    `mtime_ns=${mtime}`,
  ].join(';').slice(0, 512);
}

function markdownIdentityToken(workspaceIDValue, relativePath, stat, contentSha256) {
  return sha256(Buffer.from(JSON.stringify({
    workspace_id: workspaceIDValue,
    path: relativePath,
    dev: String(stat.dev),
    ino: String(stat.ino),
    mode: String(stat.mode),
    size: String(stat.size),
    nlink: String(stat.nlink),
    mtime_ms: String(stat.mtimeMs),
    ctime_ms: String(stat.ctimeMs),
    content_sha256: contentSha256,
  }), 'utf8'));
}

function sameIdentity(left, right) {
  return left && right
    && left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.size === right.size
    && Number(left.mtimeMs) === Number(right.mtimeMs);
}

async function observeFile(io, target) {
  const [stat, bytes] = await Promise.all([
    io.lstat(target),
    io.readFile(target),
  ]);
  return {
    exists: true,
    kind: 'file',
    post_identity: observedIdentity(stat),
    size: bytes.length,
    sha256: sha256(bytes),
  };
}

function successWitness(prepared, result, postState, durability) {
  return {
    witness_v: 1,
    authorization_domain_hash: prepared.authorizationHash,
    operation_id: prepared.request.operation_id,
    fingerprint_v: 1,
    fingerprint_sha256: prepared.fingerprint.sha256,
    operation: prepared.request.operation,
    response_type: RESPONSE_TYPE[prepared.request.operation],
    status: 'ok',
    disk_state: 'changed',
    result,
    post_state: postState,
    durability_evidence: durability,
  };
}

async function postMutationFailure(io, prepared, preflight, error, durability) {
  const code = error?.code === 'EIO' || error?.code === 'EACCES' || error?.code === 'EPERM'
    ? 'FILE_FSYNC_FAILED'
    : 'FILE_MUTATION_FAILED';
  const postState = await observePostMutation(io, prepared, preflight);
  return {
    witness: {
      witness_v: 1,
      authorization_domain_hash: prepared.authorizationHash,
      operation_id: prepared.request.operation_id,
      fingerprint_v: 1,
      fingerprint_sha256: prepared.fingerprint.sha256,
      operation: prepared.request.operation,
      response_type: RESPONSE_TYPE[prepared.request.operation],
      status: 'error',
      disk_state: 'unknown',
      code,
      message: safeMessage(error, 'Mutation durability failed'),
      retryable: true,
      post_state: postState,
      durability_evidence: {
        ...durability,
        error_code: String(error?.code || 'EIO').slice(0, 64),
        error_message: safeMessage(error, 'Mutation durability failed').slice(0, 512),
      },
    },
  };
}

async function observePostMutation(io, prepared, preflight) {
  switch (prepared.request.operation) {
    case 'rename': {
      try {
        await io.lstat(preflight.source.lexical);
        throw codedError(
          'FILE_MUTATION_STATE_UNCERTAIN',
          'Rename source still exists after reported mutation',
          { diskState: 'unknown' }
        );
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      const destinationStat = await io.lstat(preflight.destination.lexical);
      const destination = destinationStat.isDirectory()
        ? {
          exists: true,
          kind: 'directory',
          post_identity: observedIdentity(destinationStat),
        }
        : await observeFile(io, preflight.destination.lexical);
      return {
        source: { exists: false, kind: 'missing' },
        destination,
      };
    }
    case 'delete': {
      try {
        await io.lstat(preflight.target.lexical);
        throw codedError(
          'FILE_MUTATION_STATE_UNCERTAIN',
          'Delete target still exists after reported mutation',
          { diskState: 'unknown' }
        );
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      return { target: { exists: false, kind: 'missing' } };
    }
    case 'create_directory': {
      const stat = await io.lstat(preflight.target.lexical);
      if (!stat.isDirectory()) {
        throw codedError(
          'FILE_MUTATION_STATE_UNCERTAIN',
          'Created path is not a directory',
          { diskState: 'unknown' }
        );
      }
      return {
        target: {
          exists: true,
          kind: 'directory',
          post_identity: observedIdentity(stat),
        },
      };
    }
    default: {
      const observed = await observeFile(io, preflight.target.lexical);
      if (observed.size !== prepared.request.total_bytes
        || observed.sha256 !== prepared.request.content_sha256) {
        throw codedError(
          'FILE_MUTATION_STATE_UNCERTAIN',
          'Post-mutation file content could not be proven',
          { diskState: 'unknown' }
        );
      }
      return { target: observed };
    }
  }
}

module.exports = {
  sha256,
  isMissing,
  observedIdentity,
  markdownIdentityToken,
  sameIdentity,
  observeFile,
  successWitness,
  postMutationFailure,
};
