const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { BLOCKED_ROOTS } = require('./security');
const { workspaceID } = require('./workspace-discovery');
const logUploader = require('./log-uploader');

const FILE_TREE_MAX_DEPTH = 3;
const FILE_TREE_DEFAULT_LIMIT = 80;
const FILE_TREE_MAX_LIMIT = 100;
const FILE_TREE_TARGET_BYTES = 8 * 1024;
const FILE_TREE_SORT_CHUNK = 2048;
const FILE_READ_MAX_LINES = 100;
const FILE_READ_MAX_SIZE = 2 * 1024 * 1024; // 2MB
const FILE_DOWNLOAD_CHUNK_SIZE = 6 * 1024; // keep base64 response under IM custom-message limits
const FILE_DOWNLOAD_MAX_SIZE = 5 * 1024 * 1024; // 5MB
const FILE_SKIP_DIRS = ['node_modules', '.git', '__pycache__', '.DS_Store', 'dist', 'build', '.next'];

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.svg',
  '.mp3', '.mp4', '.avi', '.mov', '.wav', '.flac', '.ogg',
  '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.dat',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.sqlite', '.db', '.lock', '.wasm',
]);

// Path security constants
const SENSITIVE_DIR_NAMES = new Set([
  '.ssh', '.aws', '.azure', '.gnupg', '.kube', '.config', '.docker', '.oci',
  '.cloudbase', '.tcb', '.credential', '.credentials', '.npmrc', '.pypirc',
  '.pip', '.pki', '.git',
  '.cache', '.local', '.gradle', '.m2', '.postgresql', '.mysql', '.mongodb',
  '.openvpn', '.wireguard', '.terraform.d', '.vault', '.password-store',
  'keychains', 'keyrings',
]);
const SENSITIVE_FILE_NAMES = new Set([
  '.env', '.env.local', '.env.production', '.bash_history', '.zsh_history',
  '.fish_history', '.python_history', '.node_repl_history', '.psql_history',
  '.mysql_history', '.sqlite_history', '.rediscli_history', '.lesshst',
  '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.zshrc',
  '.zprofile', '.zlogin', '.zlogout', '.zshenv', '.profile', '.config.fish',
  '.netrc', '.gitconfig', '.git-credentials', '.gitcookies', '.npmrc',
  '.pypirc', '.curlrc', '.wgetrc', '.pgpass', '.my.cnf', '.ldaprc',
  '.vault-token', '.kubeconfig', '.dockerconfigjson', '.mongorc.js',
  '.odbc.ini', '.odbcinst.ini', '.pg_service.conf', 'pip.conf',
]);
const HOME_DIR = os.homedir();

function normalizePolicyPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isSensitivePath(realPath) {
  const normalizedPath = normalizePolicyPath(realPath);
  if (!normalizedPath) return false;
  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments.some(segment => SENSITIVE_DIR_NAMES.has(segment))) return true;

  const fileName = segments[segments.length - 1] || '';
  if (SENSITIVE_FILE_NAMES.has(fileName)) return true;
  if (/^\.env(?:rc|\..+)?$/.test(fileName)) return true;
  if (/^\.(?:bash|zsh|fish|sh|ksh)[^/]*(?:history|rc|profile|env|login|logout)$/.test(fileName)) return true;
  if (/^(?:credentials?|service[-_.]?account)(?:\.[a-z0-9_-]+)?$/.test(fileName)) return true;
  if (/\.(?:pem|key|p12|pfx|ovpn|mobileconfig|keychain|keychain-db)$/.test(fileName)) return true;
  return false;
}

function isSensitiveHomePath(realPath, homeDir = HOME_DIR) {
  const normalizedPath = normalizePolicyPath(realPath);
  const normalizedHome = normalizePolicyPath(homeDir);
  if (!normalizedPath || !normalizedHome) return false;
  if (normalizedPath !== normalizedHome && !normalizedPath.startsWith(normalizedHome + '/')) return false;
  return isSensitivePath(realPath);
}

function fileLog(level, msg, extra) {
  logUploader.collect(level, msg, { tag: 'FileService', module: 'file-service', ...(extra || {}) });
}

