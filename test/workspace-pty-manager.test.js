const fs = require('fs');
const os = require('os');
const path = require('path');
const { workspaceID } = require('../src/workspace-discovery');
const {
  WorkspacePtyManager,
  PTY_PROTOCOL_VERSION,
} = require('../src/workspace-pty-manager');

function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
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

const tempPaths = [];

function tempWorkspace(prefix = 'chatcc-workspace-pty-') {
  const workspace = fs.mkdtempSync(path.join(os.homedir(), `.${prefix}`));
  tempPaths.push(workspace);
  return workspace;
}

class FakePtyProcess {
  constructor(options = {}) {
    this.pid = Math.floor(Math.random() * 100000) + 1;
    this.writes = [];
    this.resizes = [];
    this.signals = [];
    this.ignoreSigterm = options.ignoreSigterm === true;
    this.ignoreSigkill = options.ignoreSigkill === true;
    this._dataHandlers = new Set();
    this._exitHandlers = new Set();
  }

  onData(handler) {
    this._dataHandlers.add(handler);
    return { dispose: () => this._dataHandlers.delete(handler) };
  }

  onExit(handler) {
    this._exitHandlers.add(handler);
    return { dispose: () => this._exitHandlers.delete(handler) };
  }

  write(data) {
    this.writes.push(data);
  }

  resize(cols, rows) {
    this.resizes.push([cols, rows]);
  }

  kill(signal) {
    this.signals.push(signal);
    if (signal === 'SIGTERM' && !this.ignoreSigterm) {
      queueMicrotask(() => this.emitExit(143, 15));
    }
    if (signal === 'SIGKILL' && !this.ignoreSigkill) {
      queueMicrotask(() => this.emitExit(137, 9));
    }
  }

  emitData(data) {
    for (const handler of [...this._dataHandlers]) handler(data);
  }

  emitExit(exitCode = 0, signal = 0) {
    for (const handler of [...this._exitHandlers]) handler({ exitCode, signal });
  }
}

function fakePtyModule(processOptions = {}) {
  const processes = [];
  return {
    processes,
    spawn: jest.fn(() => {
      const proc = new FakePtyProcess(processOptions);
      processes.push(proc);
      return proc;
    }),
  };
}

function createHarness(options = {}) {
  const workspace = options.workspace || tempWorkspace();
  const canonicalWorkspace = fs.realpathSync(workspace);
  const clientA = 'client-a';
  const clientB = 'client-b';
  const sessionID = 'session-a';
  const sessions = new Map([
    [sessionID, {
      clientID: clientA,
      projectMode: 'remote_workspace',
      workspaceRestricted: true,
      workspaceID: workspaceID(canonicalWorkspace),
      workspacePath: canonicalWorkspace,
    }],
  ]);
  const sent = [];
  const sendCustomMessage = options.sendCustomMessage || (async (to, ccType, payload) => {
    sent.push({ to, cc_type: ccType, payload });
    return `${ccType}-${sent.length}`;
  });
  const imClient = {
    userID: 'agent-test',
    sendCustomMessage: jest.fn(sendCustomMessage),
  };
  const ptyModule = options.ptyModule === undefined ? fakePtyModule() : options.ptyModule;
  const pairedClientIDs = new Set(options.pairedClientIDs || [clientA, clientB]);
  const manager = new WorkspacePtyManager({
    imClient,
    sessions,
    pairedClientIDs,
    agentID: 'agent-test',
    ptyModule,
    ptyUnavailableReason: options.ptyUnavailableReason,
    workspaceDiscoveryOptions: {
      homeDir: os.homedir(),
      configuredWorkspaces: [canonicalWorkspace],
      ...(options.workspaceDiscoveryOptions || {}),
    },
    sweepIntervalMs: options.sweepIntervalMs || 60_000,
    leaseTimeoutMs: options.leaseTimeoutMs,
    idleTimeoutMs: options.idleTimeoutMs,
    replayMaxBytes: options.replayMaxBytes,
    maxPendingOutputEvents: options.maxPendingOutputEvents,
    maxPendingOutputBytes: options.maxPendingOutputBytes,
    maxConcurrentSends: options.maxConcurrentSends,
    maxPendingSends: options.maxPendingSends,
    maxConcurrentEmergencySends: options.maxConcurrentEmergencySends,
    maxPendingEmergencySends: options.maxPendingEmergencySends,
    maxDeliveryFailures: options.maxDeliveryFailures,
    shutdownGraceMs: options.shutdownGraceMs,
    terminationConfirmMs: options.terminationConfirmMs,
    transportGraceMs: options.transportGraceMs,
    now: options.now,
    killProcess: () => {
      const error = new Error('no real process group in fake PTY tests');
      error.code = 'ESRCH';
      throw error;
    },
  });

  const open = (overrides = {}, from = clientA) => manager.handle(from, {
    cc_type: 'terminal_pty_open',
    v: 2,
    min_v: 2,
    request_id: 'open-1',
    trace_id: 'trace-open',
    agent_id: 'agent-test',
    terminal_id: 'terminal-a',
    session_id: sessionID,
    workspace_id: workspaceID(canonicalWorkspace),
    workspace_path: workspace,
    cols: 120,
    rows: 32,
    pty_protocol_version: PTY_PROTOCOL_VERSION,
    ...overrides,
  });

  return {
    manager,
    imClient,
    sent,
    ptyModule,
    pairedClientIDs,
    sessions,
    workspace,
    canonicalWorkspace,
    clientA,
    clientB,
    sessionID,
    open,
  };
}

function messages(harness, ccType) {
  return harness.sent.filter(item => item.cc_type === ccType);
}

function outputReplayBytes(harness, data, terminal_seq) {
  const { state, reason, ...envelope } = messages(harness, 'terminal_pty_state')[0].payload;
  return Buffer.byteLength(JSON.stringify({
    cc_type: 'terminal_pty_output', ...envelope, terminal_seq, data, replay: false,
  }));
}

