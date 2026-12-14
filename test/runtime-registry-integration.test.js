const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const {
  CCLinkStudioRemoteRuntime,
  createCCLinkStudioRemoteServer,
} = require('../src/cclink-studio-remote');
const { createAgentMessageRouter } = require('../src/agent-message-router');
const { createTestContext } = require('../src/test-transport');
const { RuntimeRegistry } = require('../src/runtime-registry');
const { REMOTE_ERROR_CODES, RemoteProtocolError } = require('../src/remote-protocol');

function request(server, options = {}) {
  const address = server.address();
  const body = options.body === undefined ? '' : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: address.port,
      method: options.method || 'POST',
      path: options.path || '/cclink-studio/v1/runtime/session',
      headers: {
        accept: options.accept || 'text/event-stream',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'x-trace-id': options.traceID || 'trace-http-runtime',
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.setTimeout(options.timeoutMs || 1000, () => {
      req.destroy(new Error('HTTP response did not end'));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
}

async function close(server) {
  if (!server.listening) return;
  await new Promise(resolve => server.close(resolve));
}

function runtimeServer(runRuntimeSession) {
  const runtime = {
    authenticate: jest.fn(() => ({ clientId: 'studio-client', scopes: ['runtime:run'] })),
    runRuntimeSession,
  };
  return createCCLinkStudioRemoteServer({ runtime });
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

function runtimeDescriptor(id, command) {
  return {
    id,
    command,
    commandSource: 'utility_worker',
    resolvedPath: command,
    binaryCandidates: [],
    preflight: { ok: true, version: `${id} 1.0`, resolved_path: command },
    metadata: {
      id,
      label: id,
      command,
      command_source: 'utility_worker',
      command_resolved_path: command,
      version: `${id} 1.0`,
      preflight_ok: true,
      preflight_error: '',
      capabilities: { streaming: true, runtime_select: true },
    },
    ...(id === 'claude_code' ? {
      adapterInfo: { adapter: 'sdk', status: 'primary', reason: 'test' },
      envSummary: {},
    } : {}),
  };
}

function fakeRuntime(id, command, bridge) {
  return {
    id,
    label: id,
    command,
    createBridge: jest.fn(() => bridge),
  };
}

describe('CCLink Studio Runtime HTTP failure lifecycle', () => {
  test('successful SSE completion returns the actual runtime session id for the next turn', async () => {
    const runRuntimeSession = jest.fn(async (_principal, body) => ({
      ok: true,
      session_id: body.session_id,
      runtime: 'claude_code',
      runtime_session_id: body.runtime_session_id || 'runtime-session-first',
      events: [],
    }));
    const { server } = runtimeServer(runRuntimeSession);
    await listen(server);
    try {
      const first = await request(server, {
        body: { request_id: 'req-first', session_id: 'sess-stream' },
        traceID: 'trace-first',
      });
      expect(first.status).toBe(200);
      expect(first.body.match(/event: done/g)).toHaveLength(1);
      expect(first.body).toContain('"request_id":"req-first"');
      expect(first.body).toContain('"session_id":"sess-stream"');
      expect(first.body).toContain('"runtime_session_id":"runtime-session-first"');

      const second = await request(server, {
        body: {
          request_id: 'req-second',
          session_id: 'sess-stream',
          runtime_session_id: 'runtime-session-first',
        },
        traceID: 'trace-second',
      });
      expect(second.status).toBe(200);
      expect(second.body).toContain('"runtime_session_id":"runtime-session-first"');
      expect(runRuntimeSession).toHaveBeenNthCalledWith(
        2,
        expect.any(Object),
        expect.objectContaining({ runtime_session_id: 'runtime-session-first' }),
        'trace-second',
        expect.any(Function)
      );
    } finally {
      await close(server);
    }
  });

  test('SSE completion without a runtime session id sends one error and no done event', async () => {
    const runRuntimeSession = jest.fn(async (_principal, _body, _traceID, onEvent) => {
      await onEvent({ type: 'text', request_id: 'req-missing-id', text: 'partial' });
      return {
        ok: true,
        session_id: 'sess-missing-id',
        runtime: 'claude_code',
        runtime_session_id: '   ',
        events: [],
      };
    });
    const { server } = runtimeServer(runRuntimeSession);
    await listen(server);
    try {
      const response = await request(server, {
        body: { request_id: 'req-missing-id', session_id: 'sess-missing-id' },
        traceID: 'trace-missing-id',
      });
      expect(response.status).toBe(200);
      expect(response.body.match(/event: error/g)).toHaveLength(1);
      expect(response.body).toContain(`"code":"${REMOTE_ERROR_CODES.RUNTIME_SESSION_ID_MISSING}"`);
      expect(response.body).toContain('"request_id":"req-missing-id"');
      expect(response.body).toContain('"session_id":"sess-missing-id"');
      expect(response.body).not.toContain('event: done');
    } finally {
      await close(server);
    }
  });

  test.each([
    ['a returned runtime session id', 'runtime-session-after-error', false],
    ['no returned runtime session id', '', false],
    ['a later Runtime rejection', 'runtime-session-after-error', true],
  ])('a terminal Runtime error stays the only SSE terminal with %s', async (_name, runtimeSessionId, rejectAfterError) => {
    const runRuntimeSession = jest.fn(async (_principal, _body, _traceID, onEvent) => {
      await onEvent({
        type: 'error',
        request_id: 'req-runtime-error',
        session_id: 'sess-runtime-error',
        code: 'RUNTIME_FAILED',
        message: 'runtime failed',
        exit_code: 1,
        final: true,
      });
      if (rejectAfterError) throw new Error('late bridge rejection');
      return {
        ok: true,
        session_id: 'sess-runtime-error',
        runtime: 'claude_code',
        runtime_session_id: runtimeSessionId,
        events: [],
      };
    });
    const { server } = runtimeServer(runRuntimeSession);
    await listen(server);
    try {
      const response = await request(server, {
        body: { request_id: 'req-runtime-error', session_id: 'sess-runtime-error' },
        traceID: 'trace-runtime-error',
      });
      expect(response.status).toBe(200);
      expect(response.body.match(/event: error/g)).toHaveLength(1);
      expect(response.body).toContain('"code":"RUNTIME_FAILED"');
      expect(response.body).not.toContain(REMOTE_ERROR_CODES.RUNTIME_SESSION_ID_MISSING);
      expect(response.body).not.toContain(REMOTE_ERROR_CODES.INTERNAL);
      expect(response.body).not.toContain('event: done');
    } finally {
      await close(server);
    }
  });

  test('real Studio Runtime handoff captures the first session callback and resumes it unchanged', async () => {
    const root = fs.mkdtempSync(path.join(os.homedir(), '.studio-runtime-resume-'));
    const concreteBridge = {
      handleUserText: jest.fn(async (_from, _content, _sessionID, options) => {
        if (!options.runtimeSessionId) {
          options.onClaudeSessionId('runtime-session-from-callback');
        }
      }),
      killAll: jest.fn(async () => {}),
    };
    const runtimeRegistry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntimeID: 'claude_code',
      loadDiscovery: jest.fn(async () => [runtimeDescriptor('claude_code', '/worker/claude')]),
      runtimeFactory: (id, descriptor) => fakeRuntime(id, descriptor.command, concreteBridge),
    });
    await runtimeRegistry.refresh();
    const studio = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      runtimeRegistry,
      allowMockToken: true,
      autoRefresh: false,
    });
    const { server } = createCCLinkStudioRemoteServer({
      runtime: studio,
      allowMockToken: true,
    });
    await listen(server);
    try {
      const common = {
        token: `mock:studio-http-client:*:${root}`,
        session_id: 'sess-real-resume',
        runtime: 'claude_code',
        workspace_path: root,
        prompt: 'hello',
      };
      const first = await request(server, {
        body: { ...common, request_id: 'req-real-first' },
        traceID: 'trace-real-first',
      });
      expect(first.status).toBe(200);
      expect(first.body).toContain('"runtime_session_id":"runtime-session-from-callback"');

      const second = await request(server, {
        body: {
          ...common,
          request_id: 'req-real-second',
          runtime_session_id: 'runtime-session-from-callback',
        },
        traceID: 'trace-real-second',
      });
      expect(second.status).toBe(200);
      expect(concreteBridge.handleUserText).toHaveBeenCalledTimes(2);
      expect(concreteBridge.handleUserText.mock.calls[1][3]).toEqual(expect.objectContaining({
        runtimeSessionId: 'runtime-session-from-callback',
        claudeSessionId: 'runtime-session-from-callback',
      }));
    } finally {
      await close(server);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([
    ['pending', 'RUNTIME_STATUS_PENDING', 503],
    ['unavailable', 'RUNTIME_UNAVAILABLE', 503],
    ['unsupported', 'UNSUPPORTED_RUNTIME', 400],
  ])('SSE request for %s runtime returns one ended HTTP error without sending SSE 200', async (_name, runtimeCode, status) => {
    const rejection = new RemoteProtocolError(
      REMOTE_ERROR_CODES.RUNTIME_UNAVAILABLE,
      `runtime ${_name}`,
      { runtime: 'claude_code', runtime_code: runtimeCode, retryable: status !== 400 },
      status
    );
    const { server } = runtimeServer(jest.fn(async () => { throw rejection; }));
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    await listen(server);
    try {
      const response = await request(server, {
        body: { request_id: `req-${_name}`, runtime: 'claude_code' },
        traceID: `trace-${_name}`,
      });
      expect(response.status).toBe(status);
      expect(response.headers['content-type']).toContain('application/json');
      expect(JSON.parse(response.body)).toEqual(expect.objectContaining({
        ok: false,
        trace_id: `trace-${_name}`,
        request_id: `req-${_name}`,
        error: expect.objectContaining({
          code: REMOTE_ERROR_CODES.RUNTIME_UNAVAILABLE,
          details: expect.objectContaining({ runtime_code: runtimeCode }),
        }),
      }));
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
      await close(server);
    }
  });

  test('failure after the SSE stream starts sends one correlated final error event and ends', async () => {
    const runRuntimeSession = jest.fn(async (_principal, _body, _traceID, onEvent) => {
      await onEvent({ type: 'text', request_id: 'req-stream', session_id: 'sess-stream', text: 'partial' });
      throw new Error('bridge stream failed');
    });
    const { server } = runtimeServer(runRuntimeSession);
    await listen(server);
    try {
      const response = await request(server, {
        body: { request_id: 'req-stream', session_id: 'sess-stream' },
        traceID: 'trace-stream',
      });
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('text/event-stream');
      expect(response.body.match(/event: error/g)).toHaveLength(1);
      expect(response.body).toContain('"request_id":"req-stream"');
      expect(response.body).toContain('"trace_id":"trace-stream"');
      expect(response.body).toContain('bridge stream failed');
      expect(response.body).not.toContain('event: done');
    } finally {
      await close(server);
    }
  });

  test('server remains usable after an SSE runtime error', async () => {
    const { server } = runtimeServer(jest.fn(async () => {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.RUNTIME_UNAVAILABLE, 'pending', {}, 503);
    }));
    await listen(server);
    try {
      await expect(request(server, { body: { request_id: 'req-first' } }))
        .resolves.toEqual(expect.objectContaining({ status: 503 }));
      const health = await request(server, {
        method: 'GET',
        path: '/healthz',
        accept: 'application/json',
        body: undefined,
        traceID: 'trace-health-after-error',
      });
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toEqual(expect.objectContaining({ ok: true, status: 'ok' }));
    } finally {
      await close(server);
    }
  });

  test('real Studio Runtime Registry pending state returns a correlated ended JSON error', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-http-pending-'));
    const runtimeRegistry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntimeID: 'claude_code',
      loadDiscovery: () => new Promise(() => {}),
    });
    const studio = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      runtimeRegistry,
      allowMockToken: true,
      autoRefresh: false,
    });
    const { server } = createCCLinkStudioRemoteServer({ runtime: studio, allowMockToken: true });
    await listen(server);
    try {
      const response = await request(server, {
        body: {
          token: `mock:studio-http-client:*:${root}`,
          request_id: 'req-real-pending',
          session_id: 'sess-real-pending',
          runtime: 'claude_code',
          workspace_path: root,
          prompt: 'hello',
        },
        traceID: 'trace-real-pending',
      });
      expect(response.status).toBe(503);
      expect(JSON.parse(response.body)).toEqual(expect.objectContaining({
        request_id: 'req-real-pending',
        session_id: 'sess-real-pending',
        trace_id: 'trace-real-pending',
        error: expect.objectContaining({
          code: REMOTE_ERROR_CODES.RUNTIME_UNAVAILABLE,
          details: expect.objectContaining({ runtime_code: 'RUNTIME_STATUS_PENDING' }),
        }),
      }));
    } finally {
      await close(server);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('phone Runtime Registry early-message integration', () => {
  test('assembled user_text_chunk emits exactly one runtime stream_end while Registry is pending', async () => {
    const messages = [];
    const imClient = {
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        messages.push({ to, ccType, payload });
      }),
    };
    const runtimeRegistry = {
      defaultRuntimeID: 'claude_code',
      availability: jest.fn(() => ({
        ok: false,
        pending: true,
        code: 'RUNTIME_STATUS_PENDING',
        message: 'checking',
      })),
      get: jest.fn(() => null),
    };
    const bridge = {
      runtimeRegistry,
      handleUserText: jest.fn(async () => {
        throw new Error('runtime must not start while pending');
      }),
    };
    const session = {
      id: 'sess-chunk-pending',
      clientID: 'phone-client',
      workspacePath: os.homedir(),
      runtime: 'claude_code',
    };
    const sessions = {
      get: jest.fn(id => (id === session.id ? session : null)),
      set: jest.fn(),
    };
    const router = createAgentMessageRouter({
      imClient,
      bridge,
      sessions,
      runtime: { id: 'claude_code' },
      runtimeRegistry,
      fileService: {},
      config: { agentUserID: 'agent-runtime-pending' },
    });
    const base = {
      cc_type: 'user_text_chunk',
      chunk_id: 'chunk-pending',
      chunk_count: 2,
      session_id: session.id,
      msg_id: 'msg-chunk-pending',
      request_id: 'req-chunk-pending',
      trace_id: 'trace-chunk-pending',
    };

    await router.handle('phone-client', { ...base, chunk_index: 0, content: 'hel' });
    await router.handle('phone-client', { ...base, chunk_index: 1, content: 'lo' });

    expect(bridge.handleUserText).not.toHaveBeenCalled();
    expect(messages.filter(message => message.ccType === 'stream_end')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          msg_id: 'msg-chunk-pending',
          request_id: 'req-chunk-pending',
          session_id: session.id,
          trace_id: 'trace-chunk-pending',
          code: 'RUNTIME_STATUS_PENDING',
        }),
      }),
    ]);
    expect(messages.some(message => message.ccType === 'error')).toBe(false);
  });
});

