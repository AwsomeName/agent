const fs = require('fs');
const os = require('os');
const path = require('path');
const { handleUserTextMessage } = require('../src/user-text-route');
const { ClaudeSdkBridge } = require('../src/claude-sdk-bridge');
const { PERMISSION_MODES } = require('../src/constants');
const { CLAUDE_CODE_RUNTIME_ID } = require('../src/runtimes');

function createSessions(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get: jest.fn(id => map.get(id)),
    set: jest.fn((id, value) => map.set(id, value)),
    delete: jest.fn(id => map.delete(id)),
    getAll: jest.fn(() => Object.fromEntries(map.entries())),
  };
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

function initEvent(sessionID) {
  return {
    type: 'system',
    subtype: 'init',
    session_id: sessionID,
    model: 'gpt-5.4-mini',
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

function resultEvent(text) {
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
  };
}

function toolUseEvent({ id = 'tool-1', name = 'Bash', input = { command: 'pwd' } } = {}) {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name, input }],
    },
  };
}

async function promptText(prompt) {
  const first = await prompt.next();
  const blocks = first.value?.message?.content || [];
  return blocks
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join('\n');
}

function createChaosBridge(imClient, sdkQuery) {
  const realBridge = new ClaudeSdkBridge(imClient, { sdkQuery });
  const pending = [];
  return {
    pending,
    handleUserText: jest.fn((from, content, sessionID, options = {}) => {
      const mappedOptions = {
        ...options,
        claudeSessionId: options.claudeSessionId === undefined
          ? options.runtimeSessionId
          : options.claudeSessionId,
        onClaudeSessionId: options.onClaudeSessionId || options.onRuntimeSessionId,
      };
      const run = realBridge.handleUserText(from, content, sessionID, mappedOptions);
      pending.push(run);
      return run;
    }),
    cancelGeneration: (...args) => realBridge.cancelGeneration(...args),
    resolveToolApproval: (...args) => realBridge.resolveToolApproval(...args),
    resolveQuestionAnswer: (...args) => realBridge.resolveQuestionAnswer(...args),
  };
}

function userTextArgs({
  from,
  sessionId,
  requestId,
  content,
  imClient,
  bridge,
  sessions,
  traceId,
}) {
  return {
    from,
    data: {
      cc_type: 'user_text',
      session_id: sessionId,
      request_id: requestId,
      content,
      permissions: { default_mode: PERMISSION_MODES.AUTO_ALL },
    },
    imClient,
    bridge,
    sessions,
    runtime: { id: CLAUDE_CODE_RUNTIME_ID },
    sessionsWithTitles: new Set(),
    tempFiles: new Set(),
    traceID: traceId,
  };
}

