// Spawn is injected in these lifecycle tests. Avoid racing their fake process
// events against async PATH lookup when Claude is absent on the test host.
// runtime-cli-blackbox.test.js exercises executable discovery independently.
jest.mock('../src/runtimes/claude-code', () => ({
  ...jest.requireActual('../src/runtimes/claude-code'),
  resolveClaudeCommand: () => ({ command: require.resolve('./fixtures/claude-stdio-fixture.js') }),
}));

const { ClaudeBridge, __internal } = require('../src/claude-bridge');
const { PERMISSION_MODES, PERMISSION_ACTIONS } = require('../src/constants');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { spawn: spawnChild } = require('child_process');
const fs = require('fs');
const path = require('path');
const logUploader = require('../src/log-uploader');

function createFakeChildProcess() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.kill = jest.fn(() => true);
  return proc;
}

function createMockIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

const claudeStdioFixture = path.join(__dirname, 'fixtures', 'claude-stdio-fixture.js');

function realFixtureSpawn(mode) {
  return jest.fn(() => spawnChild(process.execPath, [claudeStdioFixture, mode], {
    stdio: ['pipe', 'pipe', 'pipe'],
  }));
}

describe('ClaudeBridge', () => {
  const originalTextInputMode = process.env.CHATCC_CLAUDE_TEXT_INPUT_MODE;

  afterEach(() => {
    if (originalTextInputMode === undefined) {
      delete process.env.CHATCC_CLAUDE_TEXT_INPUT_MODE;
    } else {
      process.env.CHATCC_CLAUDE_TEXT_INPUT_MODE = originalTextInputMode;
    }
  });

  test.each([
    [{ behavior: 'allow' }, { behavior: 'allow', updatedInput: {} }],
    [{ behavior: 'deny', message: null }, { behavior: 'deny', message: 'Tool execution denied' }],
    [{ behavior: 'allow', updatedInput: { text: 'a\nb' } }, { behavior: 'allow', updatedInput: { text: 'a\nb' } }],
  ])('both control write paths preserve the exact stream line for %j', async (input, expected) => {
    const bridge = new ClaudeBridge(createMockIM());
    const proc = createFakeChildProcess();
    const line = JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'ctrl', response: expected },
    }) + '\n';
    Object.freeze(input);
    expect(bridge._sendControlResponse(proc, 'ctrl', input)).toBe(true);
    expect(proc.stdin.read().toString()).toBe(line);
    await expect(bridge._sendControlResponseCommitted(proc, 'ctrl', input)).resolves.toEqual({
      ok: true, delivered: true, code: 'CONTROL_ACCEPTED', retryable: false,
    });
    expect(proc.stdin.read().toString()).toBe(line);
  });

  test('a late stdin acknowledgement cannot turn a timed-out control write into success', async () => {
    jest.useFakeTimers();
    try {
      const bridge = new ClaudeBridge(createMockIM());
      let acknowledge;
      const stdin = { writable: true, write(line, callback) { acknowledge = callback; } };
      const pending = bridge._sendControlResponseCommitted({ stdin }, 'ctrl', { behavior: 'deny' });
      jest.advanceTimersByTime(500);
      acknowledge();
      await expect(pending).resolves.toEqual({
        ok: false, delivered: false, code: 'CONTROL_RESPONSE_WRITE_FAILED', retryable: true,
        message: 'Timed out while writing control_response to Claude stdin.',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('quiet CLI turns warn once per phase, keep running and stop warning on result', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: () => proc });
    const collect = jest.spyOn(logUploader, 'collect').mockImplementation(() => {});
    jest.useFakeTimers();
    const run = bridge._spawnClaude('msg', 'owner', 'hello', 'session', {
      requestId: 'request', traceId: 'trace',
    });
    try {
      const emit = event => proc.stdout.write(JSON.stringify(event) + '\n');
      const warnings = () => im.messages.filter(m => m.ccType === 'agent_status').map(m => m.payload.code);
      jest.advanceTimersByTime(180000);
      expect(warnings()).toEqual(['CLAUDE_FIRST_OUTPUT_TIMEOUT']);
      emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } });
      jest.advanceTimersByTime(240000);
      expect(warnings()).toEqual(['CLAUDE_FIRST_OUTPUT_TIMEOUT', 'CLAUDE_IDLE_TIMEOUT']);
      expect(collect).toHaveBeenCalledWith('WARN', '[ChatTrace] cli_claude_idle_timeout_warning',
        expect.objectContaining({
          request_id: 'request', trace_id: 'trace', session_id: 'session', msg_id: 'msg',
          timeout_ms: 75000, last_event_type: 'assistant', critical: true, flushSoon: true,
        }));
      expect(proc.kill).not.toHaveBeenCalled();
      emit({ type: 'result', result: 'done' });
      proc.emit('exit', 0);
      jest.advanceTimersByTime(180000);
      expect(warnings()).toHaveLength(2);
    } finally {
      proc.emit('close', 0);
      jest.useRealTimers();
      collect.mockRestore();
      await run;
    }
  });

  test('getQueueStatus returns initial state', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const status = bridge.getQueueStatus();
    expect(status.activeCount).toBe(0);
    expect(status.queuedCount).toBe(0);
  });

  test('resolveToolApproval returns a rejected control result for unknown ID', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    await expect(bridge.resolveToolApproval('nonexistent', true)).resolves.toEqual(
      expect.objectContaining({ ok: false, delivered: false, code: 'CONTROL_NOT_PENDING' })
    );
  });

  test('claudeRouteDiagnostics identifies local GLM LiteLLM proxy route', () => {
    const diag = __internal.claudeRouteDiagnostics({
      adapter: 'sdk',
      env: {
        CHATCC_GLM_PROXY_ENABLED: '1',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000',
        ANTHROPIC_MODEL: 'glm-5.1',
      },
      settingSources: ['local', 'project'],
    });

    expect(diag).toEqual(expect.objectContaining({
      adapter: 'sdk',
      provider_route: 'glm_litellm_local_proxy',
      glm_proxy_enabled: '1',
      anthropic_base_url: 'http://127.0.0.1:4000',
      setting_sources: 'local,project',
      anthropic_model: 'glm-5.1',
    }));
    expect(__internal.formatClaudeRouteDiagnostics(diag)).toContain('provider_route=glm_litellm_local_proxy');
  });

  test('claudeRouteDiagnostics extracts CLI setting sources from args', () => {
    const diag = __internal.claudeRouteDiagnostics({
      adapter: 'cli',
      env: {
        CHATCC_GLM_PROXY_ENABLED: '1',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000',
      },
      args: ['--setting-sources', 'local,project', '--output-format', 'stream-json'],
    });

    expect(diag.setting_sources).toBe('local,project');
    expect(diag.provider_route).toBe('glm_litellm_local_proxy');
  });

  test('claudeRouteDiagnostics does not mark default Anthropic route as GLM proxy', () => {
    const diag = __internal.claudeRouteDiagnostics({
      adapter: 'sdk',
      env: {},
    });

    expect(diag.provider_route).toBe('default_anthropic');
    expect(diag.glm_proxy_enabled).toBe('0');
  });

  test('claudeRouteDiagnostics reports settings-first provider policy', () => {
    const diag = __internal.claudeRouteDiagnostics({
      adapter: 'sdk',
      env: {
        ANTHROPIC_AUTH_TOKEN: 'sk-secret',
      },
      providerEnvPolicy: 'claude_settings_first',
      settingsProviderConfigured: true,
      ignoredProviderEnvKeys: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_DEFAULT_SONNET_MODEL'],
      settingsProviderKeys: ['model', 'env.ANTHROPIC_BASE_URL'],
      settingsProviderBaseUrl: 'https://token.example.invalid',
      settingsProviderModel: 'gpt-5.5',
    });

    expect(diag).toEqual(expect.objectContaining({
      provider_route: 'claude_settings',
      anthropic_base_url: 'https://token.example.invalid',
      anthropic_model: 'gpt-5.5',
      provider_env_policy: 'claude_settings_first',
      settings_provider_configured: '1',
      ignored_provider_env_keys: 'ANTHROPIC_BASE_URL,ANTHROPIC_DEFAULT_SONNET_MODEL',
      settings_provider_keys: 'model,env.ANTHROPIC_BASE_URL',
      settings_provider_base_url: 'https://token.example.invalid',
      settings_provider_model: 'gpt-5.5',
    }));
    expect(__internal.formatClaudeRouteDiagnostics(diag)).toContain('provider_env_policy=claude_settings_first');
    expect(__internal.formatClaudeRouteDiagnostics(diag)).toContain('settings_provider_base_url=https://token.example.invalid');
  });

  test('firstOutputTimeoutMs gives GLM local proxy a longer startup window', () => {
    const originalTimeout = process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS;
    try {
      delete process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS;
      expect(__internal.firstOutputTimeoutMs({ provider_route: 'default_anthropic' })).toBe(45_000);
      expect(__internal.firstOutputTimeoutMs({ provider_route: 'glm_litellm_local_proxy' })).toBe(180_000);
      process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '30000';
      expect(__internal.firstOutputTimeoutMs({ provider_route: 'glm_litellm_local_proxy' })).toBe(30_000);
    } finally {
      if (originalTimeout === undefined) {
        delete process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS;
      } else {
        process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = originalTimeout;
      }
    }
  });

  test('handleUserText queues task that sends stream_start then spawns Claude', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    // Mock _spawnClaude so it doesn't actually spawn a process
    bridge._spawnClaude = jest.fn(async () => {});
    // Capture the taskFn passed to enqueue
    let capturedTaskFn = null;
    bridge._queue.enqueue = jest.fn(async (sessionID, taskFn) => {
      capturedTaskFn = taskFn;
    });

    await bridge.handleUserText('user1', 'hello world', 'sess-1', { cwd: '/tmp' });

    // Should have enqueued a task
    expect(bridge._queue.enqueue).toHaveBeenCalledWith(
      'sess-1',
      expect.any(Function),
      { requestID: expect.any(String) }
    );
    expect(capturedTaskFn).toBeDefined();

    // Execute the taskFn — should send stream_start first, then call _spawnClaude
    await capturedTaskFn();

    const startMsg = im.messages.find(m => m.ccType === 'stream_start');
    expect(startMsg).toBeDefined();
    expect(startMsg.payload.session_id).toBe('sess-1');

    expect(bridge._spawnClaude).toHaveBeenCalled();
  });

  test('handleUserText sends stream_end on queue error', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    bridge._queue.enqueue = jest.fn(async () => { throw new Error('Queue full'); });

    await bridge.handleUserText('user1', 'test', 'sess-1', { cwd: '/tmp' });

    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg).toBeDefined();
    expect(endMsg.payload.error).toBe('Queue full');
    expect(endMsg.payload.exit_code).toBe(1);
  });

  test('cancelGeneration clears queued requests for the session even with no active process', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im, { maxConcurrency: 1 });
    const never = new Promise(() => {});

    bridge._queue.enqueue('sess-1', () => never);
    await new Promise(resolve => setImmediate(resolve));

    const queued = bridge.handleUserText('user1', 'queued message', 'sess-1', { cwd: '/tmp' });
    await new Promise(resolve => setImmediate(resolve));

    expect(bridge.getQueueStatus().queuedCount).toBe(1);
    expect(bridge.cancelGeneration('sess-1', 'user1')).toBe(true);

    await queued;
    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg).toBeDefined();
    expect(endMsg.payload).toMatchObject({
      error: 'Claude 本次回复已取消。',
      code: 'CLAUDE_CANCELLED',
      final_state: 'cancelled',
    });
  });

  test('targeted cancellation leaves a different active request running', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const proc = { kill: jest.fn() };
    bridge._activeProcesses.set('msg-new', {
      sessionID: 'sess-targeted',
      replyTo: 'user1',
      proc,
      requestID: 'request-new',
    });
    bridge._queue.cancelRequest = jest.fn(() => 1);
    bridge._queue.cancelSession = jest.fn(() => 0);

    expect(bridge.cancelGeneration('sess-targeted', 'user1', {
      targetRequestID: 'request-old',
    })).toBe(true);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(bridge._queue.cancelRequest).toHaveBeenCalledWith(
      'sess-targeted',
      'request-old',
      'Cancelled by user'
    );
    expect(bridge._queue.cancelSession).not.toHaveBeenCalled();
  });

  test('cancelGeneration without sender cannot cancel owner-bound active process', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const proc = { kill: jest.fn() };
    bridge._activeProcesses.set('msg-owner-bound-cancel', {
      sessionID: 'sess-owner-bound-cancel',
      replyTo: 'owner',
      proc,
      requestID: 'req-owner-bound-cancel',
    });

    expect(bridge.cancelGeneration('sess-owner-bound-cancel')).toBe(false);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(bridge._activeProcesses.has('msg-owner-bound-cancel')).toBe(true);
  });

  test('handleUserText releases downloaded images after queue error', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const onImagesConsumed = jest.fn();
    bridge._queue.enqueue = jest.fn(async () => { throw new Error('Queue full'); });

    await bridge.handleUserText('user1', 'test', 'sess-1', {
      cwd: '/tmp',
      imagePaths: ['/tmp/chatcc-image.jpg'],
      onImagesConsumed,
    });

    expect(onImagesConsumed).toHaveBeenCalledTimes(1);
  });

  test('_handlePermissionRequest remains pending after 61 seconds and accepts the App reply', async () => {
    jest.useFakeTimers();
    try {
      const im = createMockIM();
      const bridge = new ClaudeBridge(im);
      const writes = [];
      const proc = {
        stdin: {
          writable: true,
          write: jest.fn((line, callback) => {
            writes.push(JSON.parse(line));
            callback?.();
            return true;
          }),
        },
      };
      bridge._activeProcesses.set('msg-delay', {
        proc,
        requestID: 'req-delay',
        sessionID: 'sess-delay',
      });

      await bridge._handlePermissionRequest(
        {
          request_id: 'ctrl-delay',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            tool_use_id: 'runtime-delay-tool',
            input: { command: 'git push origin main' },
          },
        },
        'user1',
        'msg-delay',
        'sess-delay',
        '/tmp',
        false,
        { defaultMode: PERMISSION_MODES.CONFIRM_EVERY },
        jest.fn(async () => {})
      );
      const card = im.messages.find(message => message.ccType === 'agent_tool');
      expect(card.payload).toEqual(expect.objectContaining({
        tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
        state: 'pending',
      }));
      expect(card.payload).not.toHaveProperty('expires_at');
      const pendingKey = bridge._controlKey('sess-delay', card.payload.tool_use_id);
      expect(bridge._pendingPermissionRequests.get(pendingKey).timer).toBeUndefined();

      jest.advanceTimersByTime(61000);
      expect(writes).toHaveLength(0);
      expect(bridge._pendingPermissionRequests.has(pendingKey)).toBe(true);
      await expect(bridge.resolveToolApproval(
        card.payload.tool_use_id, true, 'user1', 'sess-delay'
      )).resolves.toMatchObject({ ok: true, delivered: true });
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        type: 'control_response',
        response: {
          request_id: 'ctrl-delay',
          response: { behavior: 'allow' },
        },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('CLI fixture without permission tool_use_id uses one App UUID for every tool state', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((_line, callback) => { callback?.(); return true; }),
      },
    };
    bridge._activeProcesses.set('msg-id-lifecycle', {
      proc,
      requestID: 'req-id-lifecycle',
      traceID: 'trace-id-lifecycle',
      sessionID: 'sess-id-lifecycle',
      toolMeta: new Map(),
    });
    const streamBuffer = { flush: jest.fn(async () => {}) };
    const fixture = fs.readFileSync(path.join(
      __dirname,
      'fixtures/claude-code/2.1.190/bash-control-allow.jsonl'
    ), 'utf8').trim().split(/\n+/).map(line => JSON.parse(line));
    const toolBlock = fixture.find(event => event.type === 'assistant').message.content[0];
    const permissionEvent = fixture.find(event => event.type === 'control_request');
    const toolResult = fixture.find(event => event.type === 'user').message.content[0];

    await bridge._handleToolUseBlock(
      toolBlock,
      'user1', 'msg-id-lifecycle', streamBuffer, 'sess-id-lifecycle', '/tmp', false,
      { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }, true, null, 'req-id-lifecycle'
    );
    expect(permissionEvent.request).not.toHaveProperty('tool_use_id');
    await bridge._handlePermissionRequest(
      permissionEvent,
      'user1', 'msg-id-lifecycle', 'sess-id-lifecycle', '/tmp', false
    );

    const visible = im.messages.filter(message => message.ccType === 'agent_tool');
    expect(visible).toHaveLength(2);
    const appToolUseID = visible[0].payload.tool_use_id;
    expect(appToolUseID).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
    expect(visible[1].payload.tool_use_id).toBe(appToolUseID);
    await bridge.resolveToolApproval(appToolUseID, true, 'user1', 'sess-id-lifecycle');
    await bridge._handleNormalizedToolResult({
      type: 'tool_completed',
      toolUseID: toolResult.tool_use_id,
      output: 'ok',
    }, 'user1', 'msg-id-lifecycle', streamBuffer, 'sess-id-lifecycle', 'req-id-lifecycle');
    expect(im.messages.at(-1).payload.tool_use_id).toBe(appToolUseID);
    expect(im.messages.at(-1).payload.state).toBe('completed');
  });

  test('CLI correlates out-of-order permission requests for parallel same-name tools by exact input', async () => {
    const im = createMockIM();
    const writes = [];
    const bridge = new ClaudeBridge(im);
    bridge._activeProcesses.set('msg-parallel-bash', {
      proc: {
        stdin: {
          writable: true,
          write: jest.fn((line, callback) => {
            writes.push(JSON.parse(line));
            callback?.();
            return true;
          }),
        },
      },
      requestID: 'req-parallel-bash',
      traceID: 'trace-parallel-bash',
      sessionID: 'sess-parallel-bash',
      toolMeta: new Map(),
    });
    const streamBuffer = { flush: jest.fn(async () => {}) };
    const toolA = { type: 'tool_use', id: 'runtime-tool-a', name: 'Bash', input: { command: 'echo A' } };
    const toolB = { type: 'tool_use', id: 'runtime-tool-b', name: 'Bash', input: { command: 'echo B' } };

    for (const block of [toolA, toolB]) {
      await bridge._handleToolUseBlock(
        block,
        'user1', 'msg-parallel-bash', streamBuffer, 'sess-parallel-bash', '/tmp', false,
        { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }, true, null, 'req-parallel-bash'
      );
    }
    const executing = im.messages.filter(message => (
      message.ccType === 'agent_tool' && message.payload.state === 'executing'
    ));
    const appIDByCommand = new Map(executing.map(message => [
      message.payload.input.command,
      message.payload.tool_use_id,
    ]));

    for (const [requestID, command] of [['control-b', 'echo B'], ['control-a', 'echo A']]) {
      await bridge._handlePermissionRequest({
        request_id: requestID,
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command },
        },
      }, 'user1', 'msg-parallel-bash', 'sess-parallel-bash', '/tmp', false);
    }

    const pending = im.messages.filter(message => (
      message.ccType === 'agent_tool' && message.payload.state === 'pending'
    ));
    expect(pending).toHaveLength(2);
    expect(pending[0].payload.tool_use_id).toBe(appIDByCommand.get('echo B'));
    expect(pending[1].payload.tool_use_id).toBe(appIDByCommand.get('echo A'));

    await expect(bridge.resolveToolApproval(
      appIDByCommand.get('echo A'), true, 'user1', 'sess-parallel-bash'
    )).resolves.toMatchObject({ ok: true, delivered: true });
    await expect(bridge.resolveToolApproval(
      appIDByCommand.get('echo B'), false, 'user1', 'sess-parallel-bash'
    )).resolves.toMatchObject({ ok: true, delivered: true });
    expect(new Map(writes.map(event => [
      event.response.request_id,
      event.response.response.behavior,
    ]))).toEqual(new Map([
      ['control-a', 'allow'],
      ['control-b', 'deny'],
    ]));

    await bridge._handleNormalizedToolResult({
      type: 'tool_completed', toolUseID: 'runtime-tool-a', output: 'A done',
    }, 'user1', 'msg-parallel-bash', streamBuffer, 'sess-parallel-bash', 'req-parallel-bash');
    await bridge._handleNormalizedToolResult({
      type: 'tool_failed', toolUseID: 'runtime-tool-b', output: 'B denied',
    }, 'user1', 'msg-parallel-bash', streamBuffer, 'sess-parallel-bash', 'req-parallel-bash');
    const terminalByID = new Map(im.messages.filter(message => (
      message.ccType === 'agent_tool' && ['completed', 'failed'].includes(message.payload.state)
    )).map(message => [message.payload.tool_use_id, message.payload.state]));
    expect(terminalByID.get(appIDByCommand.get('echo A'))).toBe('completed');
    expect(terminalByID.get(appIDByCommand.get('echo B'))).toBe('failed');
  });

  test('CLI fails closed instead of guessing between identical parallel tools without Runtime IDs', async () => {
    const im = createMockIM();
    const writes = [];
    const sendStreamEnd = jest.fn(async () => {});
    const bridge = new ClaudeBridge(im);
    bridge._activeProcesses.set('msg-identical-bash', {
      proc: {
        stdin: {
          writable: true,
          write: jest.fn((line, callback) => {
            writes.push(JSON.parse(line));
            callback?.();
            return true;
          }),
        },
      },
      requestID: 'req-identical-bash',
      traceID: 'trace-identical-bash',
      sessionID: 'sess-identical-bash',
      toolMeta: new Map(),
    });
    const streamBuffer = { flush: jest.fn(async () => {}) };
    const tools = ['runtime-identical-a', 'runtime-identical-b'].map(id => ({
      type: 'tool_use', id, name: 'Bash', input: { command: 'echo same' },
    }));

    for (const block of tools) {
      await bridge._handleToolUseBlock(
        block,
        'user1', 'msg-identical-bash', streamBuffer, 'sess-identical-bash', '/tmp', false,
        { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }, true, null, 'req-identical-bash'
      );
    }
    const executingIDs = im.messages.filter(message => (
      message.ccType === 'agent_tool' && message.payload.state === 'executing'
    )).map(message => message.payload.tool_use_id);

    for (const requestID of ['control-identical-b', 'control-identical-a']) {
      await bridge._handlePermissionRequest({
        request_id: requestID,
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'echo same' },
        },
      }, 'user1', 'msg-identical-bash', 'sess-identical-bash', '/tmp', false, null, sendStreamEnd);
    }
    const pendingIDs = im.messages.filter(message => (
      message.ccType === 'agent_tool' && message.payload.state === 'pending'
    )).map(message => message.payload.tool_use_id);
    expect(pendingIDs).toEqual([]);
    await expect(bridge.resolveToolApproval(
      executingIDs[0], true, 'user1', 'sess-identical-bash'
    )).resolves.toMatchObject({ ok: false, code: 'CONTROL_NOT_PENDING' });
    await expect(bridge.resolveToolApproval(
      executingIDs[1], false, 'user1', 'sess-identical-bash'
    )).resolves.toMatchObject({ ok: false, code: 'CONTROL_NOT_PENDING' });
    expect(writes).toHaveLength(2);
    expect(new Set(writes.map(event => event.response.request_id))).toEqual(
      new Set(['control-identical-a', 'control-identical-b'])
    );
    expect(writes.every(event => event.response.response.behavior === 'deny')).toBe(true);
    const failedIDs = im.messages.filter(message => (
      message.ccType === 'agent_tool' && message.payload.state === 'failed'
    )).map(message => message.payload.tool_use_id);
    expect(new Set(failedIDs)).toEqual(new Set(executingIDs));
    expect(sendStreamEnd).toHaveBeenCalledTimes(1);
    expect(sendStreamEnd).toHaveBeenCalledWith(expect.objectContaining({
      exit_code: 1,
      code: 'CLAUDE_PERMISSION_CORRELATION_AMBIGUOUS',
    }));
  });

  test('CLI fails closed when a permission without Runtime tool ID arrives before its tool', async () => {
    const im = createMockIM();
    const writes = [];
    const sendStreamEnd = jest.fn(async () => {});
    const bridge = new ClaudeBridge(im);
    bridge._activeProcesses.set('msg-permission-first', {
      proc: {
        stdin: {
          writable: true,
          write: jest.fn((line, callback) => {
            writes.push(JSON.parse(line));
            callback?.();
            return true;
          }),
        },
      },
      requestID: 'req-permission-first',
      traceID: 'trace-permission-first',
      sessionID: 'sess-permission-first',
      toolMeta: new Map(),
    });

    await bridge._handlePermissionRequest({
      request_id: 'control-permission-first',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'pwd' },
      },
    }, 'user1', 'msg-permission-first', 'sess-permission-first', '/tmp', false, null, sendStreamEnd);

    expect(im.messages.some(message => (
      message.ccType === 'agent_tool' && message.payload.state === 'pending'
    ))).toBe(false);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      response: {
        request_id: 'control-permission-first',
        response: { behavior: 'deny' },
      },
    });
    expect(sendStreamEnd).toHaveBeenCalledWith(expect.objectContaining({
      code: 'CLAUDE_PERMISSION_CORRELATION_AMBIGUOUS',
    }));
  });

  test('_resolveClaudeInputMode forces stream-json when images are present in auto_all mode', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const perms = { defaultMode: PERMISSION_MODES.AUTO_ALL };
    const mode = bridge._resolveClaudeInputMode(['/tmp/chatcc-image.jpg'], perms);
    expect(mode.hasImages).toBe(true);
    expect(mode.usePermissionControl).toBe(false);
    expect(mode.useStreamInput).toBe(true);
  });

  test('_resolveClaudeInputMode uses stream-json stdin for text-only auto_all mode by default', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const perms = { defaultMode: PERMISSION_MODES.AUTO_ALL };
    const mode = bridge._resolveClaudeInputMode([], perms);
    expect(mode.hasImages).toBe(false);
    expect(mode.usePermissionControl).toBe(false);
    expect(mode.useStreamInput).toBe(true);
    expect(mode.useStreamInputForText).toBe(true);
  });

  test('_resolveClaudeInputMode lets missing permissions use Runtime confirmation', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const mode = bridge._resolveClaudeInputMode([], null);
    expect(mode.hasImages).toBe(false);
    expect(mode.usePermissionControl).toBe(true);
    expect(mode.useStreamInput).toBe(true);
  });

  test('_resolveClaudeInputMode ignores legacy print mode override for chat prompts', () => {
    process.env.CHATCC_CLAUDE_TEXT_INPUT_MODE = 'print';
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const perms = { defaultMode: PERMISSION_MODES.AUTO_ALL };
    const mode = bridge._resolveClaudeInputMode([], perms);
    expect(mode.hasImages).toBe(false);
    expect(mode.usePermissionControl).toBe(false);
    expect(mode.useStreamInput).toBe(true);
    expect(mode.useStreamInputForText).toBe(true);
  });

  test('CLI question answer is accepted only after the real control request exists', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    const msgID = 'msg-question-1';
    bridge._activeProcesses.set(msgID, { proc, replyTo: 'user1' });

    await expect(
      bridge.resolveQuestionAnswer('ask-early-1', { Which: 'A' }, 'user1', 'sess-1')
    ).resolves.toEqual(expect.objectContaining({ ok: false }));
    expect(writes).toHaveLength(0);

    bridge._handleEvent(
      {
        type: 'sdk_control_request',
        request_id: 'ctrl-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          tool_use_id: 'ask-early-1',
          input: { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] },
        },
      },
      'user1',
      msgID,
      { append: jest.fn(), flush: jest.fn(), end: jest.fn() },
      'sess-1',
      null,
      null,
      '/tmp'
    );

    await new Promise(resolve => setImmediate(resolve));
    await expect(
      bridge.resolveQuestionAnswer('ask-early-1', { Which: 'A' }, 'user1', 'sess-1')
    ).resolves.toEqual(expect.objectContaining({ ok: true, delivered: true }));
    expect(proc.stdin.write).toHaveBeenCalledTimes(1);
    expect(writes[0].type).toBe('control_response');
    expect(writes[0].response.request_id).toBe('ctrl-1');
    expect(writes[0].response.response.updatedInput.answers).toEqual({ Which: 'A' });
  });

  test('CLI question card delivery failure denies Claude and emits one correlated final error', async () => {
    const im = createMockIM();
    im.sendCustomMessage.mockRejectedValueOnce(new Error('IM unavailable'));
    const bridge = new ClaudeBridge(im);
    const stdinWrites = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn(chunk => { stdinWrites.push(String(chunk)); return true; }),
      },
    };
    bridge._activeProcesses.set('msg-question-delivery-fail', {
      proc,
      requestID: 'req-question-delivery-fail',
      sessionID: 'sess-question-delivery-fail',
      replyTo: 'owner-client',
    });
    const sendStreamEnd = jest.fn(async () => {});

    await bridge._handleQuestionPermissionRequest({
      toolUseID: 'ask-question-delivery-fail',
      controlRequestID: 'control-question-delivery-fail',
      questions: [{ question: 'Continue?' }],
    }, 'owner-client', 'msg-question-delivery-fail', 'sess-question-delivery-fail', sendStreamEnd, 'req-question-delivery-fail');

    expect(bridge._pendingQuestionRequests.has('ask-question-delivery-fail')).toBe(false);
    expect(stdinWrites.join('')).toContain('control_response');
    expect(stdinWrites.join('')).toContain('deny');
    expect(sendStreamEnd).toHaveBeenCalledTimes(1);
    expect(sendStreamEnd).toHaveBeenCalledWith(expect.objectContaining({
      code: 'QUESTION_DELIVERY_FAILED',
      exit_code: 1,
    }));
  });

  test('AskUserQuestion control request is not treated as tool approval', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn(),
      },
    };
    const msgID = 'msg-question-control';
    bridge._activeProcesses.set(msgID, {
      proc,
      requestID: 'req-question-control',
      sessionID: 'sess-1',
    });

    await bridge._handlePermissionRequest(
      {
        request_id: 'ctrl-question-1',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'AskUserQuestion',
          tool_use_id: 'ask-control-1',
          input: { questions: [{ question: '继续吗？', options: [{ label: '继续' }] }] },
        },
      },
      'user1',
      msgID,
      'sess-1',
      '/tmp',
      false,
      null
    );

    expect(im.messages.find(m => m.ccType === 'agent_tool')).toBeUndefined();
    const question = im.messages.find(m => m.ccType === 'user_question');
    expect(question).toBeDefined();
    expect(question.payload.tool_use_id).toBe('ask-control-1');
    const questionKey = bridge._controlKey('sess-1', 'ask-control-1');
    expect(bridge._pendingPermissionRequests.has(questionKey)).toBe(false);
    expect(bridge._pendingQuestionRequests.has(questionKey)).toBe(true);
  });

  test('AskUserQuestion timeout uses question timeout code and env duration', async () => {
    jest.useFakeTimers();
    const originalTimeout = process.env.CHATCC_QUESTION_ANSWER_TIMEOUT_MS;
    process.env.CHATCC_QUESTION_ANSWER_TIMEOUT_MS = '60000';
    try {
      const im = createMockIM();
      const bridge = new ClaudeBridge(im);
      const writes = [];
      const proc = {
        stdin: {
          writable: true,
          write: jest.fn((line) => writes.push(JSON.parse(line))),
        },
      };
      const msgID = 'msg-question-timeout';
      bridge._activeProcesses.set(msgID, {
        proc,
        requestID: 'req-question-timeout',
        sessionID: 'sess-1',
      });

      await bridge._handlePermissionRequest(
        {
          request_id: 'ctrl-question-timeout',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'AskUserQuestion',
            tool_use_id: 'ask-timeout-1',
            input: { questions: [{ question: '选哪个？', options: [{ label: 'A' }] }] },
          },
        },
        'user1',
        msgID,
        'sess-1',
        '/tmp',
        false,
        null
      );

      jest.advanceTimersByTime(59999);
      expect(im.messages.find(m => m.ccType === 'stream_end')).toBeUndefined();
      jest.advanceTimersByTime(1);

      const end = im.messages.find(m => m.ccType === 'stream_end');
      expect(end).toBeDefined();
      expect(end.payload.code).toBe('QUESTION_ANSWER_TIMEOUT');
      expect(end.payload.error).toContain('等待用户选择超过 60 秒');
      expect(im.messages).toContainEqual(expect.objectContaining({
        ccType: 'question_status',
        payload: expect.objectContaining({
          session_id: 'sess-1',
          request_id: 'req-question-timeout',
          tool_use_id: 'ask-timeout-1',
          status: 'expired',
          reason_code: 'QUESTION_ANSWER_TIMEOUT',
        }),
      }));
      await expect(bridge.resolveQuestionAnswer(
        'ask-timeout-1',
        { '选哪个？': 'A' },
        'user1',
        'sess-1'
      )).resolves.toEqual(expect.objectContaining({
        ok: false,
        code: 'QUESTION_ANSWER_EXPIRED',
        fallback_action: 'start_new_turn',
      }));
      expect(writes[0]).toMatchObject({
        type: 'control_response',
        response: {
          request_id: 'ctrl-question-timeout',
          response: {
            behavior: 'deny',
            message: 'Question answer timeout',
          },
        },
      });
    } finally {
      if (originalTimeout === undefined) delete process.env.CHATCC_QUESTION_ANSWER_TIMEOUT_MS;
      else process.env.CHATCC_QUESTION_ANSWER_TIMEOUT_MS = originalTimeout;
      jest.useRealTimers();
    }
  });

  test('killAll resolves immediately with no active processes', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    await expect(bridge.killAll()).resolves.toBeUndefined();
  });

  test('resolveToolApproval requires the exact App-visible UUID', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-control', { proc, replyTo: 'user1' });
    const appToolUseID = '00000000-0000-4000-8000-000000000102';
    bridge._pendingPermissionRequests.set(appToolUseID, {
      requestId: 'ctrl-123',
      msgID: 'msg-control',
      replyTo: 'user1',
      sessionID: 'sess-1',
    });

    const result = await bridge.resolveToolApproval(appToolUseID, true, 'user1');

    expect(result).toEqual(expect.objectContaining({ ok: true, delivered: true }));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      type: 'control_response',
      response: {
        request_id: 'ctrl-123',
        response: { behavior: 'allow', updatedInput: {} },
      },
    });
    expect(bridge._pendingPermissionRequests.has(appToolUseID)).toBe(false);
  });

  test('resolveToolApproval fails closed and settles pending when the active process is missing', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const pendingKey = bridge._controlKey('sess-missing-process', 'tool-missing-process');
    bridge._pendingPermissionRequests.set(pendingKey, {
      requestId: 'ctrl-missing-process',
      msgID: 'msg-missing-process',
      replyTo: 'owner',
      sessionID: 'sess-missing-process',
    });

    await expect(bridge.resolveToolApproval(
      'tool-missing-process',
      true,
      'owner',
      'sess-missing-process'
    )).resolves.toEqual(expect.objectContaining({
      ok: false,
      delivered: false,
      code: 'CONTROL_PROCESS_NOT_ACTIVE',
    }));
    expect(bridge._pendingPermissionRequests.has(pendingKey)).toBe(false);
  });

  test('resolveToolApproval fails closed and terminates the turn when stdin is not writable', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const pendingKey = bridge._controlKey('sess-closed-stdin', 'tool-closed-stdin');
    const kill = jest.fn();
    const sendStreamEnd = jest.fn(async () => {});
    bridge._activeProcesses.set('msg-closed-stdin', {
      proc: { stdin: { writable: false, write: jest.fn() }, kill },
      replyTo: 'owner',
      sessionID: 'sess-closed-stdin',
      sendStreamEnd,
    });
    bridge._pendingPermissionRequests.set(pendingKey, {
      requestId: 'ctrl-closed-stdin',
      msgID: 'msg-closed-stdin',
      replyTo: 'owner',
      sessionID: 'sess-closed-stdin',
    });

    await expect(bridge.resolveToolApproval(
      'tool-closed-stdin',
      true,
      'owner',
      'sess-closed-stdin'
    )).resolves.toEqual(expect.objectContaining({
      ok: false,
      delivered: false,
      code: 'CONTROL_STDIN_NOT_WRITABLE',
    }));
    expect(bridge._pendingPermissionRequests.has(pendingKey)).toBe(false);
    expect(sendStreamEnd).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
  });

  test('resolveToolApproval reports asynchronous stdin write failure and terminates the turn', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const pendingKey = bridge._controlKey('sess-write-error', 'tool-write-error');
    const kill = jest.fn();
    const sendStreamEnd = jest.fn(async () => {});
    bridge._activeProcesses.set('msg-write-error', {
      proc: {
        stdin: {
          writable: true,
          write: jest.fn((line, callback) => callback(new Error('write failed'))),
        },
        kill,
      },
      replyTo: 'owner',
      sessionID: 'sess-write-error',
      sendStreamEnd,
    });
    bridge._pendingPermissionRequests.set(pendingKey, {
      requestId: 'ctrl-write-error',
      msgID: 'msg-write-error',
      replyTo: 'owner',
      sessionID: 'sess-write-error',
    });

    await expect(bridge.resolveToolApproval(
      'tool-write-error',
      true,
      'owner',
      'sess-write-error'
    )).resolves.toEqual(expect.objectContaining({
      ok: false,
      delivered: false,
      code: 'CONTROL_RESPONSE_WRITE_FAILED',
    }));
    expect(bridge._pendingPermissionRequests.has(pendingKey)).toBe(false);
    expect(sendStreamEnd).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
  });

  test('resolveToolApproval from wrong client does not clear control permission request', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-control-owner', { proc, replyTo: 'owner' });
    bridge._pendingPermissionRequests.set('tool-owner-only', {
      requestId: 'ctrl-owner-only',
      msgID: 'msg-control-owner',
      replyTo: 'owner',
      sessionID: 'sess-1',
    });

    await expect(
      bridge.resolveToolApproval('tool-owner-only', true, 'intruder')
    ).resolves.toEqual(expect.objectContaining({ ok: false }));
    expect(bridge._pendingPermissionRequests.has('tool-owner-only')).toBe(true);
    expect(writes).toHaveLength(0);

    await expect(
      bridge.resolveToolApproval('tool-owner-only', true, 'owner')
    ).resolves.toEqual(expect.objectContaining({ ok: true, delivered: true }));
    expect(bridge._pendingPermissionRequests.has('tool-owner-only')).toBe(false);
    expect(writes).toHaveLength(1);
  });

  test('resolveToolApproval without sender does not clear owner-bound control request', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-control-missing-sender', { proc, replyTo: 'owner' });
    bridge._pendingPermissionRequests.set('tool-missing-sender', {
      requestId: 'ctrl-missing-sender',
      msgID: 'msg-control-missing-sender',
      replyTo: 'owner',
      sessionID: 'sess-1',
    });

    await expect(
      bridge.resolveToolApproval('tool-missing-sender', true)
    ).resolves.toEqual(expect.objectContaining({ ok: false }));
    expect(bridge._pendingPermissionRequests.has('tool-missing-sender')).toBe(true);
    expect(writes).toHaveLength(0);

    await expect(
      bridge.resolveToolApproval('tool-missing-sender', true, 'owner')
    ).resolves.toEqual(expect.objectContaining({ ok: true, delivered: true }));
    expect(bridge._pendingPermissionRequests.has('tool-missing-sender')).toBe(false);
    expect(writes).toHaveLength(1);
  });

  test('resolveQuestionAnswer without sender does not queue early answer', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);

    await expect(
      bridge.resolveQuestionAnswer('ask-missing-sender', { Which: 'A' })
    ).resolves.toEqual(expect.objectContaining({ ok: false }));
    expect(bridge._earlyQuestionAnswers.has('ask-missing-sender')).toBe(false);
  });

  test('resolveQuestionAnswer write failure settles the question and terminates the turn', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const kill = jest.fn();
    const sendStreamEnd = jest.fn(async () => {});
    const questionKey = bridge._controlKey('sess-question-write-error', 'ask-write-error');
    bridge._activeProcesses.set('msg-question-write-error', {
      proc: {
        stdin: {
          writable: true,
          write: jest.fn((line, callback) => callback(new Error('question write failed'))),
        },
        kill,
      },
      replyTo: 'owner',
      sessionID: 'sess-question-write-error',
      sendStreamEnd,
    });
    bridge._pendingQuestionRequests.set(questionKey, {
      requestId: 'ctrl-question-write-error',
      msgID: 'msg-question-write-error',
      replyTo: 'owner',
      sessionID: 'sess-question-write-error',
      questions: [{ question: 'Continue?' }],
    });

    await expect(bridge.resolveQuestionAnswer(
      'ask-write-error',
      { 'Continue?': 'Yes' },
      'owner',
      'sess-question-write-error'
    )).resolves.toEqual(expect.objectContaining({
      ok: false,
      delivered: false,
      code: 'CONTROL_RESPONSE_WRITE_FAILED',
      retryable: false,
    }));
    expect(bridge._pendingQuestionRequests.has(questionKey)).toBe(false);
    expect(sendStreamEnd).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith('SIGTERM');
  });

  test('cancelGeneration clears pending CLI questions and their timers', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const timer = setTimeout(() => {}, 60_000);
    timer.unref?.();
    const questionKey = bridge._controlKey('sess-cancel-question', 'ask-cancel-question');
    const proc = { kill: jest.fn(), stdin: { writable: false } };
    bridge._activeProcesses.set('msg-cancel-question', {
      proc,
      replyTo: 'owner',
      sessionID: 'sess-cancel-question',
    });
    bridge._pendingQuestionRequests.set(questionKey, {
      requestId: 'ctrl-cancel-question',
      msgID: 'msg-cancel-question',
      replyTo: 'owner',
      sessionID: 'sess-cancel-question',
      timer,
    });

    expect(bridge.cancelGeneration('sess-cancel-question', 'owner')).toBe(true);
    expect(bridge._pendingQuestionRequests.has(questionKey)).toBe(false);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
  });

  test('process close clears pending CLI controls and emits one stream_end', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const onToolApprovalTerminal = jest.fn();
    const bridge = new ClaudeBridge(im, {
      spawn: jest.fn(() => proc),
      onToolApprovalTerminal,
    });
    const msgID = 'msg-close-controls';
    const sessionID = 'sess-close-controls';
    const run = bridge._spawnClaude(msgID, 'owner', 'test close cleanup', sessionID, {
      cwd: '/tmp',
      permissions: { defaultMode: PERMISSION_MODES.CONFIRM_EVERY },
      requestId: 'req-close-controls',
      traceId: 'trace-close-controls',
    });
    await new Promise(resolve => setImmediate(resolve));

    const questionTimer = setTimeout(() => {}, 60_000);
    questionTimer.unref?.();
    bridge._pendingPermissionRequests.set(
      bridge._controlKey(sessionID, 'tool-close-controls'),
      {
        requestId: 'control-tool-close',
        msgID,
        replyTo: 'owner',
        sessionID,
        toolUseID: 'tool-close-controls',
      }
    );
    bridge._pendingQuestionRequests.set(
      bridge._controlKey(sessionID, 'ask-close-controls'),
      {
        requestId: 'control-question-close',
        msgID,
        replyTo: 'owner',
        sessionID,
        timer: questionTimer,
      }
    );

    proc.emit('close', 1);
    await expect(run).resolves.toBe(1);

    expect(bridge._pendingPermissionRequests.size).toBe(0);
    expect(bridge._pendingQuestionRequests.size).toBe(0);
    expect(onToolApprovalTerminal).toHaveBeenCalledWith(expect.objectContaining({
      from: 'owner',
      sessionID,
      toolUseID: 'tool-close-controls',
      result: expect.objectContaining({ code: 'CONTROL_REQUEST_ENDED' }),
    }));
    expect(im.messages.filter(message => (
      message.ccType === 'stream_end'
      && message.payload.msg_id === msgID
    ))).toHaveLength(1);
  });

  test('active targeted CLI cancellation emits a cancelled terminal', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    const msgID = 'msg-active-cancel';
    const sessionID = 'sess-active-cancel';
    const requestID = 'req-active-cancel';
    const run = bridge._spawnClaude(msgID, 'owner', 'cancel active request', sessionID, {
      cwd: '/tmp',
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: requestID,
      traceId: 'trace-active-cancel',
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(bridge.cancelGeneration(sessionID, 'owner', {
      targetRequestID: requestID,
    })).toBe(true);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    await new Promise(resolve => setImmediate(resolve));
    expect(im.messages.filter(message => (
      message.ccType === 'stream_end'
      && message.payload.msg_id === msgID
    ))).toHaveLength(1);
    expect(bridge._activeProcesses.has(msgID)).toBe(true);
    proc.emit('close', 1);
    await expect(run).resolves.toBe(1);

    const endMsg = im.messages.find(message => (
      message.ccType === 'stream_end'
      && message.payload.msg_id === msgID
    ));
    expect(endMsg.payload).toEqual(expect.objectContaining({
      request_id: requestID,
      exit_code: 1,
      final_state: 'cancelled',
      code: 'CLAUDE_CANCELLED',
    }));
  });

  test('active permission-mode Stop records stdin close as user_stop', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    proc.pid = 4243;
    proc.stdin.fd = 30;
    const collectSpy = jest.spyOn(logUploader, 'collect');
    try {
      const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
      const run = bridge._spawnClaude('msg-user-stop-lifecycle', 'owner', 'stop active request', 'sess-user-stop-lifecycle', {
        cwd: '/tmp',
        permissions: { defaultMode: PERMISSION_MODES.CONFIRM_EVERY },
        requestId: 'req-user-stop-lifecycle',
        traceId: 'trace-user-stop-lifecycle',
      });
      await new Promise(resolve => setImmediate(resolve));

      expect(bridge.cancelGeneration('sess-user-stop-lifecycle', 'owner', {
        targetRequestID: 'req-user-stop-lifecycle',
      })).toBe(true);
      proc.stdin.emit('close');

      const stdinLifecycleLogs = collectSpy.mock.calls
        .filter(([, event, fields]) => (
          event === '[ChatTrace] claude_stream_lifecycle'
          && fields?.channel === 'stdin'
        ))
        .map(([level, , fields]) => ({ level, ...fields }));
      expect(stdinLifecycleLogs).toEqual(expect.arrayContaining([
        expect.objectContaining({
          level: 'INFO',
          session_id: 'sess-user-stop-lifecycle',
          msg_id: 'msg-user-stop-lifecycle',
          channel: 'stdin',
          event: 'close',
          close_reason: 'user_stop',
        }),
      ]));

      proc.stdout.end();
      proc.emit('close', 1, 'SIGTERM');
      await expect(run).resolves.toBe(1);
    } finally {
      collectSpy.mockRestore();
    }
  });

  test('process error followed by close settles controls and emits one stream_end', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    const msgID = 'msg-crash-controls';
    const sessionID = 'sess-crash-controls';
    const run = bridge._spawnClaude(msgID, 'owner', 'test crash cleanup', sessionID, {
      cwd: '/tmp',
      permissions: { defaultMode: PERMISSION_MODES.CONFIRM_EVERY },
      requestId: 'req-crash-controls',
      traceId: 'trace-crash-controls',
    });
    await new Promise(resolve => setImmediate(resolve));

    const questionTimer = setTimeout(() => {}, 60_000);
    questionTimer.unref?.();
    bridge._pendingQuestionRequests.set(
      bridge._controlKey(sessionID, 'ask-crash-controls'),
      {
        requestId: 'control-question-crash',
        msgID,
        replyTo: 'owner',
        sessionID,
        timer: questionTimer,
      }
    );

    proc.emit('error', new Error('fake process crash'));
    proc.emit('close', 1);
    await expect(run).rejects.toThrow('fake process crash');
    await new Promise(resolve => setImmediate(resolve));

    expect(bridge._pendingQuestionRequests.size).toBe(0);
    expect(im.messages.filter(message => (
      message.ccType === 'stream_end'
      && message.payload.msg_id === msgID
    ))).toHaveLength(1);
  });

  test.each([
    ['result_exit', 'fixture done'],
    ['empty_result_exit', ''],
    ['stderr_close_then_result', 'stderr close ignored'],
  ])('real child fixture %s completes once without transport failure', async (mode, finalText) => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im, { spawn: realFixtureSpawn(mode) });
    const msgID = `msg-real-${mode}`;
    const run = bridge._spawnClaude(msgID, 'owner', 'real fixture', `sess-real-${mode}`, {
      cwd: '/tmp',
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: `req-real-${mode}`,
      traceId: `trace-real-${mode}`,
    });

    await expect(run).resolves.toBe(0);
    const terminals = im.messages.filter(message => message.ccType === 'stream_end');
    expect(terminals).toHaveLength(1);
    expect(terminals[0].payload).toEqual(expect.objectContaining({ exit_code: 0 }));
    expect(terminals[0].payload.code).not.toBe('CLAUDE_RUNTIME_TRANSPORT_CLOSED');
    if (finalText) expect(terminals[0].payload.final_text).toBe(finalText);
  });

  test('real result child that lingers is reaped while preserving success', async () => {
    const originalExitGrace = process.env.CHATCC_CLAUDE_PROCESS_EXIT_GRACE_MS;
    const originalKillGrace = process.env.CHATCC_CLAUDE_KILL_GRACE_MS;
    process.env.CHATCC_CLAUDE_PROCESS_EXIT_GRACE_MS = '40';
    process.env.CHATCC_CLAUDE_KILL_GRACE_MS = '40';
    try {
      const im = createMockIM();
      const bridge = new ClaudeBridge(im, { spawn: realFixtureSpawn('result_linger') });
      const run = bridge._spawnClaude('msg-real-linger', 'owner', 'real linger', 'sess-real-linger', {
        cwd: '/tmp',
        permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
        requestId: 'req-real-linger',
        traceId: 'trace-real-linger',
      });

      await expect(run).resolves.toBe(0);
      expect(im.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
      expect(im.messages.find(message => message.ccType === 'stream_end').payload).toEqual(expect.objectContaining({
        exit_code: 0,
        final_text: 'fixture linger result',
      }));
      expect(bridge._activeProcesses.has('msg-real-linger')).toBe(false);
    } finally {
      if (originalExitGrace === undefined) delete process.env.CHATCC_CLAUDE_PROCESS_EXIT_GRACE_MS;
      else process.env.CHATCC_CLAUDE_PROCESS_EXIT_GRACE_MS = originalExitGrace;
      if (originalKillGrace === undefined) delete process.env.CHATCC_CLAUDE_KILL_GRACE_MS;
      else process.env.CHATCC_CLAUDE_KILL_GRACE_MS = originalKillGrace;
    }
  });

  test('real child stdout half-close becomes one transport failure and is reaped', async () => {
    const originalTransportGrace = process.env.CHATCC_CLAUDE_TRANSPORT_EXIT_GRACE_MS;
    const originalKillGrace = process.env.CHATCC_CLAUDE_KILL_GRACE_MS;
    process.env.CHATCC_CLAUDE_TRANSPORT_EXIT_GRACE_MS = '30';
    process.env.CHATCC_CLAUDE_KILL_GRACE_MS = '40';
    try {
      const im = createMockIM();
      const bridge = new ClaudeBridge(im, { spawn: realFixtureSpawn('stdout_half_close') });
      const run = bridge._spawnClaude('msg-real-half-close', 'owner', 'real half close', 'sess-real-half-close', {
        cwd: '/tmp',
        permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
        requestId: 'req-real-half-close',
        traceId: 'trace-real-half-close',
      });

      await expect(run).resolves.toBe(1);
      const terminals = im.messages.filter(message => message.ccType === 'stream_end');
      expect(terminals).toHaveLength(1);
      expect(terminals[0].payload).toEqual(expect.objectContaining({
        exit_code: 1,
        code: 'CLAUDE_RUNTIME_TRANSPORT_CLOSED',
      }));
      expect(bridge._activeProcesses.has('msg-real-half-close')).toBe(false);
    } finally {
      if (originalTransportGrace === undefined) delete process.env.CHATCC_CLAUDE_TRANSPORT_EXIT_GRACE_MS;
      else process.env.CHATCC_CLAUDE_TRANSPORT_EXIT_GRACE_MS = originalTransportGrace;
      if (originalKillGrace === undefined) delete process.env.CHATCC_CLAUDE_KILL_GRACE_MS;
      else process.env.CHATCC_CLAUDE_KILL_GRACE_MS = originalKillGrace;
    }
  });

  test('hung event delivery cannot block close cleanup or terminal delivery', async () => {
    const originalDrainGrace = process.env.CHATCC_CLAUDE_EVENT_DRAIN_GRACE_MS;
    process.env.CHATCC_CLAUDE_EVENT_DRAIN_GRACE_MS = '25';
    try {
      const messages = [];
      const im = {
        messages,
        sendCustomMessage: jest.fn(async (to, ccType, payload) => {
          messages.push({ to, ccType, payload });
          if (ccType === 'stream_chunk') return new Promise(() => {});
        }),
      };
      const bridge = new ClaudeBridge(im, { spawn: realFixtureSpawn('assistant_result_exit') });
      await expect(bridge._spawnClaude('msg-hung-event', 'owner', 'hung event', 'sess-hung-event', {
        cwd: '/tmp',
        permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
        requestId: 'req-hung-event',
        traceId: 'trace-hung-event',
      })).resolves.toBe(0);

      expect(messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
      expect(bridge._activeProcesses.has('msg-hung-event')).toBe(false);
    } finally {
      if (originalDrainGrace === undefined) delete process.env.CHATCC_CLAUDE_EVENT_DRAIN_GRACE_MS;
      else process.env.CHATCC_CLAUDE_EVENT_DRAIN_GRACE_MS = originalDrainGrace;
    }
  });

  test('failed terminal delivery retries once with the exact same payload', async () => {
    const terminalPayloads = [];
    const im = {
      sendCustomMessage: jest.fn((to, ccType, payload) => {
        if (ccType !== 'stream_end') return Promise.resolve();
        terminalPayloads.push(payload);
        if (terminalPayloads.length === 1) {
          return Promise.reject(new Error('first terminal send failed'));
        }
        return Promise.resolve();
      }),
    };
    const bridge = new ClaudeBridge(im, { spawn: realFixtureSpawn('result_exit') });

    await expect(bridge._spawnClaude('msg-terminal-retry-failed', 'owner', 'retry failed send', 'sess-terminal-retry-failed', {
      cwd: '/tmp',
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: 'req-terminal-retry-failed',
      traceId: 'trace-terminal-retry-failed',
    })).resolves.toBe(0);

    expect(terminalPayloads).toHaveLength(2);
    expect(terminalPayloads[1]).toBe(terminalPayloads[0]);
    expect(bridge._getTerminalReceipt(
      'msg-terminal-retry-failed', 'sess-terminal-retry-failed', 'req-terminal-retry-failed'
    )).toEqual(expect.objectContaining({ deliveryState: 'delivered' }));
  });

  test('timed out terminal delivery retries once and remains bounded', async () => {
    const originalTerminalGrace = process.env.CHATCC_CLAUDE_TERMINAL_SEND_GRACE_MS;
    process.env.CHATCC_CLAUDE_TERMINAL_SEND_GRACE_MS = '25';
    try {
      const terminalPayloads = [];
      const im = {
        sendCustomMessage: jest.fn((to, ccType, payload) => {
          if (ccType !== 'stream_end') return Promise.resolve();
          terminalPayloads.push(payload);
          if (terminalPayloads.length === 1) return new Promise(() => {});
          return Promise.resolve();
        }),
      };
      const bridge = new ClaudeBridge(im, { spawn: realFixtureSpawn('result_exit') });

      await expect(bridge._spawnClaude('msg-terminal-retry-timeout', 'owner', 'retry timed out send', 'sess-terminal-retry-timeout', {
        cwd: '/tmp',
        permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
        requestId: 'req-terminal-retry-timeout',
        traceId: 'trace-terminal-retry-timeout',
      })).resolves.toBe(0);

      expect(terminalPayloads).toHaveLength(2);
      expect(terminalPayloads[1]).toBe(terminalPayloads[0]);
      expect(bridge._getTerminalReceipt(
        'msg-terminal-retry-timeout', 'sess-terminal-retry-timeout', 'req-terminal-retry-timeout'
      )).toEqual(expect.objectContaining({ deliveryState: 'delivered' }));
    } finally {
      if (originalTerminalGrace === undefined) delete process.env.CHATCC_CLAUDE_TERMINAL_SEND_GRACE_MS;
      else process.env.CHATCC_CLAUDE_TERMINAL_SEND_GRACE_MS = originalTerminalGrace;
    }
  });

  test('hung terminal delivery is bounded and leaves an unknown receipt after close', async () => {
    const originalTerminalGrace = process.env.CHATCC_CLAUDE_TERMINAL_SEND_GRACE_MS;
    process.env.CHATCC_CLAUDE_TERMINAL_SEND_GRACE_MS = '25';
    try {
      const im = {
        sendCustomMessage: jest.fn((to, ccType) => (
          ccType === 'stream_end' ? new Promise(() => {}) : Promise.resolve()
        )),
      };
      const bridge = new ClaudeBridge(im, { spawn: realFixtureSpawn('result_exit') });
      await expect(bridge._spawnClaude('msg-hung-terminal', 'owner', 'hung terminal', 'sess-hung-terminal', {
        cwd: '/tmp',
        permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
        requestId: 'req-hung-terminal',
        traceId: 'trace-hung-terminal',
      })).resolves.toBe(0);

      expect(bridge._activeProcesses.has('msg-hung-terminal')).toBe(false);
      expect(bridge._getTerminalReceipt(
        'msg-hung-terminal', 'sess-hung-terminal', 'req-hung-terminal'
      )).toEqual(expect.objectContaining({ deliveryState: 'unknown_timeout' }));
      expect(im.sendCustomMessage.mock.calls.filter(([, ccType]) => ccType === 'stream_end')).toHaveLength(2);
    } finally {
      if (originalTerminalGrace === undefined) delete process.env.CHATCC_CLAUDE_TERMINAL_SEND_GRACE_MS;
      else process.env.CHATCC_CLAUDE_TERMINAL_SEND_GRACE_MS = originalTerminalGrace;
    }
  });

  test('synchronous terminal delivery failure is contained and cached after close', async () => {
    const im = {
      sendCustomMessage: jest.fn((to, ccType) => {
        if (ccType === 'stream_end') throw new Error('sync terminal send failure');
        return Promise.resolve();
      }),
    };
    const bridge = new ClaudeBridge(im, { spawn: realFixtureSpawn('result_exit') });

    await expect(bridge._spawnClaude('msg-sync-terminal-failure', 'owner', 'sync send', 'sess-sync-terminal-failure', {
      cwd: '/tmp',
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: 'req-sync-terminal-failure',
      traceId: 'trace-sync-terminal-failure',
    })).resolves.toBe(0);

    expect(bridge._activeProcesses.has('msg-sync-terminal-failure')).toBe(false);
    expect(bridge._getTerminalReceipt(
      'msg-sync-terminal-failure', 'sess-sync-terminal-failure', 'req-sync-terminal-failure'
    )).toEqual(expect.objectContaining({ deliveryState: 'failed' }));
    expect(im.sendCustomMessage.mock.calls.filter(([, ccType]) => ccType === 'stream_end')).toHaveLength(2);
  });

  test('logs stdio creation and Agent-initiated stdin end with fd correlation', async () => {
    const proc = createFakeChildProcess();
    proc.pid = 4242;
    proc.stdin.fd = 30;
    proc.stdout.fd = 31;
    proc.stderr.fd = 32;
    const collectSpy = jest.spyOn(logUploader, 'collect');
    try {
      const bridge = new ClaudeBridge(createMockIM(), { spawn: jest.fn(() => proc) });
      const run = bridge._spawnClaude('msg-stream-lifecycle', 'owner', 'stream lifecycle', 'sess-stream-lifecycle', {
        cwd: '/tmp',
        permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
        requestId: 'req-stream-lifecycle',
        traceId: 'trace-stream-lifecycle',
      });

      for (const [channel, fd] of [['stdin', 30], ['stdout', 31], ['stderr', 32]]) {
        expect(collectSpy).toHaveBeenCalledWith(
          'INFO',
          '[ChatTrace] claude_stream_lifecycle',
          expect.objectContaining({
            request_id: 'req-stream-lifecycle',
            trace_id: 'trace-stream-lifecycle',
            session_id: 'sess-stream-lifecycle',
            msg_id: 'msg-stream-lifecycle',
            pid: 4242,
            channel,
            event: 'created',
            fd,
            close_reason: '',
          })
        );
      }
      expect(collectSpy).toHaveBeenCalledWith(
        'INFO',
        '[ChatTrace] claude_stream_lifecycle',
        expect.objectContaining({
          channel: 'stdin',
          event: 'agent_end',
          close_reason: 'prompt_complete',
          fd: 30,
        })
      );

      proc.stdout.write(`${JSON.stringify({ type: 'result', result: 'done' })}\n`);
      proc.stdout.end();
      proc.stdin.emit('close');
      proc.emit('exit', 0, null);
      proc.emit('close', 0, null);
      await expect(run).resolves.toBe(0);
      expect(collectSpy).toHaveBeenCalledWith(
        'INFO',
        '[ChatTrace] claude_stream_lifecycle',
        expect.objectContaining({
          channel: 'stdin',
          event: 'close',
          close_reason: 'prompt_complete',
          fd: 30,
        })
      );
    } finally {
      collectSpy.mockRestore();
    }
  });

  test('full handleUserText process error keeps queue active until close and outer catch does not double terminal', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc), maxConcurrency: 1 });
    const run = bridge.handleUserText('owner', 'full route crash', 'sess-full-route-crash', {
      cwd: '/tmp',
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: 'req-full-route-crash',
      traceId: 'trace-full-route-crash',
    });
    await new Promise(resolve => setImmediate(resolve));

    const activeMsgID = [...bridge._activeProcesses.keys()][0];
    proc.emit('error', new Error('full route process error'));
    await new Promise(resolve => setImmediate(resolve));
    expect(bridge.getQueueStatus().activeCount).toBe(1);
    expect(bridge._activeProcesses.has(activeMsgID)).toBe(true);

    proc.emit('close', 1);
    await run;
    expect(bridge.getQueueStatus().activeCount).toBe(0);
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(bridge._getTerminalReceipt(
      activeMsgID, 'sess-full-route-crash', 'req-full-route-crash'
    )).toEqual(expect.objectContaining({ msgID: activeMsgID }));
  });

  test('permission-mode stdin close is a transport failure, while stderr close is not', async () => {
    const originalTransportGrace = process.env.CHATCC_CLAUDE_TRANSPORT_EXIT_GRACE_MS;
    process.env.CHATCC_CLAUDE_TRANSPORT_EXIT_GRACE_MS = '15';
    try {
      const im = createMockIM();
      const proc = createFakeChildProcess();
      const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
      const run = bridge._spawnClaude('msg-permission-stdin-close', 'owner', 'permission stdin close', 'sess-permission-stdin-close', {
        cwd: '/tmp',
        permissions: { defaultMode: PERMISSION_MODES.CONFIRM_EVERY },
        requestId: 'req-permission-stdin-close',
        traceId: 'trace-permission-stdin-close',
      });
      await new Promise(resolve => setImmediate(resolve));

      proc.stderr.emit('close');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(im.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(0);
      proc.stdin.emit('close');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
      proc.emit('close', 1);
      await expect(run).resolves.toBe(1);

      const terminals = im.messages.filter(message => message.ccType === 'stream_end');
      expect(terminals).toHaveLength(1);
      expect(terminals[0].payload.code).toBe('CLAUDE_RUNTIME_TRANSPORT_CLOSED');
    } finally {
      if (originalTransportGrace === undefined) delete process.env.CHATCC_CLAUDE_TRANSPORT_EXIT_GRACE_MS;
      else process.env.CHATCC_CLAUDE_TRANSPORT_EXIT_GRACE_MS = originalTransportGrace;
    }
  });

  test('terminal settlement stays active beyond receipt TTL until close', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, {
      spawn: jest.fn(() => proc),
      terminalReceiptTtlMs: 20,
    });
    const run = bridge._spawnClaude('msg-late-close-receipt', 'owner', 'late close receipt', 'sess-late-close-receipt', {
      cwd: '/tmp',
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: 'req-late-close-receipt',
      traceId: 'trace-late-close-receipt',
    });
    await new Promise(resolve => setImmediate(resolve));

    proc.emit('error', new Error('process remains unclosed'));
    await new Promise(resolve => setTimeout(resolve, 35));
    expect(bridge._activeProcesses.get('msg-late-close-receipt')).toEqual(expect.objectContaining({
      terminalSettlement: expect.objectContaining({ outcome: 'failure' }),
      processCloseSeen: false,
    }));
    expect(bridge._terminalReceipts.size).toBe(0);

    const closedAt = Date.now();
    proc.emit('close', 1);
    await expect(run).rejects.toThrow('process remains unclosed');
    const receipt = bridge._getTerminalReceipt(
      'msg-late-close-receipt', 'sess-late-close-receipt', 'req-late-close-receipt'
    );
    expect(receipt).toEqual(expect.objectContaining({ outcome: 'failure' }));
    expect(receipt.cachedAt).toBeGreaterThanOrEqual(closedAt);
  });

  test('receipt cache keys by msgID and validates reused request correlation', () => {
    const bridge = new ClaudeBridge(createMockIM(), { terminalReceiptMaxEntries: 2 });
    const entry = msgID => ({
      msgID,
      sessionID: 'sess-reused-request',
      requestID: 'req-reused-request',
      traceID: `trace-${msgID}`,
      terminalSettlement: {
        outcome: 'failure',
        payload: Object.freeze({ exit_code: 1, code: 'TEST_TERMINAL' }),
        deliveryState: 'delivered',
      },
    });
    bridge._cacheTerminalReceipt(entry('msg-reused-old'));
    bridge._cacheTerminalReceipt(entry('msg-reused-new'));

    expect(bridge._getTerminalReceipt(
      'msg-reused-old', 'sess-reused-request', 'req-reused-request'
    )?.msgID).toBe('msg-reused-old');
    expect(bridge._getTerminalReceipt(
      'msg-reused-new', 'sess-reused-request', 'req-reused-request'
    )?.msgID).toBe('msg-reused-new');
    expect(bridge._getTerminalReceipt(
      'msg-reused-new', 'sess-reused-request', 'req-different'
    )).toBeNull();
  });

  test('protocol result survives exit-before-stdout and later process error races', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    const run = bridge._spawnClaude('msg-result-race', 'owner', 'result race', 'sess-result-race', {
      cwd: '/tmp',
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: 'req-result-race',
      traceId: 'trace-result-race',
    });
    await new Promise(resolve => setImmediate(resolve));

    proc.stdout.write(JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, result: 'stable result',
    }) + '\n');
    proc.emit('exit', 0, null);
    proc.emit('error', new Error('late process bookkeeping error'));
    proc.stdout.end();
    proc.emit('close', 1, 'SIGTERM');

    await expect(run).resolves.toBe(0);
    const terminals = im.messages.filter(message => message.ccType === 'stream_end');
    expect(terminals).toHaveLength(1);
    expect(terminals[0].payload).toEqual(expect.objectContaining({
      exit_code: 0,
      final_text: 'stable result',
    }));
  });

  test('protocol result cannot be overwritten by Stop before process close', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    const run = bridge._spawnClaude('msg-result-stop', 'owner', 'result then stop', 'sess-result-stop', {
      cwd: '/tmp',
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: 'req-result-stop',
      traceId: 'trace-result-stop',
    });
    await new Promise(resolve => setImmediate(resolve));

    proc.stdout.write(JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, result: 'result wins stop race',
    }) + '\n');
    expect(bridge.cancelGeneration('sess-result-stop', 'owner', {
      targetRequestID: 'req-result-stop',
    })).toBe(true);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    proc.emit('close', null, 'SIGTERM');

    await expect(run).resolves.toBe(0);
    const terminals = im.messages.filter(message => message.ccType === 'stream_end');
    expect(terminals).toHaveLength(1);
    expect(terminals[0].payload).toEqual(expect.objectContaining({
      exit_code: 0,
      final_text: 'result wins stop race',
    }));
    expect(terminals[0].payload.final_state).not.toBe('cancelled');
    expect(terminals[0].payload.code).not.toBe('CLAUDE_CANCELLED');
  });

  test('event handler resumed after terminal fence cannot emit a late tool event', async () => {
    const originalDrainGrace = process.env.CHATCC_CLAUDE_EVENT_DRAIN_GRACE_MS;
    process.env.CHATCC_CLAUDE_EVENT_DRAIN_GRACE_MS = '20';
    let releaseChunk;
    const chunkGate = new Promise(resolve => { releaseChunk = resolve; });
    const messages = [];
    const im = {
      messages,
      sendCustomMessage: jest.fn((to, ccType, payload) => {
        messages.push({ to, ccType, payload });
        return ccType === 'stream_chunk' ? chunkGate : Promise.resolve();
      }),
    };
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    try {
      const run = bridge._spawnClaude('msg-late-handler', 'owner', 'late handler', 'sess-late-handler', {
        cwd: '/tmp',
        permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
        requestId: 'req-late-handler',
        traceId: 'trace-late-handler',
      });
      await new Promise(resolve => setImmediate(resolve));

      proc.stdout.write(JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'before delayed tool' },
            { type: 'tool_use', id: 'tool-after-delay', name: 'Bash', input: { command: 'pwd' } },
          ],
        },
      }) + '\n');
      await new Promise(resolve => setImmediate(resolve));
      proc.emit('close', 1, null);

      await expect(run).resolves.toBe(1);
      expect(messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
      releaseChunk();
      await new Promise(resolve => setImmediate(resolve));

      expect(messages.filter(message => message.ccType === 'agent_tool')).toHaveLength(0);
      expect(messages.map(message => message.ccType)).toEqual(['stream_chunk', 'stream_end']);
    } finally {
      releaseChunk?.();
      if (originalDrainGrace === undefined) delete process.env.CHATCC_CLAUDE_EVENT_DRAIN_GRACE_MS;
      else process.env.CHATCC_CLAUDE_EVENT_DRAIN_GRACE_MS = originalDrainGrace;
    }
  });
});

