const os = require('os');
const { RuntimeRegistry } = require('../src/runtime-registry');
const { RuntimeBridge } = require('../src/runtime-bridge');
const { collectServerMeta } = require('../src/server-info');
const { handleSessionCreate } = require('../src/session-handler');
const { createAgentMessageRouter } = require('../src/agent-message-router');

function fakeRuntime(id, command) {
  return {
    id,
    label: id,
    command,
    version: '',
    meta: jest.fn(() => {
      throw new Error('RuntimeRegistry must not call runtime.meta');
    }),
    bridgeCacheKey: () => id,
    createBridge: () => ({ handleUserText: jest.fn(async () => {}) }),
  };
}

function descriptor(id, command, options = {}) {
  const preflight = options.preflight || {
    ok: true,
    version: `${id} 1.0`,
    resolved_path: command,
  };
  const result = {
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
      command_resolved_path: command,
      version: preflight.version || '',
      preflight_ok: preflight.ok,
      preflight_error: preflight.ok ? '' : preflight.message,
      capabilities: { streaming: true, runtime_select: true },
    },
  };
  if (id === 'claude_code') {
    result.adapterInfo = {
      adapter: 'sdk',
      status: 'primary',
      reason: 'worker_test',
      legacyCli: false,
      deprecated: false,
    };
    result.envSummary = {};
  } else if (id.startsWith('codex')) {
    result.settings = { model: 'gpt-5.5', sandbox: 'read-only', warnings: [] };
  }
  return result;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function registryWith(options = {}) {
  const runtimeIDs = options.runtimeIDs || ['claude_code'];
  return new RuntimeRegistry({
    runtimeIDs,
    defaultRuntimeID: options.defaultRuntimeID || runtimeIDs[0],
    runtimeFactory: options.runtimeFactory || ((id, discovery) => fakeRuntime(id, discovery.command)),
    loadDiscovery: options.loadDiscovery || (async () => runtimeIDs.map(id => descriptor(id, `/fake/${id}`))),
    now: options.now,
    staleAfterMs: options.staleAfterMs,
    logger: options.logger,
  });
}

