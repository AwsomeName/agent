const path = require('path');
const { spawnSync } = require('child_process');
const { EventEmitter } = require('events');
const {
  AcpBridge,
  acpTextChunk,
} = require('../src/acp-bridge');
const { RuntimeBridge } = require('../src/runtime-bridge');
const { AcpRuntime } = require('../src/runtimes/acp');
const {
  AcpProcessConnection,
  copyAllowedEnvironment,
  summarizeStderrTail,
  withTimeout,
} = require('../src/acp/process-launcher');
const {
  acpError,
  ACP_MIN_NODE_MAJOR,
  nodeMajor,
  assertAcpNodeVersion,
  loadAcpSdk,
} = require('../src/acp/sdk');

// Only subprocesses loading the actual ACP SDK need its Node runtime.
// Keep protocol, controller and permission tests active on older Node.
const supportsAcpSdk = nodeMajor() >= ACP_MIN_NODE_MAJOR;
const sdkTest = supportsAcpSdk ? test : test.skip;

const fakeServer = path.join(__dirname, 'fixtures', 'fake-acp-server.js');
const crashBridgeFixture = path.join(__dirname, 'fixtures', 'acp-bridge-crash-fixture.js');
const stubbornCancelFixture = path.join(
  __dirname,
  'fixtures',
  'acp-bridge-stubborn-cancel-fixture.js'
);
const resumeBridgeFixture = path.join(__dirname, 'fixtures', 'acp-bridge-resume-fixture.js');
const restartBridgeFixture = path.join(__dirname, 'fixtures', 'acp-bridge-restart-fixture.js');
const probeScript = path.join(__dirname, '..', 'scripts', 'probe-acp-v1.js');
const descriptor = {
  id: 'fake_acp',
  label: 'Fake ACP',
  command: process.execPath,
  args: [fakeServer],
};
const BARE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function createMockIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

function runProtocolProbe(extraServerArgs = [], extraProbeArgs = []) {
  return spawnSync(process.execPath, [
    probeScript,
    '--runtime-id', 'fake_acp',
    '--command', process.execPath,
    '--arg', fakeServer,
    ...extraServerArgs.flatMap(value => ['--arg', value]),
    '--cwd', process.cwd(),
    '--prompt', 'reply OK',
    ...extraProbeArgs,
  ], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 10_000,
  });
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for ACP test condition.');
}

function createFakeControllerFactory() {
  let nextSession = 0;
  return (_descriptor, options) => {
    nextSession += 1;
    const sessionID = `fake-acp-session-${nextSession}`;
    let resolvePrompt = null;
    return {
      sessionID,
      async start({ onRuntimeSessionId }) {
        onRuntimeSessionId?.(sessionID);
        return {
          sessionId: sessionID,
          initialize: { protocolVersion: 1 },
        };
      },
      async prompt(text) {
        if (text === 'wait-for-cancel') {
          await options.onSessionUpdate({
            sessionId: sessionID,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'working' },
            },
          });
          return new Promise(resolve => { resolvePrompt = resolve; });
        }
        await options.onSessionUpdate({
          sessionId: sessionID,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'O' },
          },
        });
        await options.onSessionUpdate({
          sessionId: sessionID,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'K' },
          },
        });
        return { stopReason: 'end_turn' };
      },
      async cancel() {
        resolvePrompt?.({ stopReason: 'cancelled' });
        resolvePrompt = null;
        return true;
      },
      async close() {},
    };
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createPermissionControllerFactory(observed, options = {}) {
  let sequence = 0;
  return (_runtimeDescriptor, callbacks) => {
    sequence += 1;
    const currentSequence = sequence;
    const runtimeSessionID = `permission-runtime-${currentSequence}`;
    const committed = createDeferred();
    const record = { runtimeSessionID, committed, outcome: null };
    observed.push(record);
    return {
      sessionID: runtimeSessionID,
      async start({ onRuntimeSessionId }) {
        onRuntimeSessionId?.(runtimeSessionID);
        return { sessionId: runtimeSessionID, initialize: { protocolVersion: 1 } };
      },
      async prompt() {
        await callbacks.onSessionUpdate({
          sessionId: runtimeSessionID,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: options.toolCallID || 'shared-tool-id',
            title: 'Write approval.txt',
            kind: 'edit',
            status: options.initialToolStatus || 'pending',
            locations: [{ path: '/tmp/approval.txt' }],
            rawInput: { file_path: '/tmp/approval.txt', content: 'ACP_OK' },
          },
        });
        record.outcome = await callbacks.onPermissionRequest({
          sessionId: runtimeSessionID,
          toolCall: {
            toolCallId: options.toolCallID || 'shared-tool-id',
            title: 'Write approval.txt',
            kind: 'edit',
            ...(options.omitPermissionStatus
              ? {}
              : { status: options.permissionStatus || 'pending' }),
            locations: [{ path: '/tmp/approval.txt' }],
          },
          options: options.permissionOptions || [
            { optionId: `allow-${currentSequence}`, kind: 'allow_once', name: 'Allow once' },
            { optionId: `allow-always-${currentSequence}`, kind: 'allow_always', name: 'Always allow' },
            { optionId: `reject-${currentSequence}`, kind: 'reject_once', name: 'Reject once' },
          ],
          ...(options.permissionRequestExtras || {}),
        }, {
          waitForResponseCommit: () => committed.promise,
        });
        committed.resolve();
        const selectedOptionID = record.outcome?.outcome?.optionId || '';
        await callbacks.onSessionUpdate({
          sessionId: runtimeSessionID,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: options.toolCallID || 'shared-tool-id',
            status: record.outcome?.outcome?.outcome === 'selected'
              && selectedOptionID.startsWith('allow-')
              ? 'completed'
              : 'failed',
            rawOutput: selectedOptionID,
          },
        });
        return { stopReason: 'end_turn' };
      },
      async cancel() {
        committed.resolve();
        return true;
      },
      async close() {
        committed.reject(new Error('permission controller closed'));
      },
    };
  };
}