describe('ClaudeBridge - _extractToolPaths', () => {
  const bridge = new (require('../src/claude-bridge').ClaudeBridge)({ sendCustomMessage: async () => {} });

  test('extracts file_path from Read', () => {
    const paths = bridge._extractToolPaths('Read', { file_path: '/tmp/test.txt' }, '/workspace');
    expect(paths).toEqual(['/tmp/test.txt']);
  });

  test('resolves relative path for Write', () => {
    const paths = bridge._extractToolPaths('Write', { file_path: 'src/index.js' }, '/workspace');
    expect(paths).toEqual(['/workspace/src/index.js']);
  });

  test('extracts file_path from Edit', () => {
    const paths = bridge._extractToolPaths('Edit', { file_path: '/workspace/foo.js' }, '/workspace');
    expect(paths).toEqual(['/workspace/foo.js']);
  });

  test('extracts path from Glob with explicit path', () => {
    const paths = bridge._extractToolPaths('Glob', { pattern: '**/*.js', path: '/workspace/src' }, '/workspace');
    expect(paths).toEqual(['/workspace/src']);
  });

  test('detects absolute pattern in Glob', () => {
    const paths = bridge._extractToolPaths('Glob', { pattern: '/etc/**/*.conf' }, '/workspace');
    expect(paths).toEqual(['/etc/**/*.conf']);
  });

  test('Glob with relative pattern returns empty (within cwd)', () => {
    const paths = bridge._extractToolPaths('Glob', { pattern: '**/*.js' }, '/workspace');
    expect(paths).toEqual([]);
  });

  test('extracts path from Grep', () => {
    const paths = bridge._extractToolPaths('Grep', { path: '/workspace/src' }, '/workspace');
    expect(paths).toEqual(['/workspace/src']);
  });

  test.each([
    ['pwd', []],
    ['hostname', []],
    ['ls', []],
    ['ls .', ['/workspace']],
    ['cat README.md', ['/workspace/README.md']],
    ['stat ./src', ['/workspace/src']],
  ])('Bash extracts only provable workspace paths for %s', (command, expected) => {
    expect(bridge._extractToolPaths('Bash', { command }, '/workspace')).toEqual(expected);
  });

  test.each([
    'cat "$(pwd)/README.md"',
    'cat `pwd`/README.md',
    'cat "$HOME/.ssh/id_rsa"',
    'cat README.md > ../../outside.txt',
    'ls *.md',
    'ls; hostname',
  ])('Bash marks unprovable syntax separately for %s', (command) => {
    expect(bridge._extractToolPaths('Bash', { command }, '/workspace'))
      .toEqual(['__BASH_PARSE_UNCERTAIN__']);
  });

  test.each([
    ['cat ../../etc/passwd', '/etc/passwd'],
    ['cat /etc/passwd', '/etc/passwd'],
  ])('Bash exposes provable outside path for workspace denial: %s', (command, expected) => {
    expect(bridge._extractToolPaths('Bash', { command }, '/workspace')).toEqual([expected]);
  });

  test('unknown tool with file_path', () => {
    const paths = bridge._extractToolPaths('SomeTool', { file_path: 'test.txt' }, '/workspace');
    expect(paths).toEqual(['/workspace/test.txt']);
  });

  test('returns empty for tool with no path fields', () => {
    const paths = bridge._extractToolPaths('WebSearch', { query: 'test' }, '/workspace');
    expect(paths).toEqual([]);
  });
});

