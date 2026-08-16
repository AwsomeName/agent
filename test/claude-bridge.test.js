const { ClaudeBridge, __internal } = require('../src/claude-bridge');
const { PERMISSION_MODES, PERMISSION_ACTIONS } = require('../src/constants');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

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

describe('ClaudeBridge', () => {
  const originalTextInputMode = process.env.CHATCC_CLAUDE_TEXT_INPUT_MODE;

  afterEach(() => {
    if (originalTextInputMode === undefined) {
      delete process.env.CHATCC_CLAUDE_TEXT_INPUT_MODE;
    } else {
      process.env.CHATCC_CLAUDE_TEXT_INPUT_MODE = originalTextInputMode;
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
      settingsProviderBaseUrl: 'https://token.brioi.com',
      settingsProviderModel: 'gpt-5.5',
    });

    expect(diag).toEqual(expect.objectContaining({
      provider_route: 'claude_settings',
      anthropic_base_url: 'https://token.brioi.com',
      anthropic_model: 'gpt-5.5',
      provider_env_policy: 'claude_settings_first',
      settings_provider_configured: '1',
      ignored_provider_env_keys: 'ANTHROPIC_BASE_URL,ANTHROPIC_DEFAULT_SONNET_MODEL',
      settings_provider_keys: 'model,env.ANTHROPIC_BASE_URL',
      settings_provider_base_url: 'https://token.brioi.com',
      settings_provider_model: 'gpt-5.5',
    }));
    expect(__internal.formatClaudeRouteDiagnostics(diag)).toContain('provider_env_policy=claude_settings_first');
    expect(__internal.formatClaudeRouteDiagnostics(diag)).toContain('settings_provider_base_url=https://token.brioi.com');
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

  test('_requiresApproval respects explicit file read auto-allow', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const perms = { defaultMode: PERMISSION_MODES.CONFIRM_EVERY, fileRead: PERMISSION_ACTIONS.AUTO_ALLOW, fileEdit: PERMISSION_ACTIONS.CONFIRM, codeExec: PERMISSION_ACTIONS.CONFIRM };
    expect(bridge._requiresApproval('Read', perms)).toBe(false);
    expect(bridge._requiresApproval('Glob', perms)).toBe(false);
    expect(bridge._requiresApproval('Grep', perms)).toBe(false);
    expect(bridge._requiresApproval('Edit', perms)).toBe(true);
    expect(bridge._requiresApproval('Write', perms)).toBe(true);
    expect(bridge._requiresApproval('Bash', perms)).toBe(true);
  });

  test('_requiresApproval with null permissions defaults to auto_all', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    expect(bridge._requiresApproval('Read', null)).toBe(false);
    expect(bridge._requiresApproval('Bash', null)).toBe(false);
  });

  test('_requiresApproval with auto_all auto-approves all', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const perms = { defaultMode: PERMISSION_MODES.AUTO_ALL, fileRead: PERMISSION_ACTIONS.CONFIRM, fileEdit: PERMISSION_ACTIONS.CONFIRM, codeExec: PERMISSION_ACTIONS.CONFIRM };
    expect(bridge._requiresApproval('Read', perms)).toBe(false);
    expect(bridge._requiresApproval('Edit', perms)).toBe(false);
    expect(bridge._requiresApproval('Bash', perms)).toBe(false);
  });

  test('_handlePermissionRequest starts approval timeout after agent_tool is sent', async () => {
    jest.useFakeTimers();
    const originalTimeout = process.env.CHATCC_TOOL_APPROVAL_TIMEOUT_MS;
    process.env.CHATCC_TOOL_APPROVAL_TIMEOUT_MS = '60000';
    try {
      const messages = [];
      let resolveAgentTool;
      const im = {
        messages,
        sendCustomMessage: jest.fn((to, ccType, payload) => {
          if (ccType === 'agent_tool') {
            return new Promise(resolve => {
              resolveAgentTool = () => {
                messages.push({ to, ccType, payload });
                resolve();
              };
            });
          }
          messages.push({ to, ccType, payload });
          return Promise.resolve();
        }),
      };
      const bridge = new ClaudeBridge(im);
      const writes = [];
      const proc = {
        stdin: {
          writable: true,
          write: jest.fn(line => writes.push(JSON.parse(line))),
        },
      };
      const sendStreamEnd = jest.fn(async () => {});
      bridge._activeProcesses.set('msg-delay', {
        proc,
        requestID: 'req-delay',
        sessionID: 'sess-delay',
      });

      const pending = bridge._handlePermissionRequest(
        {
          request_id: 'ctrl-delay',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            input: { command: 'git push origin main' },
          },
        },
        'user1',
        'msg-delay',
        'sess-delay',
        '/tmp',
        false,
        { defaultMode: PERMISSION_MODES.CONFIRM_EVERY },
        sendStreamEnd
      );
      await Promise.resolve();

      expect(im.sendCustomMessage).toHaveBeenCalledWith('user1', 'agent_tool', expect.objectContaining({
        tool_use_id: 'ctrl-delay',
        state: 'pending',
      }));
      const pendingKey = bridge._controlKey('sess-delay', 'ctrl-delay');
      expect(bridge._pendingPermissionRequests.get(pendingKey).timer).toBeNull();

      jest.advanceTimersByTime(60000);
      expect(writes).toHaveLength(0);
      expect(sendStreamEnd).not.toHaveBeenCalled();

      resolveAgentTool();
      await pending;
      expect(messages.find(m => m.ccType === 'agent_tool')).toBeDefined();
      expect(bridge._pendingPermissionRequests.get(pendingKey).timer).toBeTruthy();

      jest.advanceTimersByTime(59999);
      expect(writes).toHaveLength(0);
      jest.advanceTimersByTime(1);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({
        type: 'control_response',
        response: {
          request_id: 'ctrl-delay',
          response: { behavior: 'deny' },
        },
      });
      expect(sendStreamEnd).toHaveBeenCalledWith(expect.objectContaining({
        code: 'TOOL_APPROVAL_TIMEOUT',
      }));
    } finally {
      if (originalTimeout === undefined) {
        delete process.env.CHATCC_TOOL_APPROVAL_TIMEOUT_MS;
      } else {
        process.env.CHATCC_TOOL_APPROVAL_TIMEOUT_MS = originalTimeout;
      }
      jest.useRealTimers();
    }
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

  test('_resolveClaudeInputMode treats missing permissions as auto_all', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const mode = bridge._resolveClaudeInputMode([], null);
    expect(mode.hasImages).toBe(false);
    expect(mode.usePermissionControl).toBe(false);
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

  test('_requiresApproval with auto_read auto-approves known read tools only', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const perms = { defaultMode: PERMISSION_MODES.AUTO_READ, fileRead: PERMISSION_ACTIONS.CONFIRM, fileEdit: PERMISSION_ACTIONS.CONFIRM, codeExec: PERMISSION_ACTIONS.CONFIRM };
    // Per-tool setting overrides default mode
    expect(bridge._requiresApproval('Read', perms)).toBe(false);
    expect(bridge._requiresApproval('WebSearch', perms)).toBe(false);
    expect(bridge._requiresApproval('WebFetch', perms)).toBe(false);
    expect(bridge._requiresApproval('Bash', perms)).toBe(true);
    expect(bridge._requiresApproval('UnknownTool', perms)).toBe(true);
  });

  test('_requiresApproval per-tool setting overrides default mode', () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const perms = { defaultMode: PERMISSION_MODES.CONFIRM_EVERY, fileRead: PERMISSION_ACTIONS.AUTO_ALLOW, fileEdit: PERMISSION_ACTIONS.AUTO_ALLOW, codeExec: PERMISSION_ACTIONS.AUTO_ALLOW };
    expect(bridge._requiresApproval('Read', perms)).toBe(false);
    expect(bridge._requiresApproval('Edit', perms)).toBe(false);
    expect(bridge._requiresApproval('Bash', perms)).toBe(false);
  });

  test('killAll resolves immediately with no active processes', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    await expect(bridge.killAll()).resolves.toBeUndefined();
  });

  test('resolveToolApproval denies and sends stream_end', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const toolUseID = 'tool-123';
    const msgID = 'msg-456';

    // Simulate a pending tool approval
    bridge._pendingToolApprovals.set(toolUseID, {
      msgID,
      replyTo: 'user1',
      sessionID: 'sess-1',
      sendStreamEnd: async (payload) => {
        await im.sendCustomMessage('user1', 'stream_end', { msg_id: msgID, session_id: 'sess-1', ...payload });
      },
    });
    // Simulate active process
    const fakeProc = { kill: jest.fn() };
    bridge._activeProcesses.set(msgID, { proc: fakeProc, cwd: '/tmp', workspaceRestricted: false });

    const result = await bridge.resolveToolApproval(toolUseID, false, 'user1');
    expect(result).toEqual(expect.objectContaining({ ok: true, delivered: true }));
    expect(fakeProc.kill).toHaveBeenCalledWith('SIGTERM');

    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg).toBeDefined();
    expect(endMsg.payload.error).toContain('denied');
  });

  test('resolveToolApproval approves without killing process', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const toolUseID = 'tool-789';

    bridge._pendingToolApprovals.set(toolUseID, {
      msgID: 'msg-000',
      replyTo: 'user1',
      sessionID: 'sess-1',
      sendStreamEnd: async (payload) => {
        await im.sendCustomMessage('user1', 'stream_end', { msg_id: 'msg-000', session_id: 'sess-1', ...payload });
      },
    });

    const result = await bridge.resolveToolApproval(toolUseID, true, 'user1');
    expect(result).toEqual(expect.objectContaining({ ok: true, delivered: true }));
    // No stream_end should be sent on approval
    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg).toBeUndefined();
  });

  test('resolveToolApproval accepts legacy msg-tool prefixed approval id', async () => {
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
    bridge._pendingPermissionRequests.set('tool-raw-123', {
      requestId: 'ctrl-123',
      msgID: 'msg-control',
      replyTo: 'user1',
      sessionID: 'sess-1',
    });

    const result = await bridge.resolveToolApproval('msg-tool-tool-raw-123', true, 'user1');

    expect(result).toEqual(expect.objectContaining({ ok: true, delivered: true }));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      type: 'control_response',
      response: {
        request_id: 'ctrl-123',
        response: { behavior: 'allow', updatedInput: {} },
      },
    });
    expect(bridge._pendingPermissionRequests.has('tool-raw-123')).toBe(false);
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

  test('resolveToolApproval without sender does not clear legacy approval', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    bridge._pendingToolApprovals.set('tool-legacy-missing-sender', {
      msgID: 'msg-legacy-missing-sender',
      replyTo: 'owner',
      sessionID: 'sess-1',
    });

    await expect(
      bridge.resolveToolApproval('tool-legacy-missing-sender', true)
    ).resolves.toEqual(expect.objectContaining({ ok: false }));
    expect(bridge._pendingToolApprovals.has('tool-legacy-missing-sender')).toBe(true);
    await expect(
      bridge.resolveToolApproval('tool-legacy-missing-sender', true, 'owner')
    ).resolves.toEqual(expect.objectContaining({ ok: true, delivered: true }));
    expect(bridge._pendingToolApprovals.has('tool-legacy-missing-sender')).toBe(false);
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
    const bridge = new ClaudeBridge(im, { spawn: jest.fn(() => proc) });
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
  test('CLI canUseTool allows pwd and preserves control correlation', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const proc = { stdin: { writable: true, write: jest.fn(() => true) } };
    bridge._activeProcesses.set('msg-cli-pwd', {
      proc,
      requestID: 'req-cli-pwd',
      sessionID: 'sess-cli-pwd',
    });
    const control = jest.spyOn(bridge, '_sendControlResponse');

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

    expect(control).toHaveBeenCalledTimes(1);
    expect(control).toHaveBeenCalledWith(proc, 'control-cli-pwd', {
      behavior: 'allow',
    });
    expect(im.messages).toEqual([]);
  });

  test('CLI canUseTool reports parse uncertainty without calling it cwd escape', async () => {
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
    const control = jest.spyOn(bridge, '_sendControlResponse');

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

    expect(control).toHaveBeenCalledWith(proc, 'control-cli-unsafe', expect.objectContaining({
      behavior: 'deny',
      code: 'BASH_PARSE_UNCERTAIN',
    }));
    expect(writes).toEqual([
      expect.objectContaining({
        type: 'control_response',
        response: expect.objectContaining({
          request_id: 'control-cli-unsafe',
          response: expect.objectContaining({
            behavior: 'deny',
            code: 'BASH_PARSE_UNCERTAIN',
          }),
        }),
      }),
    ]);
    expect(im.messages).toContainEqual(expect.objectContaining({
      to: 'studio-owner',
      ccType: 'agent_tool',
      payload: expect.objectContaining({
        request_id: 'req-cli-unsafe',
        trace_id: 'trace-cli-unsafe',
        session_id: 'sess-cli-unsafe',
        tool_use_id: 'tool-cli-unsafe',
        workspace_error_code: 'BASH_PARSE_UNCERTAIN',
        workspace_violation: false,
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