describe('ACP V1 protocol prototype', () => {
  test('repository retains the request-bound Stop convergence implementation', () => {
    expect(require('semver').gte(require('../package.json').version, '0.8.0')).toBe(true);
    expect(typeof AcpBridge.prototype.cancelGeneration).toBe('function');
    expect(typeof AcpBridge.prototype._cancelActiveTurn).toBe('function');
    expect(typeof AcpBridge.prototype._sendStreamEnd).toBe('function');
  });

  test('loads only a stable V1 SDK on Node 18+', async () => {
    expect(() => assertAcpNodeVersion('16.20.2')).toThrow(
      expect.objectContaining({ code: 'ACP_NODE_VERSION_UNSUPPORTED' })
    );
    const importer = jest.fn(async () => ({ PROTOCOL_VERSION: 1 }));
    await expect(loadAcpSdk({ nodeVersion: '18.0.0', importer })).resolves.toEqual({
      PROTOCOL_VERSION: 1,
    });
    expect(importer).toHaveBeenCalledWith('@agentclientprotocol/sdk');
  });

  test('rejects a non-V1 SDK surface', async () => {
    await expect(loadAcpSdk({
      nodeVersion: '22.0.0',
      importer: async () => ({ PROTOCOL_VERSION: 2 }),
    })).rejects.toMatchObject({ code: 'ACP_PROTOCOL_MISMATCH' });
  });

  test('sanitizes child environment instead of inheriting Agent secrets', () => {
    expect(copyAllowedEnvironment({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      CHATCC_IM_USERSIG: 'secret',
      TENCENT_SECRET_KEY: 'secret',
      RUNTIME_AUTH_FILE: '/tmp/runtime-auth',
    }, ['RUNTIME_AUTH_FILE'])).toEqual({
      HOME: '/tmp/home',
      PATH: '/usr/bin',
      RUNTIME_AUTH_FILE: '/tmp/runtime-auth',
    });
  });

  test('summarizes ACP stderr without exposing credentials or private paths', () => {
    const summary = summarizeStderrTail(
      'failure token=super-secret\nread /Users/alice/private/project https://example.test/account?id=7'
    );
    expect(summary).toContain('bytes=');
    expect(summary).toContain('lines=2');
    expect(summary).toContain('token=[redacted]');
    expect(summary).toContain('[path]');
    expect(summary).toContain('[url]');
    expect(summary).not.toContain('super-secret');
    expect(summary).not.toContain('alice');
  });

  test('uses a distinct bounded timeout for ACP session startup', async () => {
    await expect(withTimeout(
      new Promise(() => {}),
      5,
      null,
      {
        code: 'ACP_SESSION_START_TIMEOUT',
        message: 'ACP session startup timed out.',
      }
    )).rejects.toMatchObject({
      code: 'ACP_SESSION_START_TIMEOUT',
      message: 'ACP session startup timed out.',
    });
  });

  test('closing the controller settles a prompt whose SDK request never returns', async () => {
    const connection = new AcpProcessConnection(descriptor);
    connection._sdk = {
      methods: { agent: { session: { prompt: 'session/prompt' } } },
    };
    connection._sessionID = 'hung-runtime-session';
    connection._connection = {
      agent: { request: jest.fn(() => new Promise(() => {})) },
      close: jest.fn(),
    };

    const prompt = connection.prompt('never return');
    await connection.close();

    await expect(prompt).rejects.toMatchObject({ code: 'ACP_CONNECTION_CLOSED' });
    expect(connection._connection.close).toHaveBeenCalledTimes(1);
  });

  test('a failed SIGKILL confirmation keeps close retryable', async () => {
    const proc = new EventEmitter();
    proc.exitCode = null;
    proc.signalCode = null;
    proc.stdin = { end: jest.fn() };
    let allowExit = false;
    proc.kill = jest.fn((signal) => {
      if (allowExit && signal === 'SIGTERM') {
        proc.signalCode = 'SIGTERM';
        queueMicrotask(() => proc.emit('exit', null, 'SIGTERM'));
      }
      return true;
    });
    const connection = new AcpProcessConnection(descriptor, {
      shutdownGraceMs: 1,
      shutdownKillWaitMs: 1,
    });
    connection._process = proc;
    connection._connection = { close: jest.fn() };

    await expect(connection.close()).rejects.toMatchObject({
      code: 'ACP_PROCESS_TERMINATION_FAILED',
    });
    expect(connection._closePromise).toBeNull();
    expect(proc.kill.mock.calls.map(call => call[0])).toEqual(['SIGTERM', 'SIGKILL']);

    allowExit = true;
    await expect(connection.close()).resolves.toBeUndefined();
    expect(proc.kill.mock.calls.map(call => call[0])).toEqual([
      'SIGTERM',
      'SIGKILL',
      'SIGTERM',
    ]);
    expect(proc.signalCode).toBe('SIGTERM');
  });

  if (!supportsAcpSdk) {
    test('reports the unsupported Node version before starting an ACP session', () => {
      const result = runProtocolProbe();
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        ok: false,
        code: 'ACP_NODE_VERSION_UNSUPPORTED',
      });
    });
  }

  sdkTest('crosses real child stdio through the official SDK and fake ACP server', () => {
    const result = runProtocolProbe();
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual(expect.objectContaining({
      ok: true,
      protocolVersion: 1,
      runtimeSessionId: 'fake-acp-session-1',
      stopReason: 'end_turn',
      text: 'OK',
    }));
  });

  sdkTest('forces and verifies the descriptor manual mode before the first prompt', () => {
    const result = runProtocolProbe([], [
      '--permission-config-id', 'mode',
      '--manual-permission-value', 'default',
    ]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual(expect.objectContaining({
      ok: true,
      permissionMode: 'default',
    }));
  });

  sdkTest('fails closed when the descriptor manual mode is not advertised', () => {
    const result = runProtocolProbe(['missing-manual-mode'], [
      '--permission-config-id', 'mode',
      '--manual-permission-value', 'default',
    ]);
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual(expect.objectContaining({
      ok: false,
      code: 'ACP_PERMISSION_MODE_UNSUPPORTED',
    }));
  });

  sdkTest.each([
    ['malformed initialize', 'malformed-initialize', 'ACP_PROTOCOL_ERROR'],
    ['wrong protocol version', 'wrong-version', 'ACP_PROTOCOL_MISMATCH'],
    ['runtime exit during prompt', 'exit-during-prompt', 'ACP_RUNTIME_EXITED'],
    ['stdout close during prompt', 'close-stdout-during-prompt', 'ACP_TRANSPORT_CLOSED'],
  ])('fails closed on %s', (_name, mode, code) => {
    const result = runProtocolProbe([mode]);
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual(expect.objectContaining({
      ok: false,
      code,
    }));
  });

  sdkTest.each([
    ['process exit', 'exit-during-prompt', 'ACP_RUNTIME_EXITED'],
    ['stdout transport close', 'close-stdout-during-prompt', 'ACP_TRANSPORT_CLOSED'],
  ])('maps a real ACP child %s to one App failure without replaying the prompt', (
    _label, mode, expectedCode
  ) => {
    const result = spawnSync(process.execPath, [crashBridgeFixture, mode], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout.trim());
    expect(output.endings).toHaveLength(1);
    expect(output.endings[0]).toMatchObject({
      request_id: 'request-crash',
      trace_id: 'trace-crash',
      session_id: 'session-crash',
      runtime: 'fake_acp',
      exit_code: 1,
      final_state: 'runtime_error',
      code: expectedCode,
    });
    expect(output.spawnCount).toBe(1);
    expect(output.controllerCount).toBe(0);
    expect(output.activeTurnCount).toBe(0);
  });

  test('maps fake ACP text stream to App messages and persists runtime session id', async () => {
    const im = createMockIM();
    const bridge = new AcpBridge(im, {
      descriptor,
      controllerFactory: createFakeControllerFactory(),
      maxConcurrency: 1,
    });
    const onRuntimeSessionId = jest.fn();

    await bridge.handleUserText('owner-1', 'reply OK', 'session-1', {
      cwd: process.cwd(),
      requestId: 'request-1',
      onRuntimeSessionId,
    });

    expect(onRuntimeSessionId).toHaveBeenCalledWith('fake-acp-session-1');
    expect(im.messages.map(message => message.ccType)).toEqual([
      'stream_start',
      'stream_chunk',
      'stream_chunk',
      'stream_end',
    ]);
    expect(im.messages.filter(message => message.ccType === 'stream_chunk')
      .map(message => message.payload.delta).join('')).toBe('OK');
    expect(im.messages.filter(message => message.ccType === 'agent_text')).toHaveLength(0);
    expect(im.messages.find(message => message.ccType === 'stream_end').payload).toMatchObject({
      runtime: 'fake_acp',
      runtime_session_id: 'fake-acp-session-1',
      adapter: 'acp_v1',
      exit_code: 0,
      final_state: 'final_text',
      final_text: 'OK',
      stop_reason: 'end_turn',
    });

    await bridge.killAll();
  });

  test('coalesces duplicate ACP tool updates while preserving one terminal update', async () => {
    const im = createMockIM();
    const traces = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      traceLogger: line => traces.push(line),
      controllerFactory: (_runtimeDescriptor, callbacks) => ({
        sessionID: 'runtime-duplicate-tools',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('runtime-duplicate-tools');
          return { sessionId: 'runtime-duplicate-tools', initialize: { protocolVersion: 1 } };
        },
        async prompt() {
          await callbacks.onSessionUpdate({
            sessionId: 'runtime-duplicate-tools',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tool-duplicate',
              title: 'Run duplicate command',
              kind: 'execute',
              status: 'in_progress',
              rawOutput: 'same progress',
            },
          });
          for (let index = 0; index < 1_000; index += 1) {
            await callbacks.onSessionUpdate({
              sessionId: 'runtime-duplicate-tools',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tool-duplicate',
                status: 'in_progress',
                rawOutput: 'same progress',
              },
            });
          }
          for (let index = 0; index < 2; index += 1) {
            await callbacks.onSessionUpdate({
              sessionId: 'runtime-duplicate-tools',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tool-duplicate',
                status: 'completed',
                rawOutput: 'done',
              },
            });
          }
          return { stopReason: 'end_turn' };
        },
        async cancel() { return true; },
        async close() {},
      }),
    });

    await bridge.handleUserText('owner-1', 'duplicate updates', 'session-duplicate-tools', {
      requestId: 'request-duplicate-tools',
      traceId: 'trace-duplicate-tools',
    });

    const tools = im.messages.filter(message => message.ccType === 'agent_tool');
    expect(tools).toHaveLength(2);
    expect(tools.map(message => message.payload.state)).toEqual(['executing', 'completed']);
    expect(tools.every(message => (
      message.payload.request_id === 'request-duplicate-tools'
      && message.payload.trace_id === 'trace-duplicate-tools'
      && BARE_UUID.test(message.payload.tool_use_id)
      && message.payload.tool_use_id === tools[0].payload.tool_use_id
    ))).toBe(true);
    expect(traces.some(line => (
      line.includes('action=tool_updates_coalesced')
      && line.includes('exact_duplicates=1000')
    ))).toBe(true);
    await bridge.killAll();
  });

  test('caps changing ACP progress updates but never drops the terminal state', async () => {
    const im = createMockIM();
    const traces = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxToolProgressEventsPerWindow: 3,
      toolProgressWindowMs: 10_000,
      traceLogger: line => traces.push(line),
      controllerFactory: (_runtimeDescriptor, callbacks) => ({
        sessionID: 'runtime-progress-flood',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('runtime-progress-flood');
          return { sessionId: 'runtime-progress-flood', initialize: { protocolVersion: 1 } };
        },
        async prompt() {
          await callbacks.onSessionUpdate({
            sessionId: 'runtime-progress-flood',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tool-progress-flood',
              title: 'Run changing command',
              kind: 'execute',
              status: 'in_progress',
              rawOutput: 'progress-0',
            },
          });
          for (let index = 1; index < 20; index += 1) {
            await callbacks.onSessionUpdate({
              sessionId: 'runtime-progress-flood',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tool-progress-flood',
                status: 'in_progress',
                rawOutput: `progress-${index}`,
              },
            });
          }
          await callbacks.onSessionUpdate({
            sessionId: 'runtime-progress-flood',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tool-progress-flood',
              status: 'completed',
              rawOutput: 'done',
            },
          });
          return { stopReason: 'end_turn' };
        },
        async cancel() { return true; },
        async close() {},
      }),
    });

    await bridge.handleUserText('owner-1', 'changing updates', 'session-progress-flood', {
      requestId: 'request-progress-flood',
    });

    const tools = im.messages.filter(message => message.ccType === 'agent_tool');
    expect(tools.filter(message => message.payload.state === 'executing')).toHaveLength(3);
    expect(tools.filter(message => message.payload.state === 'completed')).toHaveLength(1);
    expect(traces.some(line => (
      line.includes('action=tool_updates_coalesced')
      && line.includes('throttled_progress=17')
    ))).toBe(true);
    await bridge.killAll();
  });

  test.each([
    ['think', 'agent_status', 'thinking', null],
    ['switch_mode', 'agent_status', 'thinking', null],
    ['execute', 'agent_tool', null, 'Bash'],
    ['other', 'agent_tool', null, 'Generic'],
  ])('maps ACP %s updates without inventing a Bash card', async (
    toolKind, expectedType, expectedStatus, expectedTool
  ) => {
    const im = createMockIM();
    const bridge = new AcpBridge(im, {
      descriptor,
      controllerFactory: (_runtimeDescriptor, callbacks) => ({
        sessionID: `runtime-${toolKind}`,
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.(`runtime-${toolKind}`);
          return { sessionId: `runtime-${toolKind}`, initialize: { protocolVersion: 1 } };
        },
        async prompt() {
          await callbacks.onSessionUpdate({
            sessionId: `runtime-${toolKind}`,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `tool-${toolKind}`,
              title: `${toolKind} title`,
              summary: `${toolKind} summary`,
              kind: toolKind,
              status: 'in_progress',
              rawInput: { command: 'safe-command' },
            },
          });
          await callbacks.onSessionUpdate({
            sessionId: `runtime-${toolKind}`,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: `tool-${toolKind}`,
              status: 'completed',
            },
          });
          return { stopReason: 'end_turn' };
        },
        async cancel() { return true; },
        async close() {},
      }),
    });

    await bridge.handleUserText('owner-1', 'tool mapping', `session-${toolKind}`, {
      requestId: `request-${toolKind}`,
    });

    const visibleUpdates = im.messages.filter(message => (
      message.ccType === 'agent_status' || message.ccType === 'agent_tool'
    ));
    expect(visibleUpdates).toHaveLength(expectedType === 'agent_status' ? 1 : 2);
    expect(visibleUpdates.every(message => message.ccType === expectedType)).toBe(true);
    expect(visibleUpdates.every(message => (
      BARE_UUID.test(message.payload.tool_use_id)
      && message.payload.tool_use_id === visibleUpdates[0].payload.tool_use_id
      && message.payload.tool_kind === toolKind
    ))).toBe(true);
    if (expectedStatus) {
      expect(visibleUpdates.every(message => message.payload.status === expectedStatus)).toBe(true);
      expect(im.messages.some(message => (
        message.ccType === 'agent_tool' && message.payload.tool === 'Bash'
      ))).toBe(false);
    } else {
      expect(visibleUpdates.every(message => message.payload.tool === expectedTool)).toBe(true);
      expect(visibleUpdates[1].payload).toMatchObject({
        state: 'completed',
        title: `${toolKind} title`,
        summary: `${toolKind} summary`,
      });
    }
    await bridge.killAll();
  });

  test('emits throttled long-running status for a silent prompt without auto-killing it', async () => {
    const im = createMockIM();
    const promptFinished = createDeferred();
    const cancel = jest.fn(async () => {
      promptFinished.resolve({ stopReason: 'cancelled' });
      return true;
    });
    const close = jest.fn(async () => {});
    const bridge = new AcpBridge(im, {
      descriptor,
      longRunningWarningMs: 15,
      longRunningThrottleMs: 50,
      runtimeStalledMs: 30,
      cancelGraceMs: 100,
      controllerFactory: (_runtimeDescriptor, callbacks) => ({
        sessionID: 'silent-long-runtime',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('silent-long-runtime');
          return { sessionId: 'silent-long-runtime', initialize: { protocolVersion: 1 } };
        },
        async prompt() {
          await callbacks.onSessionUpdate({
            sessionId: 'silent-long-runtime',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'silent-think',
              title: 'Reasoning about the project',
              kind: 'think',
              status: 'in_progress',
            },
          });
          return promptFinished.promise;
        },
        cancel,
        close,
      }),
    });
    const turn = bridge.handleUserText('owner-1', 'stay alive', 'silent-long-session', {
      requestId: 'silent-long-request',
      traceId: 'silent-long-trace',
    });

    await waitFor(() => im.messages.some(message => (
      message.ccType === 'agent_status'
      && message.payload.status === 'long_running'
    )));
    const status = im.messages.find(message => (
      message.ccType === 'agent_status'
      && message.payload.status === 'long_running'
    )).payload;
    expect(status).toMatchObject({
      request_id: 'silent-long-request',
      trace_id: 'silent-long-trace',
      session_id: 'silent-long-session',
      runtime_session_id: 'silent-long-runtime',
      last_acp_update_type: 'tool_call',
      last_tool: expect.objectContaining({
        tool_use_id: expect.stringMatching(BARE_UUID),
        tool_kind: 'think',
        status: 'in_progress',
      }),
    });
    expect(status.elapsed_ms).toBeGreaterThanOrEqual(15);
    expect(cancel).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(bridge.getActiveTurn('silent-long-session', 'owner-1')).toMatchObject({
      request_id: 'silent-long-request',
      status: 'running',
      last_acp_update_type: 'tool_call',
      last_tool: expect.objectContaining({ tool_kind: 'think' }),
    });

    await bridge.cancelGeneration('silent-long-session', 'owner-1', {
      cancelRequestID: 'cancel-silent-long',
      targetRequestID: 'silent-long-request',
    });
    await turn;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  test('an App reconnect snapshot preserves request-bound Stop for the live turn', async () => {
    const im = createMockIM();
    const promptFinished = createDeferred();
    const cancel = jest.fn(async () => {
      promptFinished.resolve({ stopReason: 'cancelled' });
      return true;
    });
    const bridge = new AcpBridge(im, {
      descriptor,
      controllerFactory: () => ({
        sessionID: 'reconnect-runtime-session',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('reconnect-runtime-session');
          return { sessionId: 'reconnect-runtime-session', initialize: { protocolVersion: 1 } };
        },
        async prompt() { return promptFinished.promise; },
        cancel,
        async close() {},
      }),
    });
    const turn = bridge.handleUserText('ipad-owner', 'keep working', 'reconnect-session', {
      requestId: 'reconnect-active-request',
      traceId: 'reconnect-trace',
    });
    await waitFor(() => bridge.getActiveTurn('reconnect-session', 'ipad-owner')?.runtime_session_id);

    const activeTurn = bridge.getActiveTurn('reconnect-session', 'ipad-owner');
    expect(activeTurn).toMatchObject({
      owner: 'ipad-owner',
      client_id: 'ipad-owner',
      session_id: 'reconnect-session',
      request_id: 'reconnect-active-request',
      trace_id: 'reconnect-trace',
      runtime_session_id: 'reconnect-runtime-session',
      status: 'running',
    });
    expect(bridge.getActiveTurn('reconnect-session', 'other-owner')).toBeNull();

    await expect(bridge.cancelGeneration('reconnect-session', 'ipad-owner', {
      cancelRequestID: 'reconnect-cancel-request',
      targetRequestID: activeTurn.request_id,
      requestedRuntimeSessionID: activeTurn.runtime_session_id,
    })).resolves.toMatchObject({
      ok: true,
      target_request_id: 'reconnect-active-request',
    });
    await turn;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(im.messages.filter(message => (
      message.ccType === 'stream_end'
      && message.payload.request_id === 'reconnect-active-request'
    ))).toHaveLength(1);
  });

  test('closes only the requested persistent ACP session controller', async () => {
    const im = createMockIM();
    const controllers = new Map();
    const bridge = new AcpBridge(im, {
      descriptor,
      controllerFactory: (_descriptor, options) => {
        const sessionID = `runtime-${controllers.size + 1}`;
        const controller = {
          sessionID,
          start: jest.fn(async ({ onRuntimeSessionId }) => {
            onRuntimeSessionId?.(sessionID);
            return { sessionId: sessionID, initialize: { protocolVersion: 1 } };
          }),
          prompt: jest.fn(async () => {
            await options.onSessionUpdate({
              sessionId: sessionID,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'OK' },
              },
            });
            return { stopReason: 'end_turn' };
          }),
          cancel: jest.fn(async () => true),
          close: jest.fn(async () => {}),
        };
        controllers.set(sessionID, controller);
        return controller;
      },
      maxConcurrency: 2,
    });

    await bridge.handleUserText('owner', 'one', 'chat-one', { requestId: 'req-one' });
    await bridge.handleUserText('owner', 'two', 'chat-two', { requestId: 'req-two' });

    await expect(bridge.closeSession('chat-one', {
      from: 'owner',
      reason: 'session_deleted',
    })).resolves.toBe(true);

    expect(controllers.get('runtime-1').close).toHaveBeenCalledTimes(1);
    expect(controllers.get('runtime-2').close).not.toHaveBeenCalled();
    expect(bridge._controllers.has('chat-one')).toBe(false);
    expect(bridge._controllers.has('chat-two')).toBe(true);

    await bridge.killAll();
  });

  test('closing an active ACP session emits one lifecycle failure and settles the turn', async () => {
    const im = createMockIM();
    let resolvePrompt;
    const controller = {
      sessionID: 'active-runtime-session',
      async start({ onRuntimeSessionId }) {
        onRuntimeSessionId?.(this.sessionID);
        return { sessionId: this.sessionID, initialize: { protocolVersion: 1 } };
      },
      prompt: jest.fn(() => new Promise(resolve => { resolvePrompt = resolve; })),
      cancel: jest.fn(async () => true),
      close: jest.fn(async () => {
        resolvePrompt?.({ stopReason: 'end_turn' });
      }),
    };
    const bridge = new AcpBridge(im, {
      descriptor,
      controllerFactory: () => controller,
      maxConcurrency: 1,
    });

    const turn = bridge.handleUserText('owner-active', 'keep working', 'chat-active', {
      requestId: 'req-active',
    });
    await waitFor(() => bridge._activeTurns.has('chat-active') && resolvePrompt);
    await bridge.closeSession('chat-active', {
      from: 'owner-active',
      reason: 'session_deleted',
    });
    await turn;

    const endings = im.messages.filter(message => message.ccType === 'stream_end');
    expect(endings).toHaveLength(1);
    expect(endings[0].payload).toMatchObject({
      session_id: 'chat-active',
      exit_code: 1,
      final_state: 'runtime_error',
      code: 'ACP_SESSION_DELETED',
    });
    expect(controller.close).toHaveBeenCalledTimes(1);
    expect(bridge._controllers.has('chat-active')).toBe(false);
    expect(bridge._activeTurns.has('chat-active')).toBe(false);
  });

  test('plugs into RuntimeBridge without registering a selectable product runtime', async () => {
    const im = createMockIM();
    const runtime = new AcpRuntime(descriptor, {
      preflightResult: { ok: true, version: 'fake-1.0.0' },
    });
    const bridge = new RuntimeBridge(im, {
      runtime,
      bridgeOptions: {
        controllerFactory: createFakeControllerFactory(),
        maxConcurrency: 1,
      },
    });

    expect(runtime.meta()).toEqual(expect.objectContaining({
      id: 'fake_acp',
      adapter: 'acp_v1',
      protocol_version: 1,
      preflight_ok: true,
      capabilities: expect.objectContaining({
        streaming: true,
        acp_v1: true,
        tools: false,
        approvals: false,
        runtime_select: false,
      }),
    }));
    await bridge.handleUserText('owner-1', 'reply OK', 'session-runtime-bridge', {
      runtime,
      requestId: 'request-runtime-bridge',
    });
    expect(im.messages.find(message => message.ccType === 'stream_end').payload).toMatchObject({
      runtime: 'fake_acp',
      final_text: 'OK',
    });
    await bridge.killAll();
  });

  test('reuses one ACP session while routing second-turn updates to the new stream', async () => {
    const im = createMockIM();
    const controllerFactory = jest.fn(createFakeControllerFactory());
    const bridge = new AcpBridge(im, {
      descriptor,
      controllerFactory,
      maxConcurrency: 1,
    });
    const onRuntimeSessionId = jest.fn();
    const sharedCallback = jest.fn();

    await bridge.handleUserText('owner-1', 'first', 'session-reuse', {
      requestId: 'request-first',
      onRuntimeSessionId,
    });
    await bridge.handleUserText('owner-1', 'second', 'session-reuse', {
      requestId: 'request-second',
      onRuntimeSessionId: sharedCallback,
      onClaudeSessionId: sharedCallback,
    });

    expect(controllerFactory).toHaveBeenCalledTimes(1);
    expect(onRuntimeSessionId).toHaveBeenCalledTimes(1);
    expect(sharedCallback).toHaveBeenCalledTimes(1);
    const secondText = im.messages.filter(message => (
      message.ccType === 'stream_chunk'
      && message.payload.request_id === 'request-second'
    ));
    expect(secondText.map(message => message.payload.delta).join('')).toBe('OK');
    expect(im.messages.filter(message => (
      message.ccType === 'stream_end'
      && message.payload.request_id === 'request-second'
    ))).toHaveLength(1);
    await bridge.killAll();
  });

  test('delivers cancel to exactly the active ACP session and emits one terminal event', async () => {
    const im = createMockIM();
    const bridge = new AcpBridge(im, {
      descriptor,
      controllerFactory: createFakeControllerFactory(),
      maxConcurrency: 2,
    });
    const turn = bridge.handleUserText('owner-1', 'wait-for-cancel', 'session-cancel', {
      cwd: process.cwd(),
      requestId: 'request-cancel',
    });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'stream_chunk' && message.payload.delta === 'working'
    )));

    await expect(bridge.cancelGeneration('session-cancel', 'other-owner')).resolves.toMatchObject({
      ok: false,
      code: 'CONTROL_SESSION_OWNER_MISMATCH',
    });
    await expect(bridge.cancelGeneration('session-cancel', 'owner-1')).resolves.toMatchObject({
      ok: true,
      delivered: true,
    });
    await turn;

    const endings = im.messages.filter(message => message.ccType === 'stream_end');
    expect(endings).toHaveLength(1);
    expect(endings[0].payload).toMatchObject({
      code: 'ACP_CANCELLED',
      final_state: 'cancelled',
      exit_code: 1,
    });
    await bridge.killAll();
  });

  test('force-closes a silent runtime after cancel grace and keeps duplicate cancel idempotent', async () => {
    const im = createMockIM();
    const promptFinished = createDeferred();
    const closeFinished = createDeferred();
    const cancel = jest.fn(async () => true);
    const close = jest.fn(async () => {
      promptFinished.resolve({ stopReason: 'cancelled' });
      await closeFinished.promise;
    });
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      cancelGraceMs: 20,
      controllerFactory: () => ({
        sessionID: 'silent-runtime',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('silent-runtime');
          return { sessionId: 'silent-runtime', initialize: { protocolVersion: 1 } };
        },
        async prompt() { return promptFinished.promise; },
        cancel,
        close,
      }),
    });
    const turn = bridge.handleUserText('owner-1', 'never finish', 'silent-session', {
      requestId: 'silent-request',
    });
    await waitFor(() => (
      bridge._activeTurns.get('silent-session')?.runtimeSessionID === 'silent-runtime'
      && bridge._controllers.has('silent-session')
    ));

    const cancelOptions = {
      cancelRequestID: 'cancel-silent',
      targetRequestID: 'silent-request',
      requestedRuntimeSessionID: 'silent-runtime',
    };
    const first = await bridge.cancelGeneration('silent-session', 'owner-1', cancelOptions);
    const duplicate = await bridge.cancelGeneration('silent-session', 'owner-1', cancelOptions);

    expect(duplicate).toEqual(first);
    await waitFor(() => close.mock.calls.length === 1);
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(0);
    closeFinished.resolve();
    await turn;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          request_id: 'silent-request',
          final_state: 'cancelled',
          code: 'ACP_CANCELLED',
        }),
      }),
    ]);
  });

  test('a delayed cancel for a terminal request does not stop the newer active request', async () => {
    const im = createMockIM();
    const secondPrompt = createDeferred();
    let promptCount = 0;
    const cancel = jest.fn(async () => true);
    const close = jest.fn(async () => secondPrompt.resolve({ stopReason: 'cancelled' }));
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      cancelGraceMs: 20,
      controllerFactory: () => ({
        sessionID: 'reused-runtime',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('reused-runtime');
          return { sessionId: 'reused-runtime', initialize: { protocolVersion: 1 } };
        },
        async prompt() {
          promptCount += 1;
          return promptCount === 1 ? { stopReason: 'end_turn' } : secondPrompt.promise;
        },
        cancel,
        close,
      }),
    });

    await bridge.handleUserText('owner-1', 'old', 'reused-session', {
      requestId: 'old-request',
    });
    const newTurn = bridge.handleUserText('owner-1', 'new', 'reused-session', {
      requestId: 'new-request',
    });
    await waitFor(() => bridge._activeTurns.get('reused-session')?.requestID === 'new-request');

    await expect(bridge.cancelGeneration('reused-session', 'owner-1', {
      cancelRequestID: 'late-old-cancel',
      targetRequestID: 'old-request',
    })).resolves.toMatchObject({ ok: true, status: 'already_terminal' });
    expect(im.messages.filter(message => (
      message.ccType === 'stream_end' && message.payload.request_id === 'old-request'
    ))).toHaveLength(1);
    expect(cancel).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(bridge._activeTurns.get('reused-session')?.requestID).toBe('new-request');

    await bridge.cancelGeneration('reused-session', 'owner-1', {
      cancelRequestID: 'cancel-new',
      targetRequestID: 'new-request',
    });
    await newTurn;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test('rejects a mismatched target without touching the active controller', async () => {
    const im = createMockIM();
    const promptFinished = createDeferred();
    const cancel = jest.fn(async () => true);
    const close = jest.fn(async () => promptFinished.resolve({ stopReason: 'cancelled' }));
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      cancelGraceMs: 20,
      controllerFactory: () => ({
        sessionID: 'target-runtime',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('target-runtime');
          return { sessionId: 'target-runtime', initialize: { protocolVersion: 1 } };
        },
        async prompt() { return promptFinished.promise; },
        cancel,
        close,
      }),
    });
    const turn = bridge.handleUserText('owner-1', 'active', 'target-session', {
      requestId: 'active-request',
    });
    await waitFor(() => (
      bridge._activeTurns.get('target-session')?.runtimeSessionID === 'target-runtime'
      && bridge._controllers.has('target-session')
    ));

    const staleOptions = {
      cancelRequestID: 'stale-cancel',
      targetRequestID: 'not-the-active-request',
    };
    const first = await bridge.cancelGeneration('target-session', 'owner-1', staleOptions);
    const duplicate = await bridge.cancelGeneration('target-session', 'owner-1', staleOptions);
    expect(first).toMatchObject({ ok: false, code: 'CONTROL_TARGET_REQUEST_MISMATCH' });
    expect(duplicate).toEqual(first);
    expect(cancel).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    await bridge.cancelGeneration('target-session', 'owner-1', {
      cancelRequestID: 'valid-cancel',
      targetRequestID: 'active-request',
    });
    await turn;
  });

  test('force-closing one session leaves another active controller untouched', async () => {
    const im = createMockIM();
    const controllers = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 2,
      cancelGraceMs: 20,
      controllerFactory: () => {
        const promptFinished = createDeferred();
        const index = controllers.length + 1;
        const controller = {
          sessionID: `isolated-runtime-${index}`,
          async start({ onRuntimeSessionId }) {
            onRuntimeSessionId?.(this.sessionID);
            return { sessionId: this.sessionID, initialize: { protocolVersion: 1 } };
          },
          async prompt() { return promptFinished.promise; },
          cancel: jest.fn(async () => true),
          close: jest.fn(async () => promptFinished.resolve({ stopReason: 'cancelled' })),
        };
        controllers.push(controller);
        return controller;
      },
    });
    const firstTurn = bridge.handleUserText('owner-1', 'first', 'isolated-session-1', {
      requestId: 'isolated-request-1',
    });
    const secondTurn = bridge.handleUserText('owner-1', 'second', 'isolated-session-2', {
      requestId: 'isolated-request-2',
    });
    await waitFor(() => controllers.length === 2 && bridge._activeTurns.size === 2);

    await bridge.cancelGeneration('isolated-session-1', 'owner-1', {
      cancelRequestID: 'cancel-isolated-1',
      targetRequestID: 'isolated-request-1',
    });
    await firstTurn;

    expect(controllers[0].cancel).toHaveBeenCalledTimes(1);
    expect(controllers[0].close).toHaveBeenCalledTimes(1);
    expect(controllers[1].cancel).not.toHaveBeenCalled();
    expect(controllers[1].close).not.toHaveBeenCalled();
    expect(bridge._activeTurns.get('isolated-session-2')?.requestID).toBe('isolated-request-2');

    await bridge.cancelGeneration('isolated-session-2', 'owner-1', {
      cancelRequestID: 'cancel-isolated-2',
      targetRequestID: 'isolated-request-2',
    });
    await secondTurn;
  });

  test('rejects a duplicate request in the same active session immediately', async () => {
    const im = createMockIM();
    const activePrompt = createDeferred();
    const cancel = jest.fn(async () => activePrompt.resolve({ stopReason: 'cancelled' }));
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      controllerFactory: () => ({
        sessionID: 'queued-runtime',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('queued-runtime');
          return { sessionId: 'queued-runtime', initialize: { protocolVersion: 1 } };
        },
        async prompt(text) {
          if (text === 'active') return activePrompt.promise;
          return { stopReason: 'end_turn' };
        },
        cancel,
        async close() {},
      }),
    });
    const activeTurn = bridge.handleUserText('owner-1', 'active', 'busy-session', {
      requestId: 'active-request',
    });
    await waitFor(() => bridge._activeTurns.get('busy-session')?.requestID === 'active-request');
    const startedAt = Date.now();
    await bridge.handleUserText('owner-1', 'duplicate', 'busy-session', {
      requestId: 'duplicate-request',
      traceId: 'duplicate-trace',
    });
    expect(Date.now() - startedAt).toBeLessThan(250);
    expect(cancel).not.toHaveBeenCalled();
    expect(bridge._activeTurns.get('busy-session')?.requestID).toBe('active-request');
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'duplicate-request',
        trace_id: 'duplicate-trace',
        final_state: 'busy',
        code: 'ACP_SESSION_BUSY',
        active_request_id: 'active-request',
        can_stop: true,
      }),
    }));
    expect(im.messages.some(message => (
      message.ccType === 'stream_start'
      && message.payload.request_id === 'duplicate-request'
    ))).toBe(false);

    await bridge.cancelGeneration('busy-session', 'owner-1', {
      cancelRequestID: 'cancel-active',
      targetRequestID: 'active-request',
    });
    await activeTurn;
  });

  test('retries one logical stream_end after a transient IM send failure', async () => {
    const messages = [];
    const terminalAttempts = [];
    const im = {
      messages,
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        if (ccType === 'stream_end') {
          terminalAttempts.push({ ...payload });
          if (terminalAttempts.length === 1) throw new Error('temporary IM failure');
        }
        messages.push({ to, ccType, payload });
      }),
    };
    const bridge = new AcpBridge(im, {
      descriptor,
      controllerFactory: createFakeControllerFactory(),
    });

    await bridge.handleUserText('owner-1', 'finish', 'retry-terminal', {
      requestId: 'retry-terminal-request',
    });

    expect(terminalAttempts).toHaveLength(2);
    expect(terminalAttempts[1]).toEqual(terminalAttempts[0]);
    expect(messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(terminalAttempts[0]).toMatchObject({
      request_id: 'retry-terminal-request',
      exit_code: 0,
      final_state: 'final_text',
    });
    await bridge.killAll();
  });

  sdkTest('crosses real ACP stdio for session/cancel and resolves the pending prompt', () => {
    const result = spawnSync(process.execPath, [
      probeScript,
      '--runtime-id', 'fake_acp',
      '--command', process.execPath,
      '--arg', fakeServer,
      '--cwd', process.cwd(),
      '--prompt', 'wait-for-cancel',
      '--cancel-on-text', 'working',
    ], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual(expect.objectContaining({
      ok: true,
      stopReason: 'cancelled',
      text: 'working',
      cancelRequested: true,
    }));
  });

  sdkTest('kills a real ACP child that accepts cancel transport but never settles prompt', () => {
    const result = spawnSync(process.execPath, [stubbornCancelFixture], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const output = JSON.parse(result.stdout.trim());
    expect(output).toMatchObject({
      ok: true,
      cancelResult: { ok: true, status: 'accepted' },
      activeTurnCount: 0,
      controllerCount: 0,
    });
    expect(output.child.pid).toEqual(expect.any(Number));
    expect(output.child.exitCode !== null || output.child.signalCode !== null).toBe(true);
    expect(output.endings).toEqual([
      expect.objectContaining({
        request_id: 'real-stubborn-request',
        final_state: 'cancelled',
        code: 'ACP_CANCELLED',
      }),
    ]);
  });

  test('loads a persisted ACP session through the generic controller and suppresses replayed history', async () => {
    const im = createMockIM();
    const start = jest.fn();
    const prompt = jest.fn();
    const controllerFactory = jest.fn((_runtimeDescriptor, callbacks) => ({
      sessionID: 'persisted-acp-session',
      async start(options) {
        start(options);
        await callbacks.onSessionUpdate({
          sessionId: 'persisted-acp-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'OLD_HISTORY' },
          },
        });
        options.onRuntimeSessionId?.('persisted-acp-session');
        return {
          sessionId: 'persisted-acp-session',
          initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        };
      },
      async prompt(text) {
        prompt(text);
        await callbacks.onSessionUpdate({
          sessionId: 'persisted-acp-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'NEW_REPLY' },
          },
        });
        return { stopReason: 'end_turn' };
      },
      async close() {},
    }));
    const bridge = new AcpBridge(im, {
      descriptor,
      controllerFactory,
      maxConcurrency: 1,
    });

    await bridge.handleUserText('owner-1', 'reply OK', 'session-resume', {
      requestId: 'request-resume',
      runtimeSessionId: 'persisted-acp-session',
    });

    expect(controllerFactory).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      runtimeSessionId: 'persisted-acp-session',
    }));
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenCalledWith('reply OK');
    expect(im.messages.filter(message => message.ccType === 'stream_chunk')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ delta: 'NEW_REPLY' }) }),
    ]);
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          final_state: 'final_text',
          final_text: 'NEW_REPLY',
          exit_code: 0,
        }),
      }),
    ]);
    await bridge.killAll();
  });

  sdkTest('crosses real ACP stdio through session/load without duplicating replayed history', () => {
    const result = spawnSync(process.execPath, [resumeBridgeFixture, 'resume'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').pop())).toEqual(expect.objectContaining({
      chunks: ['O', 'K'],
      endings: [expect.objectContaining({
        runtime_session_id: 'persisted-real-session',
        final_state: 'final_text',
        final_text: 'OK',
        exit_code: 0,
      })],
      controllerCount: 1,
      activeTurnCount: 0,
    }));
  });

  sdkTest('maps a real session/load protocol failure to a stable retryable resume error', () => {
    const result = spawnSync(process.execPath, [resumeBridgeFixture, 'resume-fail'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').pop())).toEqual(expect.objectContaining({
      chunks: [],
      endings: [expect.objectContaining({
        code: 'ACP_SESSION_RESUME_FAILED',
        final_state: 'runtime_error',
        exit_code: 1,
      })],
      controllerCount: 0,
      activeTurnCount: 0,
    }));
  });

  sdkTest('maps a runtime exit during session/load to one stable resume failure', () => {
    const result = spawnSync(process.execPath, [resumeBridgeFixture, 'exit-during-load'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').pop())).toEqual(expect.objectContaining({
      chunks: [],
      endings: [expect.objectContaining({
        code: 'ACP_SESSION_RESUME_FAILED',
        final_state: 'runtime_error',
        exit_code: 1,
      })],
      controllerCount: 0,
      activeTurnCount: 0,
    }));
  });

  sdkTest('accepts a valid session/load response without session/new config options', () => {
    const result = spawnSync(process.execPath, [resumeBridgeFixture, 'resume-no-config'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').pop())).toEqual(expect.objectContaining({
      chunks: ['O', 'K'],
      endings: [expect.objectContaining({
        runtime_session_id: 'persisted-real-session',
        final_text: 'OK',
        exit_code: 0,
      })],
    }));
  });

  sdkTest('continues persisted context across two real ACP child processes', () => {
    const result = spawnSync(process.execPath, [restartBridgeFixture], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 10_000,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').pop())).toEqual(expect.objectContaining({
      runtimeSessionId: 'fake-acp-session-1',
      before: [expect.objectContaining({
        runtime_session_id: 'fake-acp-session-1',
        final_text: 'STORED',
        exit_code: 0,
      })],
      afterChunks: ['ORANGE-731'],
      after: [expect.objectContaining({
        runtime_session_id: 'fake-acp-session-1',
        final_text: 'ORANGE-731',
        exit_code: 0,
      })],
      activeTurnCount: 0,
    }));
  });

  test('reports unsupported resume without creating a new context and permits a later retry', async () => {
    const im = createMockIM();
    const starts = [];
    const controllerFactory = jest.fn(() => ({
      sessionID: '',
      async start(options) {
        starts.push(options.runtimeSessionId);
        throw acpError(
          'ACP_SESSION_RESUME_UNSUPPORTED',
          'Fake ACP does not advertise session/load.'
        );
      },
      async prompt() {
        throw new Error('prompt must not be sent after failed load');
      },
      async close() {},
    }));
    const bridge = new AcpBridge(im, { descriptor, controllerFactory, maxConcurrency: 1 });

    for (const requestId of ['resume-attempt-1', 'resume-attempt-2']) {
      await bridge.handleUserText('owner-1', 'new manual message', 'session-resume-unsupported', {
        requestId,
        runtimeSessionId: 'persisted-acp-session',
      });
    }

    expect(starts).toEqual(['persisted-acp-session', 'persisted-acp-session']);
    expect(controllerFactory).toHaveBeenCalledTimes(2);
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({
        code: 'ACP_SESSION_RESUME_UNSUPPORTED',
        final_state: 'runtime_error',
      }) }),
      expect.objectContaining({ payload: expect.objectContaining({
        code: 'ACP_SESSION_RESUME_UNSUPPORTED',
        final_state: 'runtime_error',
      }) }),
    ]);
  });

  test('restores two different ACP descriptors in parallel without mixing session context', async () => {
    const im = createMockIM();
    const createResumeBridge = (runtimeID, expectedRuntimeSessionID) => new AcpBridge(im, {
      descriptor: {
        id: runtimeID,
        label: runtimeID,
        command: '/fake/acp',
        args: [],
      },
      maxConcurrency: 1,
      controllerFactory: (_runtimeDescriptor, callbacks) => ({
        sessionID: expectedRuntimeSessionID,
        async start(options) {
          expect(options.runtimeSessionId).toBe(expectedRuntimeSessionID);
          options.onRuntimeSessionId?.(expectedRuntimeSessionID);
          return {
            sessionId: expectedRuntimeSessionID,
            initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          };
        },
        async prompt() {
          await callbacks.onSessionUpdate({
            sessionId: expectedRuntimeSessionID,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `${runtimeID}:${expectedRuntimeSessionID}` },
            },
          });
          return { stopReason: 'end_turn' };
        },
        async close() {},
      }),
    });
    const alpha = createResumeBridge('descriptor_alpha', 'alpha-session');
    const beta = createResumeBridge('descriptor_beta', 'beta-session');

    await Promise.all([
      alpha.handleUserText('owner-1', 'continue', 'chat-alpha', {
        requestId: 'request-alpha',
        runtimeSessionId: 'alpha-session',
      }),
      beta.handleUserText('owner-1', 'continue', 'chat-beta', {
        requestId: 'request-beta',
        runtimeSessionId: 'beta-session',
      }),
    ]);

    const endings = im.messages.filter(message => message.ccType === 'stream_end');
    expect(endings.find(message => message.payload.session_id === 'chat-alpha')?.payload)
      .toMatchObject({ runtime: 'descriptor_alpha', final_text: 'descriptor_alpha:alpha-session' });
    expect(endings.find(message => message.payload.session_id === 'chat-beta')?.payload)
      .toMatchObject({ runtime: 'descriptor_beta', final_text: 'descriptor_beta:beta-session' });
    await Promise.all([alpha.killAll(), beta.killAll()]);
  });

  test.each([
    [true, 'allow-1', 'executing'],
    [false, 'reject-1', 'failed'],
  ])('maps App decision %s to the exact ACP once option after showing a manual tool card', async (
    approved,
    expectedOptionID,
    expectedDecisionState
  ) => {
    const im = createMockIM();
    const observed = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      controllerFactory: createPermissionControllerFactory(observed),
    });

    const turn = bridge.handleUserText('owner-1', 'use a tool', 'session-permission', {
      requestId: 'request-permission',
    });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )));

    const pendingCard = im.messages.find(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    ));
    expect(pendingCard.payload).toMatchObject({
      session_id: 'session-permission',
      tool_use_id: expect.stringMatching(BARE_UUID),
      tool: 'Write',
      input: { file_path: '/tmp/approval.txt' },
      state: 'pending',
      requires_approval: true,
      requires_explicit_approval: false,
      tool_category: 'file_edit',
    });

    await expect(bridge.resolveToolApproval(
      pendingCard.payload.tool_use_id, approved, 'wrong-owner', 'session-permission'
    )).resolves.toMatchObject({ ok: false, code: 'CONTROL_SESSION_OWNER_MISMATCH' });
    await expect(bridge.resolveToolApproval(
      pendingCard.payload.tool_use_id, approved, 'owner-1', 'session-permission', { explicitUserDecision: true }
    )).resolves.toMatchObject({
      ok: true,
      delivered: true,
      runtime_option_id: expectedOptionID,
    });
    await turn;

    expect(observed[0].outcome).toEqual({
      outcome: { outcome: 'selected', optionId: expectedOptionID },
    });
    expect(im.messages.some(message => (
      message.ccType === 'agent_tool'
      && message.payload.tool_use_id === pendingCard.payload.tool_use_id
      && message.payload.state === expectedDecisionState
    ))).toBe(true);
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    await bridge.killAll();
  });

  test('accepts an App policy-driven approval and still maps only to allow_once', async () => {
    const im = createMockIM();
    const observed = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      controllerFactory: createPermissionControllerFactory(observed),
    });
    const turn = bridge.handleUserText('owner-1', 'use a tool', 'session-app-policy', {
      requestId: 'request-app-policy',
    });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )));

    const appToolUseID = im.messages.find(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )).payload.tool_use_id;
    await expect(bridge.resolveToolApproval(
      appToolUseID, true, 'owner-1', 'session-app-policy', { explicitUserDecision: false }
    )).resolves.toMatchObject({
      ok: true,
      delivered: true,
      runtime_option_id: 'allow-1',
    });
    await turn;
    expect(observed[0].outcome).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-1' },
    });
    await bridge.killAll();
  });

  test('retries a frequency-blocked ACP permission card with stable correlation', async () => {
    const messages = [];
    const approvalAttempts = [];
    const traces = [];
    const im = {
      messages,
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        if (ccType === 'agent_tool' && payload.requires_approval === true) {
          approvalAttempts.push({ ...payload });
          if (approvalAttempts.length < 3) {
            const error = new Error('send rejected');
            error.code = 2996;
            error.data = { details: 'websocket frequency block' };
            throw error;
          }
        }
        messages.push({ to, ccType, payload });
      }),
    };
    const observed = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      toolApprovalTimeoutMs: 1_000,
      permissionCardRetryDelaysMs: [1, 1, 1],
      traceLogger: line => traces.push(line),
      controllerFactory: createPermissionControllerFactory(observed),
    });
    const turn = bridge.handleUserText('owner-1', 'use a tool', 'session-permission-retry', {
      requestId: 'request-permission-retry',
      traceId: 'trace-permission-retry',
    });
    await waitFor(() => messages.some(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )));

    expect(approvalAttempts).toHaveLength(3);
    expect(approvalAttempts.every(payload => (
      payload.session_id === 'session-permission-retry'
      && payload.request_id === 'request-permission-retry'
      && payload.trace_id === 'trace-permission-retry'
      && BARE_UUID.test(payload.tool_use_id)
      && payload.tool_use_id === approvalAttempts[0].tool_use_id
      && payload.expires_at === undefined
    ))).toBe(true);
    expect(traces.filter(line => line.includes('action=permission_card_send_failed'))).toHaveLength(2);
    expect(traces.some(line => (
      line.includes('im_code=2996')
      && line.includes('im_detail=websocket frequency block')
    ))).toBe(true);
    expect(traces.some(line => (
      line.includes('action=permission_card_send_recovered')
      && line.includes('attempts=3')
    ))).toBe(true);

    await expect(bridge.resolveToolApproval(
      approvalAttempts[0].tool_use_id, true, 'owner-1', 'session-permission-retry'
    )).resolves.toMatchObject({ ok: true, runtime_option_id: 'allow-1' });
    await turn;
    expect(observed[0].outcome).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-1' },
    });
    expect(messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    await bridge.killAll();
  });

  test('fails a frequency-blocked permission closed after bounded retries', async () => {
    const messages = [];
    const traces = [];
    let approvalAttempts = 0;
    const im = {
      messages,
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        if (ccType === 'agent_tool' && payload.requires_approval === true) {
          approvalAttempts += 1;
          const error = new Error('websocket frequency block');
          error.code = 2996;
          error.data = { details: 'websocket frequency block' };
          throw error;
        }
        messages.push({ to, ccType, payload });
      }),
    };
    const observed = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      toolApprovalTimeoutMs: 1_000,
      permissionCardRetryDelaysMs: [1, 1],
      traceLogger: line => traces.push(line),
      controllerFactory: createPermissionControllerFactory(observed),
    });

    await bridge.handleUserText('owner-1', 'use a tool', 'session-permission-exhausted', {
      requestId: 'request-permission-exhausted',
      traceId: 'trace-permission-exhausted',
    });

    expect(approvalAttempts).toBe(3);
    expect(observed[0].outcome).toEqual({ outcome: { outcome: 'cancelled' } });
    const terminal = messages.filter(message => message.ccType === 'stream_end');
    expect(terminal).toHaveLength(1);
    expect(terminal[0].payload).toMatchObject({
      session_id: 'session-permission-exhausted',
      request_id: 'request-permission-exhausted',
      trace_id: 'trace-permission-exhausted',
      final_state: 'runtime_error',
      code: 'ACP_PERMISSION_CARD_SEND_FAILED',
    });
    expect(traces.some(line => (
      line.includes('action=permission_card_send_failed')
      && line.includes('attempt=3')
      && line.includes('max_attempts=3')
      && line.includes('retryable=true')
      && line.includes('retry_delay_ms=0')
      && line.includes('im_code=2996')
    ))).toBe(true);
    await bridge.killAll();
  });

  test('does not retry a non-frequency permission-card failure', async () => {
    const messages = [];
    let approvalAttempts = 0;
    const im = {
      messages,
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        if (ccType === 'agent_tool' && payload.requires_approval === true) {
          approvalAttempts += 1;
          const error = new Error('authentication expired');
          error.code = 70001;
          throw error;
        }
        messages.push({ to, ccType, payload });
      }),
    };
    const bridge = new AcpBridge(im, {
      descriptor,
      permissionCardRetryDelaysMs: [1, 1, 1],
      controllerFactory: createPermissionControllerFactory([]),
    });

    await bridge.handleUserText('owner-1', 'use a tool', 'session-permission-auth-failure', {
      requestId: 'request-permission-auth-failure',
    });

    expect(approvalAttempts).toBe(1);
    expect(messages.filter(message => (
      message.ccType === 'stream_end'
      && message.payload.code === 'ACP_PERMISSION_CARD_SEND_FAILED'
    ))).toHaveLength(1);
    await bridge.killAll();
  });

  test.each([
    ['in_progress permission status', { permissionStatus: 'in_progress' }],
    ['omitted permission status after in_progress', {
      initialToolStatus: 'in_progress',
      omitPermissionStatus: true,
    }],
  ])('projects %s as a pending App approval without inventing an expiry', async (_label, shape) => {
    const im = createMockIM();
    const observed = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      controllerFactory: createPermissionControllerFactory(observed, shape),
    });
    const turn = bridge.handleUserText('owner-1', 'use a tool', 'session-kimi-permission', {
      requestId: 'request-kimi-permission',
    });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )));

    const approval = im.messages.find(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    ));
    expect(approval.payload).toMatchObject({
      state: 'pending',
      requires_approval: true,
    });
    expect(approval.payload).not.toHaveProperty('expires_at');
    await expect(bridge.resolveToolApproval(
      approval.payload.tool_use_id, true, 'owner-1', 'session-kimi-permission'
    )).resolves.toMatchObject({ ok: true, runtime_option_id: 'allow-1' });
    await turn;
    expect(observed[0].outcome).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-1' },
    });
    await bridge.killAll();
  });

  test('ignores non-standard ACP expiry-like fields and accepts a later App decision', async () => {
    const im = createMockIM();
    const observed = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      controllerFactory: createPermissionControllerFactory(observed, {
        permissionRequestExtras: {
          expiresAt: Date.now() + 10,
          deadline: Date.now() + 10,
        },
      }),
    });

    const turn = bridge.handleUserText('owner-1', 'use a tool', 'session-nonstandard-expiry', {
      requestId: 'request-nonstandard-expiry',
    });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )));
    await new Promise(resolve => setTimeout(resolve, 30));

    const approval = im.messages.find(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    ));
    expect(approval.payload).not.toHaveProperty('expires_at');
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(0);
    await expect(bridge.resolveToolApproval(
      approval.payload.tool_use_id,
      true,
      'owner-1',
      'session-nonstandard-expiry'
    )).resolves.toMatchObject({ ok: true, runtime_option_id: 'allow-1' });
    await turn;
    expect(observed[0].outcome).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-1' },
    });
    await bridge.killAll();
  });

  test('fails closed when ACP does not offer both once-only permission options', async () => {
    const im = createMockIM();
    const observed = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      controllerFactory: createPermissionControllerFactory(observed, {
        permissionOptions: [
          { optionId: 'allow-always', kind: 'allow_always', name: 'Always allow' },
          { optionId: 'reject-once', kind: 'reject_once', name: 'Reject once' },
        ],
      }),
    });

    await bridge.handleUserText('owner-1', 'use a tool', 'session-missing-once', {
      requestId: 'request-missing-once',
    });

    expect(observed[0].outcome).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(im.messages.find(message => message.ccType === 'stream_end').payload).toMatchObject({
      code: 'ACP_PERMISSION_OPTIONS_UNSUPPORTED',
      final_state: 'runtime_error',
      exit_code: 1,
    });
  });

  test.each([
    ['duplicate allow_once', [
      { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'allow-2', kind: 'allow_once', name: 'Allow again' },
      { optionId: 'reject-1', kind: 'reject_once', name: 'Reject once' },
    ]],
    ['duplicate reject_once', [
      { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject-1', kind: 'reject_once', name: 'Reject once' },
      { optionId: 'reject-2', kind: 'reject_once', name: 'Reject again' },
    ]],
    ['ambiguous shared option id', [
      { optionId: 'same', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'same', kind: 'reject_once', name: 'Reject once' },
    ]],
  ])('fails closed for %s', async (_label, permissionOptions) => {
    const im = createMockIM();
    const observed = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      controllerFactory: createPermissionControllerFactory(observed, { permissionOptions }),
    });

    await bridge.handleUserText('owner-1', 'use a tool', `session-${_label}`, {
      requestId: `request-${_label}`,
    });

    expect(observed[0].outcome).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(im.messages.find(message => message.ccType === 'stream_end').payload.code)
      .toBe('ACP_PERMISSION_OPTIONS_UNSUPPORTED');
    await bridge.killAll();
  });

  test('isolates identical ACP tool ids by ChatCC session', async () => {
    const im = createMockIM();
    const observed = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 2,
      controllerFactory: createPermissionControllerFactory(observed),
    });
    const turnA = bridge.handleUserText('owner-1', 'use a tool', 'session-a', {
      requestId: 'request-a',
    });
    const turnB = bridge.handleUserText('owner-1', 'use a tool', 'session-b', {
      requestId: 'request-b',
    });
    await waitFor(() => im.messages.filter(message => (
      message.ccType === 'agent_tool'
      && message.payload.requires_approval === true
    )).length === 2);
    const cardA = im.messages.find(message => (
      message.ccType === 'agent_tool'
      && message.payload.session_id === 'session-a'
      && message.payload.requires_approval === true
    ));
    const cardB = im.messages.find(message => (
      message.ccType === 'agent_tool'
      && message.payload.session_id === 'session-b'
      && message.payload.requires_approval === true
    ));
    const recordA = observed.find(item => item.runtimeSessionID === cardA.payload.runtime_session_id);
    const recordB = observed.find(item => item.runtimeSessionID === cardB.payload.runtime_session_id);
    const suffixA = recordA.runtimeSessionID.split('-').pop();
    const suffixB = recordB.runtimeSessionID.split('-').pop();
    expect(cardA.payload.tool_use_id).toMatch(BARE_UUID);
    expect(cardB.payload.tool_use_id).toMatch(BARE_UUID);
    expect(cardA.payload.tool_use_id).not.toBe(cardB.payload.tool_use_id);

    await expect(bridge.resolveToolApproval(
      cardA.payload.tool_use_id, true, 'owner-1', 'session-a', { explicitUserDecision: true }
    )).resolves.toMatchObject({ ok: true, runtime_option_id: `allow-${suffixA}` });
    expect(recordA.outcome).toEqual({
      outcome: { outcome: 'selected', optionId: `allow-${suffixA}` },
    });
    expect(recordB.outcome).toBeNull();

    await expect(bridge.resolveToolApproval(
      cardB.payload.tool_use_id, false, 'owner-1', 'session-b', { explicitUserDecision: true }
    )).resolves.toMatchObject({ ok: true, runtime_option_id: `reject-${suffixB}` });
    await Promise.all([turnA, turnB]);
    expect(recordB.outcome).toEqual({
      outcome: { outcome: 'selected', optionId: `reject-${suffixB}` },
    });
    await bridge.killAll();
  });

  test('coalesces the same in-flight decision and rejects an opposite decision', async () => {
    const im = createMockIM();
    const observed = [];
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      controllerFactory: createPermissionControllerFactory(observed),
    });
    const turn = bridge.handleUserText('owner-1', 'use a tool', 'session-duplicate', {
      requestId: 'request-duplicate',
    });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )));
    const appToolUseID = im.messages.find(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )).payload.tool_use_id;

    const first = bridge.resolveToolApproval(
      appToolUseID, true, 'owner-1', 'session-duplicate', { explicitUserDecision: true }
    );
    const duplicate = bridge.resolveToolApproval(
      appToolUseID, true, 'owner-1', 'session-duplicate', { explicitUserDecision: true }
    );
    await expect(bridge.resolveToolApproval(
      appToolUseID, false, 'owner-1', 'session-duplicate', { explicitUserDecision: true }
    )).resolves.toMatchObject({ ok: false, code: 'CONTROL_ALREADY_RESOLVED' });
    await expect(Promise.all([first, duplicate])).resolves.toEqual([
      expect.objectContaining({ ok: true, runtime_option_id: 'allow-1' }),
      expect.objectContaining({ ok: true, runtime_option_id: 'allow-1' }),
    ]);
    await turn;
    expect(observed[0].outcome).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-1' },
    });
    await bridge.killAll();
  });

  test('settles pending permission as cancelled before delivering session cancel', async () => {
    const im = createMockIM();
    const observed = [];
    const onToolApprovalTerminal = jest.fn();
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      controllerFactory: createPermissionControllerFactory(observed),
      onToolApprovalTerminal,
    });
    const turn = bridge.handleUserText('owner-1', 'use a tool', 'session-stop-permission', {
      requestId: 'request-stop-permission',
    });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )));
    const appToolUseID = im.messages.find(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )).payload.tool_use_id;

    await expect(bridge.cancelGeneration(
      'session-stop-permission', 'owner-1'
    )).resolves.toMatchObject({ ok: true, delivered: true });
    await turn;

    expect(observed[0].outcome).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(onToolApprovalTerminal).toHaveBeenCalledWith(expect.objectContaining({
      from: 'owner-1',
      sessionID: 'session-stop-permission',
      toolUseID: appToolUseID,
      result: expect.objectContaining({
        ok: false,
        code: 'CONTROL_REQUEST_CANCELLED',
      }),
    }));
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          code: 'ACP_CANCELLED',
          final_state: 'cancelled',
        }),
      }),
    ]);
    await bridge.killAll();
  });

  test('force-closes the target controller when approval cancellation cannot be committed', async () => {
    const im = createMockIM();
    const finishPrompt = createDeferred();
    let permissionOutcome = null;
    const close = jest.fn(async () => finishPrompt.resolve());
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      controllerFactory: (_runtimeDescriptor, callbacks) => ({
        sessionID: 'runtime-stop-write-failure',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('runtime-stop-write-failure');
          return { sessionId: 'runtime-stop-write-failure', initialize: { protocolVersion: 1 } };
        },
        async prompt() {
          permissionOutcome = await callbacks.onPermissionRequest({
            sessionId: 'runtime-stop-write-failure',
            toolCall: { toolCallId: 'tool-stop-write-failure', title: 'Write file', kind: 'edit' },
            options: [
              { optionId: 'allow-stop-write-failure', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'reject-stop-write-failure', kind: 'reject_once', name: 'Reject once' },
            ],
          }, {
            waitForResponseCommit: () => Promise.reject(new Error('stdin closed')),
          });
          await finishPrompt.promise;
          return { stopReason: 'cancelled' };
        },
        async cancel() { throw new Error('cancel transport closed'); },
        close,
      }),
    });
    const turn = bridge.handleUserText('owner-1', 'use a tool', 'session-stop-write-failure', {
      requestId: 'request-stop-write-failure',
    });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )));

    await expect(bridge.cancelGeneration(
      'session-stop-write-failure', 'owner-1'
    )).resolves.toMatchObject({ ok: true, delivered: true, status: 'accepted' });
    await turn;
    expect(permissionOutcome).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(close).toHaveBeenCalled();
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
  });

  test('fails approval closed when the ACP permission response write is not committed', async () => {
    const im = createMockIM();
    const finishPrompt = createDeferred();
    const close = jest.fn(async () => finishPrompt.resolve());
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      controllerFactory: (_runtimeDescriptor, callbacks) => ({
        sessionID: 'runtime-write-failure',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('runtime-write-failure');
          return { sessionId: 'runtime-write-failure', initialize: { protocolVersion: 1 } };
        },
        async prompt() {
          await callbacks.onPermissionRequest({
            sessionId: 'runtime-write-failure',
            toolCall: { toolCallId: 'tool-write-failure', title: 'Write file', kind: 'edit' },
            options: [
              { optionId: 'allow-write-failure', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'reject-write-failure', kind: 'reject_once', name: 'Reject once' },
            ],
          }, {
            waitForResponseCommit: () => Promise.reject(new Error('stdin closed')),
          });
          await finishPrompt.promise;
          return { stopReason: 'cancelled' };
        },
        async cancel() { return true; },
        close,
      }),
    });
    const turn = bridge.handleUserText('owner-1', 'use a tool', 'session-write-failure', {
      requestId: 'request-write-failure',
    });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )));
    const appToolUseID = im.messages.find(message => (
      message.ccType === 'agent_tool' && message.payload.requires_approval === true
    )).payload.tool_use_id;

    await expect(bridge.resolveToolApproval(
      appToolUseID, true, 'owner-1', 'session-write-failure', { explicitUserDecision: true }
    )).resolves.toMatchObject({
      ok: false,
      delivered: false,
      code: 'CONTROL_DELIVERY_FAILED',
    });
    await turn;
    expect(close).toHaveBeenCalled();
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
  });

  test('force-closes and cancels the turn when ACP cancel delivery fails', async () => {
    const im = createMockIM();
    let resolvePrompt;
    const close = jest.fn(async () => resolvePrompt?.({ stopReason: 'cancelled' }));
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      cancelGraceMs: 20,
      controllerFactory: (_runtimeDescriptor, options) => ({
        sessionID: 'cancel-failure-session',
        async start({ onRuntimeSessionId }) {
          onRuntimeSessionId?.('cancel-failure-session');
          return { sessionId: 'cancel-failure-session', initialize: { protocolVersion: 1 } };
        },
        async prompt() {
          await options.onSessionUpdate({
            sessionId: 'cancel-failure-session',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'working' },
            },
          });
          return new Promise(resolve => { resolvePrompt = resolve; });
        },
        async cancel() { throw new Error('cancel transport closed'); },
        close,
      }),
    });
    const turn = bridge.handleUserText('owner-1', 'wait', 'session-cancel-failure', {
      requestId: 'request-cancel-failure',
    });
    await waitFor(() => typeof resolvePrompt === 'function');

    await expect(bridge.cancelGeneration(
      'session-cancel-failure',
      'owner-1',
      { cancelRequestID: 'cancel-failure', targetRequestID: 'request-cancel-failure' }
    )).resolves.toMatchObject({ ok: true, status: 'accepted' });
    await turn;

    expect(close).toHaveBeenCalledTimes(1);
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          exit_code: 1,
          final_state: 'cancelled',
          code: 'ACP_CANCELLED',
        }),
      }),
    ]);
  });

  test('does not claim cancelled or drop the controller when process termination is unconfirmed', async () => {
    const im = createMockIM();
    const promptFinished = createDeferred();
    const terminationFailure = acpError(
      'ACP_PROCESS_TERMINATION_FAILED',
      'runtime survived SIGKILL confirmation'
    );
    const cancel = jest.fn(async () => true);
    const close = jest.fn(async () => {
      if (close.mock.calls.length === 1) {
        promptFinished.reject(terminationFailure);
        throw terminationFailure;
      }
    });
    let controllerCount = 0;
    const bridge = new AcpBridge(im, {
      descriptor,
      maxConcurrency: 1,
      cancelGraceMs: 20,
      controllerFactory: () => {
        controllerCount += 1;
        if (controllerCount > 1) {
          return {
            sessionID: 'replacement-runtime',
            async start({ onRuntimeSessionId }) {
              onRuntimeSessionId?.('replacement-runtime');
              return { sessionId: 'replacement-runtime', initialize: { protocolVersion: 1 } };
            },
            async prompt() { return { stopReason: 'end_turn' }; },
            async cancel() { return true; },
            async close() {},
          };
        }
        return {
          sessionID: 'unconfirmed-runtime',
          async start({ onRuntimeSessionId }) {
            onRuntimeSessionId?.('unconfirmed-runtime');
            return { sessionId: 'unconfirmed-runtime', initialize: { protocolVersion: 1 } };
          },
          async prompt() { return promptFinished.promise; },
          cancel,
          close,
        };
      },
    });
    const turn = bridge.handleUserText('owner-1', 'never finish', 'unconfirmed-session', {
      requestId: 'unconfirmed-request',
    });
    await waitFor(() => bridge._controllers.has('unconfirmed-session'));

    const firstCancel = {
      cancelRequestID: 'cancel-unconfirmed-1',
      targetRequestID: 'unconfirmed-request',
    };
    await expect(bridge.cancelGeneration(
      'unconfirmed-session', 'owner-1', firstCancel
    )).resolves.toMatchObject({ ok: true, status: 'accepted' });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'error'
      && message.payload.code === 'ACP_PROCESS_TERMINATION_FAILED'
    )));

    expect(im.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(0);
    expect(bridge._controllers.has('unconfirmed-session')).toBe(true);
    expect(bridge._activeTurns.get('unconfirmed-session')).toMatchObject({
      requestID: 'unconfirmed-request',
      terminationUnconfirmed: true,
    });
    expect(bridge.getQueueStatus()).toMatchObject({ activeCount: 1, queuedCount: 0 });
    expect(close).toHaveBeenCalledTimes(1);

    await bridge.handleUserText('owner-1', 'next turn', 'unconfirmed-session', {
      requestId: 'request-after-unconfirmed-stop',
    });
    expect(bridge.getQueueStatus()).toMatchObject({ activeCount: 1, queuedCount: 0 });
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'request-after-unconfirmed-stop',
        code: 'ACP_SESSION_BUSY',
        active_request_id: 'unconfirmed-request',
      }),
    }));

    await bridge.cancelGeneration('unconfirmed-session', 'owner-1', firstCancel);
    expect(close).toHaveBeenCalledTimes(1);

    await expect(bridge.cancelGeneration('unconfirmed-session', 'owner-1', {
      cancelRequestID: 'cancel-unconfirmed-2',
      targetRequestID: 'unconfirmed-request',
    })).resolves.toMatchObject({ ok: true, status: 'accepted' });
    await turn;

    await bridge.handleUserText('owner-1', 'next turn', 'unconfirmed-session', {
      requestId: 'request-after-confirmed-stop',
    });

    expect(close).toHaveBeenCalledTimes(2);
    expect(bridge._controllers.get('unconfirmed-session')?.sessionID).toBe('replacement-runtime');
    expect(bridge._activeTurns.has('unconfirmed-session')).toBe(false);
    expect(im.messages.filter(message => (
      message.ccType === 'stream_end'
      && message.payload.request_id === 'unconfirmed-request'
    ))).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          request_id: 'unconfirmed-request',
          final_state: 'cancelled',
          code: 'ACP_CANCELLED',
        }),
      }),
    ]);
  });

  test('ignores non-text and user chunks in the minimum text mapper', () => {
    expect(acpTextChunk({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'ok' },
    })).toBe('ok');
    expect(acpTextChunk({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'user' },
    })).toBe('');
    expect(acpTextChunk({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image', data: '...' },
    })).toBe('');
  });
});