describe('Agent runtime chaos harness', () => {
  test('stale resume that already emitted text fails visibly without automatic retry', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-runtime-chaos-text-'));
    const im = createMockIM();
    const sessions = createSessions({
      'sess-text-after-resume': {
        id: 'sess-text-after-resume',
        clientID: 'ipad-client',
        workspacePath,
        workspaceRestricted: false,
        runtime: CLAUDE_CODE_RUNTIME_ID,
        runtimeSessionId: 'old-text-runtime',
        claudeSessionId: 'old-text-runtime',
      },
    });
    const sdkQuery = jest.fn(({ options }) => (async function* chaosStream() {
      expect(options.resume).toBe('old-text-runtime');
      yield initEvent('old-text-runtime');
      yield textEvent('partial text before provider failure');
      throw new Error('provider retry exhausted after text');
    })());
    const bridge = createChaosBridge(im, sdkQuery);

    await handleUserTextMessage(userTextArgs({
      from: 'ipad-client',
      sessionId: 'sess-text-after-resume',
      requestId: 'req-text-after-resume',
      content: 'message after stale text',
      imClient: im,
      bridge,
      sessions,
      traceId: 'trace-text-after-resume',
    }));
    await bridge.pending.at(-1);

    expect(sdkQuery).toHaveBeenCalledTimes(1);
    expect(sessions.get('sess-text-after-resume').runtimeSessionId).toBeNull();
    const messages = im.messages.filter(message => message.to === 'ipad-client');
    expect(messages.filter(message => message.ccType === 'stream_start')).toHaveLength(1);
    expect(messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(messages.some(message => message.payload?.code === 'RUNTIME_SESSION_RESUME_FAILED_RETRYING')).toBe(false);
    expect(messages).toContainEqual(expect.objectContaining({
      ccType: 'agent_text',
      payload: expect.objectContaining({
        request_id: 'req-text-after-resume',
        content: 'partial text before provider failure',
      }),
    }));
    expect(messages.find(message => message.ccType === 'stream_end').payload).toEqual(expect.objectContaining({
      request_id: 'req-text-after-resume',
      exit_code: 1,
      code: 'CLAUDE_SDK_ERROR',
      final_state: 'final_error',
    }));
  });

  test('stale resume that already emitted a tool fails visibly without automatic retry', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-runtime-chaos-tool-'));
    const im = createMockIM();
    const sessions = createSessions({
      'sess-tool-after-resume': {
        id: 'sess-tool-after-resume',
        clientID: 'ipad-client',
        workspacePath,
        workspaceRestricted: false,
        runtime: CLAUDE_CODE_RUNTIME_ID,
        runtimeSessionId: 'old-tool-runtime',
        claudeSessionId: 'old-tool-runtime',
      },
    });
    const sdkQuery = jest.fn(({ options }) => (async function* chaosStream() {
      expect(options.resume).toBe('old-tool-runtime');
      yield initEvent('old-tool-runtime');
      yield toolUseEvent({
        id: 'tool-after-resume',
        name: 'Bash',
        input: { command: 'printf already-started' },
      });
      throw new Error('provider retry exhausted after tool use');
    })());
    const bridge = createChaosBridge(im, sdkQuery);

    await handleUserTextMessage(userTextArgs({
      from: 'ipad-client',
      sessionId: 'sess-tool-after-resume',
      requestId: 'req-tool-after-resume',
      content: 'message after stale tool',
      imClient: im,
      bridge,
      sessions,
      traceId: 'trace-tool-after-resume',
    }));
    await bridge.pending.at(-1);

    expect(sdkQuery).toHaveBeenCalledTimes(1);
    expect(sessions.get('sess-tool-after-resume').runtimeSessionId).toBeNull();
    const messages = im.messages.filter(message => message.to === 'ipad-client');
    expect(messages.filter(message => message.ccType === 'stream_start')).toHaveLength(1);
    expect(messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(messages.some(message => message.payload?.code === 'RUNTIME_SESSION_RESUME_FAILED_RETRYING')).toBe(false);
    const toolMessage = messages.find(message => message.ccType === 'agent_tool');
    expect(toolMessage.payload.tool_use_id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(messages).toContainEqual(expect.objectContaining({
      ccType: 'agent_tool',
      payload: expect.objectContaining({
        request_id: 'req-tool-after-resume',
        tool_use_id: toolMessage.payload.tool_use_id,
        state: 'executing',
      }),
    }));
    expect(messages.find(message => message.ccType === 'stream_end').payload).toEqual(expect.objectContaining({
      request_id: 'req-tool-after-resume',
      exit_code: 1,
      code: 'CLAUDE_SDK_ERROR',
      final_state: 'final_error',
      last_tool_name: 'Bash',
      last_tool_use_id: toolMessage.payload.tool_use_id,
    }));
  });

  test('stale resume authentication failure is not hidden by automatic retry', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-runtime-chaos-auth-'));
    const im = createMockIM();
    const sessions = createSessions({
      'sess-auth-after-resume': {
        id: 'sess-auth-after-resume',
        clientID: 'ipad-client',
        workspacePath,
        workspaceRestricted: false,
        runtime: CLAUDE_CODE_RUNTIME_ID,
        runtimeSessionId: 'old-auth-runtime',
        claudeSessionId: 'old-auth-runtime',
      },
    });
    const sdkQuery = jest.fn(({ options }) => (async function* chaosStream() {
      expect(options.resume).toBe('old-auth-runtime');
      yield initEvent('old-auth-runtime');
      yield {
        type: 'system',
        subtype: 'api_retry',
        error: 'authentication_failed',
      };
      throw new Error('authentication_failed: invalid api key');
    })());
    const bridge = createChaosBridge(im, sdkQuery);

    await handleUserTextMessage(userTextArgs({
      from: 'ipad-client',
      sessionId: 'sess-auth-after-resume',
      requestId: 'req-auth-after-resume',
      content: 'message after stale auth failure',
      imClient: im,
      bridge,
      sessions,
      traceId: 'trace-auth-after-resume',
    }));
    await bridge.pending.at(-1);

    expect(sdkQuery).toHaveBeenCalledTimes(1);
    expect(sessions.get('sess-auth-after-resume').runtimeSessionId).toBeNull();
    const messages = im.messages.filter(message => message.to === 'ipad-client');
    expect(messages.filter(message => message.ccType === 'stream_start')).toHaveLength(1);
    expect(messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(messages.some(message => message.payload?.code === 'RUNTIME_SESSION_RESUME_FAILED_RETRYING')).toBe(false);
    expect(messages.find(message => message.ccType === 'stream_end').payload).toEqual(expect.objectContaining({
      request_id: 'req-auth-after-resume',
      exit_code: 1,
      code: 'CLAUDE_SDK_ERROR',
      final_state: 'final_error',
    }));
    expect(messages.find(message => message.ccType === 'stream_end').payload.error).toContain('authentication_failed');
  });

  test('fresh provider retry exhaustion fails visibly with one terminal stream_end', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-runtime-chaos-provider-retry-'));
    const im = createMockIM();
    const sessions = createSessions({
      'sess-provider-retry': {
        id: 'sess-provider-retry',
        clientID: 'ipad-client',
        workspacePath,
        workspaceRestricted: false,
        runtime: CLAUDE_CODE_RUNTIME_ID,
        runtimeSessionId: null,
        claudeSessionId: null,
      },
    });
    const sdkQuery = jest.fn(({ options }) => (async function* chaosStream() {
      expect(options.resume).toBeUndefined();
      yield initEvent('fresh-provider-runtime');
      yield {
        type: 'system',
        subtype: 'api_retry',
        error: 'overloaded while creating a fresh runtime session',
      };
      throw new Error('provider retry exhausted before final result');
    })());
    const bridge = createChaosBridge(im, sdkQuery);

    await handleUserTextMessage(userTextArgs({
      from: 'ipad-client',
      sessionId: 'sess-provider-retry',
      requestId: 'req-provider-retry',
      content: 'message during provider retry incident',
      imClient: im,
      bridge,
      sessions,
      traceId: 'trace-provider-retry',
    }));
    await bridge.pending.at(-1);

    expect(sdkQuery).toHaveBeenCalledTimes(1);
    expect(sessions.get('sess-provider-retry').runtimeSessionId).toBe('fresh-provider-runtime');
    const messages = im.messages.filter(message => message.to === 'ipad-client');
    expect(messages.filter(message => message.ccType === 'stream_start')).toHaveLength(1);
    expect(messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(messages.some(message => message.ccType === 'agent_text')).toBe(false);
    expect(messages.some(message => message.payload?.code === 'RUNTIME_SESSION_RESUME_FAILED_RETRYING')).toBe(false);
    expect(messages.find(message => message.ccType === 'stream_end').payload).toEqual(expect.objectContaining({
      request_id: 'req-provider-retry',
      exit_code: 1,
      code: 'CLAUDE_SDK_ERROR',
      final_state: 'final_error',
    }));
    expect(messages.find(message => message.ccType === 'stream_end').payload.error)
      .toContain('provider retry exhausted before final result');
  });

  test('same workspace iPad stale resume recovers without contaminating iPhone session', async () => {
    const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-runtime-chaos-'));
    const im = createMockIM();
    const sessions = createSessions({
      'sess-ipad': {
        id: 'sess-ipad',
        clientID: 'ipad-client',
        workspacePath,
        workspaceRestricted: false,
        runtime: CLAUDE_CODE_RUNTIME_ID,
        runtimeSessionId: 'ipad-old-runtime',
        claudeSessionId: 'ipad-old-runtime',
      },
      'sess-iphone': {
        id: 'sess-iphone',
        clientID: 'iphone-client',
        workspacePath,
        workspaceRestricted: false,
        runtime: CLAUDE_CODE_RUNTIME_ID,
        runtimeSessionId: null,
        claudeSessionId: null,
      },
    });

    const sdkQuery = jest.fn(({ prompt, options }) => (async function* chaosStream() {
      const text = await promptText(prompt);
      if (options.resume === 'ipad-old-runtime') {
        yield initEvent('ipad-old-runtime');
        yield {
          type: 'system',
          subtype: 'api_retry',
          error: 'overloaded while resuming stale session',
        };
        throw new Error('provider retry exhausted while resuming stale session');
      }

      if (text.includes('from iPad')) {
        expect(options.resume).toBeUndefined();
        yield initEvent('ipad-fresh-runtime');
        yield textEvent('iPad recovered with fresh runtime');
        yield resultEvent('iPad recovered with fresh runtime');
        return;
      }

      if (text.includes('from iPhone')) {
        expect(options.resume).toBeUndefined();
        yield initEvent('iphone-fresh-runtime');
        yield textEvent('iPhone fresh session ok');
        yield resultEvent('iPhone fresh session ok');
        return;
      }

      throw new Error(`unexpected prompt: ${text}`);
    })());
    const bridge = createChaosBridge(im, sdkQuery);

    await handleUserTextMessage(userTextArgs({
      from: 'ipad-client',
      sessionId: 'sess-ipad',
      requestId: 'req-ipad',
      content: 'message from iPad',
      imClient: im,
      bridge,
      sessions,
      traceId: 'trace-ipad',
    }));
    await bridge.pending.at(-1);

    await handleUserTextMessage(userTextArgs({
      from: 'iphone-client',
      sessionId: 'sess-iphone',
      requestId: 'req-iphone',
      content: 'message from iPhone',
      imClient: im,
      bridge,
      sessions,
      traceId: 'trace-iphone',
    }));
    await bridge.pending.at(-1);

    expect(sdkQuery).toHaveBeenCalledTimes(3);
    expect(sessions.get('sess-ipad').runtimeSessionId).toBe('ipad-fresh-runtime');
    expect(sessions.get('sess-ipad').claudeSessionId).toBe('ipad-fresh-runtime');
    expect(sessions.get('sess-iphone').runtimeSessionId).toBe('iphone-fresh-runtime');
    expect(sessions.get('sess-iphone').claudeSessionId).toBe('iphone-fresh-runtime');

    const ipadMessages = im.messages.filter(message => message.to === 'ipad-client');
    const iphoneMessages = im.messages.filter(message => message.to === 'iphone-client');
    expect(ipadMessages.filter(message => message.ccType === 'stream_start')).toHaveLength(1);
    expect(ipadMessages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(ipadMessages).toContainEqual(expect.objectContaining({
      ccType: 'agent_status',
      payload: expect.objectContaining({
        request_id: 'req-ipad',
        status: 'retrying',
        code: 'RUNTIME_SESSION_RESUME_FAILED_RETRYING',
      }),
    }));
    expect(ipadMessages).toContainEqual(expect.objectContaining({
      ccType: 'agent_text',
      payload: expect.objectContaining({
        request_id: 'req-ipad',
        content: 'iPad recovered with fresh runtime',
      }),
    }));

    expect(iphoneMessages.filter(message => message.ccType === 'stream_start')).toHaveLength(1);
    expect(iphoneMessages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(iphoneMessages).toContainEqual(expect.objectContaining({
      ccType: 'agent_text',
      payload: expect.objectContaining({
        request_id: 'req-iphone',
        content: 'iPhone fresh session ok',
      }),
    }));
    expect(iphoneMessages.some(message => message.payload?.request_id === 'req-ipad')).toBe(false);
    expect(ipadMessages.some(message => message.payload?.request_id === 'req-iphone')).toBe(false);
  });
});
