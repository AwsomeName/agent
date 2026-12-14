const fs = require('fs');
const os = require('os');
const path = require('path');
const { ClaudeSdkBridge } = require('../src/claude-sdk-bridge');
const { RuntimeBridge } = require('../src/runtime-bridge');
const { createAgentMessageRouter } = require('../src/agent-message-router');
const { PERMISSION_MODES } = require('../src/constants');

function createMockIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

function initEvent(sessionID = 'sdk-session-fixture') {
  return {
    type: 'system',
    subtype: 'init',
    session_id: sessionID,
    model: 'glm-5.1',
    claude_code_version: '2.1.122',
  };
}

function textEvent(text) {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
    },
  };
}

function resultEvent(result) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result,
  };
}

function createSdkQuery(events, hooks = {}) {
  return jest.fn(({ options }) => (async function* fixtureStream() {
    for (const event of events) {
      if (typeof event === 'function') {
        yield* event(options);
      } else {
        yield event;
      }
    }
    if (hooks.afterEvents) await hooks.afterEvents(options);
  })());
}

async function runFixture({ events, cwd, workspaceRestricted = false, images = [], hooks = {} }) {
  const im = createMockIM();
  const sdkQuery = createSdkQuery(events, hooks);
  const bridge = new ClaudeSdkBridge(im, { sdkQuery });
  im.sendCustomMessage.mockImplementation(async (to, ccType, payload) => {
    im.messages.push({ to, ccType, payload });
    if (ccType === 'agent_tool' && payload.requires_approval === true) {
      await bridge.resolveToolApproval(
        payload.tool_use_id, true, 'user1', payload.session_id
      );
    }
  });
  await bridge.handleUserText('user1', 'fixture prompt', 'sess-fixture', {
    cwd,
    imagePaths: images,
    workspaceRestricted,
    permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
    requestId: 'req-fixture',
    traceId: 'trace-fixture',
  });
  return { im, bridge, sdkQuery };
}

