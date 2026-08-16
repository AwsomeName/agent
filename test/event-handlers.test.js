const { ClaudeBridge, __testing } = require('../src/claude-bridge');
const { StreamBuffer } = require('../src/stream-buffer');
const { PERMISSION_MODES, PERMISSION_ACTIONS } = require('../src/constants');

function createMockIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

function createMockStreamBuffer() {
  const chunks = [];
  let flushed = [];
  return {
    chunks,
    flushed,
    append: jest.fn((text) => { chunks.push(text); }),
    flush: jest.fn(() => { flushed.push(...chunks); chunks.length = 0; }),
    end: jest.fn(async () => {}),
    hasReceivedContent: jest.fn(() => chunks.length > 0 || flushed.length > 0),
  };
}

describe('ClaudeBridge - _handleEvent', () => {
  let im, bridge, streamBuffer, replyTo, msgID, sessionID;

  beforeEach(() => {
    im = createMockIM();
    bridge = new ClaudeBridge(im);
    streamBuffer = createMockStreamBuffer();
    replyTo = 'user1';
    msgID = 'msg-001';
    sessionID = 'sess-1';
  });

  test('system event calls onClaudeSessionId', async () => {
    const onClaudeSessionId = jest.fn();
    await bridge._handleEvent(
      { type: 'system', session_id: 'claude-sess-abc' },
      replyTo, msgID, streamBuffer, sessionID, onClaudeSessionId, null, '/tmp'
    );
    expect(onClaudeSessionId).toHaveBeenCalledWith('claude-sess-abc');
  });

  test('assistant event with text block appends to streamBuffer', async () => {
    await bridge._handleEvent(
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' }] } },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp', false, { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );
    expect(streamBuffer.append).toHaveBeenCalledWith('Hello ', expect.objectContaining({ segment_id: msgID }));
    expect(streamBuffer.append).toHaveBeenCalledWith('world', expect.objectContaining({ segment_id: msgID }));
  });

  test('assistant event with tool_use block sends agent_tool', async () => {
    bridge._activeProcesses.set(msgID, { proc: {}, cwd: '/tmp', usePermissionControl: false });
    const perms = { defaultMode: PERMISSION_MODES.AUTO_ALL, fileRead: PERMISSION_ACTIONS.AUTO_ALLOW, fileEdit: PERMISSION_ACTIONS.AUTO_ALLOW, codeExec: PERMISSION_ACTIONS.AUTO_ALLOW };

    await bridge._handleEvent(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tool-001',
            name: 'Read',
            input: { file_path: '/tmp/test.txt' },
          }],
        },
      },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp', false, perms
    );

    // streamBuffer.flush should be called
    expect(streamBuffer.flush).toHaveBeenCalled();

    // agent_tool message should be sent
    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg.payload.tool).toBe('Read');
    expect(toolMsg.payload.tool_use_id).toBe('tool-001');
    expect(toolMsg.payload.state).toBe('executing');
  });

  test('assistant event with tool_use marks pending for sensitive tool', async () => {
    bridge._activeProcesses.set(msgID, { proc: {}, cwd: '/tmp', usePermissionControl: false });

    await bridge._handleEvent(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tool-002',
            name: 'Bash',
            input: { command: 'rm -rf /' },
          }],
        },
      },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp', false, { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg.payload.state).toBe('pending');
    expect(toolMsg.payload.requires_approval).toBe(true);

    expect(bridge._pendingToolApprovals.has(
      bridge._controlKey(sessionID, 'tool-002')
    )).toBe(true);
  });

  test('assistant event with AskUserQuestion sends user_question', async () => {
    await bridge._handleEvent(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'ask-001',
            name: 'AskUserQuestion',
            input: { questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] },
          }],
        },
      },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    const qMsg = im.messages.find(m => m.ccType === 'user_question');
    expect(qMsg).toBeDefined();
    expect(qMsg.payload.tool_use_id).toBe('ask-001');
    expect(qMsg.payload.questions).toHaveLength(1);
  });

  test('assistant event with null message does not crash', async () => {
    await expect(bridge._handleEvent(
      { type: 'assistant', message: null },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    )).resolves.toBeUndefined();
  });

  test('assistant event with empty content does not crash', async () => {
    await expect(bridge._handleEvent(
      { type: 'assistant', message: { content: [] } },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    )).resolves.toBeUndefined();
  });

  test('user event with tool_result sends agent_tool completed', async () => {
    bridge._activeProcesses.set(msgID, {
      proc: {},
      cwd: '/tmp',
      usePermissionControl: false,
      lastTool: {
        id: 'tool-done-001',
        name: 'Bash',
        state: 'started',
        inputSummary: 'unzip -p file.zip index.js | head -50',
        at: Date.now() - 1000,
      },
    });
    bridge._toolMeta.set('tool-done-001', {
      toolName: 'Bash',
      input: { command: 'unzip -p file.zip index.js | head -50' },
      inputSummary: 'unzip -p file.zip index.js | head -50',
    });

    await bridge._handleEvent(
      {
        type: 'user',
        message: {
          content: [{
            type: 'tool_result',
            tool_use_id: 'tool-done-001',
            content: 'file contents here',
            is_error: false,
          }],
        },
      },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg.payload.tool_use_id).toBe('tool-done-001');
    expect(toolMsg.payload.state).toBe('completed');
    expect(toolMsg.payload.output).toBe('file contents here');
    const active = bridge._activeProcesses.get(msgID);
    expect(active.lastTool).toMatchObject({
      id: 'tool-done-001',
      name: 'Bash',
      state: 'completed',
      inputSummary: 'unzip -p file.zip index.js | head -50',
    });
    expect(active.lastToolResult).toMatchObject({
      id: 'tool-done-001',
      isError: false,
    });
  });

  test('user event with tool_result error sends agent_tool failed', async () => {
    await bridge._handleEvent(
      {
        type: 'user',
        message: {
          content: [{
            type: 'tool_result',
            tool_use_id: 'tool-err-001',
            content: 'command not found',
            is_error: true,
          }],
        },
      },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg.payload.state).toBe('failed');
  });

  test('user event skips AskUserQuestion tool results', async () => {
    // First, register the question ID (scoped to msgID)
    let ids = bridge._askedQuestionIds.get(msgID);
    if (!ids) { ids = new Set(); bridge._askedQuestionIds.set(msgID, ids); }
    ids.add('ask-resp-001');

    await bridge._handleEvent(
      {
        type: 'user',
        message: {
          content: [{
            type: 'tool_result',
            tool_use_id: 'ask-resp-001',
            content: 'answer',
          }],
        },
      },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    // Should NOT send agent_tool for AskUserQuestion results
    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg).toBeUndefined();
    // Should have cleaned up the ID
    const remaining = bridge._askedQuestionIds.get(msgID);
    expect(remaining?.has('ask-resp-001')).toBe(false);
  });

  test('result event flushes and ends streamBuffer', async () => {
    const onSessionTitle = jest.fn();

    await bridge._handleEvent(
      { type: 'result', result: 'First line of result\nSecond line' },
      replyTo, msgID, streamBuffer, sessionID, null, onSessionTitle, '/tmp'
    );

    expect(streamBuffer.flush).toHaveBeenCalled();
    expect(streamBuffer.end).toHaveBeenCalled();
    expect(onSessionTitle).toHaveBeenCalledWith('First line of result');
  });

  test('result event with empty result does not call onSessionTitle', async () => {
    const onSessionTitle = jest.fn();

    await bridge._handleEvent(
      { type: 'result', result: '' },
      replyTo, msgID, streamBuffer, sessionID, null, onSessionTitle, '/tmp'
    );

    expect(onSessionTitle).not.toHaveBeenCalled();
  });

  test('error event sends stream_end with error', async () => {
    await bridge._handleEvent(
      { type: 'error', error: 'API rate limit exceeded', message: 'Too many requests' },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    expect(streamBuffer.flush).toHaveBeenCalled();
    expect(streamBuffer.end).toHaveBeenCalled();

    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg).toBeDefined();
    expect(endMsg.payload.exit_code).toBe(1);
    expect(endMsg.payload.error).toContain('API rate limit exceeded');
  });

  test('402 insufficient balance error is shown as actionable billing hint', async () => {
    bridge._activeProcesses.set(msgID, {
      routeDiagnostics: {
        provider_route: 'custom_anthropic_base_url',
        glm_proxy_enabled: '0',
        anthropic_base_url: 'https://open.bigmodel.cn/api/anthropic',
        setting_sources: 'user,project',
      },
    });

    await bridge._handleEvent(
      { type: 'error', error: 'API Error: 403 Insufficient account balance', message: 'billing failed' },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg).toBeDefined();
    expect(endMsg.payload.exit_code).toBe(1);
    expect(endMsg.payload.error).toContain('Claude API 余额不足');
    expect(endMsg.payload.provider_route).toBe('custom_anthropic_base_url');
    expect(endMsg.payload.anthropic_base_url).toBe('https://open.bigmodel.cn/api/anthropic');
  });

  test('result event falls back to result text when no assistant text was streamed', async () => {
    const onSessionTitle = jest.fn();

    await bridge._handleEvent(
      { type: 'result', result: '最终回复文本' },
      replyTo, msgID, streamBuffer, sessionID, null, onSessionTitle, '/tmp'
    );

    expect(streamBuffer.append).toHaveBeenCalledWith('最终回复文本', expect.objectContaining({ segment_id: msgID }));
    expect(streamBuffer.flush).toHaveBeenCalled();
    expect(streamBuffer.end).toHaveBeenCalled();
    expect(onSessionTitle).toHaveBeenCalledWith('最终回复文本');
  });

  test('result event with API Error sends stream_end instead of assistant text', async () => {
    const onSessionTitle = jest.fn();
    const sendStreamEnd = jest.fn(async (payload) => {
      await im.sendCustomMessage(replyTo, 'stream_end', {
        msg_id: msgID,
        session_id: sessionID,
        request_id: 'req-529',
        ...payload,
      });
    });

    await bridge._handleEvent(
      { type: 'result', result: 'API Error: 529 [1305][该模型当前访问量过大，请您稍后再试]' },
      replyTo, msgID, streamBuffer, sessionID, null, onSessionTitle, '/tmp',
      false, null, sendStreamEnd, 'req-529'
    );

    await new Promise(resolve => setImmediate(resolve));
    expect(streamBuffer.append).not.toHaveBeenCalled();
    expect(sendStreamEnd).toHaveBeenCalledWith(expect.objectContaining({
      exit_code: 1,
      error: expect.stringContaining('Claude API 当前访问量过大'),
    }));
    expect(onSessionTitle).not.toHaveBeenCalled();
    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg.payload.error).toContain('529');
  });

  test('result event does not duplicate text when assistant text already streamed', async () => {
    streamBuffer.append('assistant text');
    streamBuffer.flush();
    streamBuffer.append.mockClear();

    await bridge._handleEvent(
      { type: 'result', result: 'assistant text' },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    expect(streamBuffer.append).not.toHaveBeenCalled();
    const textMsg = im.messages.find(m => m.ccType === 'agent_text');
    expect(textMsg).toBeDefined();
    expect(textMsg.payload).toMatchObject({
      msg_id: msgID,
      session_id: sessionID,
      content: 'assistant text',
      synthetic: true,
      reason: 'final_result_sync',
    });
  });

  test('result event appends final reply when no text arrived after last tool', async () => {
    streamBuffer.append('earlier assistant text before tool');
    streamBuffer.flush();
    streamBuffer.append.mockClear();
    bridge._activeProcesses.set(msgID, {
      proc: {},
      textSinceLastTool: false,
      textSegmentIndex: 2,
      currentTextSegmentID: `${msgID}-seg2`,
    });

    await bridge._handleEvent(
      { type: 'result', result: '最终检查总结' },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    expect(streamBuffer.append).toHaveBeenCalledWith('最终检查总结', expect.objectContaining({ segment_id: `${msgID}-seg2` }));
    expect(bridge._activeProcesses.get(msgID).finalResultText).toBe('最终检查总结');
  });

  test('replay: text before tool + completed tool + empty result is marked missing final', async () => {
    const replyState = __testing.createReplyState({
      requestID: 'req-missing-final',
      msgID,
      sessionID,
    });
    const activeEntry = {
      proc: {},
      replyState,
      finalResultText: '',
      textSinceLastTool: false,
    };
    bridge._activeProcesses.set(msgID, activeEntry);

    await bridge._handleEvent(
      { type: 'assistant', message: { content: [{ type: 'text', text: '我先检查一下。' }] } },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );
    await bridge._handleEvent(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tool-missing-final-1',
            name: 'Bash',
            input: { command: 'echo checking' },
          }],
        },
      },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp',
      false,
      { defaultMode: PERMISSION_MODES.AUTO_ALL, codeExec: PERMISSION_ACTIONS.AUTO_ALLOW }
    );
    await bridge._handleEvent(
      {
        type: 'user',
        message: {
          content: [{
            type: 'tool_result',
            tool_use_id: 'tool-missing-final-1',
            content: '',
            is_error: false,
          }],
        },
      },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );
    await bridge._handleEvent(
      { type: 'result', result: '' },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    expect(__testing.missingPostToolFinal(replyState)).toBe(true);
    expect(__testing.finalTextForClose(0, activeEntry)).toBe(__testing.MISSING_FINAL_AFTER_TOOL_TEXT);
  });

  test('replay: result after last tool becomes final answer and ordinary agent_text fallback', async () => {
    const replyState = __testing.createReplyState({
      requestID: 'req-post-tool-final',
      msgID,
      sessionID,
    });
    bridge._activeProcesses.set(msgID, {
      proc: {},
      replyState,
      finalResultText: '',
      textSinceLastTool: false,
      textSegmentIndex: 1,
      currentTextSegmentID: msgID,
    });

    await bridge._handleEvent(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tool-final-1',
            name: 'Bash',
            input: { command: 'echo ok' },
          }],
        },
      },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp',
      false,
      { defaultMode: PERMISSION_MODES.AUTO_ALL, codeExec: PERMISSION_ACTIONS.AUTO_ALLOW }
    );
    streamBuffer.append.mockClear();
    await bridge._handleEvent(
      { type: 'result', result: '最终总结：检查通过。' },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    const activeEntry = bridge._activeProcesses.get(msgID);
    expect(streamBuffer.append).toHaveBeenCalledWith('最终总结：检查通过。', expect.objectContaining({ segment_id: `${msgID}-seg2` }));
    const textMsg = im.messages.find(m => m.ccType === 'agent_text');
    expect(textMsg).toBeDefined();
    expect(textMsg.payload).toMatchObject({
      msg_id: `${msgID}-seg2`,
      session_id: sessionID,
      request_id: msgID,
      content: '最终总结：检查通过。',
      source_msg_id: msgID,
      synthetic: true,
      reason: 'result_final_answer',
    });
    expect(__testing.missingPostToolFinal(replyState)).toBe(false);
    expect(__testing.finalTextForClose(0, activeEntry)).toBe('最终总结：检查通过。');
  });

  test('result final agent_text fallback is sent before stream ends', async () => {
    const order = [];
    im.sendCustomMessage.mockImplementation(async (to, ccType, payload) => {
      order.push(`send:${ccType}:start`);
      await Promise.resolve();
      im.messages.push({ to, ccType, payload });
      order.push(`send:${ccType}:done`);
    });
    streamBuffer.end.mockImplementation(async () => {
      order.push('stream:end');
    });
    bridge._activeProcesses.set(msgID, {
      proc: {},
      replyState: __testing.createReplyState({ requestID: msgID, msgID, sessionID }),
      finalResultText: '',
      textSinceLastTool: false,
      textSegmentIndex: 2,
      currentTextSegmentID: `${msgID}-seg2`,
    });

    await bridge._handleEvent(
      { type: 'result', result: '最终总结必须可靠落地。' },
      replyTo, msgID, streamBuffer, sessionID, null, null, '/tmp'
    );

    expect(order).toContain('send:agent_text:done');
    expect(order).toContain('stream:end');
    expect(order.indexOf('send:agent_text:done')).toBeLessThan(order.indexOf('stream:end'));
  });

  test('wire replay: post-tool assistant text is emitted on a new segment id', async () => {
    const sentChunks = [];
    const realBuffer = new StreamBuffer(async (delta, meta) => {
      sentChunks.push({ delta, meta });
    }, 0);
    const replyState = __testing.createReplyState({
      requestID: 'req-wire-segment',
      msgID,
      sessionID,
    });
    bridge._activeProcesses.set(msgID, {
      proc: {},
      replyState,
      finalResultText: '',
      textSinceLastTool: false,
      textSegmentIndex: 1,
      currentTextSegmentID: msgID,
      loggedTextSegments: new Set(),
    });

    await bridge._handleEvent(
      { type: 'assistant', message: { content: [{ type: 'text', text: '先检查。' }] } },
      replyTo, msgID, realBuffer, sessionID, null, null, '/tmp'
    );
    await bridge._handleEvent(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tool-wire-1',
            name: 'Bash',
            input: { command: 'echo ok' },
          }],
        },
      },
      replyTo, msgID, realBuffer, sessionID, null, null, '/tmp',
      false,
      { defaultMode: PERMISSION_MODES.AUTO_ALL, codeExec: PERMISSION_ACTIONS.AUTO_ALLOW }
    );
    await bridge._handleEvent(
      { type: 'assistant', message: { content: [{ type: 'text', text: '最终总结。' }] } },
      replyTo, msgID, realBuffer, sessionID, null, null, '/tmp'
    );

    await realBuffer.end();

    expect(sentChunks).toEqual([
      { delta: '先检查。', meta: { segment_id: msgID, phase: 'initial' } },
      { delta: '最终总结。', meta: { segment_id: `${msgID}-seg2`, phase: 'post_tool' } },
    ]);
  });

  test('missing final fallback sends ordinary agent_text with final segment id', async () => {
    const finalText = __testing.MISSING_FINAL_AFTER_TOOL_TEXT;

    await bridge._sendMissingFinalAgentText(
      replyTo,
      msgID,
      sessionID,
      'req-missing-final-wire',
      `${msgID}-seg2`,
      finalText
    );

    const textMsg = im.messages.find(m => m.ccType === 'agent_text');
    expect(textMsg).toBeDefined();
    expect(textMsg.to).toBe(replyTo);
    expect(textMsg.payload).toMatchObject({
      msg_id: `${msgID}-seg2`,
      session_id: sessionID,
      request_id: 'req-missing-final-wire',
      content: finalText,
      source_msg_id: msgID,
      synthetic: true,
      reason: 'missing_final_after_tool',
    });
  });
});

