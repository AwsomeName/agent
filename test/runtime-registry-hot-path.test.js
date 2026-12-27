const fs = require('fs');
const childProcess = require('child_process');
const os = require('os');
const path = require('path');
const { RuntimeRegistry } = require('../src/runtime-registry');
const { RuntimeBridge } = require('../src/runtime-bridge');
const { collectServerMeta } = require('../src/server-info');
const { createAgentMessageRouter } = require('../src/agent-message-router');
const { CCLinkStudioRemoteRuntime } = require('../src/cclink-studio-remote');
const { REMOTE_ERROR_CODES, RemoteProtocolError } = require('../src/remote-protocol');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function runtimeDescriptor(id, command, options = {}) {
  const preflight = options.preflight || {
    ok: true,
    version: `${id} 1.0`,
    resolved_path: command,
  };
  const descriptor = {
    id,
    command,
    commandSource: 'utility_worker',
    resolvedPath: command,
    binaryCandidates: [],
    preflight,
    metadata: {
      id,
      label: id,
      command,
      command_source: 'utility_worker',
      command_resolved_path: command,
      version: preflight.version || '',
      preflight_ok: preflight.ok,
      preflight_error: preflight.ok ? '' : preflight.message,
      capabilities: { streaming: true, runtime_select: true },
    },
  };
  if (id === 'claude_code') {
    descriptor.adapterInfo = {
      adapter: 'sdk',
      status: 'primary',
      reason: 'worker_test',
      legacyCli: false,
      deprecated: false,
    };
    descriptor.envSummary = {};
  } else if (id.startsWith('codex')) {
    descriptor.settings = {
      model: 'gpt-5.5',
      sandbox: 'read-only',
      warnings: [],
    };
  }
  return descriptor;
}

function fakeRuntime(id, command, options = {}) {
  const bridge = options.bridge || { handleUserText: jest.fn(async () => {}) };
  return {
    id,
    label: id,
    command,
    version: '',
    meta: options.meta || jest.fn(() => {
      throw new Error('runtime.meta must not run on the main thread');
    }),
    applyDiscovery(discovery) {
      this.command = discovery.command;
    },
    bridgeCacheKey: () => id,
    createBridge: jest.fn(() => bridge),
  };
}