describe('test transport Runtime Registry construction', () => {
  let stateDir;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-test-transport-runtime-'));
    process.env.CHATCC_TEST_DIR = stateDir;
  });

  afterEach(() => {
    delete process.env.CHATCC_TEST_DIR;
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  test('construction and pending metadata path perform zero synchronous runtime discovery calls', async () => {
    const readFileSync = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw new Error('readFileSync must not run in test transport Runtime hot path');
    });
    const accessSync = jest.spyOn(fs, 'accessSync').mockImplementation(() => {
      throw new Error('accessSync must not run in test transport Runtime hot path');
    });
    const execFileSync = jest.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
      throw new Error('execFileSync must not run in test transport Runtime hot path');
    });
    const runtimeFactory = jest.fn(() => {
      throw new Error('runtime factory must not run during construction');
    });
    const utilityWorkerSupervisor = {
      run: jest.fn(() => new Promise(() => {})),
      close: jest.fn(),
    };

    try {
      const context = await createTestContext({
        stdout: { write: jest.fn() },
        utilityWorkerSupervisor,
        runtimeRegistryOptions: {
          runtimeIDs: ['claude_code'],
          runtimeFactory,
        },
      });
      expect(readFileSync).not.toHaveBeenCalled();
      expect(accessSync).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();

      await context.router.handle('test-client', {
        cc_type: 'server_meta_request',
        request_id: 'req-test-transport-pending',
      });
      await context.router.handle('test-client', {
        cc_type: 'agent_probe_request',
        probe_id: 'probe-test-transport-pending',
        request_id: 'req-probe-test-transport-pending',
      });

      expect(readFileSync).not.toHaveBeenCalled();
      expect(accessSync).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();
      expect(runtimeFactory).not.toHaveBeenCalled();
      expect(utilityWorkerSupervisor.run).toHaveBeenCalledTimes(1);
      expect(context.runtimeRegistry.snapshot().refresh_state).toBe('refreshing');
      await context.sessions.flush();
      utilityWorkerSupervisor.close();
    } finally {
      readFileSync.mockRestore();
      accessSync.mockRestore();
      execFileSync.mockRestore();
    }
  });

  test('transport bridge switches to the new Registry runtime after configuration refresh', async () => {
    const firstBridge = { handleUserText: jest.fn(async () => {}), killAll: jest.fn(async () => {}) };
    const secondBridge = { handleUserText: jest.fn(async () => {}), killAll: jest.fn(async () => {}) };
    const discoveries = [
      [runtimeDescriptor('claude_code', '/worker/claude-v1')],
      [runtimeDescriptor('claude_code', '/worker/claude-v2')],
    ];
    let factoryCall = 0;
    const runtimeRegistry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntimeID: 'claude_code',
      loadDiscovery: jest.fn(async () => discoveries.shift()),
      runtimeFactory: jest.fn((id, descriptor) => fakeRuntime(
        id,
        descriptor.command,
        factoryCall++ === 0 ? firstBridge : secondBridge
      )),
    });
    const context = await createTestContext({
      stdout: { write: jest.fn() },
      runtimeRegistry,
      utilityWorkerSupervisor: { close: jest.fn() },
    });

    await runtimeRegistry.refresh();
    await context.bridge.handleUserText('client', 'before', 'session', { runtime: 'claude_code' });
    await runtimeRegistry.refresh();
    await context.bridge.handleUserText('client', 'after', 'session', { runtime: 'claude_code' });

    expect(firstBridge.handleUserText).toHaveBeenCalledTimes(1);
    expect(secondBridge.handleUserText).toHaveBeenCalledTimes(1);
    await context.sessions.flush();
  });
});

