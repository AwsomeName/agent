const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { canonicalizeJCS } = require('./file-mutation-fingerprint');
const {
  resolveMarkdownTarget,
  resolveMarkdownWorkspace,
} = require('./markdown-path-policy');

const MAX_MARKDOWN_BYTES = 4096;
const MAX_CHUNKED_MARKDOWN_BYTES = 256 * 1024;
const DOWNLOAD_CHUNK_BYTES = 6 * 1024;
const MAX_PATH_BYTES = 1024;
const MAX_ID_BYTES = 128;
const SAFE_RESPONSE_BYTES = 11_264;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function validUTF8(bytes) {
  return Buffer.from(bytes.toString('utf8'), 'utf8').compare(bytes) === 0;
}

function strictBase64(value) {
  if (typeof value !== 'string'
    || value.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw codedError('FILE_ENCODING_INVALID', 'content_base64 is invalid');
  }
  return Buffer.from(value, 'base64');
}

function sameStat(left, right) {
  return left && right
    && String(left.dev) === String(right.dev)
    && String(left.ino) === String(right.ino)
    && Number(left.mode) === Number(right.mode)
    && Number(left.size) === Number(right.size)
    && Number(left.nlink) === Number(right.nlink)
    && Number(left.mtimeMs) === Number(right.mtimeMs)
    && Number(left.ctimeMs) === Number(right.ctimeMs);
}