describe('RuntimeRegistry production hot path', () => {
  test('constructor and 1000 snapshots never invoke runtime factory or metadata', () => {
    const seeded = fakeRuntime('claude_code', '/old/claude');
    const runtimeFactory = jest.fn(() => {
      throw new Error('runtime factory reached the main-thread hot path');
    });
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code', 'codex_cli_direct'],
      defaultRuntime: seeded,
      runtimeFactory,
      logger: { warn: jest.fn() },
    });

    const first = registry.snapshot();
    for (let index = 0; index < 1000; index += 1) {
      expect(registry.snapshot()).toBe(first);
    }

    expect(runtimeFactory).not.toHaveBeenCalled();
    expect(seeded.meta).not.toHaveBeenCalled();
    expect(first.diagnostics.map(item => item.id)).toEqual(['claude_code', 'codex_cli_direct']);
  });

  test('snapshot and server_meta use the old in-memory snapshot when runtime metadata throws', () => {
    const seeded = fakeRuntime('claude_code', '/old/claude');
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntime: seeded,
      runtimeFactory: jest.fn(() => {
        throw new Error('factory must not run');
      }),
    });

    const snapshot = registry.snapshot();
    const meta = collectServerMeta({
      agentID: 'agent-hot-path',
      runtimeSnapshot: snapshot,
      homeDir: os.homedir(),
      diagnosticWorkspace: { name: 'Diagnostic', path: os.homedir(), kind: 'diagnostic' },
      skillInventory: { version: 1, roots: [], skills: [] },
    });

    expect(meta.runtime_inventory.refresh_state).toBe('pending');
    expect(seeded.meta).not.toHaveBeenCalled();
  });

  test('snapshot and server_meta ignore throwing synchronous discovery APIs', () => {
    const seeded = fakeRuntime('claude_code', '/old/claude');
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntime: seeded,
      runtimeFactory: jest.fn(),
    });
    const readFileSync = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('readFileSync reached hot path');
    });
    const accessSync = jest.spyOn(fs, 'accessSync').mockImplementation(() => {
      throw new Error('accessSync reached hot path');
    });
    const execFileSync = jest.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
      throw new Error('execFileSync reached hot path');
    });

    try {
      const snapshot = registry.snapshot();
      for (let index = 0; index < 1000; index += 1) expect(registry.snapshot()).toBe(snapshot);
      expect(() => collectServerMeta({
        agentID: 'agent-sync-guard',
        runtimeSnapshot: snapshot,
        homeDir: os.homedir(),
        diagnosticWorkspace: { name: 'Diagnostic', path: os.homedir(), kind: 'diagnostic' },
        skillInventory: { version: 1, roots: [], skills: [] },
      })).not.toThrow();
      expect(readFileSync).not.toHaveBeenCalled();
      expect(accessSync).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();
      expect(seeded.meta).not.toHaveBeenCalled();
    } finally {
      readFileSync.mockRestore();
      accessSync.mockRestore();
      execFileSync.mockRestore();
    }
  });

  test('refresh is singleflight and atomically replaces runtimes after worker discovery', async () => {
    const discovery = deferred();
    const oldClaude = fakeRuntime('claude_code', '/old/claude');
    const created = [];
    const runtimeFactory = jest.fn((id, descriptor) => {
      const runtime = fakeRuntime(id, descriptor.command);
      created.push(runtime);
      return runtime;
    });
    const loadDiscovery = jest.fn(() => discovery.promise);
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code', 'codex_cli_direct'],
      defaultRuntime: oldClaude,
      runtimeFactory,
      loadDiscovery,
      now: () => 12345,
    });

    const refreshA = registry.refresh();
    const refreshB = registry.refresh();
    expect(loadDiscovery).toHaveBeenCalledTimes(1);
    expect(registry.get('claude_code')).toBe(oldClaude);
    expect(registry.get('codex_cli_direct')).toBeNull();
    expect(registry.snapshot().refresh_state).toBe('refreshing');

    discovery.resolve([
      runtimeDescriptor('claude_code', '/new/claude'),
      runtimeDescriptor('codex_cli_direct', '/new/codex'),
    ]);
    const [snapshotA, snapshotB] = await Promise.all([refreshA, refreshB]);

    expect(snapshotA).toBe(snapshotB);
    expect(runtimeFactory).toHaveBeenCalledTimes(2);
    expect(registry.get('claude_code')).toBe(created[0]);
    expect(registry.get('claude_code')).not.toBe(oldClaude);
    expect(registry.get('codex_cli_direct')).toBe(created[1]);
    expect(oldClaude.command).toBe('/old/claude');
    expect(snapshotA).toEqual(expect.objectContaining({
      refresh_state: 'ready',
      checked_at: 12345,
      stale: false,
      error: '',
    }));
  });

  test('failed worker refresh preserves the runtime map and marks the old snapshot stale', async () => {
    const oldClaude = fakeRuntime('claude_code', '/old/claude');
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntime: oldClaude,
      runtimeFactory: jest.fn(),
      loadDiscovery: jest.fn(async () => {
        throw new Error('utility worker crashed');
      }),
    });

    await expect(registry.refresh()).rejects.toThrow('utility worker crashed');
    expect(registry.get('claude_code')).toBe(oldClaude);
    expect(registry.snapshot()).toEqual(expect.objectContaining({
      refresh_state: 'error',
      stale: true,
      error: 'utility worker crashed',
    }));
  });

  test('failed configuration refresh preserves the last ready runtime and complete diagnostics', async () => {
    const loadDiscovery = jest.fn()
      .mockResolvedValueOnce([runtimeDescriptor('claude_code', '/worker/claude-v1')])
      .mockRejectedValueOnce(new Error('new config discovery failed'));
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      runtimeFactory: (id, descriptor) => fakeRuntime(id, descriptor.command),
      loadDiscovery,
    });
    const readyV1 = await registry.refresh();
    const runtimeV1 = registry.get('claude_code');

    await expect(registry.refresh()).rejects.toThrow('new config discovery failed');

    expect(registry.get('claude_code')).toBe(runtimeV1);
    expect(registry.get('claude_code').command).toBe('/worker/claude-v1');
    expect(registry.snapshot().diagnostics.map(item => item.id))
      .toEqual(readyV1.diagnostics.map(item => item.id));
    expect(registry.snapshot()).toEqual(expect.objectContaining({
      refresh_state: 'error',
      stale: true,
      error: 'new config discovery failed',
    }));
  });

  test('a hung worker refresh does not block snapshots or the event loop', async () => {
    const discovery = deferred();
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntime: fakeRuntime('claude_code', '/old/claude'),
      runtimeFactory: jest.fn(),
      loadDiscovery: jest.fn(() => discovery.promise),
    });
    const refresh = registry.refresh();

    const tick = new Promise(resolve => setImmediate(resolve));
    const snapshot = registry.snapshot();
    await tick;

    expect(snapshot.refresh_state).toBe('refreshing');
    expect(registry.snapshot()).toBe(snapshot);
    discovery.reject(new Error('worker timeout'));
    await expect(refresh).rejects.toThrow('worker timeout');
  });

  test('worker failure can be retried without main-thread runtime construction', async () => {
    const runtimeFactory = jest.fn((id, descriptor) => fakeRuntime(id, descriptor.command));
    const loadDiscovery = jest.fn()
      .mockRejectedValueOnce(new Error('worker exited'))
      .mockResolvedValueOnce([runtimeDescriptor('claude_code', '/worker/claude')]);
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      runtimeFactory,
      loadDiscovery,
      logger: { warn: jest.fn() },
    });

    await expect(registry.refresh()).rejects.toThrow('worker exited');
    expect(runtimeFactory).not.toHaveBeenCalled();
    await expect(registry.refresh()).resolves.toEqual(expect.objectContaining({ refresh_state: 'ready' }));
    expect(loadDiscovery).toHaveBeenCalledTimes(2);
    expect(runtimeFactory).toHaveBeenCalledTimes(1);
  });

  test('1000 user_text calls reuse the registered runtime without factory work', async () => {
    const runtime = fakeRuntime('claude_code', '/worker/claude');
    const runtimeFactory = jest.fn();
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntime: runtime,
      runtimeFactory,
    });
    const bridge = new RuntimeBridge({}, { runtimeRegistry: registry, runtime });

    for (let index = 0; index < 1000; index += 1) {
      await bridge.handleUserText('client', `message-${index}`, 'session', { runtime: 'claude_code' });
    }

    expect(runtimeFactory).not.toHaveBeenCalled();
    expect(runtime.createBridge).toHaveBeenCalledTimes(1);
  });

  test('new messages use the atomically replaced runtime after a configuration refresh', async () => {
    const firstBridge = { handleUserText: jest.fn(async () => {}) };
    const secondBridge = { handleUserText: jest.fn(async () => {}) };
    const discoveries = [
      [runtimeDescriptor('claude_code', '/worker/claude-v1')],
      [runtimeDescriptor('claude_code', '/worker/claude-v2')],
    ];
    let factoryCall = 0;
    const runtimeFactory = jest.fn((id, discovery) => fakeRuntime(id, discovery.command, {
      bridge: factoryCall++ === 0 ? firstBridge : secondBridge,
    }));
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      runtimeFactory,
      loadDiscovery: jest.fn(async () => discoveries.shift()),
    });

    await registry.refresh();
    const runtimeV1 = registry.get('claude_code');
    const bridge = new RuntimeBridge({}, { runtimeRegistry: registry });
    await bridge.handleUserText('client', 'before', 'session', { runtime: 'claude_code' });

    await registry.refresh();
    const runtimeV2 = registry.get('claude_code');
    await bridge.handleUserText('client', 'after', 'session', { runtime: 'claude_code' });

    expect(runtimeV2).not.toBe(runtimeV1);
    expect(firstBridge.handleUserText).toHaveBeenCalledTimes(1);
    expect(secondBridge.handleUserText).toHaveBeenCalledTimes(1);
  });

  test('unchanged configuration refresh reuses one bridge instead of growing the bridge map', async () => {
    const runtimes = [];
    const runtimeFactory = jest.fn((id, discovery) => {
      const runtime = fakeRuntime(id, discovery.command);
      runtimes.push(runtime);
      return runtime;
    });
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      runtimeFactory,
      loadDiscovery: async () => [runtimeDescriptor('claude_code', '/worker/stable-claude')],
    });

    await registry.refresh();
    const bridge = new RuntimeBridge({}, { runtimeRegistry: registry });
    await bridge.handleUserText('client', 'before', 'session', { runtime: 'claude_code' });
    await registry.refresh();
    await bridge.handleUserText('client', 'after', 'session', { runtime: 'claude_code' });

    expect(runtimes).toHaveLength(2);
    expect(runtimes[0]).not.toBe(runtimes[1]);
    expect(runtimes[0].createBridge).toHaveBeenCalledTimes(1);
    expect(runtimes[1].createBridge).not.toHaveBeenCalled();
    expect(bridge.bridges.size).toBe(1);
  });

  test('phone server_meta, capability_probe, and agent_probe use Registry memory only', async () => {
    const runtime = fakeRuntime('claude_code', '/worker/claude');
    runtime.createBridge = jest.fn(captureIM => ({
      async handleUserText(from) {
        await captureIM.sendCustomMessage(from, 'agent_text', { content: 'OK' });
        await captureIM.sendCustomMessage(from, 'stream_end', { exit_code: 0 });
      },
      killAll: jest.fn(async () => {}),
    }));
    const runtimeFactory = jest.fn(() => runtime);
    const registry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntimeID: 'claude_code',
      runtimeFactory,
      loadDiscovery: async () => [runtimeDescriptor('claude_code', '/worker/claude')],
    });
    await registry.refresh();
    const routerRuntime = {
      id: 'claude_code',
      meta: jest.fn(() => registry.status('claude_code')),
      createBridge: (...args) => registry.get('claude_code').createBridge(...args),
    };
    const imClient = {
      userID: 'agent-hot-path',
      sendCustomMessage: jest.fn(async () => 'message-id'),
    };
    const router = createAgentMessageRouter({
      imClient,
      bridge: new RuntimeBridge(imClient, { runtimeRegistry: registry }),
      sessions: { get: () => null },
      runtime: routerRuntime,
      runtimeRegistry: registry,
      fileService: {},
      config: { agentUserID: 'agent-hot-path' },
    });

    await router.handle('client-hot-path', {
      cc_type: 'server_meta_request',
      request_id: 'req-hot-meta',
    });
    await router.handle('client-hot-path', {
      cc_type: 'capability_probe_request',
      request_id: 'req-hot-capability',
    });
    await router.handle('client-hot-path', {
      cc_type: 'agent_probe_request',
      request_id: 'req-hot-agent-probe',
      probe_id: 'probe-hot-agent',
    });

    expect(runtimeFactory).toHaveBeenCalledTimes(1);
    expect(runtime.meta).not.toHaveBeenCalled();
    expect(routerRuntime.meta).toHaveBeenCalledTimes(1);
    expect(imClient.sendCustomMessage).toHaveBeenCalledWith(
      'client-hot-path',
      'agent_probe_result',
      expect.objectContaining({ success: true, request_id: 'req-hot-agent-probe' })
    );
  });
});

