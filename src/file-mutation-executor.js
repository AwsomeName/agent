const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  buildFileMutationFingerprint,
  canonicalizeJCS,
} = require('./file-mutation-fingerprint');
const {
  checkPathPermission,
  isSensitivePath,
} = require('./file-service');
const {
  resolveMarkdownTarget,
  resolveMarkdownWorkspace,
} = require('./markdown-path-policy');
const { workspaceID } = require('./workspace-discovery');

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_MARKDOWN_BYTES = 256 * 1024;
const DEFAULT_ENTRY_LIMIT = 10000;
const EXPIRATION_SKEW_MS = 5 * 60 * 1000;
const RESPONSE_TYPE = Object.freeze({
  write: 'file_write_response',
  create_file: 'file_create_response',
  create_directory: 'file_create_response',
  rename: 'file_rename_response',
  delete: 'file_delete_response',
});
const DETERMINISTIC_FAILURES = new Set([
  'FILE_ALREADY_EXISTS',
  'FILE_CONTENT_CONFLICT',
  'FILE_CROSS_DEVICE_RENAME',
  'FILE_ENTRY_LIMIT',
  'FILE_HARDLINK_DENIED',
  'FILE_NOT_FOUND',
  'FILE_NOT_REGULAR',
  'FILE_RECURSIVE_REQUIRED',
  'FILE_RENAME_UNSUPPORTED',
  'FILE_SIZE_LIMIT',
  'FILE_SYMLINK_DENIED',
  'FILE_WORKSPACE_DENIED',
]);
const RETRYABLE_INTENT_FAILURES = new Set([
  'FILE_ATOMIC_WRITE_FAILED',
  'FILE_MUTATION_FAILED',
  'FILE_SENSITIVE_CONFIRMATION_REQUIRED',
  'FILE_WORKSPACE_DENIED',
]);
const WIRE_COMMON_FIELDS = Object.freeze([
  'request_id',
  'trace_id',
  'operation_id',
  'operation_created_at',
  'operation_expires_at',
  'agent_id',
  'session_id',
  'workspace_id',
  'status',
  'replayed',
  'disk_state',
]);
const WIRE_SUCCESS_FIELDS = Object.freeze({
  file_write_response: ['operation', 'path', 'size', 'sha256', 'previous_sha256'],
  file_create_response: ['operation', 'path', 'kind', 'size', 'sha256'],
  file_rename_response: ['operation', 'source_path', 'destination_path', 'kind'],
  file_delete_response: ['operation', 'path', 'kind', 'recursive', 'deleted_entries'],
});