function identityToken(workspaceIDValue, relativePath, stat, contentSha256) {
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

function readFingerprint(from, agentID, data) {
  const object = {
    actual_sender: from,
    agent_id: agentID,
    authorization_scope: 'paired_workspace_markdown',
    workspace_id: data.workspace_id,
    workspace_path: data.workspace_path,
    path: data.path,
    file_identity: data.file_identity,
    content_sha256: data.content_sha256,
    total_bytes: data.total_bytes,
    chunk_size: data.chunk_size,
    chunk_count: data.chunk_count,
    read_operation_id: data.read_operation_id,
  };
  return sha256(Buffer.from(canonicalizeJCS(object), 'utf8'));
}

class MarkdownFileService {
  constructor(options = {}) {
    this.imClient = options.imClient;
    this.agentID = String(options.agentID || '');
    this.pairedClientIDs = options.pairedClientIDs || new Set();
    this.executor = options.executor;
    this.chunkedSaveAvailable = options.chunkedSaveAvailable === true;
    this.io = options.fsPromises || fs.promises;
    this.homeDir = options.homeDir || os.homedir();
  }

  capability() {
    const available = Boolean(this.executor && this.agentID);
    return {
      file_markdown_open_v3: available,
      file_markdown_save_v3: available,
      file_markdown_open_v4: available,
      file_markdown_download_v2: available,
      file_markdown_save_chunked_v1: available && this.chunkedSaveAvailable,
      file_markdown_inline_max_bytes: MAX_MARKDOWN_BYTES,
      file_markdown_chunked_max_bytes: MAX_CHUNKED_MARKDOWN_BYTES,
    };
  }

  async handle(from, data = {}) {
    if (!this.pairedClientIDs.has(from)) return true;
    const responseType = data.cc_type === 'file_markdown_save_v3_request'
      ? 'file_markdown_save_v3_response'
      : data.cc_type === 'file_markdown_open_v4_request'
        ? 'file_markdown_open_v4_response'
        : 'file_markdown_open_v3_response';
    try {
      this._validateCommon(data);
      const response = data.cc_type === 'file_markdown_save_v3_request'
        ? await this._save(data)
        : await this._open(data, from);
      await this._reply(from, responseType, response, data);
    } catch (error) {
      await this._reply(from, responseType, {
        status: 'error',
        code: error.code || 'FILE_MARKDOWN_FAILED',
        message: String(error.message || 'Markdown request failed').slice(0, 512),
        ...(data.cc_type === 'file_markdown_save_v3_request'
          ? { disk_state: 'unchanged' }
          : {}),
      }, data);
    }
    return true;
  }

  async handleBoundDownload(from, data = {}) {
    if (!this.pairedClientIDs.has(from)) return true;
    try {
      this._validateBoundDownload(data);
      const snapshot = await this._stableSnapshot(data, MAX_CHUNKED_MARKDOWN_BYTES);
      if (snapshot.sha256 !== data.content_sha256
        || snapshot.fileIdentity !== data.file_identity
        || snapshot.bytes.length !== data.total_bytes
        || readFingerprint(from, this.agentID, data) !== data.read_fingerprint) {
        throw codedError('FILE_CONTENT_UNSTABLE', 'Markdown download baseline changed');
      }
      const offset = data.chunk_index * DOWNLOAD_CHUNK_BYTES;
      const bytes = snapshot.bytes.subarray(
        offset,
        Math.min(offset + DOWNLOAD_CHUNK_BYTES, snapshot.bytes.length)
      );
      await this._reply(from, 'file_download_response', {
        status: 'ok',
        download_v: 2,
        authorization_scope: 'paired_workspace_markdown',
        workspace_path: data.workspace_path,
        read_operation_id: data.read_operation_id,
        read_fingerprint: data.read_fingerprint,
        file_identity: data.file_identity,
        content_sha256: data.content_sha256,
        total_bytes: data.total_bytes,
        chunk_size: DOWNLOAD_CHUNK_BYTES,
        chunk_count: data.chunk_count,
        chunk_index: data.chunk_index,
        offset,
        next_offset: offset + bytes.length,
        done: data.chunk_index === data.chunk_count - 1,
        decoded_bytes: bytes.length,
        chunk_sha256: sha256(bytes),
        content_base64: bytes.toString('base64'),
      }, data);
    } catch (error) {
      await this._reply(from, 'file_download_response', {
        status: 'error',
        download_v: 2,
        code: error.code || 'FILE_MARKDOWN_FAILED',
        message: String(error.message || 'Markdown download failed').slice(0, 512),
        workspace_path: typeof data.workspace_path === 'string' ? data.workspace_path : '',
        read_operation_id: typeof data.read_operation_id === 'string' ? data.read_operation_id : '',
        read_fingerprint: typeof data.read_fingerprint === 'string' ? data.read_fingerprint : '',
      }, data);
    }
    return true;
  }

  _validateCommon(data) {
    if (![
      'file_markdown_open_v3_request',
      'file_markdown_save_v3_request',
      'file_markdown_open_v4_request',
    ].includes(data.cc_type)
      || data.v !== 2 || data.min_v !== 2
      || data.session_id !== undefined
      || data.agent_id !== this.agentID) {
      throw codedError('FILE_INVALID_REQUEST', 'Markdown request identity is invalid');
    }
    for (const field of ['request_id', 'trace_id', 'workspace_id', 'workspace_path', 'path']) {
      const value = data[field];
      const limit = ['workspace_path', 'path'].includes(field) ? MAX_PATH_BYTES : MAX_ID_BYTES;
      if (typeof value !== 'string' || !value
        || Buffer.byteLength(value, 'utf8') > limit
        || /[\u0000-\u001f\u007f]/.test(value)) {
        throw codedError('FILE_INVALID_REQUEST', `${field} is invalid`);
      }
    }
    if (data.cc_type === 'file_markdown_save_v3_request') {
      if (data.mutation_v !== 3 || data.encoding !== 'utf8'
        || typeof data.operation_id !== 'string' || !data.operation_id
        || Buffer.byteLength(data.operation_id, 'utf8') > MAX_ID_BYTES
        || !/^[0-9a-f]{64}$/.test(data.expected_sha256 || '')
        || !/^[0-9a-f]{64}$/.test(data.expected_file_identity || '')
        || !/^[0-9a-f]{64}$/.test(data.content_sha256 || '')
        || !Number.isSafeInteger(data.total_bytes)) {
        throw codedError('FILE_INVALID_REQUEST', 'Markdown save request is invalid');
      }
    }
  }

  _validateBoundDownload(data) {
    if (data.cc_type !== 'file_download_request'
      || data.v !== 2 || data.min_v !== 2
      || data.download_v !== 2
      || data.authorization_scope !== 'paired_workspace_markdown'
      || data.session_id !== undefined
      || data.file_scope !== undefined
      || data.agent_id !== this.agentID) {
      throw codedError('FILE_INVALID_REQUEST', 'Bound Markdown download identity is invalid');
    }
    for (const field of [
      'request_id', 'trace_id', 'workspace_id', 'workspace_path', 'path',
      'read_operation_id', 'read_fingerprint', 'file_identity', 'content_sha256',
    ]) {
      const value = data[field];
      const limit = ['workspace_path', 'path'].includes(field) ? MAX_PATH_BYTES : MAX_ID_BYTES;
      if (typeof value !== 'string' || !value
        || Buffer.byteLength(value, 'utf8') > limit
        || /[\u0000-\u001f\u007f]/.test(value)) {
        throw codedError('FILE_INVALID_REQUEST', `${field} is invalid`);
      }
    }
    const expectedCount = data.total_bytes === 0
      ? 0
      : Math.ceil(data.total_bytes / DOWNLOAD_CHUNK_BYTES);
    if (!/^[0-9a-f]{64}$/.test(data.read_fingerprint)
      || !/^[0-9a-f]{64}$/.test(data.file_identity)
      || !/^[0-9a-f]{64}$/.test(data.content_sha256)
      || !Number.isSafeInteger(data.total_bytes)
      || data.total_bytes < 1
      || data.total_bytes > MAX_CHUNKED_MARKDOWN_BYTES
      || data.chunk_size !== DOWNLOAD_CHUNK_BYTES
      || data.chunk_count !== expectedCount
      || !Number.isSafeInteger(data.chunk_index)
      || data.chunk_index < 0
      || data.chunk_index >= data.chunk_count
      || data.offset !== data.chunk_index * DOWNLOAD_CHUNK_BYTES) {
      throw codedError('FILE_INVALID_REQUEST', 'Bound Markdown download metadata is invalid');
    }
  }

  async _workspace(data) {
    return resolveMarkdownWorkspace({
      workspacePath: data.workspace_path,
      workspaceID: data.workspace_id,
      homeDir: this.homeDir,
      fsPromises: this.io,
    });
  }

  async _target(data) {
    const workspace = await this._workspace(data);
    return resolveMarkdownTarget({
      workspace,
      relativePath: data.path,
      fsPromises: this.io,
    });
  }

  async _snapshot(data, maxBytes = MAX_MARKDOWN_BYTES) {
    const target = await this._target(data);
    if (target.stat.size > maxBytes) {
      throw codedError('FILE_SIZE_LIMIT', `Markdown file exceeds ${maxBytes} bytes`);
    }
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    let handle = null;
    try {
      handle = await this.io.open(target.lexical, fs.constants.O_RDONLY | noFollow);
      const before = await handle.stat();
      if (!before.isFile() || Number(before.nlink) !== 1 || before.size > maxBytes) {
        throw codedError('FILE_NOT_REGULAR', 'Markdown target changed');
      }
      const bytes = await handle.readFile();
      const after = await handle.stat();
      if (!sameStat(before, after) || bytes.length !== after.size) {
        throw codedError('FILE_CONTENT_UNSTABLE', 'Markdown content changed while reading');
      }
      if (!validUTF8(bytes)) throw codedError('FILE_ENCODING_INVALID', 'Markdown is not valid UTF-8');
      const rechecked = await this._target(data);
      if (!sameStat(after, rechecked.stat)) {
        throw codedError('FILE_CONTENT_UNSTABLE', 'Markdown path changed while reading');
      }
      const contentSha256 = sha256(bytes);
      return {
        ...rechecked,
        bytes,
        sha256: contentSha256,
        fileIdentity: identityToken(
          data.workspace_id,
          data.path,
          after,
          contentSha256
        ),
      };
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  async _stableSnapshot(data, maxBytes = MAX_MARKDOWN_BYTES) {
    try {
      return await this._snapshot(data, maxBytes);
    } catch (error) {
      if (error.code !== 'FILE_CONTENT_UNSTABLE') throw error;
      return this._snapshot(data, maxBytes);
    }
  }

  async _open(data, from) {
    const chunked = data.cc_type === 'file_markdown_open_v4_request';
    const snapshot = await this._stableSnapshot(
      data,
      chunked ? MAX_CHUNKED_MARKDOWN_BYTES : MAX_MARKDOWN_BYTES
    );
    if (chunked) {
      const readOperationID = crypto.randomUUID();
      const chunkCount = snapshot.bytes.length === 0
        ? 0
        : Math.ceil(snapshot.bytes.length / DOWNLOAD_CHUNK_BYTES);
      const fingerprintData = {
        ...data,
        read_operation_id: readOperationID,
        file_identity: snapshot.fileIdentity,
        content_sha256: snapshot.sha256,
        total_bytes: snapshot.bytes.length,
        chunk_size: DOWNLOAD_CHUNK_BYTES,
        chunk_count: chunkCount,
      };
      return {
        status: 'opened',
        agent_id: this.agentID,
        workspace_id: data.workspace_id,
        workspace_path: data.workspace_path,
        path: data.path,
        read_operation_id: readOperationID,
        read_fingerprint: readFingerprint(from, this.agentID, fingerprintData),
        content_sha256: snapshot.sha256,
        total_bytes: snapshot.bytes.length,
        file_identity: snapshot.fileIdentity,
        chunk_size: DOWNLOAD_CHUNK_BYTES,
        chunk_count: chunkCount,
      };
    }
    return {
      status: 'opened',
      agent_id: this.agentID,
      workspace_id: data.workspace_id,
      path: data.path,
      content_base64: snapshot.bytes.toString('base64'),
      content_sha256: snapshot.sha256,
      total_bytes: snapshot.bytes.length,
      file_identity: snapshot.fileIdentity,
    };
  }

  async _save(data) {
    const content = strictBase64(data.content_base64);
    if (content.length !== data.total_bytes || content.length > MAX_MARKDOWN_BYTES) {
      throw codedError('FILE_SIZE_LIMIT', 'Markdown save content size is invalid');
    }
    if (!validUTF8(content)) throw codedError('FILE_ENCODING_INVALID', 'Markdown save content is not valid UTF-8');
    if (sha256(content) !== data.content_sha256) {
      throw codedError('FILE_HASH_INVALID', 'Markdown save content hash is invalid');
    }
    const binding = await this._workspace(data);
    const result = await this.executor.executeMarkdownSave({
      workspace: binding.canonical,
      content,
      contentSha256: data.content_sha256,
      expectedSha256: data.expected_sha256,
      expectedFileIdentity: data.expected_file_identity,
      revalidate: async () => {
        try {
          return await this._stableSnapshot(data);
        } catch (error) {
          if (error.code === 'FILE_CONTENT_UNSTABLE') {
            throw codedError('FILE_CONTENT_CONFLICT', 'Markdown content is unstable');
          }
          throw error;
        }
      },
    });
    return {
      ...result,
      agent_id: this.agentID,
      workspace_id: data.workspace_id,
      path: data.path,
      operation_id: data.operation_id,
    };
  }

  async _reply(to, ccType, response, request) {
    const payload = {
      request_id: typeof request.request_id === 'string' ? request.request_id : '',
      trace_id: typeof request.trace_id === 'string' ? request.trace_id : '',
      agent_id: this.agentID,
      workspace_id: typeof request.workspace_id === 'string' ? request.workspace_id : '',
      path: typeof request.path === 'string' ? request.path : '',
      ...(request.operation_id ? { operation_id: request.operation_id } : {}),
      ...response,
    };
    if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > SAFE_RESPONSE_BYTES) {
      await this.imClient.sendCustomMessage(to, ccType, {
        request_id: payload.request_id,
        trace_id: payload.trace_id,
        agent_id: this.agentID,
        workspace_id: payload.workspace_id,
        path: payload.path,
        ...(payload.operation_id ? { operation_id: payload.operation_id } : {}),
        status: 'error',
        code: 'FILE_MESSAGE_TOO_LARGE',
        message: 'Markdown response exceeds the IM message budget',
        ...(ccType === 'file_markdown_save_v3_response' ? { disk_state: 'unchanged' } : {}),
      });
      return;
    }
    await this.imClient.sendCustomMessage(to, ccType, payload);
  }
}

module.exports = {
  DOWNLOAD_CHUNK_BYTES,
  MAX_CHUNKED_MARKDOWN_BYTES,
  MarkdownFileService,
  MAX_MARKDOWN_BYTES,
  identityToken,
  readFingerprint,
};