describe('CCLink Studio runtime Registry boundary', () => {
  let root;
  let principal;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.homedir(), '.cclink-runtime-hot-path-'));
    principal = {
      clientId: 'studio-client',
      scopes: ['runtime:run'],
      workspaceRoots: [root],
    };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.each([
    ['pending', { ok: false, pending: true, code: 'RUNTIME_STATUS_PENDING', message: 'checking' }],
    ['unavailable', { ok: false, pending: false, code: 'RUNTIME_UNAVAILABLE', message: 'missing' }],
  ])('runtime.session rejects a %s runtime without executing it', async (_name, availability) => {
    const runtime = fakeRuntime('claude_code', '/fake/claude', {
      bridge: { handleUserText: jest.fn(async () => {}) },
    });
    const registry = {
      defaultRuntimeID: 'claude_code',
      snapshot: () => ({ refresh_state: 'pending', diagnostics: [] }),
      availability: jest.fn(() => availability),
      get: jest.fn(() => runtime),
      refresh: jest.fn(),
    };
    const studio = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      runtimeRegistry: registry,
      autoRefresh: false,
    });

    await expect(studio.runRuntimeSession(principal, {
      runtime: 'claude_code',
      workspace_path: root,
      prompt: 'hello',
    }, `trace-${_name}`)).rejects.toEqual(expect.objectContaining({
      name: 'RemoteProtocolError',
      code: REMOTE_ERROR_CODES.RUNTIME_UNAVAILABLE,
    }));
    expect(runtime.createBridge).not.toHaveBeenCalled();
  });

  test('runtime.session rejects an unknown runtime without createRuntime fallback', async () => {
    const registry = {
      defaultRuntimeID: 'claude_code',
      snapshot: () => ({ refresh_state: 'ready', diagnostics: [] }),
      availability: jest.fn(() => ({
        ok: false,
        pending: false,
        code: 'UNSUPPORTED_RUNTIME',
        message: 'Unsupported runtime: unknown-runtime',
      })),
      get: jest.fn(() => null),
      refresh: jest.fn(),
    };
    const studio = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      runtimeRegistry: registry,
      autoRefresh: false,
    });

    await expect(studio.runRuntimeSession(principal, {
      runtime: 'unknown-runtime',
      workspace_path: root,
      prompt: 'hello',
    }, 'trace-unknown')).rejects.toBeInstanceOf(RemoteProtocolError);
    expect(registry.get).not.toHaveBeenCalled();
  });

  test('default Studio registry is wired to Utility Worker discovery without factory fallback', () => {
    const supervisor = { run: jest.fn() };
    const runtimeFactory = jest.fn(() => {
      throw new Error('main-thread runtime factory must not run');
    });
    const studio = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      utilityWorkerSupervisor: supervisor,
      runtimeFactory,
      autoRefresh: false,
    });

    expect(studio.runtimeRegistry.loadDiscovery).toEqual(expect.any(Function));
    expect(runtimeFactory).not.toHaveBeenCalled();
    expect(supervisor.run).not.toHaveBeenCalled();
    expect(studio.runtimeRegistry.snapshot().refresh_state).toBe('pending');
  });

  test('Studio server_meta remains responsive while Utility Worker discovery is hung', async () => {
    const discovery = deferred();
    const supervisor = { run: jest.fn(() => discovery.promise) };
    const runtimeFactory = jest.fn(() => {
      throw new Error('factory must wait for complete Worker discovery');
    });
    const studio = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      utilityWorkerSupervisor: supervisor,
      runtimeFactory,
    });
    const serverPrincipal = { ...principal, scopes: ['server:meta'] };

    // Auto-refresh starts a separate asynchronous terminal probe. Drain it before Jest teardown.
    const result = studio.serverMeta(serverPrincipal, 'trace-studio-hung-worker');

    expect(result.ok).toBe(true);
    expect(result.server_meta.runtime_inventory.refresh_state).toBe('refreshing');
    expect(runtimeFactory).not.toHaveBeenCalled();
    discovery.reject(new Error('worker timeout'));
    await studio.shutdown();
    await new Promise(resolve => setImmediate(resolve));
    expect(studio.runtimeRegistry.snapshot()).toEqual(expect.objectContaining({
      refresh_state: 'error',
      stale: true,
    }));
  });
});