describe('ClaudeBridge - _isPathInWorkspace', () => {
  const bridge = new (require('../src/claude-bridge').ClaudeBridge)({ sendCustomMessage: async () => {} });
  const fs = require('fs');
  const path = require('path');
  const os = require('os');

  test('path inside workspace returns true', async () => {
    const ws = fs.realpathSync(os.homedir());
    const testPath = path.join(ws, 'Desktop');
    if (fs.existsSync(testPath)) {
      await expect(bridge._isPathInWorkspace(testPath, ws)).resolves.toBe(true);
    }
  });

  test('workspace root itself returns true', async () => {
    const ws = fs.realpathSync(os.homedir());
    await expect(bridge._isPathInWorkspace(ws, ws)).resolves.toBe(true);
  });

  test('path outside workspace returns false', async () => {
    const ws = fs.realpathSync(os.homedir());
    await expect(bridge._isPathInWorkspace('/etc/passwd', ws)).resolves.toBe(false);
  });

  test('non-existent path uses lexical check', async () => {
    const ws = fs.realpathSync(os.homedir());
    const fakePath = path.join(ws, 'nonexistent_chatcc_test_dir', 'file.txt');
    await expect(bridge._isPathInWorkspace(fakePath, ws)).resolves.toBe(true);
  });

  test('non-existent path outside workspace returns false', async () => {
    const ws = fs.realpathSync(os.homedir());
    await expect(bridge._isPathInWorkspace('/nonexistent/outside/file.txt', ws)).resolves.toBe(false);
  });
});