describe('CCLink Studio stale Runtime Registry refresh', () => {
  test('serverMeta, capabilityProbe, and runtimeProbe trigger nonblocking refreshIfStale', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-stale-runtime-'));
    const snapshot = {
      version: 1,
      refresh_state: 'ready',
      checked_at: 1,
      stale: true,
      error: '',
      defaultRuntime: {
        id: 'claude_code',
        label: 'Claude Code',
        capabilities: {},
        preflight_ok: true,
      },
      availableRuntimes: [],
      diagnostics: [],
    };
    const runtimeRegistry = {
      snapshot: jest.fn(() => snapshot),
      refreshIfStale: jest.fn(() => snapshot),
    };
    const studio = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      runtimeRegistry,
      autoRefresh: false,
    });
    const principal = {
      clientId: 'studio-stale-client',
      scopes: ['server:meta', 'runtime:probe'],
      workspaceRoots: [root],
    };

    try {
      expect(studio.serverMeta(principal, 'trace-stale-meta').server_meta.runtime_inventory.stale).toBe(true);
      expect(studio.capabilityProbe(principal, 'trace-stale-capability').runtime_probe.stale).toBe(true);
      expect(studio.runtimeProbe(principal, {}, 'trace-stale-probe').runtime_probe.stale).toBe(true);
      expect(runtimeRegistry.refreshIfStale).toHaveBeenCalledTimes(3);
      expect(runtimeRegistry.snapshot).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('100 concurrent stale serverMeta calls start one discovery and return the old complete snapshot', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-stale-singleflight-'));
    const secondDiscovery = deferred();
    const loadDiscovery = jest.fn()
      .mockResolvedValueOnce([runtimeDescriptor('claude_code', '/worker/claude-v1')])
      .mockImplementationOnce(() => secondDiscovery.promise);
    const runtimeRegistry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntimeID: 'claude_code',
      staleAfterMs: 5,
      loadDiscovery,
      runtimeFactory: (id, descriptor) => fakeRuntime(id, descriptor.command, {
        handleUserText: jest.fn(async () => {}),
        killAll: jest.fn(async () => {}),
      }),
    });
    await runtimeRegistry.refresh();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(runtimeRegistry.snapshot().stale).toBe(true);
    const studio = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      runtimeRegistry,
      autoRefresh: false,
    });
    const principal = { clientId: 'studio-client', scopes: ['server:meta'], workspaceRoots: [root] };
    const runtimeProbePrincipal = {
      ...principal,
      scopes: ['server:meta', 'runtime:probe'],
    };

    try {
      const results = Array.from({ length: 100 }, (_, index) => (
        studio.serverMeta(principal, `trace-stale-${index}`)
      ));
      expect(loadDiscovery).toHaveBeenCalledTimes(2);
      expect(results.every(result => result.server_meta.runtime_inventory.stale === true)).toBe(true);
      expect(results.every(result => (
        result.server_meta.runtime_inventory.count === 1
      ))).toBe(true);
      expect(results.every(result => !Object.prototype.hasOwnProperty.call(
        result.server_meta.runtime_inventory,
        'runtimes'
      ))).toBe(true);
      expect(results.every(result => (
        result.server_meta.runtimes[0].command === undefined
      ))).toBe(true);

      secondDiscovery.resolve([runtimeDescriptor('claude_code', '/worker/claude-v2')]);
      await runtimeRegistry._refreshPromise;
      const next = studio.serverMeta(principal, 'trace-after-refresh');
      expect(next.server_meta.runtime_inventory.count).toBe(1);
      expect(next.server_meta.runtime_inventory).not.toHaveProperty('runtimes');
      expect(studio.runtimeProbe(runtimeProbePrincipal, {}, 'trace-after-refresh-probe')
        .runtime_probe.runtimes[0].command).toBe('/worker/claude-v2');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('runtime.session keeps its captured runtime while a configuration refresh completes', async () => {
    const root = fs.mkdtempSync(path.join(os.homedir(), '.studio-runtime-inflight-'));
    const firstBridge = { handleUserText: jest.fn(async () => {}), killAll: jest.fn(async () => {}) };
    const secondBridge = { handleUserText: jest.fn(async () => {}), killAll: jest.fn(async () => {}) };
    const discoveries = [
      [runtimeDescriptor('claude_code', '/worker/claude-v1')],
      [runtimeDescriptor('claude_code', '/worker/claude-v2')],
    ];
    let factoryCall = 0;
    const runtimeRegistry = new RuntimeRegistry({
      runtimeIDs: ['claude_code'],
      defaultRuntimeID: 'claude_code',
      loadDiscovery: jest.fn(async () => discoveries.shift()),
      runtimeFactory: (id, descriptor) => fakeRuntime(
        id,
        descriptor.command,
        factoryCall++ === 0 ? firstBridge : secondBridge
      ),
    });
    await runtimeRegistry.refresh();
    const studio = new CCLinkStudioRemoteRuntime({
      workspaceRoot: root,
      runtimeRegistry,
      autoRefresh: false,
    });
    const principal = { clientId: 'studio-client', scopes: ['runtime:run'], workspaceRoots: [root] };

    try {
      const inFlight = studio.runRuntimeSession(principal, {
        runtime: 'claude_code',
        workspace_path: root,
        request_id: 'req-runtime-v1',
        prompt: 'before refresh',
      }, 'trace-runtime-v1');
      await runtimeRegistry.refresh();
      await inFlight;
      await studio.runRuntimeSession(principal, {
        runtime: 'claude_code',
        workspace_path: root,
        request_id: 'req-runtime-v2',
        prompt: 'after refresh',
      }, 'trace-runtime-v2');

      expect(firstBridge.handleUserText).toHaveBeenCalledTimes(1);
      expect(secondBridge.handleUserText).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