async function isBinary(filePath, fsPromises = fs.promises) {
  if (hasBinaryExtension(filePath)) return true;

  // Check first 8KB for null bytes
  let handle;
  try {
    handle = await fsPromises.open(filePath, 'r');
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buf, 0, 8192, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
  } catch (_) {
    return false;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  return false;
}

function hasBinaryExtension(filePath) {
  return BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function mimeTypeForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf',
    '.zip': 'application/zip',
    '.tar': 'application/x-tar',
    '.gz': 'application/gzip',
    '.7z': 'application/x-7z-compressed',
    '.rar': 'application/vnd.rar',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
  };
  return mimeMap[ext] || 'application/octet-stream';
}

function toLightTree(node) {
  const light = {
    name: node.name,
    type: node.type,
    path: node.path,
  };
  if (node.has_children !== undefined) light.has_children = node.has_children;
  if (node.truncated !== undefined) light.truncated = node.truncated;
  if (node.total_count !== undefined) light.total_count = node.total_count;
  if (Array.isArray(node.children)) {
    light.children = node.children.map(toLightTree);
  }
  return light;
}

async function cooperativeSort(items, compare, chunkSize = FILE_TREE_SORT_CHUNK) {
  if (items.length <= chunkSize) return items.sort(compare);
  let runs = [];
  for (let start = 0; start < items.length; start += chunkSize) {
    runs.push(items.slice(start, start + chunkSize).sort(compare));
    await new Promise(resolve => setImmediate(resolve));
  }

  while (runs.length > 1) {
    const mergedRuns = [];
    for (let runIndex = 0; runIndex < runs.length; runIndex += 2) {
      const left = runs[runIndex];
      const right = runs[runIndex + 1];
      if (!right) {
        mergedRuns.push(left);
        continue;
      }
      const merged = new Array(left.length + right.length);
      let leftIndex = 0;
      let rightIndex = 0;
      let outputIndex = 0;
      while (leftIndex < left.length || rightIndex < right.length) {
        if (rightIndex >= right.length ||
            (leftIndex < left.length && compare(left[leftIndex], right[rightIndex]) <= 0)) {
          merged[outputIndex++] = left[leftIndex++];
        } else {
          merged[outputIndex++] = right[rightIndex++];
        }
        if (outputIndex % chunkSize === 0) {
          await new Promise(resolve => setImmediate(resolve));
        }
      }
      mergedRuns.push(merged);
    }
    runs = mergedRuns;
  }
  return runs[0] || [];
}

function resolvePath(p) {
  let resolved;
  if (p === '~' || p === '~/') {
    return HOME_DIR;
  }
  if (p.startsWith('~/')) {
    resolved = path.normalize(path.join(HOME_DIR, p.slice(2)));
    if (resolved !== HOME_DIR && !resolved.startsWith(HOME_DIR + path.sep)) {
      return null;
    }
  } else {
    resolved = path.resolve(p);
  }
  return resolved;
}

// Returns { status: 'allow'|'confirm'|'deny', realPath }
// sessionConstraint: { workspacePath } or null — when set, restrict to workspace only
async function checkPathPermission(resolvedPath, allowedRoots, sessionConstraint, fsPromises = fs.promises) {
  // Resolve symlinks to prevent escape
  let realPath;
  try {
    realPath = await fsPromises.realpath(resolvedPath);
  } catch (error) {
    return {
      status: 'deny',
      realPath: null,
      reason: 'realpath_failed',
      fsErrorCode: error?.code || 'UNKNOWN',
    };
  }

  // Block system directories
  for (const blocked of BLOCKED_ROOTS) {
    if (realPath === blocked || realPath.startsWith(blocked + path.sep)) {
      return { status: 'deny', realPath, reason: 'blocked_root', blockedRoot: blocked };
    }
  }

  // Session workspace constraint always denies paths outside the workspace.
  // Paths inside the workspace still pass through sensitive-path checks below.
  if (sessionConstraint) {
    let wp;
    try {
      wp = await fsPromises.realpath(sessionConstraint.workspacePath);
    } catch (error) {
      return {
        status: 'deny',
        realPath,
        reason: 'session_workspace_realpath_failed',
        fsErrorCode: error?.code || 'UNKNOWN',
      };
    }
    if (realPath !== wp && !realPath.startsWith(wp + path.sep)) {
      return { status: 'deny', realPath, reason: 'outside_session_workspace' };
    }
  }

  // Sensitive paths always require confirmation, even when HOME or another
  // parent directory is configured as a workspace/allowed root.
  if (isSensitivePath(realPath)) {
    return { status: 'confirm', realPath, reason: 'sensitive_path_confirmation_required' };
  }

  if (sessionConstraint) return { status: 'allow', realPath, reason: 'session_workspace' };

  // Check if inside an allowed root (session workspace)
  for (const root of allowedRoots) {
    let realRoot;
    try {
      realRoot = await fsPromises.realpath(path.resolve(root));
    } catch {
      continue;
    }
    if (realPath === realRoot || realPath.startsWith(realRoot + path.sep)) {
      return { status: 'allow', realPath, reason: 'allowed_root' };
    }
  }

  // Regular home directory access
  if (realPath === HOME_DIR || realPath.startsWith(HOME_DIR + path.sep)) {
    return { status: 'allow', realPath, reason: 'home_directory' };
  }

  // Outside home and outside allowed roots
  return { status: 'deny', realPath, reason: 'outside_allowed_roots' };
}