describe('ClaudeSdkBridge App-facing fixture replay', () => {
  test('Router through RuntimeBridge resolves one SDK question and replays the correlated ack idempotently', async () => {
    const im = createMockIM();
    let sdkBridge;
    const runtime = {
      id: 'claude_code',
      createBridge: (client) => {
        sdkBridge = new ClaudeSdkBridge(client, { sdkQuery: jest.fn() });
        return sdkBridge;
      },
    };
    const runtimeBridge = new RuntimeBridge(im, { runtime });
    const session = {
      clientID: 'user1',
      workspacePath: '/tmp',
      runtime: 'claude_code',
    };
    const sessions = {
      get: jest.fn(id => id === 'sess-sdk-router' ? session : null),
      set: jest.fn(),
      delete: jest.fn(),
      getAll: jest.fn(() => ({ 'sess-sdk-router': session })),
    };
    const router = createAgentMessageRouter({
      imClient: im,
      bridge: runtimeBridge,
      sessions,
      runtime,
      fileService: {},
      termBridge: {},
      config: { agentUserID: 'agent-sdk-router' },
    });
    sdkBridge._activeProcesses.set('msg-sdk-router', {
      sessionID: 'sess-sdk-router',
      requestID: 'model-request-sdk-router',
      replyTo: 'user1',
      abortController: { abort: jest.fn() },
      lastTool: null,
      lastControlRequest: null,
    });
    runtimeBridge.sessionBridgeBindings.set('sess-sdk-router', {
      runtimeID: 'claude_code',
      bridgeKey: runtimeBridge.runtimeBridgeKeys.get('claude_code'),
      inFlightCount: 1,
    });
    const decisionPromise = sdkBridge._sdkCanUseTool({
      toolName: 'AskUserQuestion',
      toolInput: { questions: [{ question: 'Choose?', options: [{ label: 'Beta' }] }] },
      permissionOptions: { toolUseID: 'ask-sdk-router', requestId: 'control-sdk-router' },
      replyTo: 'user1',
      msgID: 'msg-sdk-router',
      sessionID: 'sess-sdk-router',
      cwd: '/tmp',
      workspaceRestricted: false,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: 'model-request-sdk-router',
      sendStreamEnd: jest.fn(async () => {}),
    });
    await new Promise(resolve => setImmediate(resolve));
    const answer = {
      cc_type: 'question_answer',
      request_id: 'app-answer-sdk-router',
      trace_id: 'trace-answer-sdk-router',
      session_id: 'sess-sdk-router',
      tool_use_id: 'ask-sdk-router',
      answers: { 'Choose?': 'Beta' },
    };

    await router.handle('user1', answer);
    await expect(decisionPromise).resolves.toEqual(expect.objectContaining({
      behavior: 'allow',
      updatedInput: expect.objectContaining({ answers: { 'Choose?': 'Beta' } }),
    }));
    await router.handle('user1', answer);

    expect(im.messages.filter(message => (
      message.ccType === 'question_answer_ack'
      && message.payload.request_id === answer.request_id
    ))).toHaveLength(2);
  });

  test('SDK AskUserQuestion waits for App answer and emits answer-dependent text once', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-question-fixture-'));
    const im = createMockIM();
    const toolUseID = 'ask-sdk-fixture';
    let bridge;
    const sdkQuery = jest.fn(({ options }) => (async function* fixtureStream() {
      yield initEvent();
      yield {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: toolUseID,
            name: 'AskUserQuestion',
            input: {
              questions: [{ question: 'Choose?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }],
            },
          }],
        },
      };
      const decisionPromise = options.canUseTool(
        'AskUserQuestion',
        { questions: [{ question: 'Choose?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }] },
        { toolUseID, requestId: 'sdk-control-question' }
      );
      await new Promise(resolve => setImmediate(resolve));
      expect(
        bridge.resolveQuestionAnswer(toolUseID, { 'Choose?': 'Beta' }, 'user1', 'sess-fixture')
      ).toEqual(expect.objectContaining({ ok: true, delivered: true }));
      const decision = await decisionPromise;
      expect(decision).toEqual(expect.objectContaining({
        behavior: 'allow',
        toolUseID,
        updatedInput: expect.objectContaining({ answers: { 'Choose?': 'Beta' } }),
      }));
      yield textEvent(`selected:${decision.updatedInput.answers['Choose?']}`);
      yield resultEvent(`selected:${decision.updatedInput.answers['Choose?']}`);
    })());
    bridge = new ClaudeSdkBridge(im, { sdkQuery });

    await bridge.handleUserText('user1', 'fixture prompt', 'sess-fixture', {
      cwd,
      permissions: null,
      requestId: 'req-sdk-question-fixture',
      traceId: 'trace-sdk-question-fixture',
    });

    expect(im.messages.filter(message => message.ccType === 'user_question')).toHaveLength(1);
    expect(im.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(im.messages.find(message => message.ccType === 'agent_text').payload.content).toBe('selected:Beta');
  });

  test('final text fixture emits stream_start, agent_text, and stream_end final_text', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-final-'));

    const { im } = await runFixture({
      cwd,
      events: [
        initEvent(),
        textEvent('最终总结：OK'),
        resultEvent('最终总结：OK'),
      ],
    });

    expect(im.messages.map(m => m.ccType)).toEqual([
      'stream_start',
      'agent_status',
      'agent_text',
      'stream_end',
    ]);
    expect(im.messages.find(m => m.ccType === 'agent_status').payload).toEqual(expect.objectContaining({
      msg_id: expect.any(String),
      session_id: 'sess-fixture',
      request_id: 'req-fixture',
      status: 'thinking',
      code: 'SDK_QUERY_START',
      message: 'Claude SDK query started',
    }));
    expect(im.messages.find(m => m.ccType === 'agent_text').payload).toEqual(expect.objectContaining({
      content: '最终总结：OK',
      session_id: 'sess-fixture',
      request_id: 'req-fixture',
    }));
    expect(im.messages.find(m => m.ccType === 'stream_end').payload).toEqual(expect.objectContaining({
      exit_code: 0,
      final_text: '最终总结：OK',
      final_state: 'final_text',
    }));
  });

  test('stale resume failure retries once without sending a failed stream_end first', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-resume-retry-'));
    const im = createMockIM();
    const onResumeFailed = jest.fn();
    const onClaudeSessionId = jest.fn();
    let calls = 0;
    const sdkQuery = jest.fn(({ options }) => (async function* fixtureStream() {
      calls += 1;
      if (calls === 1) {
        expect(options.resume).toBe('old-runtime-session');
        yield initEvent('old-runtime-session');
        throw new Error('provider retry exhausted while resuming old session');
      }
      expect(options.resume).toBeUndefined();
      yield initEvent('fresh-runtime-session');
      yield textEvent('恢复失败后已自动重试成功');
      yield resultEvent('恢复失败后已自动重试成功');
    })());
    const bridge = new ClaudeSdkBridge(im, { sdkQuery });

    await bridge.handleUserText('user1', 'fixture prompt', 'sess-resume-retry', {
      cwd,
      claudeSessionId: 'old-runtime-session',
      onResumeFailed,
      onClaudeSessionId,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: 'req-resume-retry',
      traceId: 'trace-resume-retry',
    });

    expect(sdkQuery).toHaveBeenCalledTimes(2);
    expect(onResumeFailed).toHaveBeenCalledTimes(1);
    expect(onClaudeSessionId).toHaveBeenCalledWith('fresh-runtime-session');
    expect(im.messages.filter(m => m.ccType === 'stream_start')).toHaveLength(1);
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'agent_status',
      payload: expect.objectContaining({
        status: 'retrying',
        code: 'RUNTIME_SESSION_RESUME_FAILED_RETRYING',
      }),
    }));
    const endMessages = im.messages.filter(m => m.ccType === 'stream_end');
    expect(endMessages).toHaveLength(1);
    expect(endMessages[0].payload).toEqual(expect.objectContaining({
      exit_code: 0,
      final_text: '恢复失败后已自动重试成功',
    }));
  });

  test('Write fixture correlates relative SDK event with absolute permission path', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-write-fixture-'));
    const absolutePath = path.join(cwd, 'nested', 'result.md');
    const toolUseID = 'tool-write-fixture';

    const { im, sdkQuery } = await runFixture({
      cwd,
      workspaceRestricted: true,
      events: [
        initEvent(),
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{
              type: 'tool_use',
              id: toolUseID,
              name: 'Write',
              input: { file_path: 'nested/result.md', content: 'OK' },
            }],
          },
        },
        async function* approveWrite(options) {
          const decision = await options.canUseTool(
            'Write',
            { file_path: absolutePath, content: 'OK' },
            {
              toolUseID,
              requestId: 'control-write-fixture',
              description: 'nested/result.md',
            }
          );
          expect(decision).toEqual(expect.objectContaining({
            behavior: 'allow',
            toolUseID,
          }));
        },
        {
          type: 'user',
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: toolUseID,
              is_error: false,
              content: 'File created successfully at: nested/result.md',
            }],
          },
        },
        textEvent('nested/result.md'),
        resultEvent('nested/result.md'),
      ],
    });

    expect(sdkQuery).toHaveBeenCalledTimes(1);
    const toolMessages = im.messages.filter(m => m.ccType === 'agent_tool');
    expect(toolMessages).toHaveLength(3);
    expect(toolMessages[0].payload).toEqual(expect.objectContaining({
      tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      tool: 'Write',
      state: 'executing',
      input: expect.objectContaining({ file_path: 'nested/result.md' }),
      resolved_paths: [absolutePath],
    }));
    expect(toolMessages[1].payload).toEqual(expect.objectContaining({
      tool_use_id: toolMessages[0].payload.tool_use_id,
      state: 'pending',
      requires_approval: true,
    }));
    expect(toolMessages[2].payload).toEqual(expect.objectContaining({
      tool_use_id: toolMessages[0].payload.tool_use_id,
      state: 'completed',
      output: 'File created successfully at: nested/result.md',
    }));
    expect(im.messages.find(m => m.ccType === 'stream_end').payload).toEqual(expect.objectContaining({
      exit_code: 0,
      final_text: 'nested/result.md',
    }));
  });

  test('image/server-tool fixture redacts signed URL diagnostics and still emits final text', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-image-fixture-'));
    const imagePath = path.join(cwd, 'probe.png');
    fs.writeFileSync(imagePath, Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x00,
    ]));
    const signedUrl = 'https://provider.example/image.png?token=secret-token-123456&signature=secret-signature-123456';

    const { im, sdkQuery } = await runFixture({
      cwd,
      images: [imagePath],
      events: [
        initEvent(),
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{
              type: 'server_tool_use',
              id: 'server-image-1',
              name: 'analyze_image',
              input: { url: signedUrl },
            }],
          },
        },
        {
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{
              type: 'tool_result',
              tool_use_id: 'server-image-1',
              content: `failed to fetch ${signedUrl}`,
              is_error: true,
            }],
          },
        },
        textEvent('图片处理失败，但本次回复已正常结束。'),
        resultEvent('图片处理失败，但本次回复已正常结束。'),
      ],
    });

    const queryArg = sdkQuery.mock.calls[0][0];
    const firstPrompt = await queryArg.prompt.next();
    const content = firstPrompt.value.message.content;
    expect(content.some(block => block.type === 'image')).toBe(true);
    expect(im.messages.find(m => m.ccType === 'agent_tool')).toBeUndefined();
    expect(im.messages.find(m => m.ccType === 'agent_text').payload.content).toBe('图片处理失败，但本次回复已正常结束。');
    expect(im.messages.find(m => m.ccType === 'stream_end').payload.exit_code).toBe(0);
    expect(im.messages.find(m => m.ccType === 'stream_end').payload.final_text).toBe('图片处理失败，但本次回复已正常结束。');
    const endPayload = im.messages.find(m => m.ccType === 'stream_end').payload;
    expect(JSON.stringify(endPayload)).not.toContain('secret-token');
    expect(JSON.stringify(endPayload)).not.toContain('secret-signature');
  });

  test('cancel fixture emits explicit cancelled stream_end', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-cancel-fixture-'));
    const im = createMockIM();
    let queryStarted = false;
    const sdkQuery = jest.fn(({ options }) => (async function* fixtureStream() {
      queryStarted = true;
      yield initEvent('sdk-session-cancel');
      await new Promise(resolve => {
        options.abortController.signal.addEventListener('abort', resolve, { once: true });
      });
      throw options.abortController.signal.reason || new Error('Claude Code process aborted by user');
    })());
    const bridge = new ClaudeSdkBridge(im, { sdkQuery });

    const run = bridge.handleUserText('user1', 'cancel me', 'sess-cancel', {
      cwd,
      requestId: 'req-cancel',
      traceId: 'trace-cancel',
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
    });

    await waitFor(() => queryStarted && im.messages.some(m => m.ccType === 'stream_start'));
    expect(bridge.cancelGeneration('sess-cancel', 'user1')).toBe(true);
    await run;

    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg.payload).toEqual(expect.objectContaining({
      exit_code: 1,
      code: 'CLAUDE_SDK_CANCELLED',
      final_state: 'cancelled',
    }));
    expect(endMsg.payload.error).toContain('已取消');
  });
});

async function waitFor(predicate, timeoutMs = 1000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for condition');
}
