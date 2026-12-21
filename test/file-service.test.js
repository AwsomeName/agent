const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const {
  FileService,
  checkPathPermission,
  isSensitiveHomePath,
  isSensitivePath,
} = require('../src/file-service');
const logUploader = require('../src/log-uploader');
const { workspaceID } = require('../src/workspace-discovery');

const testRoot = path.join(os.homedir(), '.chatcc-test-fs-' + Date.now());
const allowedDir = path.join(testRoot, 'workspace');

beforeAll(() => {
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.writeFileSync(path.join(allowedDir, 'hello.txt'), 'line1\nline2\nline3\nline4\nline5\n');
  fs.writeFileSync(path.join(allowedDir, 'data.json'), '{"key": "value"}');
  fs.writeFileSync(path.join(allowedDir, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  fs.mkdirSync(path.join(allowedDir, 'subdir'), { recursive: true });
  fs.writeFileSync(path.join(allowedDir, 'subdir', 'nested.js'), 'console.log("hi");');
});

afterAll(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

function createMockIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

function createFileService(im, options = {}) {
  return new FileService(im, {
    getAllowedRoots: () => [allowedDir],
    ...options,
  });
}

describe('FileService - handleTreeRequest', () => {
  test('returns directory tree for allowed path', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleTreeRequest('user1', { request_id: 'r1', path: allowedDir });
    const reply = im.messages[0];
    expect(reply.ccType).toBe('file_tree_response');
    expect(reply.payload.request_id).toBe('r1');
    expect(reply.payload.path).toBe(allowedDir);
    expect(reply.payload.workspace_id).toBe(workspaceID(allowedDir));
    expect(reply.payload.items.length).toBeGreaterThan(0);
    expect(reply.payload.total_count).toBeGreaterThan(0);
    expect(reply.payload.items.find(c => c.name === 'subdir')).toMatchObject({
      name: 'subdir',
      type: 'directory',
      has_children: true,
    });
  });

  test('canonicalizes a symlinked project path before returning project identity', async () => {
    const aliasPath = path.join(testRoot, 'workspace-alias');
    fs.symlinkSync(allowedDir, aliasPath, 'dir');
    const im = createMockIM();
    const svc = createFileService(im);

    await svc.handleTreeRequest('user1', { request_id: 'r1-alias', path: aliasPath });

    const reply = im.messages[0];
    expect(reply.payload.path).toBe(fs.realpathSync(allowedDir));
    expect(reply.payload.workspace_id).toBe(workspaceID(fs.realpathSync(allowedDir)));
  });

  test('returns error for invalid path', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleTreeRequest('user1', { request_id: 'r2', path: '~/../../etc' });
    const reply = im.messages[0];
    expect(reply.payload.error).toBe('Invalid path');
    expect(reply.payload.workspace_id).toBeUndefined();
  });

  test('returns error for non-existent path', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const log = jest.spyOn(logUploader, 'collect').mockImplementation(() => {});
    const missingPath = path.join(os.homedir(), 'nonexistent_chatcc_test_dir');

    await svc.handleTreeRequest('user1', { request_id: 'r3', path: missingPath });

    const reply = im.messages[0];
    expect(reply.payload.error).toBeDefined();
    expect(log).toHaveBeenCalledWith('WARN', 'file tree access denied', expect.objectContaining({
      request_id: 'r3',
      path: missingPath,
      denial_reason: 'realpath_failed',
      fs_error_code: 'ENOENT',
    }));
    log.mockRestore();
  });

  test('returns error when path is a file', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    // Use a file within the allowed root — the file itself is allowed
    // but handleTreeRequest checks isDirectory
    const filePath = path.join(allowedDir, 'hello.txt');
    await svc.handleTreeRequest('user1', { request_id: 'r4', path: filePath });
    const reply = im.messages[0];
    expect(reply.payload.error).toBe('Not a directory');
  });

  test('returns a paginated directory listing', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleTreeRequest('user1', { request_id: 'r5', path: allowedDir, limit: 2, cursor: 0 });
    const reply = im.messages[0];
    expect(reply.payload.items).toHaveLength(2);
    expect(reply.payload.has_more).toBe(true);
    expect(reply.payload.next_cursor).toBe(2);
  });

  test('directory listing items avoid repeated absolute child paths', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleTreeRequest('user1', { request_id: 'r5-light', path: allowedDir, limit: 80, cursor: 0 });

    const reply = im.messages[0];
    expect(reply.ccType).toBe('file_tree_response');
    expect(reply.payload.path).toBe(allowedDir);
    const subdir = reply.payload.items.find(c => c.name === 'subdir');
    expect(subdir).toMatchObject({
      name: 'subdir',
      type: 'directory',
      has_children: true,
    });
    expect(subdir.path).toBeUndefined();
  });

  test('returns error for denied path', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const log = jest.spyOn(logUploader, 'collect').mockImplementation(() => {});

    await svc.handleTreeRequest('user1', { request_id: 'r6', path: '/etc' });

    const reply = im.messages[0];
    expect(reply.payload.error).toBe('Access denied');
    const canonicalEtc = fs.realpathSync('/etc');
    expect(log).toHaveBeenCalledWith('WARN', 'file tree access denied', expect.objectContaining({
      request_id: 'r6',
      path: '/etc',
      denial_reason: 'blocked_root',
      canonical_path: canonicalEtc,
      blocked_root: canonicalEtc,
    }));
    log.mockRestore();
  });

  test('slow directory I/O yields the event loop before replying', async () => {
    const im = createMockIM();
    let releaseRead;
    let markStarted;
    const readGate = new Promise(resolve => { releaseRead = resolve; });
    const readStarted = new Promise(resolve => { markStarted = resolve; });
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'readdir') {
          return async (...args) => {
            markStarted();
            await readGate;
            return target.readdir(...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const svc = createFileService(im, { fsPromises });

    const pending = svc.handleTreeRequest('user1', {
      request_id: 'r-slow-tree',
      path: allowedDir,
    });
    await readStarted;

    let eventLoopAdvanced = false;
    await new Promise(resolve => setImmediate(() => {
      eventLoopAdvanced = true;
      resolve();
    }));
    expect(eventLoopAdvanced).toBe(true);
    expect(im.messages).toHaveLength(0);

    releaseRead();
    await pending;
    expect(im.messages[0]).toMatchObject({
      ccType: 'file_tree_response',
      payload: { request_id: 'r-slow-tree' },
    });
  });

  test('100k-entry directory pagination keeps event-loop lag below 500ms', async () => {
    const entries = Array.from({ length: 100000 }, (_, index) => ({
      name: `file-${String(99999 - index).padStart(5, '0')}.txt`,
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
    }));
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'readdir') return async () => entries;
        if (property === 'stat') {
          return async targetPath => targetPath === allowedDir
            ? { isDirectory: () => true }
            : { size: 1 };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    // Event-loop lag is sensitive to host load (CI, busy laptops). A real
    // blocking regression stalls every attempt, so pass if any attempt is fast.
    let bestLag = Infinity;
    for (let attempt = 0; attempt < 3 && bestLag >= 500; attempt += 1) {
      const im = createMockIM();
      const svc = createFileService(im, { fsPromises });
      let worstLag = 0;
      let lastTick = Date.now();
      const ticker = setInterval(() => {
        const now = Date.now();
        worstLag = Math.max(worstLag, now - lastTick);
        lastTick = now;
      }, 10);

      try {
        await svc.handleTreeRequest('user1', {
          request_id: 'r-100k-tree',
          path: allowedDir,
          cursor: 0,
          limit: 100,
        });
      } finally {
        clearInterval(ticker);
      }

      expect(im.messages[0].payload).toEqual(expect.objectContaining({
        request_id: 'r-100k-tree',
        total_count: 100000,
        has_more: true,
      }));
      expect(im.messages[0].payload.items.length).toBeLessThanOrEqual(100);
      bestLag = Math.min(bestLag, worstLag);
    }
    expect(bestLag).toBeLessThan(500);
  }, 45000);
});