class FileService {
  constructor(imClient, options = {}) {
    this.imClient = imClient;
    this._getAllowedRoots = options.getAllowedRoots || (() => []);
    this._requestPermission = options.requestPermission || null;
    this._fs = options.fsPromises || fs.promises;
    this._approvedPaths = new Map(); // client_id -> Set<realPath>
    this._pendingPermissions = new Map(); // request_id -> { resolve, timer, from, path }
  }

  _approvedPathSet(from) {
    const key = String(from || '');
    if (!key) return null;
    if (!this._approvedPaths.has(key)) this._approvedPaths.set(key, new Set());
    return this._approvedPaths.get(key);
  }

  _rememberApprovedPath(from, realPath) {
    const set = this._approvedPathSet(from);
    if (!set || !realPath) return false;
    set.add(realPath);
    return true;
  }

  _isApprovedPath(from, realPath) {
    const set = this._approvedPaths.get(String(from || ''));
    if (!set || !realPath) return false;
    if (set.has(realPath)) return true;
    for (const approved of set) {
      if (realPath.startsWith(approved + path.sep)) return true;
    }
    return false;
  }

  async checkPermissionDetailed(from, resolvedPath, operation, sessionConstraint) {
    const allowedRoots = this._getAllowedRoots();
    const perm = await checkPathPermission(resolvedPath, allowedRoots, sessionConstraint, this._fs);
    const decision = {
      allowed: false,
      realPath: perm.realPath,
      reason: perm.reason || 'unknown',
      fsErrorCode: perm.fsErrorCode || null,
      blockedRoot: perm.blockedRoot || null,
      allowedRootCount: allowedRoots.length,
      sessionConstrained: Boolean(sessionConstraint),
    };

    if (perm.status === 'allow') return { ...decision, allowed: true };
    if (perm.status === 'deny') return decision;

    // status === 'confirm' — send permission request to app
    if (this._isApprovedPath(from, perm.realPath)) {
      return { ...decision, allowed: true, reason: 'sensitive_path_previously_approved' };
    }
    if (!this._requestPermission) {
      return { ...decision, reason: 'sensitive_path_confirmation_unavailable' };
    }
    const approved = await this._requestPermission(from, perm.realPath, operation);
    return approved
      ? { ...decision, allowed: true, reason: 'sensitive_path_confirmation_approved' }
      : { ...decision, reason: 'sensitive_path_confirmation_rejected_or_timed_out' };
  }

  async checkPermission(from, resolvedPath, operation, sessionConstraint) {
    const decision = await this.checkPermissionDetailed(from, resolvedPath, operation, sessionConstraint);
    return decision.allowed ? decision.realPath : false;
  }