describe('ClaudeBridge - permission control mode', () => {
  let im, bridge, streamBuffer;

  beforeEach(() => {
    im = createMockIM();
    bridge = new ClaudeBridge(im);
    streamBuffer = createMockStreamBuffer();
  });

  test('tool_use in control mode waits for permission request before showing sensitive tools', async () => {
    const proc = { stdin: { writable: true, write: jest.fn() } };
    bridge._activeProcesses.set('msg-ctl', {
      proc,
      cwd: '/tmp',
      usePermissionControl: true,
      requestID: 'req-ctl',
    });

    await bridge._handleAssistantEvent(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tool-ctl-001',
            name: 'Bash',
            input: { command: 'chmod 644 secret.txt' },
          }],
        },
      },
      'user1', 'msg-ctl', streamBuffer, 'sess-1', '/tmp', false, { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    expect(im.messages.find(m => m.ccType === 'agent_tool')).toBeUndefined();

    await bridge._handlePermissionRequest(
      {
        request: {
          request_id: 'perm-001',
          tool_name: 'Bash',
          tool_input: { command: 'chmod 644 secret.txt' },
        },
      },
      'user1',
      'msg-ctl',
      'sess-1',
      '/tmp',
      false,
      { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg.payload.state).toBe('pending');
    expect(toolMsg.payload.requires_approval).toBe(true);
    expect(toolMsg.payload.tool_use_id).toBe('tool-ctl-001');
    expect(proc.stdin.write).not.toHaveBeenCalled();
  });

  test('explicit confirm mode asks App for read-only Bash control requests', async () => {
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-readonly-bash', {
      proc,
      cwd: '/home/lc/ai-human',
      usePermissionControl: true,
      requestID: 'req-readonly-bash',
    });

    await bridge._handleEvent(
      {
        type: 'control_request',
        request_id: 'ctrl-readonly-bash',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: {
            command: "find /home/lc/ai-human/characters/ -type d ! -perm 755 -exec stat -c '%a %n' {} \\;",
          },
        },
      },
      'user1',
      'msg-readonly-bash',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/home/lc/ai-human',
      false,
      { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg.payload).toMatchObject({
      request_id: 'req-readonly-bash',
      tool: 'Bash',
      tool_use_id: 'ctrl-readonly-bash',
      state: 'pending',
      requires_approval: true,
      tool_category: 'file_read',
      risk_level: 'low',
    });
    expect(toolMsg.payload.expires_at).toEqual(expect.any(Number));
    expect(writes).toHaveLength(0);
  });

  test('explicit confirm mode classifies WebSearch control requests as read approvals', async () => {
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-websearch', {
      proc,
      cwd: '/home/lc/ai-human',
      usePermissionControl: true,
      requestID: 'req-websearch',
    });

    await bridge._handleEvent(
      {
        type: 'control_request',
        request_id: 'ctrl-websearch',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'WebSearch',
          input: { query: 'Cao Cao portrait high resolution' },
        },
      },
      'user1',
      'msg-websearch',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/home/lc/ai-human',
      false,
      { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg.payload).toMatchObject({
      request_id: 'req-websearch',
      tool: 'WebSearch',
      tool_use_id: 'ctrl-websearch',
      state: 'pending',
      requires_approval: true,
      tool_category: 'file_read',
      risk_level: 'low',
    });
    expect(toolMsg.payload.expires_at).toEqual(expect.any(Number));
    expect(writes).toHaveLength(0);
  });

  test('internal auto-read permissions allow WebSearch control requests', async () => {
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-websearch-auto', {
      proc,
      cwd: '/home/lc/ai-human',
      usePermissionControl: true,
      requestID: 'req-websearch-auto',
    });

    await bridge._handleEvent(
      {
        type: 'control_request',
        request_id: 'ctrl-websearch-auto',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'WebSearch',
          input: { query: 'Cao Cao portrait high resolution' },
        },
      },
      'user1',
      'msg-websearch-auto',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/home/lc/ai-human',
      false,
      { defaultMode: PERMISSION_MODES.AUTO_READ }
    );

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      type: 'control_response',
      response: {
        request_id: 'ctrl-websearch-auto',
        response: { behavior: 'allow', updatedInput: {} },
      },
    });
    expect(im.messages.find(m => m.ccType === 'agent_tool')).toBeUndefined();
  });

  test('internal auto-read permissions still require approval for unknown control tools', async () => {
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-unknown-auto', {
      proc,
      cwd: '/home/lc/ai-human',
      usePermissionControl: true,
      requestID: 'req-unknown-auto',
    });

    await bridge._handleEvent(
      {
        type: 'control_request',
        request_id: 'ctrl-unknown-auto',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'UnknownTool',
          input: { value: 'opaque' },
        },
      },
      'user1',
      'msg-unknown-auto',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/home/lc/ai-human',
      false,
      { defaultMode: PERMISSION_MODES.AUTO_READ }
    );

    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg.payload).toMatchObject({
      request_id: 'req-unknown-auto',
      tool: 'UnknownTool',
      tool_use_id: 'ctrl-unknown-auto',
      state: 'pending',
      requires_approval: true,
      tool_category: 'code_exec',
      risk_level: 'medium',
    });
    expect(writes).toHaveLength(0);
  });

  test('internal auto-read permissions allow read-only Bash control requests', async () => {
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-readonly-bash-auto', {
      proc,
      cwd: '/home/lc/ai-human',
      usePermissionControl: true,
      requestID: 'req-readonly-bash-auto',
    });

    await bridge._handleEvent(
      {
        type: 'control_request',
        request_id: 'ctrl-readonly-bash-auto',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: {
            command: "find /home/lc/ai-human/characters/ -type d ! -perm 755 -exec stat -c '%a %n' {} \\;",
          },
        },
      },
      'user1',
      'msg-readonly-bash-auto',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/home/lc/ai-human',
      false,
      { defaultMode: PERMISSION_MODES.AUTO_READ }
    );

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      type: 'control_response',
      response: {
        request_id: 'ctrl-readonly-bash-auto',
        response: { behavior: 'allow', updatedInput: {} },
      },
    });
    expect(im.messages.find(m => m.ccType === 'agent_tool')).toBeUndefined();
  });

  test('explicit confirm mode still requires approval for write Bash control requests', async () => {
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-write-bash', {
      proc,
      cwd: '/home/lc/ai-human',
      usePermissionControl: true,
      requestID: 'req-write-bash',
    });

    await bridge._handleEvent(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tool-write-bash',
            name: 'Bash',
            input: { command: 'chmod 664 /home/lc/ai-human/file.md' },
          }],
        },
      },
      'user1',
      'msg-write-bash',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/home/lc/ai-human',
      false,
      { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    await bridge._handleEvent(
      {
        type: 'control_request',
        request_id: 'ctrl-write-bash',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'chmod 664 /home/lc/ai-human/file.md' },
        },
      },
      'user1',
      'msg-write-bash',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/home/lc/ai-human',
      false,
      { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg.payload).toMatchObject({
      request_id: 'req-write-bash',
      tool: 'Bash',
      tool_use_id: 'tool-write-bash',
      state: 'pending',
      requires_approval: true,
      tool_category: 'file_edit',
      risk_level: 'medium',
    });
    expect(toolMsg.payload.expires_at).toEqual(expect.any(Number));
    expect(writes).toHaveLength(0);
  });

  test('missing permissions default to auto_all for write Bash control requests', async () => {
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-ctrl-null-auto', {
      proc,
      cwd: '/home/lc/ai-human',
      usePermissionControl: true,
      requestID: 'req-ctrl-null-auto',
    });

    await bridge._handleEvent(
      {
        type: 'control_request',
        request_id: 'ctrl-null-auto',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'chmod 664 /home/lc/ai-human/file.md' },
        },
      },
      'user1',
      'msg-ctrl-null-auto',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/home/lc/ai-human',
      false,
      null
    );

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      type: 'control_response',
      response: {
        request_id: 'ctrl-null-auto',
        response: { behavior: 'allow', updatedInput: {} },
      },
    });
    expect(im.messages.find(m => m.ccType === 'agent_tool')).toBeUndefined();
  });

  test('control_request can_use_tool auto-all writes allow control_response', async () => {
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-ctrl-auto', {
      proc,
      cwd: '/tmp',
      usePermissionControl: true,
      requestID: 'req-ctrl-auto',
    });

    await bridge._handleEvent(
      {
        type: 'control_request',
        request_id: 'ctrl-bash-auto',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'pwd' },
        },
      },
      'user1',
      'msg-ctrl-auto',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/tmp',
      false,
      { defaultMode: PERMISSION_MODES.AUTO_ALL }
    );

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      type: 'control_response',
      response: {
        request_id: 'ctrl-bash-auto',
        response: { behavior: 'allow', updatedInput: {} },
      },
    });
    expect(im.messages.find(m => m.ccType === 'agent_tool')).toBeUndefined();
  });

  test('control_request can_use_tool pending maps to assistant tool_use id', async () => {
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-ctrl-pending', {
      proc,
      cwd: '/tmp',
      usePermissionControl: true,
      requestID: 'req-ctrl-pending',
    });

    await bridge._handleEvent(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tool-real-001',
            name: 'Bash',
            input: { command: 'cat README.md' },
          }],
        },
      },
      'user1',
      'msg-ctrl-pending',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/tmp',
      false,
      { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    expect(im.messages.find(m => m.ccType === 'agent_tool')).toBeUndefined();

    await bridge._handleEvent(
      {
        type: 'control_request',
        request_id: 'ctrl-bash-pending',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'cat README.md' },
        },
      },
      'user1',
      'msg-ctrl-pending',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/tmp',
      false,
      { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg.payload).toMatchObject({
      request_id: 'req-ctrl-pending',
      tool: 'Bash',
      input: { command: 'cat README.md' },
      tool_use_id: 'tool-real-001',
      state: 'pending',
      requires_approval: true,
      tool_category: 'file_read',
      risk_level: 'low',
    });
    expect(toolMsg.payload.expires_at).toEqual(expect.any(Number));
    expect(writes).toHaveLength(0);
    expect(bridge._pendingPermissionRequests.has(
      bridge._controlKey('sess-1', 'tool-real-001')
    )).toBe(true);
  });

  test('unsupported control_request is safely denied', async () => {
    const writes = [];
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn((line) => writes.push(JSON.parse(line))),
      },
    };
    bridge._activeProcesses.set('msg-ctrl-unknown', {
      proc,
      cwd: '/tmp',
      usePermissionControl: true,
      requestID: 'req-ctrl-unknown',
    });

    await bridge._handleEvent(
      {
        type: 'control_request',
        request_id: 'ctrl-new-subtype',
        request: {
          subtype: 'new_subtype',
          tool_name: 'Bash',
          input: { command: 'pwd' },
        },
      },
      'user1',
      'msg-ctrl-unknown',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/tmp',
      false,
      { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      type: 'control_response',
      response: {
        request_id: 'ctrl-new-subtype',
        response: {
          behavior: 'deny',
          message: expect.stringContaining('Unsupported Claude control request subtype'),
        },
      },
    });
  });

  test('malformed control_request without request_id ends stream immediately', async () => {
    const proc = {
      stdin: {
        writable: true,
        write: jest.fn(),
      },
      kill: jest.fn(),
    };
    bridge._activeProcesses.set('msg-ctrl-missing-id', {
      proc,
      cwd: '/tmp',
      usePermissionControl: true,
      requestID: 'req-ctrl-missing-id',
    });

    await bridge._handleEvent(
      {
        type: 'control_request',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          input: { command: 'pwd' },
        },
      },
      'user1',
      'msg-ctrl-missing-id',
      streamBuffer,
      'sess-1',
      null,
      null,
      '/tmp',
      false,
      { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg).toBeDefined();
    expect(endMsg.payload).toMatchObject({
      msg_id: 'msg-ctrl-missing-id',
      session_id: 'sess-1',
      request_id: 'req-ctrl-missing-id',
      exit_code: 1,
      code: 'CLAUDE_CONTROL_REQUEST_MISSING_ID',
      final_state: 'final_error',
      adapter_profile: 'claude-code-unknown',
    });
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(proc.stdin.write).not.toHaveBeenCalled();
  });

  test('tool_use in bypass mode with sensitive tool sends pending', async () => {
    bridge._activeProcesses.set('msg-bypass', { proc: {}, cwd: '/tmp', usePermissionControl: false });

    await bridge._handleAssistantEvent(
      {
        type: 'assistant',
        message: {
          content: [{
            type: 'tool_use',
            id: 'tool-bypass-001',
            name: 'Bash',
            input: { command: 'rm -rf /' },
          }],
        },
      },
      'user1', 'msg-bypass', streamBuffer, 'sess-1', '/tmp', false, { defaultMode: PERMISSION_MODES.CONFIRM_EVERY }
    );

    const toolMsg = im.messages.find(m => m.ccType === 'agent_tool');
    expect(toolMsg.payload.state).toBe('pending');
    expect(toolMsg.payload.requires_approval).toBe(true);
  });
});