describe('FileService - handleReadRequest', () => {
  test('reads file contents', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleReadRequest('user1', { request_id: 'r10', path: path.join(allowedDir, 'hello.txt') });
    const reply = im.messages[0];
    expect(reply.ccType).toBe('file_read_response');
    expect(reply.payload.content).toContain('line1');
    expect(reply.payload.total_lines).toBe(6);
    expect(reply.payload.language).toBe('txt');
    expect(reply.payload.content_sha256).toBe(
      crypto.createHash('sha256')
        .update(fs.readFileSync(path.join(allowedDir, 'hello.txt')))
        .digest('hex')
    );
  });

  test('respects line range', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleReadRequest('user1', { request_id: 'r11', path: path.join(allowedDir, 'hello.txt'), start_line: 2, end_line: 3 });
    const reply = im.messages[0];
    expect(reply.payload.start_line).toBe(2);
    expect(reply.payload.end_line).toBe(3);
    expect(reply.payload.content).toBe('line2\nline3');
  });

  test('detects binary file', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleReadRequest('user1', { request_id: 'r12', path: path.join(allowedDir, 'image.png') });
    const reply = im.messages[0];
    expect(reply.payload.is_binary).toBe(true);
    expect(reply.payload.mime_type).toBe('image/png');
  });

  test('returns error for invalid path', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleReadRequest('user1', { request_id: 'r13', path: '~/../../etc/passwd' });
    const reply = im.messages[0];
    expect(reply.payload.error).toBe('Invalid path');
  });

  test('returns error for directory path', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleReadRequest('user1', { request_id: 'r14', path: allowedDir });
    const reply = im.messages[0];
    expect(reply.payload.error).toBe('Not a file');
  });

  test('returns error for denied path', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleReadRequest('user1', { request_id: 'r15', path: '/etc/passwd' });
    const reply = im.messages[0];
    expect(reply.payload.error).toBe('Access denied');
  });

  test('indicates has_more when file has more lines', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleReadRequest('user1', { request_id: 'r16', path: path.join(allowedDir, 'hello.txt'), start_line: 1, end_line: 2 });
    const reply = im.messages[0];
    expect(reply.payload.has_more).toBe(true);
  });

  // Bug #13: reject large files before reading
  test('rejects file larger than 2MB', async () => {
    const bigFile = path.join(allowedDir, 'bigfile.txt');
    // Create a >2MB file (write 3MB)
    const fd = fs.openSync(bigFile, 'w');
    const buf = Buffer.alloc(3 * 1024 * 1024, 'a');
    fs.writeSync(fd, buf);
    fs.closeSync(fd);

    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleReadRequest('user1', { request_id: 'r17', path: bigFile });
    const reply = im.messages[0];
    expect(reply.payload.error).toMatch(/too large/i);

    fs.unlinkSync(bigFile);
  });
});

