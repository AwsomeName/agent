const RESPONSE_TYPE = Object.freeze({
  write: 'file_write_response',
  create_file: 'file_create_response',
  create_directory: 'file_create_response',
  rename: 'file_rename_response',
  delete: 'file_delete_response',
});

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

function safeErrorCode(error, fallback = 'FILE_MUTATION_FAILED') {
  return typeof error?.code === 'string' && /^FILE_[A-Z0-9_]+$/.test(error.code)
    ? error.code
    : fallback;
}

function safeMessage(error, fallback) {
  const value = String(error?.message || fallback || 'File mutation failed');
  return value.slice(0, 1024);
}

function terminalFromOperation(operation, replayed) {
  if (!operation || operation.state !== 'receipt') {
    return errorTerminal(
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

function terminalFromUnexpected(error) {
  return errorTerminal(
    safeErrorCode(error),
    safeMessage(error, 'File mutation failed'),
    error?.retryable === true,
    error?.diskState || 'unchanged'
  );
}

function errorTerminal(code, message, retryable = false, diskState = 'unchanged') {
  return {
    status: 'error',
    code,
    message,
    retryable,
    disk_state: diskState,
    replayed: false,
  };
}

function renderTerminal(request, prepared, terminal, replayed) {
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

function renderError(request, error) {
  return renderTerminal(request, null, terminalFromUnexpected(error), false);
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
  RESPONSE_TYPE,
  codedError,
  clone,
  safeErrorCode,
  safeMessage,
  terminalFromOperation,
  terminalFromUnexpected,
  errorTerminal,
  renderTerminal,
  renderError,
  sanitizeFileMutationResponse,
};
