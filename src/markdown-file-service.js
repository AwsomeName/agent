const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { isSensitivePath } = require('./file-service');
const { workspaceID } = require('./workspace-discovery');
const { BLOCKED_ROOTS } = require('./security');

const MAX_MARKDOWN_BYTES = 4096;
const MAX_PATH_BYTES = 1024;
const MAX_ID_BYTES = 128;
const SAFE_RESPONSE_BYTES = 9000;

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function within(candidate, root, allowRoot = true) {
  return (allowRoot && candidate === root) || candidate.startsWith(`${root}${path.sep}`);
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

class MarkdownFileService {
  constructor(options = {}) {
    this.imClient = options.imClient;
    this.agentID = String(options.agentID || '');
    this.pairedClientIDs = options.pairedClientIDs || new Set();
    this.executor = options.executor;
    this.io = options.fsPromises || fs.promises;
    this.homeDir = options.homeDir || os.homedir();
  }

  capability() {
    const available = Boolean(this.executor && this.agentID);
    return {
      file_markdown_open_v3: available,
      file_markdown_save_v3: available,
      file_markdown_inline_max_bytes: MAX_MARKDOWN_BYTES,
    };
  }

  async handle(from, data = {}) {
    if (!this.pairedClientIDs.has(from)) return true;
    const responseType = data.cc_type === 'file_markdown_save_v3_request'
      ? 'file_markdown_save_v3_response'
      : 'file_markdown_open_v3_response';
    try {
      this._validateCommon(data);
      const response = data.cc_type === 'file_markdown_save_v3_request'
        ? await this._save(data)
        : await this._open(data);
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

  _validateCommon(data) {
    if (!['file_markdown_open_v3_request', 'file_markdown_save_v3_request'].includes(data.cc_type)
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

  async _workspace(data) {
    if (!path.isAbsolute(data.workspace_path)) {
      throw codedError('FILE_WORKSPACE_DENIED', 'workspace_path must be absolute');
    }
    const home = await this.io.realpath(this.homeDir);
    const lexical = path.resolve(data.workspace_path);
    const canonical = await this.io.realpath(lexical);
    if (canonical !== lexical || canonical === home || !within(canonical, home, false)
      || workspaceID(canonical) !== data.workspace_id
      || BLOCKED_ROOTS.some(blocked => within(canonical, blocked))) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Markdown workspace is not authorized');
    }
    const stat = await this.io.lstat(canonical);
    if (!stat.isDirectory()) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Markdown workspace is not a directory');
    }
    await this._assertNoSymlinks(home, canonical);
    return { canonical, workspaceID: data.workspace_id };
  }

  async _target(data) {
    const workspace = await this._workspace(data);
    const requested = data.path;
    if (path.isAbsolute(requested) || path.extname(requested).toLowerCase() !== '.md'
      || path.normalize(requested) !== requested || requested === '.' || requested === '..') {
      throw codedError('FILE_WORKSPACE_DENIED', 'Markdown path is invalid');
    }
    const lexical = path.resolve(workspace.canonical, requested);
    if (!within(lexical, workspace.canonical, false) || isSensitivePath(lexical)) {
      throw codedError('FILE_WORKSPACE_DENIED', 'Markdown path is not authorized');
    }
    await this._assertNoSymlinks(workspace.canonical, lexical);
    const canonical = await this.io.realpath(lexical);
    if (canonical !== lexical || !within(canonical, workspace.canonical, false)) {
      throw codedError('FILE_SYMLINK_DENIED', 'Markdown target is a symbolic link');
    }
    const stat = await this.io.lstat(lexical);
    if (stat.isSymbolicLink()) throw codedError('FILE_SYMLINK_DENIED', 'Markdown target is a symbolic link');
    if (!stat.isFile()) throw codedError('FILE_NOT_REGULAR', 'Markdown target is not a regular file');
    if (Number(stat.nlink) !== 1) throw codedError('FILE_HARDLINK_DENIED', 'Markdown hard links are not supported');
    return { workspace, lexical, stat, relativePath: requested };
  }

  async _assertNoSymlinks(root, target) {
    const relative = path.relative(root, target);
    if (!relative || relative === '.') return;
    let current = root;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      const stat = await this.io.lstat(current);
      if (stat.isSymbolicLink()) {
        throw codedError('FILE_SYMLINK_DENIED', 'Markdown path contains a symbolic link');
      }
    }
  }

  async _snapshot(data) {
    const target = await this._target(data);
    if (target.stat.size > MAX_MARKDOWN_BYTES) {
      throw codedError('FILE_SIZE_LIMIT', 'Markdown file exceeds 4096 bytes');
    }
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    let handle = null;
    try {
      handle = await this.io.open(target.lexical, fs.constants.O_RDONLY | noFollow);
      const before = await handle.stat();
      if (!before.isFile() || Number(before.nlink) !== 1 || before.size > MAX_MARKDOWN_BYTES) {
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

  async _stableSnapshot(data) {
    try {
      return await this._snapshot(data);
    } catch (error) {
      if (error.code !== 'FILE_CONTENT_UNSTABLE') throw error;
      return this._snapshot(data);
    }
  }

  async _open(data) {
    const snapshot = await this._stableSnapshot(data);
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
  MarkdownFileService,
  MAX_MARKDOWN_BYTES,
};