describe('WorkspacePtyManager protocol and isolation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    for (const tempPath of tempPaths.splice(0)) {
      fs.rmSync(tempPath, { recursive: true, force: true });
    }
  });

  test('node-pty unavailable advertises false and rejects open without fallback', async () => {
    const harness = createHarness({ ptyModule: null });
    expect(harness.manager.capability()).toEqual({
      terminal_workspace_pty: false,
      terminal_workspace_pty_status: 'unavailable',
      terminal_workspace_pty_reason: 'node_pty_unavailable',
    });

    await harness.open();

    expect(messages(harness, 'terminal_pty_open_response')).toEqual([
      expect.objectContaining({
        to: harness.clientA,
        payload: expect.objectContaining({
          request_id: 'open-1',
          trace_id: 'trace-open',
          terminal_id: 'terminal-a',
          status: 'error',
          code: 'TERMINAL_PTY_UNAVAILABLE',
        }),
      }),
    ]);
    expect(harness.manager.activeCount()).toBe(0);
    await harness.manager.shutdown();
  });

  test('non-executable node-pty helper is exposed as a precise unavailable capability', async () => {
    const harness = createHarness({
      ptyModule: null,
      ptyUnavailableReason: 'node_pty_spawn_helper_not_executable',
    });

    expect(harness.manager.capability()).toEqual({
      terminal_workspace_pty: false,
      terminal_workspace_pty_status: 'unavailable',
      terminal_workspace_pty_reason: 'node_pty_spawn_helper_not_executable',
    });
    await harness.manager.shutdown();
  });

  test('open canonicalizes workspace and duplicate delivery reuses one Shell', async () => {
    const harness = createHarness();
    const workspaceLink = `${harness.workspace}-link`;
    fs.symlinkSync(harness.workspace, workspaceLink);
    tempPaths.push(workspaceLink);

    await harness.open({ workspace_path: workspaceLink });
    await harness.open({ request_id: 'open-duplicate', workspace_path: workspaceLink });

    expect(harness.ptyModule.spawn).toHaveBeenCalledTimes(1);
    expect(harness.ptyModule.spawn).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ cwd: harness.canonicalWorkspace, cols: 120, rows: 32 })
    );
    expect(messages(harness, 'terminal_pty_open_response')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          request_id: 'open-1',
          trace_id: 'trace-open',
          status: 'ok',
          agent_id: 'agent-test',
          workspace_id: workspaceID(harness.canonicalWorkspace),
          workspace_path: harness.canonicalWorkspace,
          terminal_seq: 0,
          lease_timeout_ms: 90_000,
          idle_timeout_ms: 1_800_000,
        }),
      }),
      expect.objectContaining({
        payload: expect.objectContaining({
          request_id: 'open-duplicate',
          status: 'ok',
          terminal_id: 'terminal-a',
        }),
      }),
    ]);
    await harness.manager.shutdown();
  });

  test('open workspace validation stays asynchronous and does not call sync fs APIs', async () => {
    const harness = createHarness();
    const realpathSync = jest.spyOn(fs, 'realpathSync').mockImplementation(() => {
      throw new Error('realpathSync must not run in the PTY ingress path');
    });
    const statSync = jest.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('statSync must not run in the PTY ingress path');
    });

    await harness.open();

    expect(harness.ptyModule.spawn).toHaveBeenCalledTimes(1);
    expect(realpathSync).not.toHaveBeenCalled();
    expect(statSync).not.toHaveBeenCalled();
    await harness.manager.shutdown();
  });

  test('input_seq deduplicates raw input and interrupt preserves the Shell', async () => {
    const harness = createHarness();
    await harness.open();
    const proc = harness.ptyModule.processes[0];

    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_input',
      terminal_id: 'terminal-a',
      input_seq: 1,
      trace_id: 'trace-input',
      data: 'cd subdir\r',
    });
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_input',
      terminal_id: 'terminal-a',
      input_seq: 1,
      trace_id: 'trace-input-retry',
      data: 'cd subdir\r',
    });
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_interrupt',
      request_id: 'interrupt-1',
      trace_id: 'trace-interrupt',
      terminal_id: 'terminal-a',
    });

    expect(proc.writes).toEqual(['cd subdir\r', '\x03']);
    expect(harness.manager.activeCount()).toBe(1);
    expect(messages(harness, 'terminal_pty_interrupt_response')[0].payload).toEqual(
      expect.objectContaining({
        request_id: 'interrupt-1',
        trace_id: 'trace-interrupt',
        status: 'ok',
      })
    );
    await harness.manager.shutdown();
  });

  test('owner, agent, workspace and Session mismatches are explicit and do not spawn', async () => {
    const harness = createHarness();

    await harness.open({ agent_id: 'other-agent', request_id: 'bad-agent' });
    await harness.open({ workspace_id: 'ws_wrong', request_id: 'bad-workspace' });
    await harness.open({ session_id: 'missing-session', request_id: 'bad-session' });
    await harness.open({ request_id: 'bad-owner' }, 'unpaired-client');

    const errors = messages(harness, 'terminal_pty_open_response').map(item => item.payload.code);
    expect(errors).toEqual([
      'TERMINAL_FORBIDDEN',
      'WORKSPACE_MISMATCH',
      'SESSION_NOT_FOUND',
      'TERMINAL_FORBIDDEN',
    ]);
    expect(harness.ptyModule.spawn).not.toHaveBeenCalled();
    await harness.manager.shutdown();
  });

  test('missing correlation, workspace fields, protocol and size fail once without spawning', async () => {
    const harness = createHarness();
    const cases = [
      { request_id: '', expected: 'TERMINAL_INVALID_REQUEST' },
      { trace_id: '', expected: 'TERMINAL_INVALID_REQUEST' },
      { terminal_id: '', expected: 'TERMINAL_INVALID_REQUEST' },
      { workspace_id: '', expected: 'TERMINAL_INVALID_REQUEST' },
      { workspace_path: '', expected: 'TERMINAL_INVALID_REQUEST' },
      { pty_protocol_version: 2, expected: 'TERMINAL_INVALID_REQUEST' },
      { cols: 10, expected: 'TERMINAL_INVALID_SIZE' },
      { rows: 300, expected: 'TERMINAL_INVALID_SIZE' },
    ];
    for (let index = 0; index < cases.length; index += 1) {
      const { expected, ...overrides } = cases[index];
      await harness.open({ request_id: `invalid-${index}`, ...overrides });
      expect(messages(harness, 'terminal_pty_open_response').at(-1).payload.code).toBe(expected);
    }
    expect(messages(harness, 'terminal_pty_open_response')).toHaveLength(cases.length);
    expect(harness.ptyModule.spawn).not.toHaveBeenCalled();
    await harness.manager.shutdown();
  });

  test('two clients, workspaces and terminals cannot cross input or attach', async () => {
    const workspaceB = tempWorkspace('chatcc-workspace-pty-b-');
    const harness = createHarness();
    harness.sessions.set('session-b', {
      clientID: harness.clientB,
      projectMode: 'remote_workspace',
      workspaceRestricted: true,
      workspaceID: workspaceID(workspaceB),
      workspacePath: workspaceB,
    });
    await harness.open();
    await harness.open({
      request_id: 'open-b',
      terminal_id: 'terminal-b',
      session_id: 'session-b',
      workspace_id: workspaceID(workspaceB),
      workspace_path: workspaceB,
    }, harness.clientB);

    await harness.manager.handle(harness.clientB, {
      cc_type: 'terminal_pty_input',
      terminal_id: 'terminal-a',
      input_seq: 1,
      trace_id: 'trace-cross-input',
      data: 'echo forbidden\r',
    });
    await harness.manager.handle(harness.clientB, {
      cc_type: 'terminal_pty_attach',
      request_id: 'cross-attach',
      trace_id: 'trace-cross-attach',
      terminal_id: 'terminal-a',
      session_id: harness.sessionID,
      last_terminal_seq: 0,
    });

    expect(harness.ptyModule.processes[0].writes).toEqual([]);
    expect(messages(harness, 'terminal_pty_error')).toEqual([
      expect.objectContaining({
        to: harness.clientB,
        payload: expect.objectContaining({ code: 'TERMINAL_FORBIDDEN' }),
      }),
    ]);
    expect(messages(harness, 'terminal_pty_attach_response')[0].payload).toEqual(
      expect.objectContaining({ status: 'error', code: 'TERMINAL_FORBIDDEN' })
    );
    await harness.manager.shutdown();
  });

  describe.each([
    ['short', 'pty-'],
    ['long', 'pty-路径-' + 'w'.repeat(120)],
  ])('%s workspace path', (length, prefix) => {
    test.each([false, true])('UTF-8 output and ordered attach replay (truncated=%s)', async truncated => {
      const harness = createHarness({ workspace: tempWorkspace(prefix) });
      if (length === 'long') expect(harness.canonicalWorkspace.length).toBeGreaterThanOrEqual(120);
      await harness.open();
      await tick();

      // The client has seen the opening state. Fit both subsequent events exactly,
      // or evict just the first output by taking one byte off their combined size.
      const chunks = ['\x1b[32m' + '你'.repeat(80) + '\x1b[0m', 'tail\r\n'];
      const sizes = chunks.map((data, i) => outputReplayBytes(harness, data, i + 2));
      harness.manager.replayMaxBytes = sizes[0] + sizes[1] - (truncated ? 1 : 0);
      for (const chunk of chunks) harness.ptyModule.processes[0].emitData(chunk);
      await tick();

      const output = messages(harness, 'terminal_pty_output').map(item => item.payload);
      expect(output.map(p => p.data)).toEqual(chunks);
      for (const { data } of output) {
        expect(Buffer.byteLength(data)).toBeLessThanOrEqual(6 * 1024);
        expect(Buffer.from(data).toString('utf8')).toBe(data);
      }
      const sequences = harness.sent.filter(item => item.payload.terminal_id === 'terminal-a'
        && Number.isInteger(item.payload.terminal_seq)).map(item => item.payload.terminal_seq);
      expect(sequences).toEqual([0, 1, 2, 3]);
      expect(harness.manager.resourceStatus().replay_bytes).toBe(truncated ? sizes[1] : sizes[0] + sizes[1]);

      await harness.manager.handle(harness.clientA, {
        cc_type: 'terminal_pty_attach',
        request_id: 'attach-1',
        trace_id: 'trace-attach',
        terminal_id: 'terminal-a',
        session_id: harness.sessionID,
        last_terminal_seq: 1,
      });
      await tick();

      const attach = messages(harness, 'terminal_pty_attach_response')[0].payload;
      expect(attach).toMatchObject({
        request_id: 'attach-1', trace_id: 'trace-attach', status: 'ok',
        replay_truncated: truncated, replay_from_seq: truncated ? 3 : 2, terminal_seq: 3,
      });
      if (truncated) expect(attach.first_available_seq).toBe(3);
      else expect(attach).not.toHaveProperty('first_available_seq');
      const replay = messages(harness, 'terminal_pty_output').slice(2).map(item => item.payload);
      expect(replay).toEqual(output.slice(truncated ? 1 : 0).map(p => ({ ...p, replay: true })));
      await harness.manager.shutdown();
    });
  });

  test('expired attach is rejected and transport/idle lifecycle reasons close the PTY', async () => {
    let now = 1_000;
    const harness = createHarness({
      now: () => now,
      leaseTimeoutMs: 100,
      idleTimeoutMs: 200,
    });
    await harness.open();
    now += 101;
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_attach',
      request_id: 'attach-expired',
      trace_id: 'trace-attach-expired',
      terminal_id: 'terminal-a',
      session_id: harness.sessionID,
      last_terminal_seq: 0,
    });
    await tick();
    await tick();
    expect(messages(harness, 'terminal_pty_attach_response').at(-1).payload)
      .toEqual(expect.objectContaining({ status: 'error', code: 'TERMINAL_LEASE_EXPIRED' }));

    harness.manager.leaseTimeoutMs = 120_000;
    await harness.open({ request_id: 'open-idle', terminal_id: 'terminal-idle' });
    now += 201;
    await harness.manager.sweepNow();
    await tick();
    expect(messages(harness, 'terminal_pty_exit').some(
      item => item.payload.terminal_id === 'terminal-idle' && item.payload.reason === 'idle_timeout'
    )).toBe(true);

    await harness.open({ request_id: 'open-transport', terminal_id: 'terminal-transport' });
    harness.manager.setTransportConnected(false);
    now += 90_001;
    await harness.manager.sweepNow();
    await tick();
    expect(messages(harness, 'terminal_pty_exit').some(
      item => item.payload.terminal_id === 'terminal-transport'
        && item.payload.reason === 'transport_lost'
    )).toBe(true);
    await harness.manager.shutdown();
  });

  test('lease expiry, Session deletion, unpair and shutdown remove resources', async () => {
    let now = 10_000;
    const harness = createHarness({
      now: () => now,
      leaseTimeoutMs: 100,
      idleTimeoutMs: 1_000,
    });
    await harness.open();
    now += 101;
    await harness.manager.sweepNow();
    await tick();
    await tick();
    expect(harness.manager.activeCount()).toBe(0);
    expect(harness.ptyModule.processes[0].signals).toContain('SIGTERM');
    expect(messages(harness, 'terminal_pty_exit').at(-1).payload.reason).toBe('lease_expired');

    await harness.open({ request_id: 'open-session', terminal_id: 'terminal-session' });
    await harness.manager.closeBySession(harness.sessionID, 'session_deleted');
    expect(harness.manager.activeCount()).toBe(0);

    await harness.open({ request_id: 'open-client', terminal_id: 'terminal-client' });
    await harness.manager.closeByClient(harness.clientA, 'client_unpaired');
    expect(harness.manager.activeCount()).toBe(0);

    await harness.open({ request_id: 'open-shutdown', terminal_id: 'terminal-shutdown' });
    await harness.manager.shutdown();
    expect(harness.manager.activeCount()).toBe(0);
    expect(harness.manager.resourceStatus()).toEqual(expect.objectContaining({
      timers: 0,
      pending_output_events: 0,
    }));
  });

  test('per-client and global limits are enforced', async () => {
    const harness = createHarness();
    for (let index = 0; index < 4; index += 1) {
      await harness.open({
        request_id: `open-${index}`,
        terminal_id: `terminal-${index}`,
      });
    }
    await harness.open({
      request_id: 'open-over-limit',
      terminal_id: 'terminal-over-limit',
    });

    expect(harness.ptyModule.spawn).toHaveBeenCalledTimes(4);
    expect(messages(harness, 'terminal_pty_open_response').at(-1).payload).toEqual(
      expect.objectContaining({ status: 'error', code: 'TERMINAL_LIMIT_REACHED' })
    );
    await harness.manager.shutdown();
  });

  test('Agent-wide limit is enforced across distinct paired clients', async () => {
    const clients = Array.from({ length: 17 }, (_, index) => `client-${index}`);
    const harness = createHarness({ pairedClientIDs: clients });
    for (let index = 0; index < clients.length; index += 1) {
      await harness.manager.handle(clients[index], {
        cc_type: 'terminal_pty_open',
        v: 2,
        min_v: 2,
        request_id: `global-open-${index}`,
        trace_id: `global-trace-${index}`,
        agent_id: 'agent-test',
        terminal_id: `global-terminal-${index}`,
        workspace_id: workspaceID(harness.canonicalWorkspace),
        workspace_path: harness.canonicalWorkspace,
        cols: 80,
        rows: 24,
        pty_protocol_version: 1,
      });
    }

    expect(harness.ptyModule.spawn).toHaveBeenCalledTimes(16);
    expect(messages(harness, 'terminal_pty_open_response').at(-1).payload)
      .toEqual(expect.objectContaining({ status: 'error', code: 'TERMINAL_LIMIT_REACHED' }));
    await harness.manager.shutdown();
  });

  test('hung IM sends remain bounded and sustained output closes the PTY', async () => {
    const harness = createHarness({
      maxConcurrentSends: 1,
      maxPendingSends: 2,
      maxPendingOutputEvents: 2,
      maxPendingOutputBytes: 128,
      maxConcurrentEmergencySends: 1,
      maxPendingEmergencySends: 2,
    });
    await harness.open();
    harness.imClient.sendCustomMessage.mockImplementation(() => new Promise(() => {}));
    const proc = harness.ptyModule.processes[0];
    for (let index = 0; index < 1000; index += 1) {
      proc.emitData(`output-${index}-${'x'.repeat(80)}\r\n`);
    }
    await tick();

    const status = harness.manager.resourceStatus();
    expect(status.active_sends).toBeLessThanOrEqual(1);
    expect(status.pending_sends).toBeLessThanOrEqual(2);
    expect(status.active_emergency_sends).toBeLessThanOrEqual(1);
    expect(status.pending_emergency_sends).toBeLessThanOrEqual(2);
    expect(status.pending_output_events).toBeLessThanOrEqual(2);
    expect(status.active_terminals).toBe(0);
    expect(proc.signals).toContain('SIGTERM');
    expect(harness.imClient.sendCustomMessage.mock.calls.some(([, ccType, payload]) => (
      ccType === 'terminal_pty_error'
      && payload.code === 'TERMINAL_OUTPUT_BACKPRESSURE'
    ))).toBe(true);
    await harness.manager.shutdown({ graceMs: 0 });
  });

  test('repeated rejected IM delivery closes the PTY without unhandled rejection', async () => {
    const harness = createHarness({ maxDeliveryFailures: 2 });
    await harness.open();
    await tick();
    await tick();
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    harness.imClient.sendCustomMessage.mockRejectedValue(new Error('IM send rejected'));
    harness.ptyModule.processes[0].emitData('will-fail\r\n');
    await tick();
    await tick();

    expect(harness.manager.activeCount()).toBe(1);
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_attach',
      request_id: 'attach-after-rejection',
      trace_id: 'trace-attach-after-rejection',
      terminal_id: 'terminal-a',
      session_id: harness.sessionID,
      last_terminal_seq: 0,
    });
    await tick();
    await tick();

    expect(harness.manager.activeCount()).toBe(0);
    expect(harness.ptyModule.processes[0].signals).toContain('SIGTERM');
    expect(unhandled).toEqual([]);
    process.off('unhandledRejection', onUnhandled);
    await harness.manager.shutdown({ graceMs: 0 });
  });

  test('attach replay overflow fails closed instead of silently dropping events', async () => {
    const firstReplay = deferred();
    let replayBlocked = false;
    const harness = createHarness({
      maxConcurrentSends: 1,
      maxConcurrentEmergencySends: 3,
    });
    await harness.open();
    await tick();
    await tick();
    harness.manager.setTransportConnected(false);
    const data = 'replay-data\r\n';
    const overflow = Array.from({ length: 12 }, (_, i) => `overflow-${i}-${'x'.repeat(180)}\r\n`);
    const last = overflow.length - 1;
    harness.manager.replayMaxBytes = outputReplayBytes(harness, overflow[last], last + 3);
    harness.ptyModule.processes[0].emitData(data);
    harness.manager.setTransportConnected(true);
    harness.imClient.sendCustomMessage.mockImplementation(async (_to, ccType, payload) => {
      if (!replayBlocked
          && ccType === 'terminal_pty_output'
          && payload.replay === true) {
        replayBlocked = true;
        return firstReplay.promise;
      }
      return 'sent';
    });
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_attach',
      request_id: 'attach-overflow',
      trace_id: 'trace-attach-overflow',
      terminal_id: 'terminal-a',
      session_id: harness.sessionID,
      last_terminal_seq: 1,
    });
    await tick();
    expect(replayBlocked).toBe(true);
    for (const chunk of overflow) harness.ptyModule.processes[0].emitData(chunk);
    expect(harness.manager.resourceStatus().replay_bytes).toBe(harness.manager.replayMaxBytes);
    firstReplay.resolve('sent');
    await tick();
    await tick();

    expect(harness.manager.activeCount()).toBe(0);
    expect(harness.imClient.sendCustomMessage.mock.calls.some(([, ccType, payload]) => (
      ccType === 'terminal_pty_attach_response'
      && payload.request_id === 'attach-overflow'
      && payload.code === 'TERMINAL_OUTPUT_BACKPRESSURE'
    ))).toBe(true);
    await harness.manager.shutdown({ graceMs: 0 });
  });

  test('input queue is hard bounded and rejected input is not written later', async () => {
    const harness = createHarness();
    harness.manager.maxInputQueueItems = 2;
    await harness.open();
    const proc = harness.ptyModule.processes[0];
    const sends = [];
    for (let inputSeq = 1; inputSeq <= 100; inputSeq += 1) {
      sends.push(harness.manager.handle(harness.clientA, {
        cc_type: 'terminal_pty_input',
        terminal_id: 'terminal-a',
        trace_id: `input-${inputSeq}`,
        input_seq: inputSeq,
        data: `echo ${inputSeq}\r`,
      }));
    }
    await Promise.all(sends);
    await tick();

    expect(proc.writes.length).toBeLessThanOrEqual(2);
    expect(messages(harness, 'terminal_pty_error').some(
      item => item.payload.code === 'TERMINAL_INVALID_REQUEST'
    )).toBe(true);
    expect(harness.manager.resourceStatus().pending_input_items).toBe(0);
    await harness.manager.shutdown();
  });

  test('close is idempotent for the original owner and preserves correlation', async () => {
    const harness = createHarness();
    await harness.open();
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_close',
      request_id: 'close-1',
      trace_id: 'trace-close-1',
      terminal_id: 'terminal-a',
    });
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_close',
      request_id: 'close-2',
      trace_id: 'trace-close-2',
      terminal_id: 'terminal-a',
    });
    await tick();
    await tick();

    expect(messages(harness, 'terminal_pty_close_response').map(item => item.payload)).toEqual([
      expect.objectContaining({
        request_id: 'close-1',
        trace_id: 'trace-close-1',
        status: 'ok',
      }),
      expect.objectContaining({
        request_id: 'close-2',
        trace_id: 'trace-close-2',
        status: 'ok',
        already_closed: true,
      }),
    ]);
    await harness.manager.shutdown();
  });

  test('delayed workspace resolution rechecks pairing after client removal before spawn', async () => {
    const realpathGate = deferred();
    const harness = createHarness({
      workspaceDiscoveryOptions: {
        fsPromises: {
          realpath: jest.fn(() => realpathGate.promise),
          stat: fs.promises.stat.bind(fs.promises),
        },
      },
    });

    const opening = harness.open();
    await tick();
    harness.pairedClientIDs.delete(harness.clientA);
    await harness.manager.closeByClient(harness.clientA, 'client_unpaired');
    realpathGate.resolve(harness.canonicalWorkspace);
    await opening;
    await tick();

    expect(harness.ptyModule.spawn).not.toHaveBeenCalled();
    expect(messages(harness, 'terminal_pty_open_response')).toEqual([
      expect.objectContaining({
        to: harness.clientA,
        payload: expect.objectContaining({
          request_id: 'open-1',
          trace_id: 'trace-open',
          status: 'error',
          code: 'TERMINAL_FORBIDDEN',
        }),
      }),
    ]);
    await harness.manager.shutdown();
  });

  test('delayed workspace resolution rechecks shutdown state before spawn', async () => {
    const realpathGate = deferred();
    const harness = createHarness({
      workspaceDiscoveryOptions: {
        fsPromises: {
          realpath: jest.fn(() => realpathGate.promise),
          stat: fs.promises.stat.bind(fs.promises),
        },
      },
      shutdownGraceMs: 10,
      terminationConfirmMs: 10,
    });

    const opening = harness.open();
    await tick();
    await harness.manager.shutdown();
    realpathGate.resolve(harness.canonicalWorkspace);
    await opening;
    await tick();

    expect(harness.ptyModule.spawn).not.toHaveBeenCalled();
    expect(messages(harness, 'terminal_pty_open_response')).not.toContainEqual(
      expect.objectContaining({ payload: expect.objectContaining({ status: 'ok' }) })
    );
  });

  test('client removal drops queued output and replay without sending a post-revocation exit', async () => {
    const firstOutputSend = deferred();
    let holdOutput = false;
    const attempted = [];
    const harness = createHarness({
      maxConcurrentSends: 1,
      sendCustomMessage: async (to, ccType, payload) => {
        attempted.push({ to, cc_type: ccType, payload });
        if (holdOutput && ccType === 'terminal_pty_output') return firstOutputSend.promise;
        return `${ccType}-${attempted.length}`;
      },
    });
    await harness.open();
    await tick();
    holdOutput = true;

    const proc = harness.ptyModule.processes[0];
    proc.emitData('first-output');
    proc.emitData('second-output');
    await tick();
    expect(attempted.filter(item => item.cc_type === 'terminal_pty_output')).toHaveLength(1);

    harness.pairedClientIDs.delete(harness.clientA);
    await harness.manager.closeByClient(harness.clientA, 'client_unpaired');
    firstOutputSend.resolve('sent-before-revocation');
    await tick();
    await tick();

    expect(attempted.filter(item => item.cc_type === 'terminal_pty_output')).toHaveLength(1);
    expect(attempted.filter(item => item.cc_type === 'terminal_pty_exit')).toHaveLength(0);
    expect(harness.manager.resourceStatus().replay_bytes).toBe(0);
    await harness.manager.shutdown({ graceMs: 0 });
  });

  test('offline output stays bounded for attach replay after reconnect within grace', async () => {
    const harness = createHarness({ transportGraceMs: 90_000 });
    await harness.open();
    await tick();
    harness.sent.length = 0;

    harness.manager.setTransportConnected(false);
    harness.ptyModule.processes[0].emitData('offline-one');
    harness.ptyModule.processes[0].emitData('offline-two');
    await tick();

    expect(messages(harness, 'terminal_pty_output')).toHaveLength(0);
    expect(harness.manager.activeCount()).toBe(1);
    expect(harness.manager.resourceStatus().replay_bytes).toBeGreaterThan(0);

    harness.manager.setTransportConnected(true);
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_attach',
      request_id: 'attach-after-offline',
      trace_id: 'trace-attach-after-offline',
      terminal_id: 'terminal-a',
      session_id: harness.sessionID,
      last_terminal_seq: 0,
    });
    await tick();

    expect(messages(harness, 'terminal_pty_output').map(item => item.payload.data)).toEqual([
      'offline-one',
      'offline-two',
    ]);
    expect(harness.manager.activeCount()).toBe(1);
    await harness.manager.shutdown();
  });

  test('one output send rejection is recoverable but repeated attach delivery failure closes', async () => {
    let rejectOutput = true;
    const harness = createHarness({
      maxDeliveryFailures: 2,
      sendCustomMessage: async (_to, ccType) => {
        if (ccType === 'terminal_pty_output' && rejectOutput) {
          throw new Error('transient IM failure');
        }
        return 'sent';
      },
    });
    await harness.open();
    await tick();
    harness.ptyModule.processes[0].emitData('recoverable-output');
    await tick();
    await tick();

    expect(harness.manager.activeCount()).toBe(1);
    rejectOutput = false;
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_attach',
      request_id: 'attach-recover',
      trace_id: 'trace-attach-recover',
      terminal_id: 'terminal-a',
      session_id: harness.sessionID,
      last_terminal_seq: 0,
    });
    await tick();
    expect(harness.manager.activeCount()).toBe(1);

    rejectOutput = true;
    harness.ptyModule.processes[0].emitData('failure-two');
    await tick();
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_attach',
      request_id: 'attach-fails-again',
      trace_id: 'trace-attach-fails-again',
      terminal_id: 'terminal-a',
      session_id: harness.sessionID,
      last_terminal_seq: 0,
    });
    await tick();
    await tick();
    expect(harness.manager.activeCount()).toBe(0);
    await harness.manager.shutdown({ graceMs: 0 });
  });

  test('close waits for observed exit when SIGTERM is ignored and reports SIGKILL once', async () => {
    const harness = createHarness({
      ptyModule: fakePtyModule({ ignoreSigterm: true }),
      shutdownGraceMs: 15,
      terminationConfirmMs: 15,
    });
    await harness.open();
    await tick();
    harness.sent.length = 0;

    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_close',
      request_id: 'close-ignore-term',
      trace_id: 'trace-close-ignore-term',
      terminal_id: 'terminal-a',
    });
    await tick();

    expect(messages(harness, 'terminal_pty_close_response')).toHaveLength(1);
    expect(messages(harness, 'terminal_pty_exit')).toHaveLength(0);
    expect(harness.ptyModule.processes[0].signals).toContain('SIGTERM');

    await delay(25);
    await tick();
    const exits = messages(harness, 'terminal_pty_exit');
    expect(harness.ptyModule.processes[0].signals).toContain('SIGKILL');
    expect(exits).toHaveLength(1);
    expect(exits[0].payload).toEqual(expect.objectContaining({
      exit_code: 137,
      signal: '9',
      reason: 'client_close',
    }));
    await harness.manager.shutdown();
  });

  test('close reports termination unconfirmed without fabricating an exit', async () => {
    const harness = createHarness({
      ptyModule: fakePtyModule({ ignoreSigterm: true, ignoreSigkill: true }),
      shutdownGraceMs: 10,
      terminationConfirmMs: 10,
    });
    await harness.open();
    await tick();
    harness.sent.length = 0;

    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_close',
      request_id: 'close-unconfirmed',
      trace_id: 'trace-close-unconfirmed',
      terminal_id: 'terminal-a',
    });
    await delay(35);
    await tick();

    expect(messages(harness, 'terminal_pty_exit')).toHaveLength(0);
    expect(messages(harness, 'terminal_pty_error')).toEqual([
      expect.objectContaining({
        to: harness.clientA,
        payload: expect.objectContaining({
          request_id: 'close-unconfirmed',
          trace_id: 'trace-close-unconfirmed',
          code: 'TERMINAL_TERMINATION_UNCONFIRMED',
        }),
      }),
    ]);
    expect(harness.manager.activeCount()).toBe(0);
    expect(harness.manager.resourceStatus().closing_terminals).toBe(1);

    harness.ptyModule.processes[0].emitExit(137, 9);
    await tick();
    expect(messages(harness, 'terminal_pty_exit')).toHaveLength(1);
    expect(harness.manager.resourceStatus().closing_terminals).toBe(0);
    await harness.manager.shutdown();
  });

  test('cross-client malformed input and keepalive only error to the current sender correlation', async () => {
    const harness = createHarness();
    await harness.open();
    await tick();
    harness.sent.length = 0;

    await harness.manager.handle(harness.clientB, {
      cc_type: 'terminal_pty_input',
      request_id: 'bad-input-b',
      trace_id: 'trace-b-input',
      terminal_id: 'terminal-a',
      input_seq: 0,
      data: 123,
    });
    await harness.manager.handle(harness.clientB, {
      cc_type: 'terminal_pty_keepalive',
      request_id: 'bad-keepalive-b',
      trace_id: 'trace-b-keepalive',
      terminal_id: 'terminal-a',
      unexpected: true,
    });
    await tick();

    const errors = messages(harness, 'terminal_pty_error');
    expect(errors).toHaveLength(2);
    expect(errors.every(item => item.to === harness.clientB)).toBe(true);
    expect(errors.map(item => [item.payload.request_id, item.payload.trace_id])).toEqual([
      ['bad-input-b', 'trace-b-input'],
      ['bad-keepalive-b', 'trace-b-keepalive'],
    ]);
    expect(errors.every(item => item.payload.code === 'TERMINAL_FORBIDDEN')).toBe(true);
    expect(harness.manager.activeCount()).toBe(1);
    await harness.manager.shutdown();
  });

  test('foreign tombstone errors do not expose the owner trace or notify the owner', async () => {
    const harness = createHarness();
    await harness.open();
    await tick();
    harness.ptyModule.processes[0].emitExit(0, 0);
    await tick();
    harness.sent.length = 0;

    await harness.manager.handle(harness.clientB, {
      cc_type: 'terminal_pty_input',
      request_id: 'foreign-tombstone',
      trace_id: 'trace-foreign-tombstone',
      terminal_id: 'terminal-a',
      input_seq: 1,
      data: 'echo denied\r',
    });
    await tick();

    expect(messages(harness, 'terminal_pty_error')).toEqual([
      expect.objectContaining({
        to: harness.clientB,
        payload: expect.objectContaining({
          request_id: 'foreign-tombstone',
          trace_id: 'trace-foreign-tombstone',
          code: 'TERMINAL_NOT_FOUND',
        }),
      }),
    ]);
    expect(harness.sent.some(item => item.to === harness.clientA)).toBe(false);
    await harness.manager.shutdown();
  });

  test('attach catches output produced while the first replay send is blocked without a sequence gap', async () => {
    const firstReplay = deferred();
    const delivered = [];
    let blockReplay = false;
    let replayBlocked = false;
    const harness = createHarness({
      sendCustomMessage: async (to, ccType, payload) => {
        delivered.push({ to, cc_type: ccType, payload });
        if (blockReplay
            && !replayBlocked
            && ccType === 'terminal_pty_output'
            && payload.replay === true) {
          replayBlocked = true;
          return firstReplay.promise;
        }
        return 'sent';
      },
    });
    await harness.open();
    await tick();
    await tick();
    delivered.length = 0;

    harness.manager.setTransportConnected(false);
    harness.ptyModule.processes[0].emitData('OFFLINE_BEFORE_ATTACH');
    harness.manager.setTransportConnected(true);
    blockReplay = true;
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_attach',
      request_id: 'attach-catch-up',
      trace_id: 'trace-attach-catch-up',
      terminal_id: 'terminal-a',
      session_id: harness.sessionID,
      last_terminal_seq: 1,
    });
    await tick();
    expect(replayBlocked).toBe(true);

    harness.ptyModule.processes[0].emitData('OUTPUT_DURING_REPLAY');
    firstReplay.resolve('sent');
    await tick();
    await tick();
    await tick();

    const replayedOutputs = delivered.filter(item => item.cc_type === 'terminal_pty_output');
    expect(replayedOutputs.map(item => item.payload.data)).toEqual([
      'OFFLINE_BEFORE_ATTACH',
      'OUTPUT_DURING_REPLAY',
    ]);
    expect(replayedOutputs.map(item => item.payload.terminal_seq)).toEqual([2, 3]);
    expect(replayedOutputs.every(item => item.payload.replay === true)).toBe(true);
    const attachResponse = delivered.find(item => item.cc_type === 'terminal_pty_attach_response');
    const attachedState = delivered.find(item => (
      item.cc_type === 'terminal_pty_state' && item.payload.reason === 'attached'
    ));
    expect(attachResponse.payload.terminal_seq).toBe(3);
    expect(attachedState.payload.terminal_seq).toBe(4);
    expect(delivered.indexOf(attachResponse)).toBeGreaterThan(delivered.indexOf(replayedOutputs[1]));
    expect(delivered.indexOf(attachedState)).toBeGreaterThan(delivered.indexOf(attachResponse));
    await harness.manager.shutdown();
  });

  test('a concurrent attach receives an explicit retryable error while catch-up is active', async () => {
    const firstReplay = deferred();
    let replayBlocked = false;
    const delivered = [];
    const harness = createHarness({
      sendCustomMessage: async (to, ccType, payload) => {
        delivered.push({ to, cc_type: ccType, payload });
        if (!replayBlocked
            && ccType === 'terminal_pty_output'
            && payload.replay === true) {
          replayBlocked = true;
          return firstReplay.promise;
        }
        return 'sent';
      },
    });
    await harness.open();
    await tick();
    harness.manager.setTransportConnected(false);
    harness.ptyModule.processes[0].emitData('REPLAY');
    harness.manager.setTransportConnected(true);
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_attach',
      request_id: 'attach-primary',
      trace_id: 'trace-attach-primary',
      terminal_id: 'terminal-a',
      session_id: harness.sessionID,
      last_terminal_seq: 1,
    });
    await tick();
    await harness.manager.handle(harness.clientA, {
      cc_type: 'terminal_pty_attach',
      request_id: 'attach-concurrent',
      trace_id: 'trace-attach-concurrent',
      terminal_id: 'terminal-a',
      session_id: harness.sessionID,
      last_terminal_seq: 1,
    });
    firstReplay.resolve('sent');
    await tick();
    await tick();
    await tick();

    expect(delivered).toContainEqual(expect.objectContaining({
      to: harness.clientA,
      cc_type: 'terminal_pty_attach_response',
      payload: expect.objectContaining({
        request_id: 'attach-concurrent',
        trace_id: 'trace-attach-concurrent',
        status: 'error',
        code: 'TERMINAL_ATTACH_IN_PROGRESS',
      }),
    }));
    await harness.manager.shutdown();
  });

  test('one open response rejection keeps the Shell and duplicate open reuses it', async () => {
    let openResponseAttempts = 0;
    const delivered = [];
    const harness = createHarness({
      maxDeliveryFailures: 2,
      sendCustomMessage: async (to, ccType, payload) => {
        if (ccType === 'terminal_pty_open_response') {
          openResponseAttempts += 1;
          if (openResponseAttempts === 1) throw new Error('transient open response failure');
        }
        delivered.push({ to, cc_type: ccType, payload });
        return 'sent';
      },
    });

    await harness.open();
    await tick();
    await tick();
    expect(harness.manager.activeCount()).toBe(1);
    expect(harness.ptyModule.processes[0].signals).not.toContain('SIGTERM');

    await harness.open({ request_id: 'open-retry', trace_id: 'trace-open-retry' });
    await tick();
    await tick();
    expect(harness.ptyModule.spawn).toHaveBeenCalledTimes(1);
    expect(delivered).toContainEqual(expect.objectContaining({
      cc_type: 'terminal_pty_open_response',
      payload: expect.objectContaining({
        request_id: 'open-retry',
        trace_id: 'trace-open-retry',
        status: 'ok',
      }),
    }));
    expect(harness.manager.activeCount()).toBe(1);
    await harness.manager.shutdown();
  });

  test('repeated open response failures reach the bounded threshold before closing', async () => {
    const harness = createHarness({
      maxDeliveryFailures: 2,
      sendCustomMessage: async (_to, ccType) => {
        if (ccType === 'terminal_pty_open_response') throw new Error('open response unavailable');
        return 'sent';
      },
    });

    await harness.open();
    await tick();
    await tick();
    expect(harness.manager.activeCount()).toBe(1);
    expect(harness.ptyModule.processes[0].signals).not.toContain('SIGTERM');

    await harness.open({ request_id: 'open-failure-two', trace_id: 'trace-open-failure-two' });
    await tick();
    await tick();
    expect(harness.ptyModule.spawn).toHaveBeenCalledTimes(1);
    expect(harness.manager.activeCount()).toBe(0);
    expect(harness.ptyModule.processes[0].signals).toContain('SIGTERM');
    await harness.manager.shutdown({ graceMs: 0 });
  });

  test('open response recovery state is still terminated by revocation and shutdown', async () => {
    const createRecoveringHarness = () => createHarness({
      maxDeliveryFailures: 3,
      shutdownGraceMs: 10,
      terminationConfirmMs: 10,
      sendCustomMessage: async (_to, ccType) => {
        if (ccType === 'terminal_pty_open_response') throw new Error('open response unavailable');
        return 'sent';
      },
    });

    const revoked = createRecoveringHarness();
    await revoked.open();
    await tick();
    revoked.pairedClientIDs.delete(revoked.clientA);
    await revoked.manager.closeByClient(revoked.clientA, 'client_unpaired');
    await tick();
    expect(revoked.manager.activeCount()).toBe(0);
    expect(revoked.ptyModule.processes[0].signals).toContain('SIGTERM');
    await revoked.manager.shutdown({ graceMs: 0 });

    const stopped = createRecoveringHarness();
    await stopped.open();
    await tick();
    await stopped.manager.shutdown({ graceMs: 10 });
    expect(stopped.manager.activeCount()).toBe(0);
    expect(stopped.ptyModule.processes[0].signals).toContain('SIGTERM');
  });
});