describe('ClaudeBridge restricted Bash control protocol', () => {
  test('CLI forwards a Runtime request for pwd without auto-allowing it', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const proc = { stdin: { writable: true, write: jest.fn(() => true) } };
    bridge._activeProcesses.set('msg-cli-pwd', {
      proc,
      requestID: 'req-cli-pwd',
      sessionID: 'sess-cli-pwd',
    });
    await bridge._handlePermissionRequest({
      request_id: 'control-cli-pwd',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'tool-cli-pwd',
        input: { command: 'pwd' },
      },
    }, 'studio-owner', 'msg-cli-pwd', 'sess-cli-pwd', '/tmp', true, {
      defaultMode: PERMISSION_MODES.AUTO_ALL,
    });

    expect(proc.stdin.write).not.toHaveBeenCalled();
    expect(im.messages).toHaveLength(1);
    expect(im.messages[0]).toMatchObject({
      ccType: 'agent_tool',
      payload: {
        tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
        state: 'pending',
        requires_approval: true,
      },
    });
  });

  test('CLI does not parse or deny an uncertain Bash command', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn(line => {
          writes.push(JSON.parse(line));
          return true;
        }),
      },
    };
    bridge._activeProcesses.set('msg-cli-unsafe', {
      proc,
      requestID: 'req-cli-unsafe',
      sessionID: 'sess-cli-unsafe',
      traceID: 'trace-cli-unsafe',
    });
    await bridge._handlePermissionRequest({
      request_id: 'control-cli-unsafe',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'tool-cli-unsafe',
        input: { command: 'cat "$(pwd)/README.md"' },
      },
    }, 'studio-owner', 'msg-cli-unsafe', 'sess-cli-unsafe', '/tmp', true, {
      defaultMode: PERMISSION_MODES.AUTO_ALL,
    });

    expect(writes).toEqual([]);
    expect(im.messages).toContainEqual(expect.objectContaining({
      to: 'studio-owner',
      ccType: 'agent_tool',
      payload: expect.objectContaining({
        request_id: 'req-cli-unsafe',
        trace_id: 'trace-cli-unsafe',
        session_id: 'sess-cli-unsafe',
        tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
        state: 'pending',
        requires_approval: true,
      }),
    }));
    expect(im.messages.filter(message => message.ccType === 'agent_tool')).toHaveLength(1);
  });
});