describe('FileService - handleDownloadRequest', () => {
  test('downloads a file in base64 chunks', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const filePath = path.join(allowedDir, 'hello.txt');

    await svc.handleDownloadRequest('user1', {
      request_id: 'd1',
      path: filePath,
      offset: 0,
      chunk_size: 8,
    });
    await svc.handleDownloadRequest('user1', {
      request_id: 'd2',
      path: filePath,
      offset: im.messages[0].payload.next_offset,
      chunk_size: 4096,
    });

    expect(im.messages[0].ccType).toBe('file_download_response');
    expect(im.messages[0].payload.done).toBe(false);
    expect(im.messages[1].payload.done).toBe(true);
    const restored = Buffer.concat(im.messages.map(m => Buffer.from(m.payload.content_base64, 'base64'))).toString('utf8');
    expect(restored).toBe(fs.readFileSync(filePath, 'utf8'));
  });

  test('returns error for denied download path', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleDownloadRequest('user1', { request_id: 'd3', path: '/etc/passwd' });
    expect(im.messages[0].payload.error).toBe('Access denied');
  });

  test('rejects download files larger than 5MB', async () => {
    const bigFile = path.join(allowedDir, 'big-download.bin');
    fs.writeFileSync(bigFile, Buffer.alloc(6 * 1024 * 1024, 0));

    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleDownloadRequest('user1', { request_id: 'd4', path: bigFile });

    expect(im.messages[0].payload.error).toContain('max 5MB');
    fs.unlinkSync(bigFile);
  });
});

