const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { probeSubscriptions } = require('../src/subscription-probe');
const {
  CCLinkStudioRemoteRuntime,
  createCCLinkStudioRemoteServer,
  __testing: { routeToAction },
} = require('../src/cclink-studio-remote');
const { validateRemoteSessionToken } = require('../src/remote-auth');
const {
  REMOTE_ERROR_CODES,
  mapImEventToRemoteEvent,
  protocolCompatibilityCheck,
} = require('../src/remote-protocol');

function mockToken(root, scopes = '*') {
  return `mock:cclink-studio-test:${scopes}:${root}`;
}

function hs256Token(secret, claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const signingInput = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`;
  const signature = crypto.createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

describe('CCLink Studio Remote protocol facade', () => {
  let root;
  let runtime;
  let principal;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.homedir(), '.cclink-studio-remote-test-'));
    fs.writeFileSync(path.join(root, 'hello.txt'), 'line1\nline2\n');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'index.js'), 'console.log("ok");\n');
    runtime = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      allowMockToken: true,
      autoRefresh: false,
      // Capability and metadata requests trigger discovery even with autoRefresh off.
      // Keep these protocol tests independent of local runtime executables.
      utilityWorkerSupervisor: { run: async () => [] },
    });
    principal = runtime.authenticate(mockToken(root), { allowMockToken: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('GET subscriptions checks usage scope before reads and exposes only Agent plan metadata', async () => {
    const route = '/cclink-studio/v1/usage/subscriptions';
    expect(routeToAction('GET', route)).toBe('usage.subscriptions');
    expect(routeToAction('POST', route)).toBe('');
    const capabilities = runtime.capabilityProbe(principal, 'cap');
    expect(capabilities.capabilities.usage_subscriptions).toBe(true);
    expect(capabilities.scopes_required.usage_subscriptions).toBe('usage:read');
    const read = jest.fn(async file => {
      if (file.endsWith('auth.json')) return { plan: 'plus', tokens: { refresh_token: 'private-refresh' } };
      return new Promise(() => {});
    });
    runtime.subscriptionProbe = jest.fn(id => probeSubscriptions(id, { env: { HOME: root }, read, timeoutMs: 20 }));
    const { server } = createCCLinkStudioRemoteServer({ runtime, allowMockToken: true });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const get = (scope, query = '') => new Promise((resolve, reject) => {
      http.get({
        hostname: '127.0.0.1', port: server.address().port, path: route + query,
        headers: { authorization: 'Bearer ' + mockToken(root, scope), 'x-trace-id': 'trace-plan' },
      }, res => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      }).on('error', reject);
    });
    try {
      expect(await get('server:meta')).toMatchObject({ status: 403, body: { error: { code: 'REMOTE_SCOPE_DENIED' } } });
      expect(runtime.subscriptionProbe).not.toHaveBeenCalled();
      const result = await get('usage:read', '?runtime=codex&home=/private&timeoutMs=9999');
      expect(runtime.subscriptionProbe).toHaveBeenCalledWith('codex');
      expect(result).toMatchObject({
        status: 200, body: { ok: true, version: 1, kind: 'subscription', trace_id: 'trace-plan',
          subscriptions: [{ runtime: 'codex', plan: 'plus', queryable: true }] },
      });
      expect(JSON.stringify(result)).not.toMatch(/private|tokens|records|model_usage/);
      const all = await get('usage:read');
      expect(all.body.subscriptions).toEqual(expect.arrayContaining([
        expect.objectContaining({ runtime: 'claude_code', status: 'timeout', plan: null }),
        expect.objectContaining({ runtime: 'codex', status: 'available', plan: 'plus' }),
        expect.objectContaining({ runtime: 'opencode', status: 'unsupported', queryable: false }),
      ]));
      runtime.subscriptionProbe.mockRejectedValueOnce(new Error('private-key'));
      const failed = await get('usage:read');
      expect(failed).toMatchObject({ status: 500, body: { ok: false, error: { code: 'REMOTE_INTERNAL' } } });
      expect(JSON.stringify(failed)).not.toContain('private-key');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('validates mock private-serv tokens only when explicitly enabled', () => {
    expect(() => validateRemoteSessionToken(mockToken(root))).toThrow(/Mock remote token is disabled/);
    const parsed = validateRemoteSessionToken(mockToken(root, 'remote:*'), { allowMockToken: true });
    expect(parsed.clientId).toBe('cclink-studio-test');
    expect(parsed.scopes).toContain('remote:*');
    expect(parsed.workspaceRoots).toEqual([root]);
  });

  test('accepts the CCLink Studio JWT audience and rejects retired audiences', () => {
    const secret = 'remote-test-secret';
    const claims = audience => ({
      sub: 'studio-client',
      scope: 'server:meta',
      workspace_roots: [root],
      exp: Math.floor(Date.now() / 1000) + 60,
      aud: audience,
    });
    expect(validateRemoteSessionToken(hs256Token(secret, claims('cclink-studio-remote')), { secret }).audience)
      .toBe('cclink-studio-remote');
    expect(() => validateRemoteSessionToken(
      hs256Token(secret, claims('retired-remote')),
      { secret },
    )).toThrow(/audience mismatch/);
  });

  test('reports terminal capability from a real probe, never optimistic before it completes', async () => {
    const probeNodePtySupport = jest.fn(async () => ({ available: false, reason: 'node_pty_external_not_installed' }));
    const rt = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root, allowMockToken: true, autoRefresh: false, probeNodePtySupport,
      runtimeRegistry: runtime.runtimeRegistry,
    });
    const p = rt.authenticate(mockToken(root), { allowMockToken: true });

    let result = rt.capabilityProbe(p, 'trace-pty-pending');
    expect(result.terminal_capability.level).toBe('command_only');
    expect(result.terminal_capability.pty_reason).toBe('node_pty_probe_pending');
    expect(result.capabilities.terminal_pty).toBe(false);

    await rt.refreshTerminalProbe();
    result = rt.capabilityProbe(p, 'trace-pty-missing');
    expect(result.capabilities.terminal_command).toBe(true);
    expect(result.capabilities.terminal_pty).toBe(false);
    expect(result.terminal_capability).toEqual(expect.objectContaining({
      level: 'command_only',
      pty_reason: 'node_pty_external_not_installed',
      remediation_kind: 'install',
    }));
    expect(result.terminal_capability.remediation_command).toMatch(/node-pty@1\.1\.0$/);
    expect(rt.serverMeta(p, 'trace-meta').server_meta.cclink_studio_remote.terminal_capability.level)
      .toBe('command_only');
  });

  test('caches the failing helper path for remote permission repair', async () => {
    const helperPath = path.join(root, 'vendor', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper');
    const rt = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root, autoRefresh: false,
      probeNodePtySupport: async () => ({
        available: false, reason: 'node_pty_spawn_helper_not_executable', helperPath,
      }),
    });
    await rt.refreshTerminalProbe();
    expect(rt.terminalCapability().remediation_command).toBe(`chmod +x '${helperPath}'`);
  });

  test('reports pty level once the probe succeeds and none on native Windows profile', async () => {
    const ok = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root, allowMockToken: true, autoRefresh: false,
      runtimeRegistry: runtime.runtimeRegistry,
      probeNodePtySupport: async () => ({ available: true, reason: '' }),
    });
    const p = ok.authenticate(mockToken(root), { allowMockToken: true });
    await ok.refreshTerminalProbe();
    const result = ok.capabilityProbe(p, 'trace-pty-ok');
    expect(result.capabilities.terminal_pty).toBe(true);
    expect(result.terminal_capability.level).toBe('pty');

    const prev = process.env.CHATCC_PLATFORM_PROFILE;
    process.env.CHATCC_PLATFORM_PROFILE = 'native_windows_limited';
    try {
      const win = ok.capabilityProbe(p, 'trace-pty-win');
      expect(win.terminal_capability.level).toBe('none');
      expect(win.capabilities.terminal_command).toBe(false);
      expect(win.capabilities.terminal_pty).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.CHATCC_PLATFORM_PROFILE;
      else process.env.CHATCC_PLATFORM_PROFILE = prev;
    }
  });

  test('exposes only CCLink Studio routes', () => {
    expect(routeToAction('GET', '/cclink-studio/v1/server_meta')).toBe('server_meta');
    expect(routeToAction('GET', '/retired/v1/server_meta')).toBe('');
    expect(routeToAction('POST', '/cclink-studio/v1/runtime/session')).toBe('runtime.session');
  });

  test('capability probe reports core capabilities and leaves runtime details to the dedicated probe', () => {
    const result = runtime.capabilityProbe(principal, 'trace-cap');
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({
      product: 'cclink.studio',
      protocol: 'cclink.studio.remote',
    });
    expect(result.trace_id).toBe('trace-cap');
    expect(result.capabilities).toEqual(expect.objectContaining({
      file_tree: true,
      file_read: true,
      file_write: true,
      file_create: true,
      file_rename: true,
      file_delete: true,
      file_search: true,
      terminal_command: true,
      runtime_probe: true,
      runtime_session_stream: true,
    }));
    expect(result.runtime_probe).toEqual({
      version: 1,
      refresh_state: expect.any(String),
      checked_at: null,
      stale: expect.any(Boolean),
      count: expect.any(Number),
    });
    const detailedRuntimeProbe = runtime.runtimeProbe(principal, {}, 'trace-runtime-details').runtime_probe;
    expect(detailedRuntimeProbe).toEqual(expect.objectContaining({
      env_source: 'runtime_registry',
      env_file: '',
      runtimes: expect.any(Array),
    }));
    expect(result.event_types).toEqual(expect.arrayContaining([
      'text',
      'thinking',
      'tool_use',
      'tool_result',
      'command_started',
      'command_completed',
      'file_change_started',
      'file_change_completed',
      'approval_request',
      'error',
    ]));
  });

  test('server metadata exposes the CCLink Studio remote metadata field', () => {
    const result = runtime.serverMeta(principal, 'trace-meta');
    expect(result.server_meta.cclink_studio_remote).toEqual(expect.objectContaining({
      product: 'cclink.studio',
      protocol_version: 1,
    }));
    expect(result.server_meta.runtime_inventory).toEqual(expect.objectContaining({
      count: expect.any(Number),
      stale: expect.any(Boolean),
    }));
    expect(result.server_meta.runtime_inventory).not.toHaveProperty('runtimes');
    expect(result.server_meta).not.toHaveProperty('runtime_version');
    expect(result.server_meta).not.toHaveProperty('runtime_adapter');
    expect(result.server_meta).not.toHaveProperty('runtime_adapter_status');
    expect(result.server_meta).not.toHaveProperty('runtime_adapter_reason');
    expect(result.server_meta).not.toHaveProperty('claudeVersion');
    expect(result.server_meta.runtimes).toEqual(expect.any(Array));
    for (const runtimeMeta of result.server_meta.runtimes) {
      expect(runtimeMeta).not.toHaveProperty('command');
      expect(runtimeMeta).not.toHaveProperty('command_resolved_path');
      expect(runtimeMeta).not.toHaveProperty('env_file');
      expect(runtimeMeta).not.toHaveProperty('preflight_error');
    }
  });

  test('server:meta cannot read detailed runtime diagnostics without runtime:probe', () => {
    const metaOnly = runtime.authenticate(mockToken(root, 'server:meta'), { allowMockToken: true });
    expect(runtime.serverMeta(metaOnly, 'trace-meta-only').server_meta.runtime_inventory)
      .not.toHaveProperty('runtimes');
    expect(() => runtime.runtimeProbe(metaOnly, {}, 'trace-probe-denied'))
      .toThrow(/runtime:probe/);
  });

  test('denies paths outside token workspace roots with a debuggable reason', async () => {
    await expect(runtime.readFile(principal, { path: '/etc/passwd' }, 'trace-deny')).rejects.toThrow(/Path denied/);
    const decision = await runtime.explainPath(principal, '/etc/passwd', { operation: 'read' });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe(REMOTE_ERROR_CODES.PATH_DENIED);
    expect(decision.reason).toMatch(/blocked_system_path|outside_token_roots/);
  });

  test('denies file writes when token scope only grants read access', async () => {
    const readOnlyPrincipal = runtime.authenticate(mockToken(root, 'files:read server:meta'), { allowMockToken: true });
    await expect(runtime.writeFile(readOnlyPrincipal, {
      path: path.join(root, 'blocked.txt'),
      content: 'nope',
    }, 'trace-scope')).rejects.toThrow(/files:write/);
    expect(fs.existsSync(path.join(root, 'blocked.txt'))).toBe(false);
  });

  test('workspace and wildcard scopes do not automatically authorize sensitive files', async () => {
    const sensitiveFile = path.join(root, '.env');
    fs.writeFileSync(sensitiveFile, 'TOKEN=secret');

    await expect(runtime.readFile(principal, { path: sensitiveFile }, 'trace-sensitive-default'))
      .rejects.toThrow(/sensitive_path/);
  });

  test('exact files:sensitive scope is isolated to the authorized Studio client', async () => {
    const sensitiveFile = path.join(root, '.cloudbase', 'credentials.json');
    fs.mkdirSync(path.dirname(sensitiveFile), { recursive: true });
    fs.writeFileSync(sensitiveFile, '{"token":"secret"}');
    const approved = runtime.authenticate(
      mockToken(root, 'files:read files:sensitive'),
      { allowMockToken: true },
    );
    const unapproved = runtime.authenticate(
      'mock:other-studio-client:files:read:' + root,
      { allowMockToken: true },
    );

    await expect(runtime.readFile(approved, { path: sensitiveFile }, 'trace-sensitive-approved'))
      .resolves.toEqual(expect.objectContaining({ content: '{"token":"secret"}' }));
    await expect(runtime.readFile(unapproved, { path: sensitiveFile }, 'trace-sensitive-unapproved'))
      .rejects.toThrow(/sensitive_path/);
  });

  test('ordinary files remain readable when a HOME workspace directory starts with a dot', async () => {
    const readOnly = runtime.authenticate(mockToken(root, 'files:read'), { allowMockToken: true });
    await expect(runtime.readFile(readOnly, { path: path.join(root, 'hello.txt') }, 'trace-ordinary-hidden-root'))
      .resolves.toEqual(expect.objectContaining({ content: 'line1\nline2\n' }));
  });

  test('Studio checks symlink targets for sensitivity after realpath', async () => {
    const target = path.join(root, '.env.symlink-target');
    const link = path.join(root, 'safe-looking-link');
    fs.writeFileSync(target, 'TOKEN=secret');
    fs.symlinkSync(target, link);

    await expect(runtime.readFile(principal, { path: link }, 'trace-sensitive-symlink'))
      .rejects.toThrow(/sensitive_path/);
  });

  test('write refuses final symlink and preserves target', async () => {
    const target = path.join(root, 'write-target.txt');
    const link = path.join(root, 'write-link');
    fs.writeFileSync(target, 'ORIGINAL');
    fs.symlinkSync(target, link);

    await expect(runtime.writeFile(principal, {
      path: link,
      content: 'OVERWRITTEN',
    }, 'trace-write-final-symlink')).rejects.toThrow(/symlink/i);
    expect(fs.readFileSync(target, 'utf8')).toBe('ORIGINAL');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test('delete refuses final symlink and preserves link and target', async () => {
    const target = path.join(root, 'delete-target.txt');
    const link = path.join(root, 'delete-link');
    fs.writeFileSync(target, 'KEEP');
    fs.symlinkSync(target, link);

    await expect(runtime.deleteFileNode(principal, {
      path: link,
    }, 'trace-delete-final-symlink')).rejects.toThrow(/symlink/i);
    expect(fs.readFileSync(target, 'utf8')).toBe('KEEP');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test('rename refuses symlink source without moving target', async () => {
    const target = path.join(root, 'rename-source-target.txt');
    const link = path.join(root, 'rename-source-link');
    const destination = path.join(root, 'rename-source-destination.txt');
    fs.writeFileSync(target, 'KEEP');
    fs.symlinkSync(target, link);

    await expect(runtime.renameFileNode(principal, {
      from: link,
      to: destination,
    }, 'trace-rename-symlink-source')).rejects.toThrow(/symlink/i);
    expect(fs.readFileSync(target, 'utf8')).toBe('KEEP');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(destination)).toBe(false);
  });

  test('rename rejects dangling symlink destination', async () => {
    const source = path.join(root, 'rename-dangling-source.txt');
    const destination = path.join(root, 'rename-dangling-destination');
    const missingTarget = path.join(root, 'missing-destination-target.txt');
    fs.writeFileSync(source, 'KEEP');
    fs.symlinkSync(missingTarget, destination);

    await expect(runtime.renameFileNode(principal, {
      from: source,
      to: destination,
    }, 'trace-rename-dangling-destination')).rejects.toThrow();
    expect(fs.readFileSync(source, 'utf8')).toBe('KEEP');
    expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(missingTarget)).toBe(false);
  });

  test('files:sensitive cannot bypass mutation symlink refusal', async () => {
    const target = path.join(root, '.env');
    const link = path.join(root, 'sensitive-write-link');
    fs.writeFileSync(target, 'TOKEN=ORIGINAL');
    fs.symlinkSync(target, link);
    const sensitivePrincipal = runtime.authenticate(
      mockToken(root, 'files:write files:sensitive'),
      { allowMockToken: true },
    );

    await expect(runtime.writeFile(sensitivePrincipal, {
      path: link,
      content: 'TOKEN=OVERWRITTEN',
    }, 'trace-sensitive-write-symlink')).rejects.toThrow(/symlink/i);
    expect(fs.readFileSync(target, 'utf8')).toBe('TOKEN=ORIGINAL');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test('symlink parent outside workspace remains denied', async () => {
    const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cclink-studio-outside-'));
    const linkedParent = path.join(root, 'outside-parent-link');
    fs.symlinkSync(outsideRoot, linkedParent);
    try {
      await expect(runtime.writeFile(principal, {
        path: path.join(linkedParent, 'blocked.txt'),
        content: 'blocked',
      }, 'trace-write-symlink-parent-outside')).rejects.toThrow(/outside_token_roots|Path denied/);
      await expect(runtime.createFileNode(principal, {
        path: path.join(linkedParent, 'blocked-create.txt'),
        type: 'file',
        content: 'blocked',
      }, 'trace-create-symlink-parent-outside')).rejects.toThrow(/outside_token_roots|Path denied/);
      expect(fs.existsSync(path.join(outsideRoot, 'blocked.txt'))).toBe(false);
      expect(fs.existsSync(path.join(outsideRoot, 'blocked-create.txt'))).toBe(false);
    } finally {
      fs.rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  test('create refuses a dangling final symlink', async () => {
    const target = path.join(root, 'missing-create-target.txt');
    const link = path.join(root, 'create-dangling-link');
    fs.symlinkSync(target, link);

    await expect(runtime.createFileNode(principal, {
      path: link,
      type: 'file',
      content: 'blocked',
    }, 'trace-create-dangling-symlink')).rejects.toThrow();
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
  });

  test('supports file tree, read, write, create, rename, delete, and search', async () => {
    const tree = await runtime.listFiles(principal, { path: root, limit: 2 }, 'trace-tree');
    expect(tree.items.map(item => item.name)).toContain('src');
    expect(tree.items.length).toBeLessThanOrEqual(2);
    expect(typeof tree.has_more).toBe('boolean');

    const read = await runtime.readFile(principal, { path: path.join(root, 'hello.txt'), start_line: 2 }, 'trace-read');
    expect(read.content).toBe('line2\n');

    const writePath = path.join(root, 'draft.txt');
    await expect(runtime.writeFile(principal, { path: writePath, content: 'draft', create_only: true }, 'trace-write')).resolves.toEqual(expect.objectContaining({
      ok: true,
      created: true,
      bytes_written: 5,
    }));

    const createdDir = await runtime.createFileNode(principal, { parent: root, name: 'notes', type: 'directory' }, 'trace-create');
    expect(fs.statSync(createdDir.path).isDirectory()).toBe(true);

    const renamed = await runtime.renameFileNode(principal, {
      from: writePath,
      to: path.join(root, 'notes', 'draft-renamed.txt'),
    }, 'trace-rename');
    expect(fs.existsSync(renamed.to)).toBe(true);

    const search = await runtime.searchFiles(principal, { path: root, pattern: '*.txt' }, 'trace-search');
    expect(search.results.map(item => item.name)).toEqual(expect.arrayContaining(['hello.txt', 'draft-renamed.txt']));

    const deleted = await runtime.deleteFileNode(principal, { path: renamed.to }, 'trace-delete');
    expect(deleted.deleted).toBe(true);
    expect(fs.existsSync(renamed.to)).toBe(false);
  });

  test('content search cannot probe credentials.json without files:sensitive', async () => {
    const credentialsPath = path.join(root, 'credentials.json');
    fs.writeFileSync(credentialsPath, 'SUPER_SECRET_TOKEN=leaked-via-search\n');
    let sensitiveOpenCount = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            if (targetPath === credentialsPath) sensitiveOpenCount += 1;
            return target.open(targetPath, ...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const guardedRuntime = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      allowMockToken: true,
      autoRefresh: false,
      fsPromises,
    });
    const readOnly = guardedRuntime.authenticate(mockToken(root, 'files:read'), { allowMockToken: true });

    const result = await guardedRuntime.searchFiles(readOnly, {
      path: root,
      pattern: 'SUPER_SECRET_TOKEN',
      content: true,
    }, 'trace-search-sensitive-file');

    expect(result.results).toEqual([]);
    expect(sensitiveOpenCount).toBe(0);
  });

  test('content search prunes non-dot sensitive directories such as Keychains', async () => {
    const keychainsDir = path.join(root, 'Keychains');
    fs.mkdirSync(keychainsDir);
    fs.writeFileSync(path.join(keychainsDir, 'login.keychain-db'), 'KEYCHAIN_SECRET_MARKER\n');
    let keychainsReadCount = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'readdir') {
          return async (targetPath, ...args) => {
            if (targetPath === keychainsDir) keychainsReadCount += 1;
            return target.readdir(targetPath, ...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const guardedRuntime = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      allowMockToken: true,
      autoRefresh: false,
      fsPromises,
    });
    const readOnly = guardedRuntime.authenticate(mockToken(root, 'files:read'), { allowMockToken: true });

    const result = await guardedRuntime.searchFiles(readOnly, {
      path: root,
      pattern: 'KEYCHAIN_SECRET_MARKER',
      content: true,
    }, 'trace-search-sensitive-directory');

    expect(result.results).toEqual([]);
    expect(keychainsReadCount).toBe(0);
  });

  test('files:sensitive search can access the same files', async () => {
    const credentialsPath = path.join(root, 'credentials.json');
    const keychainsDir = path.join(root, 'Keychains');
    fs.writeFileSync(credentialsPath, 'SUPER_SECRET_TOKEN=approved\n');
    fs.mkdirSync(keychainsDir);
    fs.writeFileSync(path.join(keychainsDir, 'login.keychain-db'), 'KEYCHAIN_SECRET_MARKER\n');
    const approved = runtime.authenticate(
      mockToken(root, 'files:read files:sensitive'),
      { allowMockToken: true },
    );

    const credentials = await runtime.searchFiles(approved, {
      path: root,
      pattern: 'SUPER_SECRET_TOKEN',
      content: true,
    }, 'trace-search-sensitive-approved-file');
    const keychain = await runtime.searchFiles(approved, {
      path: root,
      pattern: 'KEYCHAIN_SECRET_MARKER',
      content: true,
    }, 'trace-search-sensitive-approved-directory');

    expect(credentials.results).toEqual([
      expect.objectContaining({ path: credentialsPath, match: 'content' }),
    ]);
    expect(keychain.results).toEqual([
      expect.objectContaining({ path: path.join(keychainsDir, 'login.keychain-db'), match: 'content' }),
    ]);
  });

  test('list pagination excludes sensitive entries before cursor/count calculation', async () => {
    const listingDir = path.join(root, 'listing');
    fs.mkdirSync(listingDir);
    fs.writeFileSync(path.join(listingDir, 'a.txt'), 'a');
    fs.writeFileSync(path.join(listingDir, 'credentials.json'), 'secret');
    fs.mkdirSync(path.join(listingDir, 'Keychains'));
    fs.writeFileSync(path.join(listingDir, 'z.txt'), 'z');
    const readOnly = runtime.authenticate(mockToken(root, 'files:read'), { allowMockToken: true });

    const first = await runtime.listFiles(readOnly, {
      path: listingDir,
      cursor: 0,
      limit: 1,
    }, 'trace-list-sensitive-first');
    const second = await runtime.listFiles(readOnly, {
      path: listingDir,
      cursor: first.next_cursor,
      limit: 1,
    }, 'trace-list-sensitive-second');

    expect(first).toMatchObject({ total_count: 2, has_more: true, next_cursor: 1 });
    expect(first.items.map(item => item.name)).toEqual(['a.txt']);
    expect(second).toMatchObject({ total_count: 2, has_more: false });
    expect(second.items.map(item => item.name)).toEqual(['z.txt']);
  });

  test('recursive delete rejects an ordinary parent containing .ssh and credentials.json', async () => {
    const projectDir = path.join(root, 'delete-sensitive-project');
    fs.mkdirSync(path.join(projectDir, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.ssh', 'id_ed25519'), 'private-key');
    fs.writeFileSync(path.join(projectDir, 'credentials.json'), 'secret');
    const writeOnly = runtime.authenticate(mockToken(root, 'files:write'), { allowMockToken: true });

    await expect(runtime.deleteFileNode(writeOnly, {
      path: projectDir,
      recursive: true,
    }, 'trace-delete-sensitive-parent')).rejects.toThrow(/sensitive_path/);
  });

  test('sensitive subtree survives rejected delete', async () => {
    const projectDir = path.join(root, 'surviving-sensitive-project');
    const privateKey = path.join(projectDir, '.ssh', 'id_ed25519');
    const credentialsPath = path.join(projectDir, 'credentials.json');
    fs.mkdirSync(path.dirname(privateKey), { recursive: true });
    fs.writeFileSync(privateKey, 'private-key');
    fs.writeFileSync(credentialsPath, 'secret');
    const writeOnly = runtime.authenticate(mockToken(root, 'files:write'), { allowMockToken: true });

    await expect(runtime.deleteFileNode(writeOnly, {
      path: projectDir,
      recursive: true,
    }, 'trace-delete-sensitive-survival')).rejects.toThrow(/sensitive_path/);
    expect(fs.existsSync(projectDir)).toBe(true);
    expect(fs.readFileSync(privateKey, 'utf8')).toBe('private-key');
    expect(fs.readFileSync(credentialsPath, 'utf8')).toBe('secret');
  });

  test('recursive delete counts hidden entries toward the hard limit', async () => {
    const projectDir = path.join(root, 'delete-hidden-limit');
    fs.mkdirSync(projectDir);
    fs.writeFileSync(path.join(projectDir, 'survives.txt'), 'x');
    const hiddenEntries = Array.from({ length: 10001 }, (_, index) => ({
      name: `.hidden-entry-${index}`,
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
    }));
    let removed = false;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'readdir') {
          return async (targetPath, ...args) => targetPath === projectDir
            ? hiddenEntries
            : target.readdir(targetPath, ...args);
        }
        if (property === 'realpath') {
          return async targetPath => targetPath.startsWith(projectDir + path.sep)
            ? targetPath
            : target.realpath(targetPath);
        }
        if (property === 'rm') {
          return async (...args) => {
            removed = true;
            return target.rm(...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const guardedRuntime = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      allowMockToken: true,
      autoRefresh: false,
      fsPromises,
    });
    const writeOnly = guardedRuntime.authenticate(mockToken(root, 'files:write'), { allowMockToken: true });

    await expect(guardedRuntime.deleteFileNode(writeOnly, {
      path: projectDir,
      recursive: true,
    }, 'trace-delete-hidden-limit')).rejects.toThrow(/too many entries/i);
    expect(removed).toBe(false);
    expect(fs.existsSync(path.join(projectDir, 'survives.txt'))).toBe(true);
  });

  test('directory rename cannot bypass sensitive descendant policy', async () => {
    const sourceDir = path.join(root, 'rename-sensitive-project');
    const targetDir = path.join(root, 'renamed-sensitive-project');
    fs.mkdirSync(sourceDir);
    fs.writeFileSync(path.join(sourceDir, 'credentials.json'), 'secret');
    const writeOnly = runtime.authenticate(mockToken(root, 'files:write'), { allowMockToken: true });

    await expect(runtime.renameFileNode(writeOnly, {
      from: sourceDir,
      to: targetDir,
    }, 'trace-rename-sensitive-parent')).rejects.toThrow(/sensitive_path/);
    expect(fs.existsSync(sourceDir)).toBe(true);
    expect(fs.existsSync(targetDir)).toBe(false);
  });

  test('supports mkdirp-style nested writes without bypassing workspace roots', async () => {
    const nestedFile = path.join(root, 'deep', 'nested', 'draft.md');
    const written = await runtime.writeFile(principal, {
      path: nestedFile,
      content: 'nested',
      mkdirp: true,
      create_only: true,
    }, 'trace-mkdirp-write');
    expect(written).toEqual(expect.objectContaining({
      ok: true,
      created: true,
      bytes_written: 6,
    }));
    expect(fs.readFileSync(nestedFile, 'utf8')).toBe('nested');

    const recursiveDir = path.join(root, 'deep', 'another', 'branch');
    const created = await runtime.createFileNode(principal, {
      path: recursiveDir,
      type: 'directory',
      recursive: true,
    }, 'trace-recursive-dir');
    expect(fs.statSync(created.path).isDirectory()).toBe(true);
  });

  test('slow Studio directory I/O does not block capability responses', async () => {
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
    const slowRuntime = new CCLinkStudioRemoteRuntime({
      runtimeRegistry: runtime.runtimeRegistry,
      autoRefresh: false,
      workspaceRoot: root,
      allowMockToken: true,
      fsPromises,
    });
    const slowPrincipal = slowRuntime.authenticate(mockToken(root), { allowMockToken: true });
    const pendingTree = slowRuntime.listFiles(slowPrincipal, { path: root }, 'trace-slow-tree');
    await readStarted;

    const capability = slowRuntime.capabilityProbe(slowPrincipal, 'trace-while-file-slow');
    expect(capability).toEqual(expect.objectContaining({
      ok: true,
      trace_id: 'trace-while-file-slow',
    }));

    releaseRead();
    await expect(pendingTree).resolves.toEqual(expect.objectContaining({ ok: true }));
  });

  test('Studio 100k-entry pagination keeps event-loop lag below 500ms', async () => {
    const entries = Array.from({ length: 100000 }, (_, index) => ({
      name: `remote-${String(99999 - index).padStart(5, '0')}.txt`,
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
    }));
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'readdir') return async () => entries;
        if (property === 'stat') {
          return async targetPath => targetPath === root
            ? { isDirectory: () => true }
            : { size: 1 };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const largeRuntime = new CCLinkStudioRemoteRuntime({
      autoRefresh: false,
      workspaceRoot: root,
      allowMockToken: true,
      fsPromises,
    });
    const largePrincipal = largeRuntime.authenticate(mockToken(root), { allowMockToken: true });
    let worstLag = 0;
    let lastTick = Date.now();
    const ticker = setInterval(() => {
      const now = Date.now();
      worstLag = Math.max(worstLag, now - lastTick);
      lastTick = now;
    }, 10);

    let response;
    try {
      response = await largeRuntime.listFiles(largePrincipal, {
        path: root,
        cursor: 0,
        limit: 100,
      }, 'trace-studio-100k');
    } finally {
      clearInterval(ticker);
    }

    expect(response).toEqual(expect.objectContaining({
      ok: true,
      total_count: 100000,
      has_more: true,
    }));
    expect(response.items).toHaveLength(100);
    expect(worstLag).toBeLessThan(500);
  }, 15000);

  test('runs terminal single command through existing TerminalBridge safety policy', async () => {
    const ok = await runtime.runTerminalCommand(principal, { cwd: root, command: 'ls', request_id: 'term-ok' }, 'trace-term');
    expect(ok.ok).toBe(true);
    expect(ok.exit_code).toBe(0);
    expect(ok.output).toContain('hello.txt');

    const denied = await runtime.runTerminalCommand(principal, { cwd: root, command: 'rm hello.txt', request_id: 'term-deny' }, 'trace-term-deny');
    expect(denied.exit_code).toBe(-1);
    expect(denied.output).toContain('命令被拒绝');
    expect(fs.existsSync(path.join(root, 'hello.txt'))).toBe(true);
  });

  test('maps runtime IM events to CCLink Studio event names', () => {
    expect(mapImEventToRemoteEvent('agent_text', { content: 'hi' })).toMatchObject({ type: 'text', text: 'hi' });
    expect(mapImEventToRemoteEvent('agent_status', { status: 'thinking' })).toMatchObject({ type: 'thinking' });
    expect(mapImEventToRemoteEvent('agent_tool', {
      tool: 'Write',
      tool_use_id: 'tool-1',
      requires_approval: true,
      state: 'pending',
    })).toMatchObject({ type: 'approval_request', tool_use_id: 'tool-1' });
    expect(mapImEventToRemoteEvent('agent_tool', {
      tool: 'command_execution',
      codex_item_type: 'command_execution',
      state: 'executing',
      input: { command: 'npm test' },
    })).toMatchObject({ type: 'command_started', command: 'npm test' });
    expect(mapImEventToRemoteEvent('agent_tool', {
      tool: 'file_change',
      codex_item_type: 'file_change',
      state: 'completed',
      input: { changes: [{ path: '/tmp/a.txt', kind: 'add' }] },
    })).toMatchObject({ type: 'file_change_completed', changes: [{ path: '/tmp/a.txt', kind: 'add' }] });
  });

  test('checks protocol compatibility with concrete reasons', () => {
    expect(protocolCompatibilityCheck({ protocol_version: 1, min_protocol_version: 1 })).toMatchObject({
      compatible: true,
      selected_protocol_version: 1,
    });
    expect(protocolCompatibilityCheck({ protocol_version: 0, min_protocol_version: 0 })).toMatchObject({
      compatible: false,
      reason: 'missing_protocol_version',
    });
    expect(protocolCompatibilityCheck({ protocol_version: 1, min_protocol_version: 99 })).toMatchObject({
      compatible: false,
      reason: 'agent_too_old',
    });
  });
});