describe('ClaudeBridge - handleCompact', () => {
  const compactEnvKeys = [
    'CHATCC_CLAUDE_COMPACT_IDLE_WARNING_MS',
    'CHATCC_CLAUDE_COMPACT_TOTAL_TIMEOUT_MS',
    'CHATCC_CLAUDE_COMPACT_EXIT_GRACE_MS',
    'CHATCC_CLAUDE_COMPACT_KILL_GRACE_MS',
    'CHATCC_GLM_PROXY_ENABLED',
  ];
  const originalCompactEnv = Object.fromEntries(compactEnvKeys.map(key => [key, process.env[key]]));

  afterEach(() => {
    jest.useRealTimers();
    for (const key of compactEnvKeys) {
      if (originalCompactEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalCompactEnv[key];
    }
  });

  test('returns error when no claudeSessionId', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);

    await bridge.handleCompact('user1', 'sess-1', {
      cwd: '/tmp',
      claudeSessionId: null,
      workspaceRestricted: false,
      permissions: null,
      requestId: 'compact-123',
    });

    const reply = im.messages.find(m => m.ccType === 'compact_response');
    expect(reply).toBeDefined();
    expect(reply.payload.success).toBe(false);
    expect(reply.payload.error).toContain('无上下文');
    expect(reply.payload.request_id).toBe('compact-123');
  });

  test('enqueues task when claudeSessionId exists', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    bridge._queue.enqueue = jest.fn(async () => {});

    await bridge.handleCompact('user1', 'sess-1', {
      cwd: '/tmp',
      claudeSessionId: 'claude-sess-abc',
      workspaceRestricted: false,
      permissions: null,
      requestId: 'compact-456',
    });

    expect(bridge._queue.enqueue).toHaveBeenCalledWith(
      'sess-1',
      expect.any(Function),
      { requestID: 'compact-456' }
    );
  });

  test('sends compact_response error on queue failure', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    bridge._queue.enqueue = jest.fn(async () => { throw new Error('Queue full'); });

    await bridge.handleCompact('user1', 'sess-1', {
      cwd: '/tmp',
      claudeSessionId: 'claude-sess-abc',
      workspaceRestricted: false,
      permissions: null,
      requestId: 'compact-789',
    });

    const reply = im.messages.find(m => m.ccType === 'compact_response');
    expect(reply).toBeDefined();
    expect(reply.payload.success).toBe(false);
    expect(reply.payload.error).toBe('Queue full');
  });

  test('fails only the current compact on non-JSON stdout and can process the next compact', async () => {
    const im = createMockIM();
    const first = createFakeChildProcess();
    const second = createFakeChildProcess();
    const spawn = jest.fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const bridge = new ClaudeBridge(im, { spawn });

    const firstRun = bridge._spawnCompact('user1', 'sess-1', 'compact-bad', {
      cwd: '/tmp', claudeSessionId: 'ctx-1', traceId: 'trace-bad',
    });
    first.stdout.write('provider banner that is not JSON\n');
    await firstRun;
    first.emit('close', 1);

    const secondRun = bridge._spawnCompact('user1', 'sess-2', 'compact-good', {
      cwd: '/tmp', claudeSessionId: 'ctx-2', traceId: 'trace-good',
    });
    second.stdout.write(JSON.stringify({ type: 'result', result: 'done' }) + '\n');
    await secondRun;
    second.emit('close', 0);

    const responses = im.messages.filter(message => message.ccType === 'compact_response');
    expect(responses).toHaveLength(2);
    expect(responses[0].payload).toEqual(expect.objectContaining({
      request_id: 'compact-bad',
      trace_id: 'trace-bad',
      success: false,
      code: 'COMPACT_PROTOCOL_ERROR',
    }));
    expect(responses[1].payload).toEqual(expect.objectContaining({
      request_id: 'compact-good',
      trace_id: 'trace-good',
      success: true,
    }));
    expect(first.stdin.writableEnded).toBe(true);
    expect(bridge._activeProcesses.size).toBe(0);
  });

  test('compact response send failure is contained without rejecting the compact task', async () => {
    const im = createMockIM();
    im.sendCustomMessage.mockRejectedValue(new Error('IM unavailable'));
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const run = bridge._spawnCompact('user1', 'sess-send-fail', 'compact-send-fail', {
        cwd: '/tmp', claudeSessionId: 'ctx-send-fail', traceId: 'trace-send-fail',
      });
      proc.stdout.write(JSON.stringify({ type: 'result', result: 'done' }) + '\n');
      await expect(run).resolves.toBe(0);
      proc.emit('close', 0);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('Compact response failed session=sess-send-fail'),
        'IM unavailable'
      );
    } finally {
      error.mockRestore();
    }
  });

  test('synchronous stdin.write EIO returns one correlated COMPACT_STDIN_FAILED response', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    proc.stdin.write = jest.fn(() => {
      const error = new Error('stdin disk-style failure');
      error.code = 'EIO';
      throw error;
    });
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const run = bridge._spawnCompact('user1', 'sess-stdin-eio', 'compact-stdin-eio', {
        cwd: '/tmp', claudeSessionId: 'ctx-stdin-eio', traceId: 'trace-stdin-eio',
      });
      await new Promise(resolve => setImmediate(resolve));
      proc.emit('close', 1);
      await run;

      const responses = im.messages.filter(message => message.ccType === 'compact_response');
      expect(responses).toHaveLength(1);
      expect(responses[0].payload).toEqual(expect.objectContaining({
        request_id: 'compact-stdin-eio',
        trace_id: 'trace-stdin-eio',
        success: false,
        code: 'COMPACT_STDIN_FAILED',
      }));
    } finally {
      consoleError.mockRestore();
    }
  });

  test('result and all subsequent stream/process terminal races emit one final response', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const run = bridge._spawnCompact('user1', 'sess-race', 'compact-race', {
        cwd: '/tmp', claudeSessionId: 'ctx-race', traceId: 'trace-race',
      });
      proc.stdout.write(JSON.stringify({ type: 'result', result: 'race winner' }) + '\n');
      proc.stdin.emit('error', Object.assign(new Error('late stdin error'), { code: 'EIO' }));
      proc.stdout.emit('error', new Error('late stdout error'));
      proc.emit('error', new Error('late process error'));
      proc.emit('close', 1);
      await run;

      const responses = im.messages.filter(message => message.ccType === 'compact_response');
      expect(responses).toHaveLength(1);
      expect(responses[0].payload).toEqual(expect.objectContaining({
        request_id: 'compact-race',
        trace_id: 'trace-race',
        success: true,
      }));
    } finally {
      consoleError.mockRestore();
    }
  });

  test.each([
    ['stdin error', 'COMPACT_STDIN_FAILED', false],
    ['stdout error', 'COMPACT_STDOUT_FAILED', false],
    ['process error', 'COMPACT_SPAWN_FAILED', false],
    ['result', '', true],
    ['error event', 'COMPACT_RUNTIME_ERROR', false],
    ['close', 'COMPACT_PROCESS_EXIT', false],
  ])('%s wins a terminal race and all later terminal events are ignored', async (winner, expectedCode, success) => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const fire = event => {
      if (event === 'stdin error') proc.stdin.emit('error', new Error('stdin failed'));
      if (event === 'stdout error') proc.stdout.emit('error', new Error('stdout failed'));
      if (event === 'process error') proc.emit('error', new Error('process failed'));
      if (event === 'result') proc.stdout.write(JSON.stringify({ type: 'result', result: 'done' }) + '\n');
      if (event === 'error event') proc.stdout.write(JSON.stringify({ type: 'error', error: 'runtime failed' }) + '\n');
      if (event === 'close') proc.emit('close', 1);
    };
    try {
      const run = bridge._spawnCompact('user1', `sess-race-${winner}`, `compact-race-${winner}`, {
        cwd: '/tmp', claudeSessionId: 'ctx-race-matrix', traceId: `trace-race-${winner}`,
      });
      fire(winner);
      for (const event of ['stdin error', 'stdout error', 'process error', 'result', 'error event', 'close']) {
        if (event !== winner) fire(event);
      }
      await run;

      const responses = im.messages.filter(message => message.ccType === 'compact_response');
      expect(responses).toHaveLength(1);
      expect(responses[0].payload.success).toBe(success);
      if (expectedCode) expect(responses[0].payload.code).toBe(expectedCode);
    } finally {
      consoleError.mockRestore();
    }
  });

  test('completed compact remains tracked until close and escalates SIGTERM to SIGKILL', async () => {
    jest.useFakeTimers();
    process.env.CHATCC_CLAUDE_COMPACT_EXIT_GRACE_MS = '50';
    process.env.CHATCC_CLAUDE_COMPACT_KILL_GRACE_MS = '40';
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    const run = bridge._spawnCompact('user1', 'sess-track', 'compact-track', {
      cwd: '/tmp', claudeSessionId: 'ctx-track', traceId: 'trace-track',
    });

    proc.stdout.write(JSON.stringify({ type: 'result', result: 'done but process lingers' }) + '\n');
    await Promise.resolve();
    await Promise.resolve();
    expect(bridge._activeProcesses.get('compact-track')).toEqual(expect.objectContaining({
      proc,
      kind: 'compact',
    }));

    await jest.advanceTimersByTimeAsync(51);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(bridge._activeProcesses.has('compact-track')).toBe(true);

    await jest.advanceTimersByTimeAsync(41);
    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    expect(bridge._activeProcesses.has('compact-track')).toBe(true);

    proc.emit('close', 0);
    await run;
    expect(bridge._activeProcesses.has('compact-track')).toBe(false);
    expect(im.messages.filter(message => message.ccType === 'compact_response')).toHaveLength(1);
  });

  test('quiet compact reports long-running status without killing the process', async () => {
    jest.useFakeTimers();
    process.env.CHATCC_CLAUDE_COMPACT_IDLE_WARNING_MS = '100';
    delete process.env.CHATCC_CLAUDE_COMPACT_TOTAL_TIMEOUT_MS;
    process.env.CHATCC_GLM_PROXY_ENABLED = '1';
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });

    const run = bridge._spawnCompact('user1', 'sess-glm', 'compact-glm', {
      cwd: '/tmp', claudeSessionId: 'ctx-glm', traceId: 'trace-glm',
    });
    await jest.advanceTimersByTimeAsync(101);

    expect(proc.kill).not.toHaveBeenCalled();
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'agent_status',
      payload: expect.objectContaining({
        request_id: 'compact-glm',
        status: 'long_running',
        code: 'CLAUDE_COMPACT_IDLE',
      }),
    }));

    proc.stdout.write(JSON.stringify({ type: 'result', result: 'finished' }) + '\n');
    await run;
    expect(proc.kill).not.toHaveBeenCalled();
  });

  test('explicit compact total timeout terminates and responds once', async () => {
    jest.useFakeTimers();
    process.env.CHATCC_CLAUDE_COMPACT_TOTAL_TIMEOUT_MS = '80';
    process.env.CHATCC_CLAUDE_COMPACT_IDLE_WARNING_MS = '1000';
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });

    const run = bridge._spawnCompact('user1', 'sess-timeout', 'compact-timeout', {
      cwd: '/tmp', claudeSessionId: 'ctx-timeout', traceId: 'trace-timeout',
    });
    await jest.advanceTimersByTimeAsync(81);
    await run;
    proc.emit('close', 1);

    expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
    const responses = im.messages.filter(message => message.ccType === 'compact_response');
    expect(responses).toHaveLength(1);
    expect(responses[0].payload.code).toBe('COMPACT_TOTAL_TIMEOUT');
  });

  test('user cancellation terminates compact and returns one correlated cancellation', async () => {
    const im = createMockIM();
    const proc = createFakeChildProcess();
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
    const run = bridge._spawnCompact('user1', 'sess-cancel-compact', 'compact-cancel', {
      cwd: '/tmp', claudeSessionId: 'ctx-cancel', traceId: 'trace-cancel',
    });

    expect(bridge.cancelGeneration('sess-cancel-compact', 'user1')).toBe(true);
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    proc.emit('close', null, 'SIGTERM');
    await run;

    const responses = im.messages.filter(message => message.ccType === 'compact_response');
    expect(responses).toHaveLength(1);
    expect(responses[0].payload).toEqual(expect.objectContaining({
      request_id: 'compact-cancel',
      trace_id: 'trace-cancel',
      code: 'COMPACT_CANCELLED',
    }));
  });
});