describe('FileService - handleSearchRequest', () => {
  afterEach(() => {
    fs.rmSync(path.join(allowedDir, 'sensitive-discovery'), { recursive: true, force: true });
    fs.rmSync(path.join(allowedDir, 'approved-sensitive-discovery'), { recursive: true, force: true });
  });

  test('finds files matching glob pattern', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleSearchRequest('user1', { request_id: 'r20', pattern: '*.txt', path: allowedDir });
    const reply = im.messages[0];
    expect(reply.ccType).toBe('file_search_response');
    expect(reply.payload.results.length).toBe(1);
    expect(reply.payload.results[0].name).toBe('hello.txt');
  });

  test('finds files with wildcard pattern', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleSearchRequest('user1', { request_id: 'r21', pattern: '*.json', path: allowedDir });
    const reply = im.messages[0];
    expect(reply.payload.results.length).toBe(1);
    expect(reply.payload.results[0].name).toBe('data.json');
  });

  test('finds nested files', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleSearchRequest('user1', { request_id: 'r22', pattern: '*.js', path: allowedDir });
    const reply = im.messages[0];
    expect(reply.payload.results.length).toBe(1);
    expect(reply.payload.results[0].name).toBe('nested.js');
  });

  test('returns empty for no matches', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleSearchRequest('user1', { request_id: 'r23', pattern: '*.xyz', path: allowedDir });
    const reply = im.messages[0];
    expect(reply.payload.results).toEqual([]);
  });

  test('returns error for invalid path', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleSearchRequest('user1', { request_id: 'r24', pattern: '*.txt', path: '~/../../etc' });
    const reply = im.messages[0];
    expect(reply.payload.error).toBe('Invalid path');
  });

  test('returns error for denied path', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await svc.handleSearchRequest('user1', { request_id: 'r25', pattern: '*', path: '/etc' });
    const reply = im.messages[0];
    expect(reply.payload.error).toBe('Access denied');
  });

  test('FileService tree/search do not expose unapproved sensitive children', async () => {
    const discoveryDir = path.join(allowedDir, 'sensitive-discovery');
    const credentialsPath = path.join(discoveryDir, 'credentials.json');
    const keychainPath = path.join(discoveryDir, 'Keychains', 'login.keychain-db');
    fs.mkdirSync(path.dirname(keychainPath), { recursive: true });
    fs.writeFileSync(path.join(discoveryDir, 'visible.txt'), 'visible');
    fs.writeFileSync(credentialsPath, 'secret');
    fs.writeFileSync(keychainPath, 'keychain');
    const im = createMockIM();
    const svc = createFileService(im, { requestPermission: async () => false });

    await svc.handleTreeRequest('userA', {
      request_id: 'sensitive-tree-unapproved',
      path: discoveryDir,
    });
    await svc.handleSearchRequest('userA', {
      request_id: 'sensitive-search-unapproved',
      path: discoveryDir,
      pattern: '*',
    });

    expect(im.messages[0].payload.items.map(item => item.name)).toEqual(['visible.txt']);
    expect(im.messages[0].payload.total_count).toBe(1);
    expect(im.messages[1].payload.results.map(item => item.name)).toEqual(['visible.txt']);
  });

  test('remembered approval remains client-isolated for tree/search discovery', async () => {
    const discoveryDir = path.join(allowedDir, 'approved-sensitive-discovery');
    const credentialsPath = path.join(discoveryDir, 'credentials.json');
    fs.mkdirSync(discoveryDir, { recursive: true });
    fs.writeFileSync(credentialsPath, 'secret');
    const im = createMockIM();
    const svc = createFileService(im, { requestPermission: async () => false });
    await svc.grantPath('userA', credentialsPath);

    await svc.handleTreeRequest('userA', {
      request_id: 'sensitive-tree-approved-a',
      path: discoveryDir,
    });
    await svc.handleSearchRequest('userA', {
      request_id: 'sensitive-search-approved-a',
      path: discoveryDir,
      pattern: '*.json',
    });
    await svc.handleTreeRequest('userB', {
      request_id: 'sensitive-tree-unapproved-b',
      path: discoveryDir,
    });
    await svc.handleSearchRequest('userB', {
      request_id: 'sensitive-search-unapproved-b',
      path: discoveryDir,
      pattern: '*.json',
    });

    expect(im.messages[0].payload.items.map(item => item.name)).toContain('credentials.json');
    expect(im.messages[1].payload.results.map(item => item.name)).toEqual(['credentials.json']);
    expect(im.messages[2].payload.items.map(item => item.name)).not.toContain('credentials.json');
    expect(im.messages[3].payload.results).toEqual([]);
  });
});