describe('RuntimeRegistry', () => {
  test('starts with a non-blocking pending snapshot without constructing runtimes', () => {
    const runtimeFactory = jest.fn();
    const loadDiscovery = jest.fn();
    const registry = registryWith({ runtimeFactory, loadDiscovery });

    expect(runtimeFactory).not.toHaveBeenCalled();
    expect(loadDiscovery).not.toHaveBeenCalled();
    expect(registry.snapshot()).toEqual(expect.objectContaining({
      refresh_state: 'pending',
      checked_at: null,
      defaultRuntime: expect.objectContaining({
        id: 'claude_code',
        runtime_state: 'checking',
        preflight_pending: true,
      }),
      availableRuntimes: [],
    }));
    expect(registry.availability('claude_code')).toEqual(expect.objectContaining({
      ok: false,
      pending: true,
      code: 'RUNTIME_STATUS_PENDING',
    }));
  });

  test('snapshot is an O(1) immutable memory read and stale transition does not call factory or metadata', async () => {
    jest.useFakeTimers();
    let now = 1000;
    const runtime = fakeRuntime('claude_code', '/fake/claude');
    const runtimeFactory = jest.fn(() => runtime);
    const registry = registryWith({
      runtimeFactory,
      staleAfterMs: 50,
      now: () => now,
      loadDiscovery: async () => [descriptor('claude_code', '/fake/claude')],
    });

    const ready = await registry.refresh();
    expect(runtimeFactory).toHaveBeenCalledTimes(1);
    expect(runtime.meta).not.toHaveBeenCalled();
    expect(Object.isFrozen(ready)).toBe(true);
    expect(Object.isFrozen(ready.diagnostics)).toBe(true);

    now += 51;
    await jest.advanceTimersByTimeAsync(51);
    const staleA = registry.snapshot();
    const staleB = registry.snapshot();
    expect(staleA).toBe(staleB);
    expect(staleA.stale).toBe(true);
    expect(runtimeFactory).toHaveBeenCalledTimes(1);
    expect(runtime.meta).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  test('returns the old complete snapshot while one deduplicated Worker refresh is running', async () => {
    const discovery = deferred();
    const loadDiscovery = jest.fn(() => discovery.promise);
    const registry = registryWith({ loadDiscovery });

    const refreshA = registry.refresh();
    const refreshB = registry.refresh();
    const during = registry.snapshot();
    expect(loadDiscovery).toHaveBeenCalledTimes(1);
    expect(during.refresh_state).toBe('refreshing');
    expect(during.defaultRuntime.runtime_state).toBe('checking');

    discovery.resolve([descriptor('claude_code', '/fake/claude')]);
    const [snapshotA, snapshotB] = await Promise.all([refreshA, refreshB]);
    expect(snapshotA).toBe(snapshotB);
    expect(loadDiscovery).toHaveBeenCalledTimes(1);
  });

  test('publishes all Worker-discovered runtime aliases in one snapshot', async () => {
    const runtimeIDs = ['claude_code', 'codex', 'codex_cli_sandbox', 'codex_cli_direct'];
    const registry = registryWith({ runtimeIDs, now: () => 12345 });
    const snapshot = await registry.refresh();

    expect(snapshot.refresh_state).toBe('ready');
    expect(snapshot.checked_at).toBe(12345);
    expect(snapshot.availableRuntimes.map(meta => meta.id)).toEqual(runtimeIDs);
    expect(snapshot.diagnostics.filter(meta => meta.command.includes('codex'))).toHaveLength(3);
  });

  test('RuntimeBridge reuses registry runtime instances on every message', async () => {
    const runtimeFactory = jest.fn((id, discovery) => ({
      ...fakeRuntime(id, discovery.command),
      createBridge: () => ({ handleUserText: jest.fn(async () => {}) }),
    }));
    const registry = registryWith({ runtimeFactory });
    await registry.refresh();
    const bridge = new RuntimeBridge({}, { runtimeRegistry: registry });

    await bridge.handleUserText('client', 'one', 'session', { runtime: 'claude_code' });
    await bridge.handleUserText('client', 'two', 'session', { runtime: 'claude_code' });

    expect(runtimeFactory).toHaveBeenCalledTimes(1);
    expect(registry.get('claude_code')).toBe(bridge.defaultRuntime);
  });

  test('RuntimeBridge never falls back to synchronous runtime construction on registry miss', async () => {
    const runtime = fakeRuntime('claude_code', '/fake/claude');
    const registry = {
      defaultRuntimeID: 'claude_code',
      get: jest.fn(id => id === 'claude_code' ? runtime : null),
    };
    const bridge = new RuntimeBridge({}, { runtimeRegistry: registry, runtime });

    await expect(
      bridge.handleUserText('client', 'hello', 'session', { runtime: 'unknown-runtime' })
    ).rejects.toThrow('Unsupported runtime: unknown-runtime');
  });

  test('server meta reads the current snapshot without waiting for slow Worker discovery', async () => {
    const discovery = deferred();
    const registry = registryWith({ loadDiscovery: () => discovery.promise });
    const refresh = registry.refresh();

    const meta = collectServerMeta({
      agentID: 'agent-registry-test',
      runtimeSnapshot: registry.snapshot(),
      homeDir: os.homedir(),
      diagnosticWorkspace: { name: 'Diagnostic', path: os.homedir(), kind: 'diagnostic' },
      skillInventory: { version: 1, roots: [], skills: [] },
    });

    expect(meta.agent_id).toBe('agent-registry-test');
    expect(meta.runtime_inventory).toEqual(expect.objectContaining({
      refresh_state: 'refreshing',
      checked_at: null,
      runtimes: [expect.objectContaining({ runtime_state: 'checking' })],
    }));
    discovery.resolve([descriptor('claude_code', '/fake/claude')]);
    await refresh;
  });

  test('slow Worker refresh does not block server meta or ping routing', async () => {
    const discovery = deferred();
    const registry = registryWith({ loadDiscovery: () => discovery.promise });
    const refresh = registry.refresh();
    const messages = [];
    const imClient = {
      userID: 'agent-registry-test',
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        messages.push({ to, ccType, payload });
      }),
    };
    const router = createAgentMessageRouter({
      imClient,
      bridge: {},
      sessions: { get: () => null },
      runtime: null,
      runtimeRegistry: registry,
      fileService: {},
      config: { agentUserID: 'agent-registry-test' },
    });

    await Promise.all([
      router.handle('client-a', { cc_type: 'server_meta_request', request_id: 'req-meta-slow' }),
      router.handle('client-a', { cc_type: 'ping', request_id: 'req-ping-fast' }),
    ]);

    expect(messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ccType: 'server_meta',
        payload: expect.objectContaining({
          request_id: 'req-meta-slow',
          runtime_inventory: expect.objectContaining({ refresh_state: 'refreshing' }),
        }),
      }),
      expect.objectContaining({
        ccType: 'pong',
        payload: expect.objectContaining({ request_id: 'req-ping-fast' }),
      }),
    ]));

    discovery.resolve([descriptor('claude_code', '/fake/claude')]);
    await refresh;
  });

  test('unavailable default runtime does not hide another available runtime', async () => {
    const runtimeIDs = ['claude_code', 'codex_cli_direct'];
    const registry = registryWith({
      runtimeIDs,
      loadDiscovery: async () => [
        descriptor('claude_code', '/fake/claude', {
          preflight: { ok: false, code: 'RUNTIME_UNAVAILABLE', message: 'Claude missing' },
        }),
        descriptor('codex_cli_direct', '/fake/codex'),
      ],
    });

    const snapshot = await registry.refresh();

    expect(registry.availability('claude_code')).toEqual(expect.objectContaining({ ok: false, pending: false }));
    expect(registry.availability('codex_cli_direct')).toEqual(expect.objectContaining({ ok: true }));
    expect(snapshot.availableRuntimes.map(meta => meta.id)).toEqual(['codex_cli_direct']);
  });

  test('keeps a successful diagnostic-only runtime out of selection and session creation', async () => {
    const registry = registryWith({
      runtimeIDs: ['claude_code', 'kimi_code'],
      loadDiscovery: async () => [
        descriptor('claude_code', '/fake/claude'),
        descriptor('kimi_code', '/fake/kimi', {
          preflight: { ok: true, version: '0.31.1', resolved_path: '/fake/kimi' },
        }),
      ].map(item => item.id === 'kimi_code'
        ? { ...item, metadata: { ...item.metadata, selectable: false } }
        : item),
    });

    const snapshot = await registry.refresh();

    expect(snapshot.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'kimi_code', preflight_ok: true, selectable: false }),
    ]));
    expect(snapshot.availableRuntimes.map(meta => meta.id)).toEqual(['claude_code']);
    expect(registry.availability('kimi_code')).toEqual(expect.objectContaining({
      ok: false,
      code: 'RUNTIME_NOT_SELECTABLE',
    }));
  });

  test('incomplete Worker metadata degrades only that runtime without constructing it', async () => {
    const runtimeFactory = jest.fn((id, discovery) => fakeRuntime(id, discovery.command));
    const incomplete = descriptor('claude_code', '/fake/claude');
    delete incomplete.metadata;
    const registry = registryWith({
      runtimeIDs: ['claude_code', 'codex_cli_direct'],
      runtimeFactory,
      loadDiscovery: async () => [incomplete, descriptor('codex_cli_direct', '/fake/codex')],
    });

    await expect(registry.refresh()).resolves.toEqual(expect.objectContaining({ refresh_state: 'ready' }));
    expect(registry.status('claude_code')).toEqual(expect.objectContaining({
      runtime_state: 'unavailable',
      preflight_code: 'RUNTIME_DISCOVERY_INCOMPLETE',
    }));
    expect(registry.availability('codex_cli_direct').ok).toBe(true);
    expect(runtimeFactory).toHaveBeenCalledTimes(1);
  });

  test('session create returns pending immediately instead of triggering discovery', async () => {
    const loadDiscovery = jest.fn();
    const registry = registryWith({ loadDiscovery });
    const imClient = { sendCustomMessage: jest.fn(async () => {}) };
    const sessions = { get: jest.fn(() => null), set: jest.fn() };

    await handleSessionCreate(imClient, 'client-a', {
      request_id: 'req-pending-runtime',
      session_id: 'session-pending-runtime',
      workspace_path: os.homedir(),
      runtime: 'claude_code',
    }, sessions, { runtimeRegistry: registry });

    expect(imClient.sendCustomMessage).toHaveBeenCalledWith(
      'client-a',
      'session_response',
      expect.objectContaining({
        request_id: 'req-pending-runtime',
        status: 'error',
        code: 'RUNTIME_STATUS_PENDING',
      })
    );
    expect(loadDiscovery).not.toHaveBeenCalled();
    expect(sessions.set).not.toHaveBeenCalled();
  });
});