  _permissionDenialLogFields(decision) {
    return {
      denial_reason: decision?.reason || 'unknown',
      canonical_path: decision?.realPath || '',
      fs_error_code: decision?.fsErrorCode || '',
      blocked_root: decision?.blockedRoot || '',
      agent_home: HOME_DIR,
      effective_uid: typeof process.getuid === 'function' ? process.getuid() : '',
      effective_gid: typeof process.getgid === 'function' ? process.getgid() : '',
      allowed_root_count: decision?.allowedRootCount ?? 0,
      session_constrained: decision?.sessionConstrained === true,
    };
  }

  async grantPath(from, filePath) {
    const resolved = resolvePath(filePath);
    if (!resolved || !from) return false;
    const perm = await checkPathPermission(resolved, [], null, this._fs);
    if (perm.status !== 'confirm') return false;
    return this._rememberApprovedPath(from, perm.realPath);
  }

  handlePermissionResponse(data, from = '') {
    const { request_id, approved, remember } = data;
    const pending = this._pendingPermissions.get(request_id);
    if (!pending) {
      fileLog('WARN', 'permission response without pending request', { request_id });
      return false;
    }
    if (pending.from && pending.from !== from) {
      fileLog('WARN', 'permission response from wrong client', { request_id, from, owner: pending.from });
      return false;
    }

    clearTimeout(pending.timer);
    this._pendingPermissions.delete(request_id);

    if (approved && remember) {
      this._rememberApprovedPath(pending.from || from, pending.path);
    }
    pending.resolve(approved);
    return true;
  }

  async handleTreeRequest(from, data, sessionConstraint) {
    const { request_id, path: dirPath } = data;
    const cursor = Math.max(0, Number(data.cursor || 0));
    const requestedLimit = Number(data.limit || FILE_TREE_DEFAULT_LIMIT);
    const limit = Math.min(Math.max(1, requestedLimit), FILE_TREE_MAX_LIMIT);
    const resolved = resolvePath(dirPath);
    if (!resolved) {
      fileLog('WARN', 'file tree invalid path', { from, request_id, path: dirPath });
      await this._reply(from, 'file_tree_response', { request_id, error: 'Invalid path' });
      return;
    }

    const permission = await this.checkPermissionDetailed(from, resolved, 'list', sessionConstraint);
    if (!permission.allowed) {
      fileLog('WARN', 'file tree access denied', {
        from,
        request_id,
        path: dirPath,
        ...this._permissionDenialLogFields(permission),
      });
      await this._reply(from, 'file_tree_response', { request_id, error: 'Access denied' });
      return;
    }
    const safePath = permission.realPath;
    try {
      const stat = await this._fs.stat(safePath);
      if (!stat.isDirectory()) {
        await this._reply(from, 'file_tree_response', {
          request_id,
          error: 'Not a directory',
        });
        return;
      }

      const page = await this._listDirectoryPage(safePath, {
        cursor,
        limit,
        from,
        sessionConstraint,
      });
      await this._reply(from, 'file_tree_response', {
        request_id,
        path: safePath,
        workspace_id: workspaceID(safePath),
        items: page.items,
        total_count: page.total_count,
        next_cursor: page.next_cursor,
        has_more: page.has_more,
      });
    } catch (e) {
      try {
        await this._reply(from, 'file_tree_response', {
          request_id,
          error: e.message,
        });
      } catch (replyErr) {
        fileLog('ERROR', 'file tree error reply failed', {
          from,
          request_id,
          path: dirPath,
          msg: replyErr.message,
          stack: replyErr.stack,
        });
      }
    }
  }