describe('FileService - permissions', () => {
  test('handlePermissionResponse approves with remember', () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const reqId = 'perm-1';
    let resolved;
    svc._pendingPermissions.set(reqId, {
      resolve: (v) => { resolved = v; },
      timer: setTimeout(() => {}, 10000),
      path: '/some/path',
      from: 'user1',
    });
    svc.handlePermissionResponse({ request_id: reqId, approved: true, remember: true }, 'user1');
    expect(resolved).toBe(true);
    expect(svc._approvedPaths.get('user1').has('/some/path')).toBe(true);
  });

  test('handlePermissionResponse denies', () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const reqId = 'perm-2';
    let resolved;
    svc._pendingPermissions.set(reqId, {
      resolve: (v) => { resolved = v; },
      timer: setTimeout(() => {}, 10000),
      path: '/some/other',
      from: 'user1',
    });
    svc.handlePermissionResponse({ request_id: reqId, approved: false, remember: false }, 'user1');
    expect(resolved).toBe(false);
    expect(svc._approvedPaths.get('user1')).toBeUndefined();
  });

  test('handlePermissionResponse from the wrong client does not consume pending request', () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const reqId = 'perm-wrong-client';
    const timer = setTimeout(() => {}, 10000);
    let resolved;
    svc._pendingPermissions.set(reqId, {
      resolve: (v) => { resolved = v; },
      timer,
      path: '/some/path',
      from: 'owner',
    });

    expect(svc.handlePermissionResponse({ request_id: reqId, approved: true, remember: true }, 'intruder')).toBe(false);
    expect(resolved).toBeUndefined();
    expect(svc._pendingPermissions.has(reqId)).toBe(true);
    clearTimeout(timer);
    svc._pendingPermissions.delete(reqId);
  });

  test('handlePermissionResponse without sender does not consume pending request', () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const reqId = 'perm-missing-sender';
    const timer = setTimeout(() => {}, 10000);
    let resolved;
    svc._pendingPermissions.set(reqId, {
      resolve: (v) => { resolved = v; },
      timer,
      path: '/some/path',
      from: 'owner',
    });

    expect(svc.handlePermissionResponse({ request_id: reqId, approved: true, remember: true })).toBe(false);
    expect(resolved).toBeUndefined();
    expect(svc._pendingPermissions.has(reqId)).toBe(true);
    clearTimeout(timer);
    svc._pendingPermissions.delete(reqId);
  });

  test('grantPath only records sensitive paths for the requesting client', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const sensitiveFile = path.join(testRoot, '.env');
    fs.writeFileSync(sensitiveFile, 'TOKEN=secret');
    await expect(svc.grantPath('user1', sensitiveFile)).resolves.toBe(true);
    expect(svc._approvedPaths.get('user1').has(sensitiveFile)).toBe(true);
    expect(svc._approvedPaths.get('user2')).toBeUndefined();
  });

  test('grantPath blocks path traversal', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    await expect(svc.grantPath('user1', '~/../../etc')).resolves.toBe(false);
    expect(svc._approvedPaths.size).toBe(0);
  });

  test('checkPermission allows workspace paths', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const result = await svc.checkPermission('user1', path.join(allowedDir, 'hello.txt'), 'read');
    expect(result).toBeTruthy();
  });

  test('checkPermission denies system paths', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const result = await svc.checkPermission('user1', '/etc/passwd', 'read');
    expect(result).toBe(false);
  });

  test('remembered approval is scoped to the approving client', async () => {
    const im = createMockIM();
    const sensitiveFile = path.join(testRoot, '.env');
    fs.writeFileSync(sensitiveFile, 'TOKEN=secret');
    const svc = createFileService(im, {
      requestPermission: async () => false,
    });
    await svc.grantPath('user1', sensitiveFile);

    await expect(svc.checkPermission('user1', sensitiveFile, 'read')).resolves.toBe(sensitiveFile);
    await expect(svc.checkPermission('user2', sensitiveFile, 'read')).resolves.toBe(false);
  });
});

