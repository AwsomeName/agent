const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  FileMutationExecutor,
  sanitizeFileMutationResponse,
} = require('./file-mutation-executor');
const {
  FileMutationStateStore,
} = require('./file-mutation-state-store');
const {
  canonicalizeJCS,
} = require('./file-mutation-fingerprint');
const {
  getFileMutationPlatformAdapters,
} = require('./file-mutation-platform-adapter');
const {
  FileMutationTransferManager,
  RESPONSE_BY_REQUEST: TRANSFER_RESPONSE_BY_REQUEST,
  TRANSFER_REQUEST_TYPES,
  validateTransferEnvelope,
} = require('./file-mutation-transfer-manager');

const DIRECT_REQUEST_TYPES = Object.freeze([
  'file_write_request',
  'file_create_request',
  'file_rename_request',
  'file_delete_request',
]);
const DIRECT_REQUEST_SET = new Set(DIRECT_REQUEST_TYPES);
const TRANSFER_REQUEST_SET = new Set(TRANSFER_REQUEST_TYPES);
const RESPONSE_BY_REQUEST = Object.freeze({
  file_write_request: 'file_write_response',
  file_create_request: 'file_create_response',
  file_rename_request: 'file_rename_response',
  file_delete_request: 'file_delete_response',
  ...TRANSFER_RESPONSE_BY_REQUEST,
});
const OPERATION_BY_REQUEST = Object.freeze({
  file_write_request: 'write',
  file_rename_request: 'rename',
  file_delete_request: 'delete',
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
  'agent_id',
  'authorization_scope',
  'session_id',
  'workspace_id',
  'workspace_path',
]);
const REQUEST_FIELDS = Object.freeze({
  file_write_request: [
    'path',
    'encoding',
    'content_base64',
    'total_bytes',
    'content_sha256',
    'expected_sha256',
  ],
  file_create_request: [
    'path',
    'kind',
    'overwrite',
    'encoding',
    'content_base64',
    'total_bytes',
    'content_sha256',
  ],
  file_rename_request: [
    'source_path',
    'destination_path',
    'overwrite',
  ],
  file_delete_request: [
    'path',
    'recursive',
    'expected_sha256',
  ],
});
const INLINE_DECODED_BYTES = 2 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const RESPONSE_BUDGET_BYTES = 11_264;

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function withChecksum(value) {
  return {
    ...value,
    checksum: sha256(Buffer.from(canonicalizeJCS(value), 'utf8')),
  };
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function syncDirectory(io, directory) {
  let handle = null;
  let primaryError = null;
  try {
    handle = await io.open(directory, 'r');
    await handle.sync();
  } catch (error) {
    primaryError = error;
  }
  try {
    await handle?.close();
  } catch (error) {
    if (!primaryError) primaryError = error;
  }
  if (primaryError) throw primaryError;
}

async function writeNewFileDurably(io, target, content) {
  const directory = path.dirname(target);
  await io.mkdir(directory, { recursive: true, mode: 0o700 });
  let handle = null;
  try {
    handle = await io.open(target, 'wx', 0o600);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    await syncDirectory(io, directory);
  } catch (error) {
    await handle?.close().catch(() => {});
    throw error;
  }
}

async function ensureFirstUpgradeBinding({
  io,
  bindingPath,
  agentID,
}) {
  try {
    await io.access(bindingPath);
    return;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const binding = withChecksum({
    version: 1,
    agent_id_hash: sha256(Buffer.from(agentID, 'utf8')),
    status: 'first_upgrade_authorized',
    provision_authorization_id: crypto.randomUUID(),
  });
  try {
    await writeNewFileDurably(
      io,
      bindingPath,
      Buffer.from(canonicalizeJCS(binding), 'utf8')
    );
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

function isFileMutationRequestType(ccType) {
  return DIRECT_REQUEST_SET.has(ccType) || TRANSFER_REQUEST_SET.has(ccType);
}

function validateBoundedID(value, name, { allowEmpty = false } = {}) {
  if (typeof value !== 'string'
    || (!allowEmpty && value.length === 0)
    || Buffer.byteLength(value, 'utf8') > 128) {
    throw codedError('FILE_INVALID_REQUEST', `${name} is invalid`);
  }
}

function boundedOrEmpty(value) {
  return typeof value === 'string'
    && value.length > 0
    && Buffer.byteLength(value, 'utf8') <= 128
    ? value
    : '';
}

function isDirectBasename(value) {
  return typeof value === 'string'
    && value.length > 0
    && Buffer.byteLength(value, 'utf8') <= 1024
    && value !== '.'
    && value !== '..'
    && path.basename(value) === value
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function validateDirectRequest(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || !isFileMutationRequestType(data.cc_type)) {
    throw codedError('FILE_INVALID_REQUEST', 'File mutation request is invalid');
  }
  validateBoundedID(data.request_id, 'request_id');
  validateBoundedID(data.trace_id, 'trace_id');
  if (data.v !== 2 || data.min_v !== 2 || ![1, 2].includes(data.mutation_v)) {
    throw codedError('FILE_INVALID_REQUEST', 'File mutation protocol version is invalid');
  }
  if (data.sender !== undefined
    && (!data.sender || typeof data.sender !== 'object' || Array.isArray(data.sender))) {
    throw codedError('FILE_INVALID_REQUEST', 'File mutation sender envelope is invalid');
  }
  const allowed = new Set([...COMMON_FIELDS, ...REQUEST_FIELDS[data.cc_type]]);
  for (const field of Object.keys(data)) {
    if (!allowed.has(field)) {
      throw codedError('FILE_INVALID_REQUEST', `Unexpected file mutation field: ${field}`);
    }
  }
  if (data.cc_type === 'file_create_request') {
    if (!['file', 'directory'].includes(data.kind)) {
      throw codedError('FILE_INVALID_REQUEST', 'file_create_request kind is invalid');
    }
    if (data.kind === 'directory') {
      for (const field of ['encoding', 'content_base64', 'total_bytes', 'content_sha256']) {
        if (data[field] !== undefined) {
          throw codedError('FILE_INVALID_REQUEST', `Directory create forbids ${field}`);
        }
      }
    } else {
      for (const field of ['encoding', 'content_base64', 'total_bytes', 'content_sha256']) {
        if (data[field] === undefined) {
          throw codedError('FILE_INVALID_REQUEST', `File create requires ${field}`);
        }
      }
    }
  }
  if (data.mutation_v === 2) {
    const directCreate = data.cc_type === 'file_create_request';
    const directRename = data.cc_type === 'file_rename_request';
    if ((!directCreate && !directRename)
      || data.authorization_scope !== 'paired_workspace'
      || data.session_id !== undefined
      || typeof data.workspace_path !== 'string'
      || !data.workspace_path) {
      throw codedError('FILE_INVALID_REQUEST', 'Direct workspace request is invalid');
    }
    if (directCreate && (data.kind !== 'file'
      || data.overwrite !== false
      || data.encoding !== 'utf8'
      || data.content_base64 !== ''
      || data.total_bytes !== 0
      || data.content_sha256 !== 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')) {
      throw codedError('FILE_INVALID_REQUEST', 'Direct create request is invalid');
    }
    if (directRename && (data.overwrite !== false
      || !isDirectBasename(data.source_path)
      || !isDirectBasename(data.destination_path)
      || data.source_path === data.destination_path)) {
      throw codedError('FILE_INVALID_REQUEST', 'Direct rename request is invalid');
    }
  } else if (data.authorization_scope !== undefined) {
    throw codedError('FILE_INVALID_REQUEST', 'Legacy mutation forbids authorization_scope');
  }
  if (['file_write_request', 'file_create_request'].includes(data.cc_type)
    && data.kind !== 'directory'
    && Number(data.total_bytes) > INLINE_DECODED_BYTES) {
    throw codedError(
      'FILE_SIZE_LIMIT',
      `Inline file mutation is limited to ${INLINE_DECODED_BYTES} decoded bytes`
    );
  }
}

function executorRequest(data) {
  validateDirectRequest(data);
  return {
    ...data,
    operation: data.cc_type === 'file_create_request'
      ? (data.kind === 'directory' ? 'create_directory' : 'create_file')
      : OPERATION_BY_REQUEST[data.cc_type],
  };
}

function minimalErrorResponse(data, error) {
  const responseType = RESPONSE_BY_REQUEST[data?.cc_type];
  if (!responseType) return null;
  return {
    cc_type: responseType,
    v: 2,
    min_v: 2,
    mutation_v: data?.mutation_v === 2 ? 2 : 1,
    request_id: typeof data.request_id === 'string'
      && data.request_id
      && Buffer.byteLength(data.request_id, 'utf8') <= 128
      ? data.request_id
      : '',
    trace_id: typeof data.trace_id === 'string'
      && Buffer.byteLength(data.trace_id, 'utf8') <= 128
      ? data.trace_id
      : '',
    status: 'error',
    code: String(error?.code || 'FILE_INVALID_REQUEST'),
    message: String(error?.message || 'The mutation request envelope is invalid'),
    retryable: false,
    disk_state: 'unchanged',
    replayed: false,
  };
}

function normalErrorResponse(data, error) {
  const response = {
    cc_type: RESPONSE_BY_REQUEST[data.cc_type],
    v: 2,
    min_v: 2,
    mutation_v: data.mutation_v === 2 ? 2 : 1,
    request_id: data.request_id,
    trace_id: data.trace_id,
    operation_id: data.operation_id,
    operation_created_at: data.operation_created_at,
    operation_expires_at: data.operation_expires_at,
    agent_id: data.agent_id,
    workspace_id: data.workspace_id,
    status: 'error',
    code: String(error?.code || 'FILE_MUTATION_FAILED'),
    message: String(error?.message || 'File mutation failed'),
    retryable: error?.retryable === true,
    disk_state: error?.diskState || 'unchanged',
    replayed: false,
  };
  if (data.mutation_v !== 2) response.session_id = data.session_id;
  return response;
}

function responseWithinBudget(response) {
  return Buffer.byteLength(JSON.stringify(response), 'utf8') <= RESPONSE_BUDGET_BYTES;
}

class FileMutationService {
  constructor(options = {}) {
    this.imClient = options.imClient;
    this.agentID = options.agentID;
    this.pairedClientIDs = options.pairedClientIDs;
    this.sessions = options.sessions;
    this.fileService = options.fileService;
    this.io = options.fsPromises || fs.promises;
    this.stateDir = options.stateDir;
    this.transferStateDir = options.transferStateDir || `${options.stateDir}-transfers`;
    this.bindingPath = options.identityBindingPath;
    this.platformAdapters = options.platformAdapters || null;
    this.homeDir = options.homeDir;
    this.stateStore = options.stateStore || null;
    this.executor = options.executor || null;
    this.transferManager = options.transferManager || null;
    this._status = {
      file_write: false,
      file_create: false,
      file_create_direct: false,
      file_rename: false,
      file_rename_direct: false,
      file_delete: false,
      file_mutation_chunked: false,
      file_mutation_status: 'unavailable',
      file_mutation_reason: 'not_initialized',
      file_create_status: 'unavailable',
      file_create_reason: 'not_initialized',
      file_rename_status: 'unavailable',
      file_rename_reason: 'not_initialized',
    };
  }

  static async create(options = {}) {
    const service = new FileMutationService(options);
    await service.initialize();
    return service;
  }

  async initialize() {
    try {
      if (!this.agentID || !this.stateDir || !this.bindingPath) {
        throw codedError('FILE_MUTATION_UNAVAILABLE', 'File mutation identity paths are missing');
      }
      await ensureFirstUpgradeBinding({
        io: this.io,
        bindingPath: this.bindingPath,
        agentID: this.agentID,
      });
      this.stateStore = this.stateStore || await FileMutationStateStore.provision({
        stateDir: this.stateDir,
        agentID: this.agentID,
        identityBindingPath: this.bindingPath,
        fsPromises: this.io,
      });
      this.platformAdapters = this.platformAdapters
        || await getFileMutationPlatformAdapters({
          fsPromises: this.io,
          probeDirectory: path.dirname(this.stateDir),
        });
      this.executor = this.executor || new FileMutationExecutor({
        stateStore: this.stateStore,
        fsPromises: this.io,
        renameAdapter: this.platformAdapters.renameAdapter,
        createFileAdapter: this.platformAdapters.createFileAdapter,
        isPairedClient: sender => this.pairedClientIDs.has(sender),
        getSession: async sessionID => this._session(sessionID),
        authorizeWorkspace: input => this._authorizeWorkspace(input),
        authorizeSensitive: input => this._authorizeSensitive(input),
        homeDir: this.homeDir,
      });
      this.transferManager = this.transferManager || new FileMutationTransferManager({
        executor: this.executor,
        stateStore: this.stateStore,
        sessions: this.sessions,
        pairedClientIDs: this.pairedClientIDs,
        agentID: this.agentID,
        stateDir: this.transferStateDir,
        fsPromises: this.io,
      });
      await this.transferManager.initialize();
      const createAvailable = this.platformAdapters.createFileAdapter?.available === true;
      const renameAvailable = this.platformAdapters.renameAdapter?.available === true;
      this._status = {
        file_write: true,
        file_create: createAvailable,
        file_create_direct: createAvailable,
        file_rename: renameAvailable,
        file_rename_direct: renameAvailable,
        file_delete: true,
        file_mutation_chunked: true,
        file_mutation_status: 'available',
        file_mutation_reason: '',
        file_create_status: createAvailable ? 'available' : 'unavailable',
        file_create_reason: createAvailable
          ? ''
          : String(this.platformAdapters.createFileAdapter?.reason || 'platform_unsupported'),
        file_rename_status: renameAvailable ? 'available' : 'unavailable',
        file_rename_reason: renameAvailable
          ? ''
          : String(this.platformAdapters.renameAdapter?.reason || 'platform_unsupported'),
      };
    } catch (error) {
      const unavailableReason = error.code === 'FILE_IDEMPOTENCY_STATE_CORRUPT'
        ? 'receipt_store_corrupt'
        : 'receipt_store_unavailable';
      this._status = {
        ...this._status,
        file_mutation_reason: unavailableReason,
        file_create_reason: unavailableReason,
        file_rename_reason: unavailableReason,
      };
      console.error(
        `[FileMutation] disabled code=${error.code || 'FILE_MUTATION_UNAVAILABLE'} `
        + `reason=${error.message}`
      );
    }
    return this.capability();
  }

  capability() {
    return {
      ...this._status,
      file_mutation_protocol_version: 2,
      file_mutation_fingerprint_version: 2,
      file_mutation_limits: {
        inline_decoded_bytes: INLINE_DECODED_BYTES,
        max_file_bytes: MAX_FILE_BYTES,
        chunk_decoded_bytes: 4096,
        max_chunks: 512,
        transfer_ttl_seconds: 600,
      },
    };
  }

  async handle(from, data) {
    if (!this.pairedClientIDs?.has(from)) return true;

    if (TRANSFER_REQUEST_SET.has(data?.cc_type)) {
      let response;
      if (!this.transferManager || this._status.file_mutation_status !== 'available') {
        try {
          validateTransferEnvelope(data);
          response = {
            cc_type: RESPONSE_BY_REQUEST[data.cc_type],
            v: 2,
            min_v: 2,
            mutation_v: data.mutation_v === 3 ? 3 : 1,
            request_id: data.request_id,
            trace_id: data.trace_id,
            operation_id: data.operation_id,
            operation_created_at: data.operation_created_at,
            operation_expires_at: data.operation_expires_at,
            transfer_id: data.transfer_id,
            agent_id: data.agent_id,
            ...(data.mutation_v === 3
              ? {
                authorization_scope: data.authorization_scope,
                workspace_path: data.workspace_path,
                path: data.path,
              }
              : { session_id: data.session_id }),
            workspace_id: data.workspace_id,
            status: 'error',
            state: 'unknown',
            code: 'FILE_MUTATION_UNAVAILABLE',
            message: 'File mutation transfer service is unavailable',
            retryable: false,
            replayed: false,
            disk_state: 'unchanged',
          };
        } catch (error) {
          response = {
            cc_type: RESPONSE_BY_REQUEST[data?.cc_type],
            v: 2,
            min_v: 2,
            mutation_v: data?.mutation_v === 3 ? 3 : 1,
            request_id: boundedOrEmpty(data?.request_id),
            trace_id: boundedOrEmpty(data?.trace_id),
            transfer_id: '',
            status: 'error',
            state: 'unknown',
            code: error.code || 'FILE_INVALID_REQUEST',
            message: error.message,
            retryable: false,
            replayed: false,
            disk_state: 'unchanged',
          };
        }
      } else {
        response = await this.transferManager.handle(from, data);
      }
      if (!responseWithinBudget(response)) {
        response = {
          cc_type: RESPONSE_BY_REQUEST[data.cc_type],
          v: 2,
          min_v: 2,
          mutation_v: data?.mutation_v === 3 ? 3 : 1,
          request_id: boundedOrEmpty(data?.request_id),
          trace_id: boundedOrEmpty(data?.trace_id),
          transfer_id: boundedOrEmpty(data?.transfer_id),
          status: 'error',
          state: 'unknown',
          code: 'FILE_MUTATION_FAILED',
          message: 'File mutation response exceeds the IM budget',
          retryable: false,
          replayed: false,
          disk_state: 'unchanged',
        };
      }
      await this._sendOnce(from, response);
      return true;
    }

    let request;
    try {
      request = executorRequest(data);
    } catch (error) {
      await this._sendOnce(from, minimalErrorResponse(data, error));
      return true;
    }

    if (!this.executor || this._status.file_mutation_status !== 'available') {
      const unavailable = normalErrorResponse(
        data,
        codedError('FILE_MUTATION_UNAVAILABLE', 'File mutation service is unavailable')
      );
      await this._sendOnce(from, unavailable);
      return true;
    }

    const capabilityName = {
      write: 'file_write',
      create_file: 'file_create',
      create_directory: 'file_create',
      rename: 'file_rename',
      delete: 'file_delete',
    }[request.operation];
    if (!this._status[capabilityName]) {
      await this._sendOnce(from, normalErrorResponse(
        data,
        codedError('FILE_MUTATION_UNAVAILABLE', `${capabilityName} is unavailable`)
      ));
      return true;
    }

    let response;
    try {
      const internal = await this.executor.execute(request, {
        actualSender: from,
        agentID: this.agentID,
      });
      response = sanitizeFileMutationResponse(internal);
      if (!responseWithinBudget(response)) {
        throw codedError('FILE_MUTATION_FAILED', 'File mutation response exceeds the IM budget');
      }
    } catch (error) {
      response = minimalErrorResponse(data, error);
    }
    await this._sendOnce(from, response);
    return true;
  }

  async shutdown() {
    await this.transferManager?.shutdown();
    await this.executor?.shutdown();
    await this.stateStore?.close();
  }

  _session(sessionID) {
    const session = this.sessions?.get(sessionID) || null;
    if (!session) return null;
    return {
      id: sessionID,
      ownerClientID: session.clientID,
      workspaceID: session.workspaceID,
      workspacePath: session.workspacePath,
      workspaceRestricted: session.workspaceRestricted === true,
      projectMode: session.projectMode,
    };
  }

  async _authorizeWorkspace({ sender, workspacePath: target, operation }) {
    if (!this.pairedClientIDs?.has(sender)) return false;
    return this.fileService?.checkPermission(
      sender,
      target,
      `file_${operation}_workspace`,
      null
    ) || false;
  }

  async _authorizeSensitive({ sender, path: target, operation, sessionID, workspacePath }) {
    if (!this.pairedClientIDs?.has(sender)) return false;
    const session = sessionID ? this._session(sessionID) : null;
    if (sessionID && (!session || session.ownerClientID !== sender)) return false;
    const authorizedWorkspace = session?.workspacePath || workspacePath;
    if (!authorizedWorkspace) return false;
    return Boolean(await this.fileService?.checkPermission(
      sender,
      target,
      `file_${operation}`,
      { workspacePath: authorizedWorkspace }
    ));
  }

  async _send(to, response) {
    const { cc_type: ccType, ...payload } = response;
    await this.imClient.sendCustomMessage(to, ccType, payload);
  }

  async _sendOnce(to, response) {
    if (!response) return;
    try {
      await this._send(to, response);
    } catch (error) {
      console.error(
        `[FileMutation] response failed code=${response.code || 'OK'} `
        + `request=${response.request_id || ''} trace=${response.trace_id || ''} `
        + `reason=${error?.message || error}`
      );
    }
  }
}

module.exports = {
  DIRECT_REQUEST_TYPES,
  TRANSFER_REQUEST_TYPES,
  FileMutationService,
  RESPONSE_BY_REQUEST,
  ensureFirstUpgradeBinding,
  executorRequest,
  isFileMutationRequestType,
  minimalErrorResponse,
  normalErrorResponse,
  validateDirectRequest,
};