  async _listDirectoryPage(dirPath, {
    cursor = 0,
    limit = FILE_TREE_DEFAULT_LIMIT,
    from = '',
    sessionConstraint = null,
  } = {}) {
    const entries = await this._fs.readdir(dirPath, { withFileTypes: true });
    const candidates = entries.filter(e =>
      !FILE_SKIP_DIRS.includes(e.name) &&
      !e.name.startsWith('.') &&
      !e.isSymbolicLink()
    );
    const filtered = [];
    for (const entry of candidates) {
      const fullPath = path.join(dirPath, entry.name);
      if (isSensitivePath(fullPath) && !await this._canDiscoverPath(from, fullPath, sessionConstraint)) continue;
      filtered.push(entry);
    }

    const sorted = await cooperativeSort(filtered, (a, b) => {
      const aDir = a.isDirectory();
      const bDir = b.isDirectory();
      if (aDir !== bDir) return aDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const total = sorted.length;
    const items = [];
    let index = cursor;
    while (index < total && items.length < limit) {
      const entry = sorted[index];
      const fullPath = path.join(dirPath, entry.name);
      let item = null;

      if (entry.isDirectory()) {
        item = {
          name: entry.name,
          type: 'directory',
          has_children: true,
        };
      } else if (entry.isFile()) {
        item = {
          name: entry.name,
          type: 'file',
        };
        try {
          item.size = (await this._fs.stat(fullPath)).size;
        } catch (_) {}
      }

      if (item) {
        const candidate = items.concat(item);
        const estimatedBytes = Buffer.byteLength(JSON.stringify({ items: candidate }), 'utf8');
        if (items.length > 0 && estimatedBytes > FILE_TREE_TARGET_BYTES) break;
        items.push(item);
      }
      index += 1;
    }

    return {
      items,
      total_count: total,
      next_cursor: index < total ? index : null,
      has_more: index < total,
    };
  }

  async handleReadRequest(from, data, sessionConstraint) {
    const { request_id, path: filePath, start_line = 1, end_line } = data;
    const resolved = resolvePath(filePath);
    if (!resolved) {
      fileLog('WARN', 'file read invalid path', { from, request_id, path: filePath });
      await this._reply(from, 'file_read_response', { request_id, error: 'Invalid path' });
      return;
    }

    const permission = await this.checkPermissionDetailed(from, resolved, 'read', sessionConstraint);
    if (!permission.allowed) {
      fileLog('WARN', 'file read access denied', {
        from,
        request_id,
        path: filePath,
        ...this._permissionDenialLogFields(permission),
      });
      await this._reply(from, 'file_read_response', { request_id, error: 'Access denied' });
      return;
    }
    const safePath = permission.realPath;
    try {
      const stat = await this._fs.stat(safePath);
      if (!stat.isFile()) {
        await this._reply(from, 'file_read_response', {
          request_id,
          error: 'Not a file',
        });
        return;
      }

      if (stat.size > FILE_READ_MAX_SIZE) {
        await this._reply(from, 'file_read_response', {
          request_id,
          error: `File too large (${Math.round(stat.size / 1024 / 1024)}MB, max 2MB)`,
        });
        return;
      }

      if (await isBinary(safePath, this._fs)) {
        await this._reply(from, 'file_read_response', {
          request_id,
          path: filePath,
          is_binary: true,
          size: stat.size,
          mime_type: mimeTypeForPath(safePath),
        });
        return;
      }

      const content = await this._fs.readFile(safePath, 'utf-8');
      const contentSha256 = crypto.createHash('sha256')
        .update(Buffer.from(content, 'utf8'))
        .digest('hex');
      const lines = content.split('\n');
      const totalLines = lines.length;
      const start = Math.max(1, start_line);
      const end = Math.min(end_line || start + FILE_READ_MAX_LINES - 1, totalLines);
      const selectedLines = lines.slice(start - 1, end).join('\n');
      const hasMore = end < totalLines;

      const ext = path.extname(safePath).slice(1);
      await this._reply(from, 'file_read_response', {
        request_id,
        path: filePath,
        content: selectedLines,
        total_lines: totalLines,
        start_line: start,
        end_line: end,
        has_more: hasMore,
        content_sha256: contentSha256,
        language: ext || 'text',
      });
    } catch (e) {
      fileLog('ERROR', 'file read failed', {
        from,
        request_id,
        path: filePath,
        msg: e.message,
        stack: e.stack,
      });
      await this._reply(from, 'file_read_response', {
        request_id,
        error: e.message,
      });
    }
  }

  async handleDownloadRequest(from, data, sessionConstraint) {
    const { request_id, path: filePath } = data;
    const offset = Math.max(0, Number(data.offset || 0));
    const requestedChunkSize = Math.max(1, Number(data.chunk_size || FILE_DOWNLOAD_CHUNK_SIZE));
    const chunkSize = Math.min(requestedChunkSize, FILE_DOWNLOAD_CHUNK_SIZE);
    const resolved = resolvePath(filePath);
    if (!resolved) {
      fileLog('WARN', 'file download invalid path', { from, request_id, path: filePath });
      await this._reply(from, 'file_download_response', { request_id, error: 'Invalid path' });
      return;
    }

    const permission = await this.checkPermissionDetailed(from, resolved, 'download', sessionConstraint);
    if (!permission.allowed) {
      fileLog('WARN', 'file download access denied', {
        from,
        request_id,
        path: filePath,
        ...this._permissionDenialLogFields(permission),
      });
      await this._reply(from, 'file_download_response', { request_id, error: 'Access denied' });
      return;
    }
    const safePath = permission.realPath;

    try {
      const stat = await this._fs.stat(safePath);
      if (!stat.isFile()) {
        await this._reply(from, 'file_download_response', { request_id, error: 'Not a file' });
        return;
      }
      if (stat.size > FILE_DOWNLOAD_MAX_SIZE) {
        await this._reply(from, 'file_download_response', {
          request_id,
          error: `File too large (${Math.round(stat.size / 1024 / 1024)}MB, max 5MB)`,
          size: stat.size,
        });
        return;
      }
      if (offset >= stat.size) {
        await this._reply(from, 'file_download_response', {
          request_id,
          path: filePath,
          file_name: path.basename(safePath),
          size: stat.size,
          mime_type: mimeTypeForPath(safePath),
          offset,
          next_offset: offset,
          done: true,
          content_base64: '',
        });
        return;
      }

      const handle = await this._fs.open(safePath, 'r');
      try {
        const bytesToRead = Math.min(chunkSize, stat.size - offset);
        const buffer = Buffer.alloc(bytesToRead);
        const { bytesRead } = await handle.read(buffer, 0, bytesToRead, offset);
        const nextOffset = offset + bytesRead;
        await this._reply(from, 'file_download_response', {
          request_id,
          path: filePath,
          file_name: path.basename(safePath),
          size: stat.size,
          mime_type: mimeTypeForPath(safePath),
          offset,
          next_offset: nextOffset,
          done: nextOffset >= stat.size,
          content_base64: buffer.subarray(0, bytesRead).toString('base64'),
        });
      } finally {
        await handle.close().catch(() => {});
      }
    } catch (e) {
      fileLog('ERROR', 'file download failed', {
        from,
        request_id,
        path: filePath,
        msg: e.message,
        stack: e.stack,
      });
      await this._reply(from, 'file_download_response', { request_id, error: e.message });
    }
  }

  async handleMkdirRequest(from, data, sessionConstraint) {
    const { request_id, path: parentPath, name } = data;

    // Validate name
    if (!name || typeof name !== 'string' || name.length > 255 ||
        name.includes('/') || name.includes('\0') ||
        name === '.' || name === '..') {
      fileLog('WARN', 'file mkdir invalid folder name', { from, request_id, path: parentPath, name });
      await this._reply(from, 'file_mkdir_response', {
        request_id,
        error: 'Invalid folder name',
      });
      return;
    }

    const resolved = resolvePath(parentPath);
    if (!resolved) {
      fileLog('WARN', 'file mkdir invalid parent path', { from, request_id, path: parentPath, name });
      await this._reply(from, 'file_mkdir_response', { request_id, error: 'Invalid parent path' });
      return;
    }

    const permission = await this.checkPermissionDetailed(from, resolved, 'mkdir', sessionConstraint);
    if (!permission.allowed) {
      fileLog('WARN', 'file mkdir access denied', {
        from,
        request_id,
        path: parentPath,
        name,
        ...this._permissionDenialLogFields(permission),
      });
      await this._reply(from, 'file_mkdir_response', { request_id, error: 'Access denied' });
      return;
    }
    const safePath = permission.realPath;

    try {
      const fullPath = path.join(safePath, name);

      // Use lstat (no symlink follow) to detect existing entries including dangling symlinks.
      try {
        await this._fs.lstat(fullPath);
        // Something already exists at this path (file, dir, or symlink)
        await this._reply(from, 'file_mkdir_response', { request_id, error: 'Already exists' });
        return;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }

      await this._fs.mkdir(fullPath, { recursive: false });
      fileLog('INFO', 'file mkdir created', { from, request_id, path: fullPath, name });
      await this._reply(from, 'file_mkdir_response', {
        request_id,
        path: fullPath,
        name,
      });
    } catch (e) {
      fileLog('ERROR', 'file mkdir failed', {
        from,
        request_id,
        path: parentPath,
        name,
        msg: e.message,
        stack: e.stack,
      });
      await this._reply(from, 'file_mkdir_response', { request_id, error: e.message });
    }
  }

  async handleSearchRequest(from, data, sessionConstraint) {
    const { request_id, pattern, path: searchPath } = data;
    const resolved = resolvePath(searchPath);
    if (!resolved) {
      fileLog('WARN', 'file search invalid path', { from, request_id, path: searchPath, pattern });
      await this._reply(from, 'file_search_response', { request_id, error: 'Invalid path' });
      return;
    }

    const permission = await this.checkPermissionDetailed(from, resolved, 'search', sessionConstraint);
    if (!permission.allowed) {
      fileLog('WARN', 'file search access denied', {
        from,
        request_id,
        path: searchPath,
        pattern,
        ...this._permissionDenialLogFields(permission),
      });
      await this._reply(from, 'file_search_response', { request_id, error: 'Access denied' });
      return;
    }
    const safePath = permission.realPath;
    try {
      const results = await this._globSearch(safePath, pattern, 3, 0, [], null, {
        from,
        sessionConstraint,
      });
      await this._reply(from, 'file_search_response', {
        request_id,
        results: results.map((r) => ({
          path: path.relative(safePath, r),
          name: path.basename(r),
          type: 'file',
        })),
      });
    } catch (e) {
      fileLog('ERROR', 'file search failed', {
        from,
        request_id,
        path: searchPath,
        pattern,
        msg: e.message,
        stack: e.stack,
      });
      await this._reply(from, 'file_search_response', {
        request_id,
        error: e.message,
      });
    }
  }

  async _globSearch(dir, pattern, maxDepth, currentDepth = 0, results = [], regex = null, context = {}) {
    if (currentDepth > maxDepth || !pattern || pattern.length > 256) return results;

    const matcher = regex || globToRegex(pattern);
    try {
      const entries = await this._fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (results.length >= 100) break;
        if (FILE_SKIP_DIRS.includes(entry.name)) continue;
        if (entry.name.startsWith('.')) continue;
        if (entry.isSymbolicLink()) continue;

        const fullPath = path.join(dir, entry.name);
        let discoverablePath = fullPath;
        if (isSensitivePath(fullPath)) {
          discoverablePath = await this._canDiscoverPath(context.from, fullPath, context.sessionConstraint);
          if (!discoverablePath) continue;
        }
        if (entry.isFile() && matcher.test(entry.name)) {
          results.push(discoverablePath);
        } else if (entry.isDirectory()) {
          await this._globSearch(discoverablePath, pattern, maxDepth, currentDepth + 1, results, matcher, context);
        }
      }
    } catch (_) {}
    return results;
  }

  async _canDiscoverPath(from, candidate, sessionConstraint) {
    const perm = await checkPathPermission(
      candidate,
      this._getAllowedRoots(),
      sessionConstraint,
      this._fs,
    );
    if (perm.status === 'allow') return perm.realPath;
    if (perm.status === 'confirm' && this._isApprovedPath(from, perm.realPath)) return perm.realPath;
    return false;
  }

  async _reply(to, ccType, payload) {
    await this.imClient.sendCustomMessage(to, ccType, payload);
  }
}

function globToRegex(pattern) {
  // Collapse consecutive wildcards to prevent ReDoS
  const collapsed = pattern.replace(/\*{2,}/g, '**');
  const escaped = collapsed
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '{{GLOBSTAR}}')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\{\{GLOBSTAR\}\}/g, '.*');
  return new RegExp('^' + escaped + '$', 'i');
}

module.exports = {
  FileService,
  cooperativeSort,
  resolvePath,
  checkPathPermission,
  isSensitivePath,
  isSensitiveHomePath,
  hasBinaryExtension,
  isBinary,
  mimeTypeForPath,
  FILE_SKIP_DIRS,
  FILE_READ_MAX_LINES,
  FILE_READ_MAX_SIZE,
};