describe('FileService - sessionConstraint', () => {
  test('allows path within workspace when constrained', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const constraint = { workspacePath: allowedDir };
    const result = await svc.checkPermission('user1', path.join(allowedDir, 'hello.txt'), 'read', constraint);
    expect(result).toBeTruthy();
  });

  test('denies path outside workspace when constrained', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const constraint = { workspacePath: allowedDir };
    // Home directory is normally allowed, but constrained to allowedDir only
    const result = await svc.checkPermission('user1', os.homedir(), 'read', constraint);
    expect(result).toBe(false);
  });

  test('allows workspace root itself when constrained', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const constraint = { workspacePath: allowedDir };
    const result = await svc.checkPermission('user1', allowedDir, 'read', constraint);
    expect(result).toBeTruthy();
  });

  test('no constraint uses normal permission logic', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    // Home directory is normally allowed via the home directory fallback
    const result = await svc.checkPermission('user1', os.homedir(), 'read', null);
    expect(result).toBeTruthy();
  });

  test('HOME workspace and allowed root cannot bypass sensitive directory confirmation', async () => {
    const home = os.homedir();
    const sensitivePath = path.join(home, '.ssh', 'id_rsa');
    const fakeFs = { realpath: async value => value };

    await expect(checkPathPermission(sensitivePath, [], null, fakeFs)).resolves.toMatchObject({ status: 'confirm' });
    await expect(checkPathPermission(sensitivePath, [], { workspacePath: home }, fakeFs)).resolves.toMatchObject({ status: 'confirm' });
    await expect(checkPathPermission(sensitivePath, [home], null, fakeFs)).resolves.toMatchObject({ status: 'confirm' });
  });

  test.each([
    '.ssh/id_ed25519',
    '.gnupg/private-keys-v1.d/key.key',
    '.aws/credentials',
    '.Azure/azureProfile.json',
    '.config/gcloud/application_default_credentials.json',
    '.kube/config',
    '.docker/config.json',
    '.oci/config',
    '.npmrc',
    '.pypirc',
    '.netrc',
    '.git-credentials',
    '.zsh_history',
    '.zshrc',
    '.bashrc',
    '.profile',
    '.env.staging',
    '.postgresql/postgresql.key',
    '.openvpn/client.ovpn',
    'Library/Keychains/login.keychain-db',
    'project/service-account.json',
    'project/client.P12',
    '.cloudbase/credentials.json',
    '.tcb/credentials.json',
    '.pip/pip.conf',
    '.pki/client.pem',
    'project/.git/config',
    'project/.odbc.ini',
    'project/.pg_service.conf',
  ])('requires confirmation for sensitive HOME path %s inside workspace and allowed root', async relative => {
    const home = os.homedir();
    const sensitivePath = path.join(home, ...relative.split('/'));
    const fakeFs = { realpath: async value => value };

    expect(isSensitiveHomePath(sensitivePath, home)).toBe(true);
    await expect(checkPathPermission(sensitivePath, [], { workspacePath: home }, fakeFs))
      .resolves.toMatchObject({ status: 'confirm' });
    await expect(checkPathPermission(sensitivePath, [home], null, fakeFs))
      .resolves.toMatchObject({ status: 'confirm' });
  });

  test('sensitive policy normalizes case and Windows path separators', () => {
    expect(isSensitiveHomePath('C:\\Users\\Alice\\.AZURE\\azureProfile.json', 'c:\\users\\alice')).toBe(true);
    expect(isSensitiveHomePath('C:\\Users\\Alice\\project\\README.md', 'C:\\Users\\Alice')).toBe(false);
  });

  test('symlink into sensitive HOME location is checked after realpath resolution', async () => {
    const home = os.homedir();
    const linkPath = path.join(home, 'workspace', 'apparently-safe');
    const sensitiveTarget = path.join(home, '.aws', 'credentials');
    const fakeFs = {
      realpath: async value => value === linkPath ? sensitiveTarget : value,
    };

    await expect(checkPathPermission(linkPath, [home], { workspacePath: home }, fakeFs))
      .resolves.toMatchObject({ status: 'confirm', realPath: sensitiveTarget });
  });

  test.each([
    '.env',
    '.SSH/id_ed25519',
    '.cloudbase/credentials.json',
    '.pip/pip.conf',
    'project/.git/config',
    'certificates/client.KEY',
  ])('sensitive path %s cannot bypass an allowed root outside HOME', async relative => {
    const externalRoot = path.join(path.dirname(os.homedir()), 'chatcc-shared-workspace');
    const sensitivePath = path.join(externalRoot, ...relative.split('/'));
    const fakeFs = { realpath: async value => path.resolve(value) };

    expect(isSensitivePath(sensitivePath)).toBe(true);
    await expect(checkPathPermission(sensitivePath, [externalRoot], null, fakeFs))
      .resolves.toMatchObject({ status: 'confirm', realPath: sensitivePath });
  });

  test('dot segments and symlinks are classified only after realpath resolution', async () => {
    const externalRoot = path.join(path.dirname(os.homedir()), 'chatcc-shared-workspace');
    const dottedPath = `${externalRoot}${path.sep}nested${path.sep}..${path.sep}.env`;
    const linkPath = path.join(externalRoot, 'safe-looking-link');
    const sensitiveTarget = path.join(externalRoot, '.Docker', 'config.json');
    const fakeFs = {
      realpath: async value => {
        if (value === dottedPath) return path.join(externalRoot, '.env');
        if (value === linkPath) return sensitiveTarget;
        return path.resolve(value);
      },
    };

    await expect(checkPathPermission(dottedPath, [externalRoot], null, fakeFs))
      .resolves.toMatchObject({ status: 'confirm', realPath: path.join(externalRoot, '.env') });
    await expect(checkPathPermission(linkPath, [externalRoot], null, fakeFs))
      .resolves.toMatchObject({ status: 'confirm', realPath: sensitiveTarget });
  });

  test('allowed roots are canonicalized before the boundary decision', async () => {
    const linkedRoot = path.join(os.homedir(), 'linked-workspace');
    const canonicalRoot = path.join(os.homedir(), 'canonical-workspace');
    const regularFile = path.join(canonicalRoot, 'README.md');
    const fakeFs = {
      realpath: async value => value === linkedRoot ? canonicalRoot : value,
    };

    await expect(checkPathPermission(regularFile, [linkedRoot], null, fakeFs))
      .resolves.toMatchObject({ status: 'allow', realPath: regularFile });
  });

  test('handleTreeRequest with constraint denies outside workspace', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const constraint = { workspacePath: allowedDir };
    await svc.handleTreeRequest('user1', { request_id: 'tc1', path: os.homedir() }, constraint);
    const reply = im.messages[0];
    expect(reply.payload.error).toBe('Access denied');
  });

  test('remembered approval cannot bypass a session workspace constraint', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const sensitiveFile = path.join(testRoot, '.env');
    fs.writeFileSync(sensitiveFile, 'TOKEN=secret');
    await expect(svc.grantPath('user1', sensitiveFile)).resolves.toBe(true);

    const constraint = { workspacePath: allowedDir };
    const result = await svc.checkPermission('user1', sensitiveFile, 'read', constraint);
    expect(result).toBe(false);
  });

  test('handleReadRequest with constraint allows inside workspace', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const constraint = { workspacePath: allowedDir };
    await svc.handleReadRequest('user1', { request_id: 'tc2', path: path.join(allowedDir, 'hello.txt') }, constraint);
    const reply = im.messages[0];
    expect(reply.payload.content).toContain('line1');
  });

  test('handleSearchRequest with constraint allows inside workspace', async () => {
    const im = createMockIM();
    const svc = createFileService(im);
    const constraint = { workspacePath: allowedDir };
    await svc.handleSearchRequest('user1', { request_id: 'tc3', pattern: '*.txt', path: allowedDir }, constraint);
    const reply = im.messages[0];
    expect(reply.payload.results.length).toBe(1);
  });
});