function codedError(code, message, options = {}) {
  const error = new Error(message);
  error.code = code;
  error.retryable = options.retryable === true;
  error.diskState = options.diskState || 'unchanged';
  if (options.cause) error.cause = options.cause;
  return error;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function authorizationHash(authorization) {
  return sha256(Buffer.from(canonicalizeJCS(authorization), 'utf8'));
}

function isMissing(error) {
  return error?.code === 'ENOENT';
}

function safeErrorCode(error, fallback = 'FILE_MUTATION_FAILED') {
  return typeof error?.code === 'string' && /^FILE_[A-Z0-9_]+$/.test(error.code)
    ? error.code
    : fallback;
}

function safeMessage(error, fallback) {
  const value = String(error?.message || fallback || 'File mutation failed');
  return value.slice(0, 1024);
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

function strictBase64(value) {
  if (typeof value !== 'string'
    || value.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw codedError('FILE_ENCODING_INVALID', 'content_base64 is not canonical Base64');
  }
  return Buffer.from(value, 'base64');
}

async function closeHandle(handle, originalError = null) {
  if (!handle) return;
  try {
    await handle.close();
  } catch (closeError) {
    if (originalError) {
      originalError.closeError = closeError;
      return;
    }
    throw closeError;
  }
}

class FileMutationExecutor {
  constructor(options = {}) {
    if (!options.stateStore) throw new TypeError('stateStore is required');
    const getSession = options.getSession || options.sessionAuthorizationResolver;
    if (typeof getSession !== 'function') {
      throw new TypeError('getSession/sessionAuthorizationResolver is required');
    }
    this.stateStore = options.stateStore;
    this.io = options.fsPromises || fs.promises;
    this.renameAdapter = options.renameAdapter || {
      available: false,
      reason: 'native no-replace adapter is unavailable',
    };
    this.createFileAdapter = options.createFileAdapter || {
      available: false,
      reason: 'ownership-safe create-file adapter is unavailable',
    };
    this.now = options.now || Date.now;
    this.isPairedClient = options.isPairedClient || (() => false);
    this.getSession = getSession;
    this.authorizeWorkspace = options.authorizeWorkspace || (async () => false);
    this.authorizeSensitive = options.authorizeSensitive || (async () => false);
    this.homeDir = options.homeDir;
    this.maxEntries = Number.isInteger(options.maxEntries)
      ? options.maxEntries
      : DEFAULT_ENTRY_LIMIT;
    this.faultInjector = options.faultInjector || (async () => {});
    this.activeOperations = new Map();
    this.workspaceTails = new Map();
    this.inflight = new Set();
    this.shuttingDown = false;
    this.lifecycleMaintenance = null;
  }

  execute(request, context) {
    const task = this._executeRequest(request, context);
    this.inflight.add(task);
    task.then(
      () => this.inflight.delete(task),
      () => this.inflight.delete(task)
    );
    return task;
  }

  executeMarkdownSave(prepared) {
    if (this.shuttingDown) {
      return Promise.resolve({
        status: 'error',
        code: 'FILE_MUTATION_UNAVAILABLE',
        disk_state: 'unchanged',
      });
    }
    const task = this._enqueueWorkspace(
      prepared.workspace,
      () => this._executeMarkdownSave(prepared)
    );
    this.inflight.add(task);
    task.then(
      () => this.inflight.delete(task),
      () => this.inflight.delete(task)
    );
    return task;
  }

  async _executeMarkdownSave(prepared) {
    const conflict = () => ({
      status: 'conflict',
      code: 'FILE_CONTENT_CONFLICT',
      disk_state: 'unchanged',
    });
    let handle = null;
    let temporary = '';
    let renamed = false;
    try {
      const initial = await prepared.revalidate();
      if (initial.sha256 !== prepared.expectedSha256
        || initial.fileIdentity !== prepared.expectedFileIdentity) {
        return conflict();
      }

      const parent = path.dirname(initial.lexical);
      temporary = path.join(
        parent,
        `.chatcc-markdown-${process.pid}-${crypto.randomUUID()}.tmp`
      );
      handle = await this.io.open(temporary, 'wx', 0o600);
      await handle.writeFile(prepared.content);
      await handle.chmod(initial.stat.mode & 0o777);
      await handle.sync();
      await closeHandle(handle);
      handle = null;
      await this.faultInjector('markdown_after_temp_fsync', { prepared, temporary });

      const beforeCommit = await prepared.revalidate();
      if (beforeCommit.sha256 !== prepared.expectedSha256
        || beforeCommit.fileIdentity !== prepared.expectedFileIdentity) {
        await this.io.unlink(temporary).catch(() => {});
        temporary = '';
        return conflict();
      }

      await this.io.rename(temporary, beforeCommit.lexical);
      renamed = true;
      temporary = '';
      await this.faultInjector('markdown_after_rename', { prepared });
      await this._syncDirectory(parent);

      const post = await prepared.revalidate();
      if (post.sha256 !== prepared.contentSha256) {
        throw codedError(
          'FILE_MUTATION_STATE_UNCERTAIN',
          'Saved Markdown content could not be verified',
          { diskState: 'unknown' }
        );
      }
      return {
        status: 'saved',
        disk_state: 'changed',
        previous_sha256: prepared.expectedSha256,
        content_sha256: prepared.contentSha256,
        total_bytes: prepared.content.length,
        file_identity: post.fileIdentity,
      };
    } catch (error) {
      await closeHandle(handle, error);
      if (temporary) await this.io.unlink(temporary).catch(() => {});
      if (error?.code === 'FILE_CONTENT_CONFLICT') return conflict();
      return {
        status: 'error',
        code: renamed
          ? 'FILE_MUTATION_STATE_UNCERTAIN'
          : safeErrorCode(error),
        message: safeMessage(error, 'Markdown save failed'),
        disk_state: renamed ? 'unknown' : 'unchanged',
      };
    }
  }

  async prepareTransfer(request, context) {
    let prepared;
    try {
      prepared = await this._prepare(request, context);
      if (prepared.replayOnly) {
        return {
          terminal: this._renderTerminal(
            request,
            prepared,
            this._terminalFromOperation(prepared.prior, true),
            true
          ),
        };
      }
      if (prepared.prior) {
        return {
          terminal: this._renderError(request, codedError(
            'FILE_MUTATION_STATE_UNCERTAIN',
            'The operation already has durable non-terminal state',
            { diskState: 'unknown' }
          )),
        };
      }
      if (request.operation === 'create_file' && !this._createFileAdapterAvailable()) {
        return {
          terminal: this._renderError(request, codedError(
            'FILE_MUTATION_UNAVAILABLE',
            String(
              this.createFileAdapter.reason
              || 'Ownership-safe create-file adapter is unavailable'
            )
          )),
        };
      }
      const preflight = request.operation === 'write'
        ? await this._preflightTransferWrite(prepared)
        : await this._preflightTransferCreate(prepared);
      if (preflight.failure) {
        return {
          terminal: this._renderTerminal(request, prepared, preflight.failure, false),
        };
      }
      await this._revalidateAuthorization(prepared);
      return {
        prepared,
        fingerprint: prepared.fingerprint.sha256,
        operationKey: prepared.operationKey,
        authorization: clone(prepared.authorization),
        workspace: prepared.workspace,
      };
    } catch (error) {
      return { terminal: this._renderError(request, error) };
    }
  }

  async _executeRequest(request, context) {
    let prepared;
    try {
      prepared = await this._prepare(request, context);
    } catch (error) {
      return this._renderError(request, error);
    }
    try {
      await this._maintainExpiredIntents();
    } catch (error) {
      return this._renderError(request, error);
    }

    const existing = this.activeOperations.get(prepared.operationKey);
    if (existing) {
      if (existing.fingerprint !== prepared.fingerprint.sha256) {
        return this._renderError(request, codedError(
          'FILE_IDEMPOTENCY_CONFLICT',
          'operation_id is already active with a different fingerprint'
        ));
      }
      const terminal = await existing.promise;
      return this._renderTerminal(request, prepared, terminal, terminal.replayed === true);
    }

    const run = this._enqueueWorkspace(prepared.workspace, () => this._executePrepared(prepared))
      .catch(error => this._terminalFromUnexpected(error));
    this.activeOperations.set(prepared.operationKey, {
      fingerprint: prepared.fingerprint.sha256,
      promise: run,
    });
    run.finally(() => {
      if (this.activeOperations.get(prepared.operationKey)?.promise === run) {
        this.activeOperations.delete(prepared.operationKey);
      }
    });
    const terminal = await run;
    return this._renderTerminal(request, prepared, terminal, terminal.replayed === true);
  }

  async shutdown() {
    this.shuttingDown = true;
    await Promise.allSettled([...this.inflight]);
  }

  async _prepare(request, context) {
    if (this.shuttingDown) {
      throw codedError('FILE_MUTATION_UNAVAILABLE', 'File mutation executor is shutting down');
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw codedError('FILE_INVALID_REQUEST', 'Mutation request must be an object');
    }
    const sender = String(context?.actualSender || '');
    const agentID = String(context?.agentID || '');
    if (!sender || !this.isPairedClient(sender)) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Sender is not paired');
    }
    if (!agentID || request.agent_id !== agentID) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Agent identity does not match');
    }
    if (typeof request.request_id !== 'string' || !request.request_id
      || typeof request.trace_id !== 'string' || !request.trace_id) {
      throw codedError('FILE_INVALID_REQUEST', 'request_id and trace_id are required');
    }
    const directWorkspace = request.mutation_v === 2;
    const markdownWorkspace = request.mutation_v === 3;
    const binding = markdownWorkspace
      ? await this._resolveAuthorizedMarkdownWorkspace(request, sender)
      : directWorkspace
        ? await this._resolveAuthorizedDirectWorkspace(request, sender)
        : await this._resolveAuthorizedSession(request, sender);
    const authorization = markdownWorkspace
      ? {
        actual_sender: sender,
        agent_id: agentID,
        scope: 'paired_workspace_markdown',
        workspace_id: binding.workspaceID,
        workspace_path: binding.workspacePath,
      }
      : directWorkspace
        ? {
        actual_sender: sender,
        agent_id: agentID,
        scope: 'paired_workspace',
        workspace_id: binding.workspaceID,
        workspace_path: binding.workspacePath,
        }
        : {
        actual_sender: sender,
        agent_id: agentID,
        session_id: binding.id,
        workspace_id: binding.workspaceID,
        };
    const fingerprint = buildFileMutationFingerprint(
      this._fingerprintInput(request),
      authorization,
      {
      now: this.now(),
      }
    );
    const authHash = authorizationHash(authorization);
    const operationKey = `${authHash}:${request.operation_id}`;
    const prior = this.stateStore.getOperation(operationKey);
    if (prior && prior.fingerprint_sha256 !== fingerprint.sha256) {
      throw codedError(
        'FILE_IDEMPOTENCY_CONFLICT',
        'operation_id was already used with different semantics'
      );
    }
    if (prior?.state === 'receipt') {
      return {
        request,
        context,
        authorization,
        authorizationHash: authHash,
        fingerprint,
        operationKey,
        prior,
        replayOnly: true,
        workspace: binding.workspacePath,
      };
    }

    const canonicalWorkspace = await this.io.realpath(binding.workspacePath);
    const workspaceStat = await this.io.stat(canonicalWorkspace);
    if (!workspaceStat.isDirectory()
      || workspaceID(canonicalWorkspace) !== binding.workspaceID) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Canonical workspace binding is invalid');
    }
    if (request.workspace_path !== undefined
      && request.workspace_path !== canonicalWorkspace) {
      throw codedError('FILE_WORKSPACE_DENIED', 'workspace_path differs from the authorized workspace');
    }
    return {
      request,
      context,
      authorization,
      authorizationHash: authHash,
      fingerprint,
      operationKey,
      prior,
      replayOnly: false,
      workspace: canonicalWorkspace,
      sensitiveApprovals: new Set(),
    };
  }

  async authorizeTransferRequest(request, context) {
    const sender = String(context?.actualSender || '');
    const agentID = String(context?.agentID || '');
    if (!sender || !this.isPairedClient(sender)
      || !agentID || request.agent_id !== agentID) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Sender or Agent is not authorized');
    }
    if (request.mutation_v === 3) {
      return this._resolveAuthorizedMarkdownWorkspace(request, sender);
    }
    return this._resolveAuthorizedSession(request, sender);
  }

  async _resolveAuthorizedSession(request, sender) {
    const session = await this.getSession(request.session_id);
    if (!session || session.id !== request.session_id
      || session.ownerClientID !== sender
      || session.projectMode !== 'remote_workspace'
      || session.workspaceRestricted !== true
      || !session.workspaceID
      || request.workspace_id !== session.workspaceID
      || typeof session.workspacePath !== 'string'
      || !session.workspacePath) {
      throw codedError(
        'FILE_WORKSPACE_DENIED',
        'Remote workspace Session binding is invalid',
        { retryable: true }
      );
    }
    return session;
  }

  async _resolveAuthorizedDirectWorkspace(request, sender) {
    const directCreate = request.operation === 'create_file';
    const directRename = request.operation === 'rename';
    const isBasename = value => typeof value === 'string'
      && value.length > 0
      && Buffer.byteLength(value, 'utf8') <= 1024
      && path.basename(value) === value
      && value !== '.'
      && value !== '..'
      && !/[\u0000-\u001f\u007f]/.test(value);
    if ((!directCreate && !directRename)
      || request.authorization_scope !== 'paired_workspace'
      || request.session_id !== undefined
      || typeof request.workspace_path !== 'string'
      || !path.isAbsolute(request.workspace_path)
      || typeof request.workspace_id !== 'string'
      || !request.workspace_id
      || (directCreate && !isBasename(request.path))
      || (directRename && (!isBasename(request.source_path)
        || !isBasename(request.destination_path)
        || request.source_path === request.destination_path))) {
      throw codedError('FILE_INVALID_REQUEST', 'Direct workspace request is invalid');
    }
    const canonicalWorkspace = await this.io.realpath(request.workspace_path);
    const workspaceStat = await this.io.stat(canonicalWorkspace);
    if (!workspaceStat.isDirectory()
      || canonicalWorkspace !== request.workspace_path
      || workspaceID(canonicalWorkspace) !== request.workspace_id) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Direct workspace identity is invalid');
    }
    const authorized = await this.authorizeWorkspace({
      sender,
      workspacePath: canonicalWorkspace,
      operation: request.operation,
    });
    if (authorized !== true && authorized !== canonicalWorkspace) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Direct workspace is not authorized');
    }
    return {
      workspaceID: request.workspace_id,
      workspacePath: canonicalWorkspace,
    };
  }

  async _resolveAuthorizedMarkdownWorkspace(request, sender) {
    if (request.operation !== 'write'
      || request.authorization_scope !== 'paired_workspace_markdown'
      || request.session_id !== undefined
      || request.encoding !== 'utf8'
      || typeof request.workspace_path !== 'string'
      || !path.isAbsolute(request.workspace_path)
      || typeof request.workspace_id !== 'string'
      || !request.workspace_id
      || typeof request.path !== 'string'
      || !request.path
      || path.isAbsolute(request.path)
      || path.normalize(request.path) !== request.path
      || path.extname(request.path).toLowerCase() !== '.md') {
      throw codedError('FILE_INVALID_REQUEST', 'Markdown workspace request is invalid');
    }
    const markdownWorkspace = await resolveMarkdownWorkspace({
      workspacePath: request.workspace_path,
      workspaceID: request.workspace_id,
      homeDir: this.homeDir,
      fsPromises: this.io,
    });
    const canonicalWorkspace = markdownWorkspace.canonical;
    const authorized = await this.authorizeWorkspace({
      sender,
      workspacePath: canonicalWorkspace,
      operation: 'markdown_write',
    });
    if (authorized !== true && authorized !== canonicalWorkspace) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Markdown workspace is not authorized');
    }
    return {
      workspaceID: request.workspace_id,
      workspacePath: canonicalWorkspace,
    };
  }

  _fingerprintInput(request) {
    const common = {
      operation: request.operation,
      operation_id: request.operation_id,
      operation_created_at: request.operation_created_at,
      operation_expires_at: request.operation_expires_at,
      overwrite: false,
      recursive: false,
    };
    switch (request.operation) {
      case 'write':
        if (request.overwrite !== undefined || request.recursive !== undefined
          || request.kind !== undefined) {
          throw codedError(
            'FILE_INVALID_REQUEST',
            'write forbids overwrite, recursive, and kind'
          );
        }
        return {
          ...common,
          path: request.path,
          encoding: request.encoding,
          total_bytes: request.total_bytes,
          content_sha256: request.content_sha256,
          expected_sha256: request.expected_sha256,
          ...(request.mutation_v === 3
            ? {
              expected_file_identity: request.expected_file_identity,
              transfer_id: request.transfer_id,
              chunk_size: request.chunk_size,
              chunk_count: request.chunk_count,
            }
            : {}),
        };
      case 'create_file':
        if (request.overwrite !== false || request.recursive !== undefined) {
          throw codedError(
            'FILE_INVALID_REQUEST',
            'create_file requires overwrite=false and forbids recursive'
          );
        }
        return {
          ...common,
          path: request.path,
          kind: request.kind,
          encoding: request.encoding,
          total_bytes: request.total_bytes,
          content_sha256: request.content_sha256,
        };
      case 'create_directory':
        if (request.overwrite !== false || request.recursive !== undefined) {
          throw codedError(
            'FILE_INVALID_REQUEST',
            'create_directory requires overwrite=false and forbids recursive'
          );
        }
        return {
          ...common,
          path: request.path,
          kind: request.kind,
        };
      case 'rename':
        if (request.overwrite !== false || request.recursive !== undefined) {
          throw codedError(
            'FILE_INVALID_REQUEST',
            'rename requires overwrite=false and forbids recursive'
          );
        }
        return {
          ...common,
          source_path: request.source_path,
          destination_path: request.destination_path,
        };
      case 'delete':
        if (request.overwrite !== undefined || typeof request.recursive !== 'boolean') {
          throw codedError(
            'FILE_INVALID_REQUEST',
            'delete requires recursive and forbids overwrite'
          );
        }
        return {
          ...common,
          path: request.path,
          recursive: request.recursive,
          ...(request.expected_sha256 === undefined
            ? {}
            : { expected_sha256: request.expected_sha256 }),
        };
      default:
        return request;
    }
  }

  _enqueueWorkspace(workspace, action) {
    const previous = this.workspaceTails.get(workspace) || Promise.resolve();
    const run = previous.catch(() => {}).then(action);
    const tail = run.catch(() => {});
    this.workspaceTails.set(workspace, tail);
    tail.finally(() => {
      if (this.workspaceTails.get(workspace) === tail) this.workspaceTails.delete(workspace);
    });
    return run;
  }

  async _executePrepared(prepared) {
    if (prepared.replayOnly) return this._terminalFromOperation(prepared.prior, true);

    let current = this.stateStore.getOperation(prepared.operationKey);
    if (current && current.fingerprint_sha256 !== prepared.fingerprint.sha256) {
      return this._errorTerminal(
        'FILE_IDEMPOTENCY_CONFLICT',
        'operation_id was already used with different semantics',
        false,
        'unchanged'
      );
    }
    if (current?.state === 'receipt') return this._terminalFromOperation(current, true);
    if (current?.state === 'applied_witness') {
      try {
        await this.stateStore.appendReceipt(prepared.operationKey);
        current = this.stateStore.getOperation(prepared.operationKey);
        return this._terminalFromOperation(current, true);
      } catch (error) {
        return this._errorTerminal(
          'FILE_RECEIPT_PERSIST_FAILED',
          safeMessage(error, 'Failed to persist terminal receipt'),
          true,
          current.disk_state || 'unknown'
        );
      }
    }
    if (current?.state === 'intent') {
      return this._recoverIntent(prepared, current);
    }
    if (Number(this.now()) > prepared.request.operation_expires_at + EXPIRATION_SKEW_MS) {
      return this._errorTerminal(
        'FILE_OPERATION_EXPIRED',
        'File mutation operation has expired',
        false,
        'unchanged'
      );
    }
    if (prepared.request.operation === 'rename' && !this._renameAdapterAvailable()) {
      return this._errorTerminal(
        'FILE_MUTATION_UNAVAILABLE',
        String(this.renameAdapter.reason || 'Native no-replace rename adapter is unavailable'),
        false,
        'unchanged'
      );
    }
    if (prepared.request.operation === 'create_file' && !this._createFileAdapterAvailable()) {
      return this._errorTerminal(
        'FILE_MUTATION_UNAVAILABLE',
        String(
          this.createFileAdapter.reason
          || 'Ownership-safe create-file adapter is unavailable'
        ),
        false,
        'unchanged'
      );
    }

    let preflight;
    try {
      preflight = await this._preflight(prepared);
    } catch (error) {
      const code = safeErrorCode(error);
      preflight = DETERMINISTIC_FAILURES.has(code)
        ? this._failedPreflight(code, safeMessage(error, 'File mutation preflight failed'))
        : null;
      if (!preflight) return this._terminalFromUnexpected(error);
    }
    if (preflight.failure && !DETERMINISTIC_FAILURES.has(preflight.failure.code)) {
      return preflight.failure;
    }
    try {
      await this._revalidateAuthorization(prepared);
    } catch (error) {
      return this._terminalFromUnexpected(error);
    }

    const intent = this._intent(prepared, preflight);
    try {
      await this.stateStore.appendIntent(intent);
      await this.faultInjector('after_intent', { prepared, preflight });
    } catch (error) {
      if (this.stateStore.getOperation(prepared.operationKey)?.state === 'intent') {
        return this._errorTerminal(
          'FILE_MUTATION_STATE_UNCERTAIN',
          safeMessage(error, 'Intent was persisted but execution did not complete'),
          false,
          'unknown'
        );
      }
      return this._terminalFromUnexpected(error);
    }

    if (preflight.failure) {
      return this._persistPremutationFailure(prepared, preflight.failure);
    }

    let outcome;
    try {
      await this._revalidateAuthorization(prepared);
      outcome = await this._mutate(prepared, preflight);
      if (outcome.premutationFailure) {
        return this._persistPremutationFailure(prepared, outcome.premutationFailure);
      }
      if (outcome.retryableUnchanged) return outcome.retryableUnchanged;
      await this.faultInjector('after_mutation', { prepared, preflight, outcome });
      await this.faultInjector('before_witness', { prepared, preflight, outcome });
    } catch (error) {
      const code = safeErrorCode(error);
      if (RETRYABLE_INTENT_FAILURES.has(code) && error?.diskState === 'unchanged') {
        return this._errorTerminal(code, safeMessage(error), true, 'unchanged');
      }
      return this._errorTerminal(
        'FILE_MUTATION_STATE_UNCERTAIN',
        safeMessage(error, 'Mutation outcome could not be proven'),
        false,
        'unknown'
      );
    }

    try {
      await this.stateStore.appendAppliedWitness(prepared.operationKey, outcome.witness);
      await this.faultInjector('after_witness', { prepared, preflight, outcome });
    } catch (error) {
      return this._errorTerminal(
        'FILE_MUTATION_STATE_UNCERTAIN',
        safeMessage(error, 'Mutation changed disk but witness persistence failed'),
        false,
        outcome.witness.disk_state === 'changed' ? 'changed' : 'unknown'
      );
    }

    try {
      await this.faultInjector('before_receipt', { prepared, preflight, outcome });
      await this.stateStore.appendReceipt(prepared.operationKey);
      await this.faultInjector('after_receipt', { prepared, preflight, outcome });
    } catch (error) {
      return this._errorTerminal(
        'FILE_RECEIPT_PERSIST_FAILED',
        safeMessage(error, 'Mutation receipt persistence failed'),
        true,
        outcome.witness.disk_state === 'changed' ? 'changed' : 'unknown'
      );
    }
    return this._terminalFromOperation(
      this.stateStore.getOperation(prepared.operationKey),
      false
    );
  }

  _renameAdapterAvailable() {
    return this.renameAdapter.available === true
      && this.renameAdapter.atomicNoReplace === true
      && typeof this.renameAdapter.renameNoReplace === 'function';
  }

  _createFileAdapterAvailable() {
    return this.createFileAdapter.available === true
      && this.createFileAdapter.atomicNoReplace === true
      && this.createFileAdapter.ownershipSafeDiscard === true
      && typeof this.createFileAdapter.createStaging === 'function'
      && typeof this.createFileAdapter.publishNoReplace === 'function'
      && typeof this.createFileAdapter.discardOwned === 'function';
  }

  async _revalidateAuthorization(prepared) {
    const { context, authorization } = prepared;
    if (authorization.scope === 'paired_workspace_markdown') {
      if (!this.isPairedClient(authorization.actual_sender)
        || context?.agentID !== authorization.agent_id) {
        throw codedError(
          'FILE_WORKSPACE_DENIED',
          'Markdown workspace authorization changed',
          { retryable: false, diskState: 'unchanged' }
        );
      }
      const binding = await this._resolveAuthorizedMarkdownWorkspace({
        ...prepared.request,
        mutation_v: 3,
        authorization_scope: 'paired_workspace_markdown',
        workspace_id: authorization.workspace_id,
        workspace_path: authorization.workspace_path,
      }, authorization.actual_sender);
      if (binding.workspacePath !== prepared.workspace) {
        throw codedError(
          'FILE_WORKSPACE_DENIED',
          'Markdown workspace authorization changed',
          { retryable: false, diskState: 'unchanged' }
        );
      }
      return binding;
    }
    if (authorization.scope === 'paired_workspace') {
      if (!this.isPairedClient(authorization.actual_sender)
        || context?.agentID !== authorization.agent_id) {
        throw codedError(
          'FILE_WORKSPACE_DENIED',
          'Direct workspace authorization changed',
          { retryable: false, diskState: 'unchanged' }
        );
      }
      const binding = await this._resolveAuthorizedDirectWorkspace({
        ...prepared.request,
        mutation_v: 2,
        authorization_scope: 'paired_workspace',
        workspace_id: authorization.workspace_id,
        workspace_path: authorization.workspace_path,
      }, authorization.actual_sender);
      if (binding.workspacePath !== prepared.workspace) {
        throw codedError(
          'FILE_WORKSPACE_DENIED',
          'Direct workspace authorization changed',
          { retryable: false, diskState: 'unchanged' }
        );
      }
      return binding;
    }
    const session = await this.getSession(authorization.session_id);
    if (!this.isPairedClient(authorization.actual_sender)
      || context?.agentID !== authorization.agent_id
      || !session
      || session.id !== authorization.session_id
      || session.ownerClientID !== authorization.actual_sender
      || session.workspaceID !== authorization.workspace_id
      || session.workspacePath !== prepared.workspace
      || session.workspaceRestricted !== true
      || session.projectMode !== 'remote_workspace') {
      throw codedError(
        'FILE_WORKSPACE_DENIED',
        'Remote workspace Session authorization changed',
        { retryable: false, diskState: 'unchanged' }
      );
    }
    return session;
  }

  async _recoverIntent(prepared, operation) {
    if (prepared.authorization.scope === 'paired_workspace_markdown') {
      return this._recoverMarkdownIntent(prepared);
    }
    const expired = Number(this.now())
      > Number(operation.operation_expires_at) + EXPIRATION_SKEW_MS;
    try {
      await this._revalidateAuthorization(prepared);
      const unchanged = await this._intentPreStateUnchanged(
        prepared,
        operation?.intent?.pre_state || {}
      );
      if (unchanged) {
        if (expired) {
          return this._persistIntentRecovery(
            prepared,
            'FILE_OPERATION_EXPIRED',
            'Expired file mutation intent was proven not to have changed the workspace',
            'unchanged'
          );
        }
        return this._errorTerminal(
          'FILE_MUTATION_FAILED',
          'Durable intent was not applied; retry the same operation_id after reloading state',
          true,
          'unchanged'
        );
      }
    } catch {
      // A failed proof is ambiguous. Recovery must never infer or reapply the mutation.
    }
    if (expired) {
      return this._persistIntentRecovery(
        prepared,
        'FILE_MUTATION_STATE_UNCERTAIN',
        'Expired durable intent cannot prove that the workspace remained unchanged',
        'unknown'
      );
    }
    return this._errorTerminal(
      'FILE_MUTATION_STATE_UNCERTAIN',
      'Durable intent exists and the unchanged pre-state cannot be proven',
      false,
      'unknown'
    );
  }

  async _recoverMarkdownIntent(prepared) {
    try {
      await this._revalidateAuthorization(prepared);
      const target = await this._existingPath(
        prepared,
        prepared.request.path,
        'markdown_write_recovery'
      );
      if (!target.stat.isFile() || Number(target.stat.nlink) !== 1) {
        return this._persistIntentRecovery(
          prepared,
          'FILE_CONTENT_CONFLICT',
          'Markdown target identity changed during recovery',
          'unknown'
        );
      }
      const bytes = await this.io.readFile(target.canonical);
      const currentHash = sha256(bytes);
      if (currentHash === prepared.request.content_sha256) {
        let recoveryHandle = null;
        try {
          recoveryHandle = await this.io.open(target.lexical, 'r');
          await recoveryHandle.sync();
        } finally {
          await closeHandle(recoveryHandle);
        }
        await this._syncDirectory(path.dirname(target.lexical));
        const post = await this._observeFile(target.lexical);
        const witness = this._successWitness(prepared, {
          operation: 'write',
          path: prepared.request.path,
          size: prepared.request.total_bytes,
          sha256: prepared.request.content_sha256,
          previous_sha256: prepared.request.expected_sha256,
        }, { target: post }, {
          file_fsync: 'ok',
          parent_fsync: 'ok',
        });
        await this.stateStore.appendAppliedWitness(prepared.operationKey, witness);
        await this.stateStore.appendReceipt(prepared.operationKey);
        return this._terminalFromOperation(
          this.stateStore.getOperation(prepared.operationKey),
          true
        );
      }
      const currentIdentity = markdownIdentityToken(
        prepared.authorization.workspace_id,
        prepared.request.path,
        target.stat,
        currentHash
      );
      if (currentHash === prepared.request.expected_sha256
        && currentIdentity === prepared.request.expected_file_identity) {
        return this._persistPremutationFailure(
          prepared,
          this._errorTerminal(
            'FILE_MUTATION_NOT_APPLIED',
            'Durable Markdown intent was proven not to have changed the file',
            false,
            'unchanged'
          )
        );
      }
      return this._persistIntentRecovery(
        prepared,
        'FILE_CONTENT_CONFLICT',
        'Markdown content differs from both the old and saved snapshots',
        'unknown'
      );
    } catch (error) {
      if (['FILE_CONTENT_CONFLICT', 'FILE_HARDLINK_DENIED', 'FILE_NOT_FOUND',
        'FILE_NOT_REGULAR', 'FILE_SYMLINK_DENIED', 'FILE_WORKSPACE_DENIED'].includes(error.code)) {
        return this._persistIntentRecovery(
          prepared,
          'FILE_CONTENT_CONFLICT',
          safeMessage(error, 'Markdown recovery found a conflict'),
          'unknown'
        );
      }
      return this._errorTerminal(
        'FILE_MUTATION_RECOVERY_PENDING',
        safeMessage(error, 'Markdown commit recovery is temporarily unavailable'),
        true,
        'unknown'
      );
    }
  }

  async _persistIntentRecovery(prepared, code, message, diskState) {
    const receipt = {
      response_type: RESPONSE_TYPE[prepared.request.operation],
      status: 'error',
      disk_state: diskState,
      code,
      message,
      retryable: false,
    };
    try {
      await this.stateStore.appendIntentRecoveryReceipt(
        prepared.operationKey,
        receipt,
        { recordedAt: Number(this.now()) }
      );
      return this._terminalFromOperation(
        this.stateStore.getOperation(prepared.operationKey),
        false
      );
    } catch (error) {
      return this._errorTerminal(
        'FILE_MUTATION_STATE_UNCERTAIN',
        safeMessage(error, 'Failed to persist expired intent recovery'),
        false,
        'unknown'
      );
    }
  }

  async _maintainExpiredIntents() {
    if (this.lifecycleMaintenance) return this.lifecycleMaintenance;
    const run = (async () => {
      const now = Number(this.now());
      const pending = typeof this.stateStore.listPendingOperations === 'function'
        ? this.stateStore.listPendingOperations()
        : [];
      for (const operation of pending) {
        if (now <= Number(operation.operation_expires_at) + EXPIRATION_SKEW_MS
          || this.activeOperations.has(operation.operation_key)) {
          continue;
        }
        const authorization = operation.fingerprint?.authorization || {};
        const directAuthorization = authorization.scope === 'paired_workspace'
          || authorization.scope === 'paired_workspace_markdown';
        const session = directAuthorization
          ? null
          : await this.getSession(authorization.session_id);
        const prepared = {
          request: clone(operation.fingerprint),
          context: {
            actualSender: authorization.actual_sender,
            agentID: authorization.agent_id,
          },
          authorization: clone(authorization),
          authorizationHash: operation.authorization_domain_hash,
          operationKey: operation.operation_key,
          fingerprint: {
            object: clone(operation.fingerprint),
            sha256: operation.fingerprint_sha256,
          },
          workspace: directAuthorization
            ? String(authorization.workspace_path || '')
            : (session?.workspacePath || ''),
        };
        await this._recoverIntent(prepared, operation);
      }
      if (typeof this.stateStore.cleanupExpiredReceipts === 'function') {
        await this.stateStore.cleanupExpiredReceipts(now);
      }
    })();
    this.lifecycleMaintenance = run;
    try {
      await run;
    } finally {
      if (this.lifecycleMaintenance === run) this.lifecycleMaintenance = null;
    }
  }

  async _intentPreStateUnchanged(prepared, preState) {
    switch (prepared.request.operation) {
      case 'write': {
        const target = await this._existingPath(prepared, prepared.request.path, 'write_recovery');
        if (!target.stat.isFile() || observedIdentity(target.stat) !== preState.target?.identity) {
          return false;
        }
        const bytes = await this.io.readFile(target.canonical);
        return sha256(bytes) === preState.target?.sha256;
      }
      case 'create_file':
      case 'create_directory': {
        const target = await this._missingPath(
          prepared,
          prepared.request.path,
          `${prepared.request.operation}_recovery`
        );
        return target.exists === false && preState.target?.exists === false;
      }
      case 'rename': {
        const source = await this._existingPath(
          prepared,
          prepared.request.source_path,
          'rename_source_recovery'
        );
        const destination = await this._missingPath(
          prepared,
          prepared.request.destination_path,
          'rename_destination_recovery'
        );
        if (destination.exists
          || observedIdentity(source.stat) !== preState.source?.identity) {
          return false;
        }
        if (source.stat.isDirectory()) {
          if (!preState.source?.tree_digest) return false;
          const scan = await this._scanTree(prepared, source.lexical, 'rename_recovery');
          return !scan.failure
            && scan.entries === preState.source.tree_entries
            && scan.treeDigest === preState.source.tree_digest;
        }
        return source.stat.isFile() && preState.source?.kind === 'file';
      }
      case 'delete': {
        const target = await this._existingPath(
          prepared,
          prepared.request.path,
          'delete_recovery'
        );
        if (observedIdentity(target.stat) !== preState.target?.identity) return false;
        if (target.stat.isDirectory()) {
          if (!preState.target?.tree_digest) return false;
          const scan = await this._scanTree(prepared, target.lexical, 'delete_recovery');
          return !scan.failure
            && scan.entries === preState.target.tree_entries
            && scan.treeDigest === preState.target.tree_digest;
        }
        if (!target.stat.isFile() || preState.target?.kind !== 'file') return false;
        if (!preState.target.sha256) return true;
        return sha256(await this.io.readFile(target.canonical)) === preState.target.sha256;
      }
      default:
        return false;
    }
  }

  _intent(prepared, preflight) {
    return {
      operation_key: prepared.operationKey,
      authorization_domain_hash: prepared.authorizationHash,
      operation_id: prepared.request.operation_id,
      operation_created_at: prepared.request.operation_created_at,
      operation_expires_at: prepared.request.operation_expires_at,
      fingerprint_v: 1,
      fingerprint_sha256: prepared.fingerprint.sha256,
      fingerprint: clone(prepared.fingerprint.object),
      intent: {
        pre_state: clone(preflight.preState),
      },
      witness_contract_v: 1,
    };
  }

  async _persistPremutationFailure(prepared, terminal) {
    try {
      await this.stateStore.appendReceipt(prepared.operationKey, {
        response_type: RESPONSE_TYPE[prepared.request.operation],
        status: 'error',
        disk_state: 'unchanged',
        code: terminal.code,
        message: terminal.message,
        retryable: false,
      });
      return this._terminalFromOperation(
        this.stateStore.getOperation(prepared.operationKey),
        false
      );
    } catch (error) {
      return this._errorTerminal(
        'FILE_MUTATION_STATE_UNCERTAIN',
        safeMessage(error, 'Failed to persist deterministic mutation failure'),
        false,
        'unknown'
      );
    }
  }

  async _preflight(prepared) {
    const { operation } = prepared.request;
    switch (operation) {
      case 'write':
        return this._preflightWrite(prepared);
      case 'create_file':
        return this._preflightCreate(prepared, 'file');
      case 'create_directory':
        return this._preflightCreate(prepared, 'directory');
      case 'rename':
        return this._preflightRename(prepared);
      case 'delete':
        return this._preflightDelete(prepared);
      default:
        throw codedError('FILE_INVALID_REQUEST', `Unsupported mutation: ${operation}`);
    }
  }

  async _preflightWrite(prepared) {
    const content = this._content(prepared.request);
    const target = await this._existingPath(prepared, prepared.request.path, 'write');
    if (!target.stat.isFile()) {
      return this._failedPreflight('FILE_NOT_REGULAR', 'Write target is not a regular file');
    }
    if (prepared.authorization.scope === 'paired_workspace_markdown'
      && Number(target.stat.nlink) !== 1) {
      return this._failedPreflight(
        'FILE_HARDLINK_DENIED',
        'Markdown hard links are not supported'
      );
    }
    const bytes = await this.io.readFile(target.canonical);
    const maxBytes = prepared.authorization.scope === 'paired_workspace_markdown'
      ? MAX_MARKDOWN_BYTES
      : MAX_FILE_BYTES;
    if (bytes.length > maxBytes || content.length > maxBytes) {
      return this._failedPreflight('FILE_SIZE_LIMIT', `Write target exceeds ${maxBytes} bytes`);
    }
    const currentHash = sha256(bytes);
    if (currentHash !== prepared.request.expected_sha256) {
      return this._failedPreflight('FILE_CONTENT_CONFLICT', 'File content changed');
    }
    if (prepared.authorization.scope === 'paired_workspace_markdown') {
      const currentIdentity = markdownIdentityToken(
        prepared.authorization.workspace_id,
        prepared.request.path,
        target.stat,
        currentHash
      );
      if (currentIdentity !== prepared.request.expected_file_identity) {
        return this._failedPreflight('FILE_CONTENT_CONFLICT', 'Markdown file identity changed');
      }
    }
    return {
      target,
      content,
      currentHash,
      preState: {
        target: this._preState(target.stat, currentHash),
      },
    };
  }

  async _preflightTransferWrite(prepared) {
    const target = await this._existingPath(prepared, prepared.request.path, 'write');
    if (!target.stat.isFile()) {
      return this._failedPreflight('FILE_NOT_REGULAR', 'Write target is not a regular file');
    }
    if (prepared.authorization.scope === 'paired_workspace_markdown'
      && Number(target.stat.nlink) !== 1) {
      return this._failedPreflight(
        'FILE_HARDLINK_DENIED',
        'Markdown hard links are not supported'
      );
    }
    const bytes = await this.io.readFile(target.canonical);
    const maxBytes = prepared.authorization.scope === 'paired_workspace_markdown'
      ? MAX_MARKDOWN_BYTES
      : MAX_FILE_BYTES;
    if (bytes.length > maxBytes || prepared.request.total_bytes > maxBytes) {
      return this._failedPreflight('FILE_SIZE_LIMIT', `Write target exceeds ${maxBytes} bytes`);
    }
    const currentHash = sha256(bytes);
    if (currentHash !== prepared.request.expected_sha256) {
      return this._failedPreflight('FILE_CONTENT_CONFLICT', 'File content changed');
    }
    if (prepared.authorization.scope === 'paired_workspace_markdown') {
      const currentIdentity = markdownIdentityToken(
        prepared.authorization.workspace_id,
        prepared.request.path,
        target.stat,
        currentHash
      );
      if (currentIdentity !== prepared.request.expected_file_identity) {
        return this._failedPreflight('FILE_CONTENT_CONFLICT', 'Markdown file identity changed');
      }
    }
    return {
      target,
      currentHash,
      preState: {
        target: this._preState(target.stat, currentHash),
      },
    };
  }

  async _preflightCreate(prepared, kind) {
    const content = kind === 'file' ? this._content(prepared.request) : null;
    const target = await this._missingPath(prepared, prepared.request.path, `create_${kind}`);
    if (target.exists) {
      return this._failedPreflight('FILE_ALREADY_EXISTS', 'Create target already exists', {
        target: this._preState(target.stat),
      });
    }
    return {
      target,
      content,
      preState: {
        target: { exists: false, kind: 'missing' },
      },
    };
  }

  async _preflightTransferCreate(prepared) {
    const target = await this._missingPath(prepared, prepared.request.path, 'create_file');
    if (target.exists) {
      return this._failedPreflight('FILE_ALREADY_EXISTS', 'Create target already exists', {
        target: this._preState(target.stat),
      });
    }
    return {
      target,
      preState: {
        target: { exists: false, kind: 'missing' },
      },
    };
  }

  async _preflightRename(prepared) {
    const source = await this._existingPath(
      prepared,
      prepared.request.source_path,
      'rename_source'
    );
    if (!source.stat.isFile() && !source.stat.isDirectory()) {
      return this._failedPreflight('FILE_NOT_REGULAR', 'Rename source is unsupported');
    }
    let sourceScan = null;
    if (source.stat.isDirectory()) {
      sourceScan = await this._scanTree(prepared, source.lexical, 'rename');
      if (sourceScan.failure) return sourceScan;
    }
    const destination = await this._missingPath(
      prepared,
      prepared.request.destination_path,
      'rename_destination'
    );
    if (destination.exists) {
      return this._failedPreflight('FILE_ALREADY_EXISTS', 'Rename destination exists', {
        source: this._preState(source.stat),
        destination: this._preState(destination.stat),
      });
    }
    return {
      source,
      destination,
      sourceKind: source.stat.isDirectory() ? 'directory' : 'file',
      sourceScan,
      preState: {
        source: {
          ...this._preState(source.stat),
          ...(sourceScan
            ? {
              tree_digest: sourceScan.treeDigest,
              tree_entries: sourceScan.entries,
            }
            : {}),
        },
        destination: { exists: false, kind: 'missing' },
      },
    };
  }

  async _preflightDelete(prepared) {
    const target = await this._existingPath(prepared, prepared.request.path, 'delete');
    if (target.stat.isFile()) {
      let currentHash = null;
      if (prepared.request.expected_sha256 !== undefined) {
        const bytes = await this.io.readFile(target.canonical);
        currentHash = sha256(bytes);
        if (currentHash !== prepared.request.expected_sha256) {
          return this._failedPreflight('FILE_CONTENT_CONFLICT', 'File content changed');
        }
      }
      return {
        target,
        kind: 'file',
        entries: 1,
        currentHash,
        preState: {
          target: this._preState(target.stat, currentHash),
        },
      };
    }
    if (!target.stat.isDirectory()) {
      return this._failedPreflight('FILE_NOT_REGULAR', 'Delete target is unsupported');
    }
    if (prepared.request.recursive !== true) {
      return this._failedPreflight(
        'FILE_RECURSIVE_REQUIRED',
        'Directory delete requires recursive=true'
      );
    }
    const scan = await this._scanTree(prepared, target.lexical, 'delete');
    if (scan.failure) return scan;
    return {
      target,
      kind: 'directory',
      entries: scan.entries,
      treeDigest: scan.treeDigest,
      preState: {
        target: {
          ...this._preState(target.stat),
          tree_digest: scan.treeDigest,
          tree_entries: scan.entries,
        },
      },
    };
  }

  _failedPreflight(code, message, preState = {}) {
    return {
      failure: this._errorTerminal(code, message, false, 'unchanged'),
      preState,
    };
  }

  _content(request) {
    const content = strictBase64(request.content_base64);
    if (content.length !== request.total_bytes || content.length > MAX_FILE_BYTES) {
      throw codedError('FILE_SIZE_LIMIT', 'Decoded content size does not match the request');
    }
    if (sha256(content) !== request.content_sha256) {
      throw codedError('FILE_HASH_INVALID', 'Decoded content hash does not match the request');
    }
    if (request.encoding === 'utf8'
      && Buffer.from(content.toString('utf8'), 'utf8').compare(content) !== 0) {
      throw codedError('FILE_ENCODING_INVALID', 'Content is not valid canonical UTF-8');
    }
    return content;
  }

  _relativePath(workspace, requested) {
    if (typeof requested !== 'string' || !requested || requested.includes('\0')
      || path.isAbsolute(requested)) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Mutation path must be workspace-relative');
    }
    const lexical = path.resolve(workspace, requested);
    const relative = path.relative(workspace, lexical);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`)
      || path.isAbsolute(relative)) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Mutation path escapes the workspace');
    }
    return lexical;
  }

  async _assertLexicalParents(workspace, lexical) {
    const relative = path.relative(workspace, path.dirname(lexical));
    const parts = relative ? relative.split(path.sep) : [];
    let current = workspace;
    for (const part of parts) {
      current = path.join(current, part);
      let stat;
      try {
        stat = await this.io.lstat(current);
      } catch (error) {
        if (isMissing(error)) {
          throw codedError('FILE_NOT_FOUND', 'Mutation parent directory does not exist');
        }
        throw error;
      }
      if (stat.isSymbolicLink()) {
        throw codedError('FILE_SYMLINK_DENIED', 'Mutation parent is a symbolic link');
      }
      if (!stat.isDirectory()) {
        throw codedError('FILE_NOT_FOUND', 'Mutation parent is not a directory');
      }
    }
  }

  async _authorize(prepared, candidate, operation) {
    if (prepared.authorization.scope === 'paired_workspace_markdown'
      && isSensitivePath(candidate)) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Sensitive Markdown paths are not authorized');
    }
    const permission = await checkPathPermission(
      candidate,
      [],
      { workspacePath: prepared.workspace },
      this.io
    );
    if (permission.status === 'deny') {
      throw codedError('FILE_WORKSPACE_DENIED', 'Path is outside the Session workspace');
    }
    if (permission.status === 'confirm') {
      if (this._hasSensitiveApproval(prepared, permission.realPath)) return permission.realPath;
      const allowed = await this.authorizeSensitive({
        sender: prepared.authorization.actual_sender,
        path: permission.realPath,
        operation,
        sessionID: prepared.authorization.session_id,
        workspaceID: prepared.authorization.workspace_id,
        workspacePath: prepared.workspace,
      });
      if (!allowed) {
        throw codedError(
          'FILE_SENSITIVE_CONFIRMATION_REQUIRED',
          'Current client must confirm this sensitive path',
          { retryable: true }
        );
      }
      prepared.sensitiveApprovals.add(permission.realPath);
    }
    return permission.realPath;
  }

  async _authorizeMissing(prepared, lexical, operation) {
    const parent = path.dirname(lexical);
    const canonicalParent = await this._authorize(prepared, parent, operation);
    const canonical = path.join(canonicalParent, path.basename(lexical));
    if (isSensitivePath(canonical) && !this._hasSensitiveApproval(prepared, canonical)) {
      const allowed = await this.authorizeSensitive({
        sender: prepared.authorization.actual_sender,
        path: canonical,
        operation,
        sessionID: prepared.authorization.session_id,
        workspaceID: prepared.authorization.workspace_id,
        workspacePath: prepared.workspace,
      });
      if (!allowed) {
        throw codedError(
          'FILE_SENSITIVE_CONFIRMATION_REQUIRED',
          'Current client must confirm this sensitive path',
          { retryable: true }
        );
      }
      prepared.sensitiveApprovals.add(canonical);
    }
    return { canonical, canonicalParent };
  }

  _hasSensitiveApproval(prepared, candidate) {
    for (const approved of prepared.sensitiveApprovals || []) {
      if (candidate === approved || candidate.startsWith(`${approved}${path.sep}`)) return true;
    }
    return false;
  }

  async _existingPath(prepared, requested, operation) {
    if (prepared.authorization.scope === 'paired_workspace_markdown') {
      return resolveMarkdownTarget({
        workspace: {
          canonical: prepared.workspace,
          workspaceID: prepared.authorization.workspace_id,
        },
        relativePath: requested,
        fsPromises: this.io,
      });
    }
    const lexical = this._relativePath(prepared.workspace, requested);
    await this._assertLexicalParents(prepared.workspace, lexical);
    let lexicalStat;
    try {
      lexicalStat = await this.io.lstat(lexical);
    } catch (error) {
      if (isMissing(error)) {
        throw codedError('FILE_NOT_FOUND', 'Mutation target does not exist');
      }
      throw error;
    }
    if (lexicalStat.isSymbolicLink()) {
      throw codedError('FILE_SYMLINK_DENIED', 'Mutation target is a symbolic link');
    }
    const canonical = await this._authorize(prepared, lexical, operation);
    const stat = await this.io.lstat(canonical);
    if (stat.isSymbolicLink()) {
      throw codedError('FILE_SYMLINK_DENIED', 'Canonical mutation target is a symbolic link');
    }
    return { lexical, canonical, stat };
  }

  async _missingPath(prepared, requested, operation) {
    const lexical = this._relativePath(prepared.workspace, requested);
    await this._assertLexicalParents(prepared.workspace, lexical);
    let stat = null;
    try {
      stat = await this.io.lstat(lexical);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    if (stat?.isSymbolicLink()) {
      throw codedError('FILE_SYMLINK_DENIED', 'Mutation target is a symbolic link');
    }
    if (stat) {
      const canonical = await this._authorize(prepared, lexical, operation);
      return { lexical, canonical, stat, exists: true };
    }
    const { canonical, canonicalParent } = await this._authorizeMissing(
      prepared,
      lexical,
      operation
    );
    return { lexical, canonical, canonicalParent, stat: null, exists: false };
  }

  async _scanTree(prepared, root, operation) {
    let entries = 0;
    const pending = [root];
    const observed = [];
    while (pending.length) {
      const current = pending.pop();
      entries += 1;
      if (entries > this.maxEntries) {
        return this._failedPreflight(
          'FILE_ENTRY_LIMIT',
          `Recursive mutation exceeds ${this.maxEntries} entries`
        );
      }
      if (isSensitivePath(current)) {
        if (this._hasSensitiveApproval(prepared, current)) {
          const stat = await this.io.lstat(current);
          observed.push(this._treeEntry(root, current, stat));
          if (stat.isSymbolicLink()) continue;
          if (!stat.isDirectory()) continue;
          const children = (await this.io.readdir(current)).sort();
          for (let index = children.length - 1; index >= 0; index -= 1) {
            pending.push(path.join(current, children[index]));
          }
          continue;
        }
        const allowed = await this.authorizeSensitive({
          sender: prepared.authorization.actual_sender,
          path: current,
          operation,
          sessionID: prepared.authorization.session_id,
          workspaceID: prepared.authorization.workspace_id,
          workspacePath: prepared.workspace,
        });
        if (!allowed) {
          throw codedError(
            'FILE_SENSITIVE_CONFIRMATION_REQUIRED',
            'Current client must confirm a sensitive descendant',
            { retryable: true }
          );
        }
        prepared.sensitiveApprovals.add(current);
      }
      const stat = await this.io.lstat(current);
      observed.push(this._treeEntry(root, current, stat));
      if (stat.isSymbolicLink()) continue;
      if (!stat.isDirectory()) continue;
      const children = (await this.io.readdir(current)).sort();
      for (let index = children.length - 1; index >= 0; index -= 1) {
        pending.push(path.join(current, children[index]));
      }
    }
    return {
      entries,
      treeDigest: sha256(Buffer.from(canonicalizeJCS(observed), 'utf8')),
    };
  }

  _treeEntry(root, target, stat) {
    return {
      path: path.relative(root, target) || '.',
      kind: stat.isSymbolicLink()
        ? 'symlink'
        : stat.isDirectory()
          ? 'directory'
          : stat.isFile()
            ? 'file'
            : 'other',
      identity: observedIdentity(stat),
    };
  }

  _preState(stat, hash = null) {
    if (!stat) return { exists: false, kind: 'missing' };
    return {
      exists: true,
      kind: stat.isDirectory() ? 'directory' : 'file',
      identity: observedIdentity(stat),
      ...(hash ? { sha256: hash } : {}),
    };
  }

  async _mutate(prepared, preflight) {
    switch (prepared.request.operation) {
      case 'write':
        return this._mutateWrite(prepared, preflight);
      case 'create_file':
        return this._mutateCreateFile(prepared, preflight);
      case 'create_directory':
        return this._mutateCreateDirectory(prepared, preflight);
      case 'rename':
        return this._mutateRename(prepared, preflight);
      case 'delete':
        return this._mutateDelete(prepared, preflight);
      default:
        throw codedError('FILE_INVALID_REQUEST', 'Unsupported mutation');
    }
  }

  async _recheckExisting(prepared, entry, operation) {
    await this._assertLexicalParents(prepared.workspace, entry.lexical);
    const stat = await this.io.lstat(entry.lexical);
    if (stat.isSymbolicLink()) {
      throw codedError('FILE_SYMLINK_DENIED', 'Mutation target became a symbolic link');
    }
    const canonical = await this._authorize(prepared, entry.lexical, operation);
    if (canonical !== entry.canonical || !sameIdentity(stat, entry.stat)) {
      throw codedError('FILE_CONTENT_CONFLICT', 'Mutation target identity changed');
    }
    return stat;
  }

  async _mutateWrite(prepared, preflight) {
    let currentStat = await this._recheckExisting(prepared, preflight.target, 'write');
    const current = await this.io.readFile(preflight.target.canonical);
    if (sha256(current) !== preflight.currentHash) {
      return {
        premutationFailure: this._errorTerminal(
          'FILE_CONTENT_CONFLICT',
          'File content changed before mutation',
          false,
          'unchanged'
        ),
      };
    }
    if (prepared.authorization.scope === 'paired_workspace_markdown'
      && (Number(currentStat.nlink) !== 1
        || markdownIdentityToken(
          prepared.authorization.workspace_id,
          prepared.request.path,
          currentStat,
          preflight.currentHash
        ) !== prepared.request.expected_file_identity)) {
      return {
        premutationFailure: this._errorTerminal(
          'FILE_CONTENT_CONFLICT',
          'Markdown file identity changed before mutation',
          false,
          'unchanged'
        ),
      };
    }
    const parent = path.dirname(preflight.target.lexical);
    const temporary = path.join(
      parent,
      `.chatcc-mutation-${process.pid}-${crypto.randomUUID()}.tmp`
    );
    let handle = null;
    let renamed = false;
    try {
      handle = await this.io.open(temporary, 'wx', 0o600);
      await handle.writeFile(preflight.content);
      await handle.chmod(preflight.target.stat.mode & 0o777);
      await handle.sync();
      await closeHandle(handle);
      handle = null;
      currentStat = await this._recheckExisting(prepared, preflight.target, 'write');
      if (prepared.authorization.scope === 'paired_workspace_markdown') {
        const beforeRename = await this.io.readFile(preflight.target.canonical);
        const beforeRenameHash = sha256(beforeRename);
        if (Number(currentStat.nlink) !== 1
          || beforeRenameHash !== prepared.request.expected_sha256
          || markdownIdentityToken(
            prepared.authorization.workspace_id,
            prepared.request.path,
            currentStat,
            beforeRenameHash
          ) !== prepared.request.expected_file_identity) {
          throw codedError(
            'FILE_CONTENT_CONFLICT',
            'Markdown content changed before atomic replacement',
            { diskState: 'unchanged' }
          );
        }
      }
      await this.io.rename(temporary, preflight.target.lexical);
      renamed = true;
      await this._syncDirectory(parent);
    } catch (error) {
      await closeHandle(handle, error);
      if (!renamed) {
        try {
          await this.io.unlink(temporary);
        } catch (cleanupError) {
          if (!isMissing(cleanupError)) {
            error.cleanupError = cleanupError;
            error.message = `${error.message}; temporary cleanup failed (${cleanupError.code || 'error'})`;
          }
        }
      }
      if (renamed) {
        return this._postMutationFailure(prepared, preflight, error, {
          file_fsync: 'ok',
          parent_fsync: 'failed',
        });
      }
      if (error.code === 'FILE_CONTENT_CONFLICT') {
        return {
          premutationFailure: this._errorTerminal(
            'FILE_CONTENT_CONFLICT',
            safeMessage(error, 'Markdown content changed before mutation'),
            false,
            'unchanged'
          ),
        };
      }
      throw error;
    }
    const post = await this._observeFile(preflight.target.lexical);
    return {
      witness: this._successWitness(prepared, {
        operation: 'write',
        path: prepared.request.path,
        size: preflight.content.length,
        sha256: prepared.request.content_sha256,
        previous_sha256: prepared.request.expected_sha256,
      }, { target: post }, { file_fsync: 'ok', parent_fsync: 'ok' }),
    };
  }

  async _mutateCreateFile(prepared, preflight) {
    try {
      await this._recheckMissing(prepared, preflight.target, 'create_file');
    } catch (error) {
      if (error.code === 'FILE_ALREADY_EXISTS') {
        return {
          premutationFailure: this._errorTerminal(
            'FILE_ALREADY_EXISTS',
            'Create target appeared before exclusive create',
            false,
            'unchanged'
          ),
        };
      }
      throw error;
    }
    let staging = null;
    let handle = null;
    let fileSynced = false;
    let published = false;
    try {
      staging = await this.createFileAdapter.createStaging({
        parent_path: path.dirname(preflight.target.lexical),
        operation_id: prepared.request.operation_id,
        mode: 0o600,
      });
      if (!staging || !staging.handle) {
        throw codedError(
          'FILE_MUTATION_UNAVAILABLE',
          'Create-file adapter did not return an owned staging handle',
          { diskState: 'unchanged' }
        );
      }
      handle = staging.handle;
      await handle.writeFile(preflight.content);
      await handle.sync();
      fileSynced = true;
      await closeHandle(handle);
      handle = null;
      await this._recheckMissing(prepared, preflight.target, 'create_file_publish');
      await this.createFileAdapter.publishNoReplace(
        staging,
        preflight.target.lexical
      );
      published = true;
      await this._syncDirectory(path.dirname(preflight.target.lexical));
    } catch (error) {
      await closeHandle(handle, error);
      if (staging && !published) {
        const cleanup = await this._discardOwnedCreateStaging(staging);
        if (error.code === 'EEXIST' && cleanup.proven) {
          return {
            premutationFailure: this._errorTerminal(
              'FILE_ALREADY_EXISTS',
              'Create target appeared before atomic no-replace publication',
              false,
              'unchanged'
            ),
          };
        }
        if (cleanup.proven) {
          return {
            retryableUnchanged: this._errorTerminal(
              'FILE_ATOMIC_WRITE_FAILED',
              safeMessage(error, 'Staged create failed before atomic publication'),
              true,
              'unchanged'
            ),
          };
        }
        throw codedError(
          'FILE_MUTATION_STATE_UNCERTAIN',
          `Owned create staging cleanup was not proven: ${safeMessage(cleanup.error)}`,
          { cause: cleanup.error, diskState: 'unknown' }
        );
      }
      if (published) {
        return this._postMutationFailure(prepared, preflight, error, {
          file_fsync: fileSynced ? 'ok' : 'failed',
          parent_fsync: 'failed',
        });
      }
      throw error;
    }
    const post = await this._observeFile(preflight.target.lexical);
    return {
      witness: this._successWitness(prepared, {
        operation: 'create',
        path: prepared.request.path,
        kind: 'file',
        size: preflight.content.length,
        sha256: prepared.request.content_sha256,
      }, { target: post }, { file_fsync: 'ok', parent_fsync: 'ok' }),
    };
  }

  async _discardOwnedCreateStaging(staging) {
    try {
      const result = await this.createFileAdapter.discardOwned(staging);
      if (result?.proven !== true || result?.parent_synced !== true) {
        return {
          proven: false,
          error: codedError(
            'FILE_MUTATION_STATE_UNCERTAIN',
            'Create-file adapter could not prove owned staging cleanup'
          ),
        };
      }
      return { proven: true };
    } catch (error) {
      return { proven: false, error };
    }
  }

  async _mutateCreateDirectory(prepared, preflight) {
    try {
      await this._recheckMissing(prepared, preflight.target, 'create_directory');
    } catch (error) {
      if (error.code === 'FILE_ALREADY_EXISTS') {
        return {
          premutationFailure: this._errorTerminal(
            'FILE_ALREADY_EXISTS',
            'Create target appeared before mkdir',
            false,
            'unchanged'
          ),
        };
      }
      throw error;
    }
    let created = false;
    try {
      await this.io.mkdir(preflight.target.lexical, { recursive: false, mode: 0o700 });
      created = true;
      await this._syncDirectory(path.dirname(preflight.target.lexical));
    } catch (error) {
      if (error.code === 'EEXIST' && !created) {
        return {
          premutationFailure: this._errorTerminal(
            'FILE_ALREADY_EXISTS',
            'Create target appeared before mkdir',
            false,
            'unchanged'
          ),
        };
      }
      if (created) {
        return this._postMutationFailure(prepared, preflight, error, {
          parent_fsync: 'failed',
        });
      }
      throw error;
    }
    const stat = await this.io.lstat(preflight.target.lexical);
    return {
      witness: this._successWitness(prepared, {
        operation: 'create',
        path: prepared.request.path,
        kind: 'directory',
      }, {
        target: {
          exists: true,
          kind: 'directory',
          post_identity: observedIdentity(stat),
        },
      }, { parent_fsync: 'ok' }),
    };
  }

  async _recheckMissing(prepared, entry, operation) {
    await this._assertLexicalParents(prepared.workspace, entry.lexical);
    try {
      const stat = await this.io.lstat(entry.lexical);
      if (stat.isSymbolicLink()) {
        throw codedError('FILE_SYMLINK_DENIED', 'Mutation target became a symbolic link');
      }
      const error = codedError('FILE_ALREADY_EXISTS', 'Mutation target appeared');
      error.stat = stat;
      throw error;
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
    const authorized = await this._authorizeMissing(prepared, entry.lexical, operation);
    if (authorized.canonical !== entry.canonical) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Mutation parent identity changed');
    }
  }

  async _mutateRename(prepared, preflight) {
    await this._recheckExisting(prepared, preflight.source, 'rename_source');
    await this._recheckMissing(prepared, preflight.destination, 'rename_destination');
    if (preflight.sourceKind === 'directory') {
      const rescan = await this._scanTree(prepared, preflight.source.lexical, 'rename');
      if (rescan.failure) return { premutationFailure: rescan.failure };
      if (rescan.entries !== preflight.sourceScan?.entries
        || rescan.treeDigest !== preflight.sourceScan?.treeDigest) {
        throw codedError(
          'FILE_MUTATION_FAILED',
          'Rename source changed after durable intent',
          { retryable: true, diskState: 'unchanged' }
        );
      }
    }
    let renamed = false;
    try {
      await this.renameAdapter.renameNoReplace(
        preflight.source.lexical,
        preflight.destination.lexical
      );
      renamed = true;
    } catch (error) {
      if (!renamed && error.code === 'EEXIST') {
        await this._proveRenameUnchanged(prepared, preflight, { destinationMayExist: true });
        return {
          premutationFailure: this._errorTerminal(
            'FILE_ALREADY_EXISTS',
            'Rename destination appeared',
            false,
            'unchanged'
          ),
        };
      }
      if (!renamed && error.code === 'EXDEV') {
        await this._proveRenameUnchanged(prepared, preflight);
        return {
          premutationFailure: this._errorTerminal(
            'FILE_CROSS_DEVICE_RENAME',
            'Cross-device rename is not supported',
            false,
            'unchanged'
          ),
        };
      }
      if (!renamed && ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL'].includes(error.code)) {
        await this._proveRenameUnchanged(prepared, preflight);
        return {
          premutationFailure: this._errorTerminal(
            'FILE_RENAME_UNSUPPORTED',
            'Native no-replace rename is unavailable on this filesystem',
            false,
            'unchanged'
          ),
        };
      }
      throw error;
    }
    const sourceParent = path.dirname(preflight.source.lexical);
    const destinationParent = path.dirname(preflight.destination.lexical);
    try {
      await this._syncDirectory(sourceParent);
      if (destinationParent !== sourceParent) await this._syncDirectory(destinationParent);
    } catch (error) {
      return this._postMutationFailure(prepared, preflight, error, {
        source_parent_fsync: 'failed',
        destination_parent_fsync: 'failed',
      });
    }
    const destinationStat = await this.io.lstat(preflight.destination.lexical);
    const post = destinationStat.isDirectory()
      ? {
        exists: true,
        kind: 'directory',
        post_identity: observedIdentity(destinationStat),
      }
      : await this._observeFile(preflight.destination.lexical);
    return {
      witness: this._successWitness(prepared, {
        operation: 'rename',
        source_path: prepared.request.source_path,
        destination_path: prepared.request.destination_path,
        kind: preflight.sourceKind,
      }, {
        source: { exists: false, kind: 'missing' },
        destination: post,
      }, {
        source_parent_fsync: 'ok',
        destination_parent_fsync: 'ok',
      }),
    };
  }

  async _proveRenameUnchanged(prepared, preflight, options = {}) {
    await this._recheckExisting(prepared, preflight.source, 'rename_source');
    try {
      const destination = await this.io.lstat(preflight.destination.lexical);
      if (destination.isSymbolicLink()) {
        throw codedError('FILE_SYMLINK_DENIED', 'Rename destination became a symbolic link');
      }
      if (!options.destinationMayExist) {
        throw codedError(
          'FILE_MUTATION_STATE_UNCERTAIN',
          'Rename adapter reported failure after destination changed',
          { diskState: 'unknown' }
        );
      }
    } catch (error) {
      if (!isMissing(error)) {
        if (options.destinationMayExist && error.code !== 'FILE_SYMLINK_DENIED') return;
        throw error;
      }
    }
  }

  async _mutateDelete(prepared, preflight) {
    await this._recheckExisting(prepared, preflight.target, 'delete');
    if (preflight.kind === 'directory') {
      const rescan = await this._scanTree(prepared, preflight.target.lexical, 'delete');
      if (rescan.failure) return { premutationFailure: rescan.failure };
      if (rescan.entries !== preflight.entries || rescan.treeDigest !== preflight.treeDigest) {
        throw codedError(
          'FILE_MUTATION_FAILED',
          'Directory changed before delete',
          { retryable: true, diskState: 'unchanged' }
        );
      }
    } else if (preflight.currentHash) {
      const bytes = await this.io.readFile(preflight.target.lexical);
      if (sha256(bytes) !== preflight.currentHash) {
        return {
          premutationFailure: this._errorTerminal(
            'FILE_CONTENT_CONFLICT',
            'File content changed before delete',
            false,
            'unchanged'
          ),
        };
      }
    }
    let deleted = false;
    try {
      if (preflight.kind === 'directory') {
        await this.io.rm(preflight.target.lexical, { recursive: true, force: false });
      } else {
        await this.io.unlink(preflight.target.lexical);
      }
      deleted = true;
      await this._syncDirectory(path.dirname(preflight.target.lexical));
    } catch (error) {
      if (deleted) {
        return this._postMutationFailure(prepared, preflight, error, {
          parent_fsync: 'failed',
        });
      }
      throw error;
    }
    return {
      witness: this._successWitness(prepared, {
        operation: 'delete',
        path: prepared.request.path,
        kind: preflight.kind,
        recursive: preflight.kind === 'directory',
        deleted_entries: preflight.entries,
      }, {
        target: { exists: false, kind: 'missing' },
      }, { parent_fsync: 'ok' }),
    };
  }

  async _observeFile(target) {
    const [stat, bytes] = await Promise.all([
      this.io.lstat(target),
      this.io.readFile(target),
    ]);
    return {
      exists: true,
      kind: 'file',
      post_identity: observedIdentity(stat),
      size: bytes.length,
      sha256: sha256(bytes),
    };
  }

  _successWitness(prepared, result, postState, durability) {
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

  async _postMutationFailure(prepared, preflight, error, durability) {
    const code = error?.code === 'EIO' || error?.code === 'EACCES' || error?.code === 'EPERM'
      ? 'FILE_FSYNC_FAILED'
      : 'FILE_MUTATION_FAILED';
    const postState = await this._observePostMutation(prepared, preflight);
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

  async _observePostMutation(prepared, preflight) {
    switch (prepared.request.operation) {
      case 'rename': {
        try {
          await this.io.lstat(preflight.source.lexical);
          throw codedError(
            'FILE_MUTATION_STATE_UNCERTAIN',
            'Rename source still exists after reported mutation',
            { diskState: 'unknown' }
          );
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
        const destinationStat = await this.io.lstat(preflight.destination.lexical);
        const destination = destinationStat.isDirectory()
          ? {
            exists: true,
            kind: 'directory',
            post_identity: observedIdentity(destinationStat),
          }
          : await this._observeFile(preflight.destination.lexical);
        return {
          source: { exists: false, kind: 'missing' },
          destination,
        };
      }
      case 'delete': {
        try {
          await this.io.lstat(preflight.target.lexical);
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
        const stat = await this.io.lstat(preflight.target.lexical);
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
        const target = prepared.request.operation === 'write'
          ? preflight.target.lexical
          : preflight.target.lexical;
        const observed = await this._observeFile(target);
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

  async _syncDirectory(directory) {
    const handle = await this.io.open(directory, 'r');
    let syncError = null;
    try {
      await handle.sync();
    } catch (error) {
      syncError = error;
    }
    try {
      await handle.close();
    } catch (closeError) {
      if (syncError) syncError.closeError = closeError;
      else throw closeError;
    }
    if (syncError) throw syncError;
  }

  _terminalFromOperation(operation, replayed) {
    if (!operation || operation.state !== 'receipt') {
      return this._errorTerminal(
        'FILE_MUTATION_STATE_UNCERTAIN',
        'Durable terminal receipt is unavailable',
        false,
        'unknown'
      );
    }
    return {
      response_type: operation.response_type,
      status: operation.status,
      disk_state: operation.disk_state,
      ...(operation.status === 'ok'
        ? clone(operation.result)
        : {
          code: operation.code,
          message: operation.message,
          retryable: operation.retryable,
        }),
      replayed,
    };
  }

  _terminalFromUnexpected(error) {
    return this._errorTerminal(
      safeErrorCode(error),
      safeMessage(error, 'File mutation failed'),
      error?.retryable === true,
      error?.diskState || 'unchanged'
    );
  }

  _errorTerminal(code, message, retryable = false, diskState = 'unchanged') {
    return {
      status: 'error',
      code,
      message,
      retryable,
      disk_state: diskState,
      replayed: false,
    };
  }

  _renderTerminal(request, prepared, terminal, replayed) {
    const mutationVersion = [2, 3].includes(request?.mutation_v) ? request.mutation_v : 1;
    return {
      response_type: terminal?.response_type || RESPONSE_TYPE[request?.operation],
      request_id: request?.request_id || '',
      trace_id: request?.trace_id || '',
      operation_id: request?.operation_id || '',
      operation_created_at: request?.operation_created_at ?? 0,
      operation_expires_at: request?.operation_expires_at ?? 0,
      agent_id: prepared?.authorization?.agent_id || request?.agent_id || '',
      session_id: mutationVersion === 1
        ? (prepared?.authorization?.session_id || request?.session_id || '')
        : undefined,
      workspace_id: prepared?.authorization?.workspace_id || request?.workspace_id || '',
      mutation_v: mutationVersion,
      ...terminal,
      replayed,
    };
  }

  _renderError(request, error) {
    return this._renderTerminal(request, null, this._terminalFromUnexpected(error), false);
  }
}

function sanitizeFileMutationResponse(internal) {
  if (!internal || typeof internal !== 'object' || Array.isArray(internal)) {
    throw new TypeError('File mutation response must be an object');
  }
  const responseType = internal.response_type;
  if (!Object.prototype.hasOwnProperty.call(WIRE_SUCCESS_FIELDS, responseType)) {
    throw new TypeError('Unknown file mutation response type');
  }
  if (internal.status !== 'ok' && internal.status !== 'error') {
    throw new TypeError('File mutation response status is invalid');
  }
  const wire = {
    cc_type: responseType,
    v: 2,
    min_v: 2,
    mutation_v: internal.mutation_v === 2 ? 2 : 1,
  };
  for (const field of WIRE_COMMON_FIELDS) {
    if (internal[field] !== undefined) wire[field] = clone(internal[field]);
  }
  if (internal.status === 'error') {
    wire.code = String(internal.code || 'FILE_MUTATION_FAILED');
    wire.message = String(internal.message || 'File mutation failed');
    wire.retryable = internal.retryable === true;
    return wire;
  }
  for (const field of WIRE_SUCCESS_FIELDS[responseType]) {
    if (internal[field] !== undefined) wire[field] = clone(internal[field]);
  }
  return wire;
}

module.exports = {
  FileMutationExecutor,
  sanitizeFileMutationResponse,
};
