const {
  CHATCC_EVENT_TYPES,
  CLAUDE_CODE_PROTOCOL_PROFILES,
  adapterProfileForClaudeCodeVersion,
  createReplyState,
  extractRuntimeMetadata,
  normalizeClaudeEvent,
  missingPostToolFinal,
  finalTextForClose,
  MISSING_FINAL_AFTER_TOOL_TEXT,
} = require('../src/claude-adapter');

const base = () => ({
  replyState: createReplyState({
    requestID: 'req-1',
    msgID: 'msg-1',
    sessionID: 'sess-1',
  }),
  msgID: 'msg-1',
  sessionID: 'sess-1',
  requestID: 'req-1',
});

describe('Claude adapter mapping contract', () => {
  test('system event maps to claude_session with runtime metadata', () => {
    const ctx = base();
    const events = normalizeClaudeEvent({
      type: 'system',
      session_id: 'claude-sess',
      claude_code_version: '2.1.190',
      model: 'deepseek-v4-pro',
    }, ctx);
    expect(events).toEqual([
      expect.objectContaining({
        type: CHATCC_EVENT_TYPES.CLAUDE_SESSION,
        claudeSessionID: 'claude-sess',
        runtimeMetadata: expect.objectContaining({
          claude_code_version: '2.1.190',
          adapter_profile: CLAUDE_CODE_PROTOCOL_PROFILES.V2_1,
          model: 'deepseek-v4-pro',
        }),
        msgID: 'msg-1',
        sessionID: 'sess-1',
        requestID: 'req-1',
      }),
    ]);
    expect(ctx.replyState.runtimeMetadata).toMatchObject({
      claude_code_version: '2.1.190',
      adapter_profile: CLAUDE_CODE_PROTOCOL_PROFILES.V2_1,
    });
  });

  test('runtime metadata falls back to unknown profile for unrecognized versions', () => {
    expect(adapterProfileForClaudeCodeVersion('2.1.190')).toBe('claude-code-2.1.x');
    expect(adapterProfileForClaudeCodeVersion('3.0.0')).toBe('claude-code-unknown');
    expect(extractRuntimeMetadata({
      type: 'system',
      version: '3.0.0',
      model: 'future-model',
      session_id: 'future-session',
    })).toEqual({
      claude_code_version: '3.0.0',
      adapter_profile: 'claude-code-unknown',
      model: 'future-model',
      claude_session_id: 'future-session',
    });
  });

  test('assistant text maps to assistant_text and marks text after tool', () => {
    const ctx = base();
    const events = normalizeClaudeEvent({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'hello' }] },
    }, ctx);
    expect(events[0]).toMatchObject({ type: CHATCC_EVENT_TYPES.ASSISTANT_TEXT, text: 'hello' });
    expect(ctx.replyState.sawAssistantText).toBe(true);
    expect(ctx.replyState.textSinceLastTool).toBe(true);
  });

  test('tool_use maps to tool_started and keeps tool metadata in reply state', () => {
    const ctx = base();
    const events = normalizeClaudeEvent({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }] },
    }, ctx);
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.TOOL_STARTED,
      toolUseID: 'tool-1',
      tool: 'Bash',
      input: { command: 'ls' },
    });
    expect(ctx.replyState.sawTool).toBe(true);
    expect(ctx.replyState.textSinceLastTool).toBe(false);
    expect(ctx.replyState.tools.get('tool-1')).toMatchObject({
      toolName: 'Bash',
      input: { command: 'ls' },
    });
  });

  test('AskUserQuestion tool_use maps to user_question', () => {
    const ctx = base();
    const events = normalizeClaudeEvent({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'ask-1',
          name: 'AskUserQuestion',
          input: { questions: [{ question: '继续吗？' }] },
        }],
      },
    }, ctx);
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.USER_QUESTION,
      toolUseID: 'ask-1',
      questions: [{ question: '继续吗？' }],
    });
  });

  test('tool_result maps to completed/failed and preserves array text output', () => {
    const ctx = base();
    let events = normalizeClaudeEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: [{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }] }] },
    }, ctx);
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.TOOL_COMPLETED,
      toolUseID: 'tool-1',
      output: 'line1\nline2',
    });
    expect(ctx.replyState.tools.get('tool-1')).toMatchObject({ state: 'completed' });

    events = normalizeClaudeEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: 'failed', is_error: true }] },
    }, ctx);
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.TOOL_FAILED,
      toolUseID: 'tool-2',
      output: 'failed',
    });
  });

  test('result maps to final_answer or final_error', () => {
    const ctx = base();
    let events = normalizeClaudeEvent({ type: 'result', result: '最终总结' }, ctx);
    expect(events[0]).toMatchObject({ type: CHATCC_EVENT_TYPES.FINAL_ANSWER, text: '最终总结' });
    expect(ctx.replyState.finalResultText).toBe('最终总结');

    events = normalizeClaudeEvent({ type: 'result', result: 'API Error: 402 Insufficient Balance' }, base());
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.FINAL_ERROR,
      error: expect.stringContaining('Claude API 余额不足'),
    });

    events = normalizeClaudeEvent({ type: 'result', result: 'API Error: 403 Insufficient account balance' }, base());
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.FINAL_ERROR,
      error: expect.stringContaining('Claude API 余额不足'),
    });
  });

  test('error maps to final_error', () => {
    const events = normalizeClaudeEvent({ type: 'error', error: 'boom' }, base());
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.FINAL_ERROR,
      error: 'boom',
      rawError: 'boom',
    });
  });

  test('sdk control requests map to permission events', () => {
    let events = normalizeClaudeEvent({
      type: 'sdk_control_request',
      request_id: 'perm-1',
      request: { subtype: 'permission', tool_name: 'Bash', input: { command: 'ls' } },
    }, base());
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.PERMISSION_REQUEST,
      controlRequestID: 'perm-1',
      request: {
        request_id: 'perm-1',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      },
    });

    events = normalizeClaudeEvent({
      type: 'sdk_control_request',
      request_id: 'ask-perm-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'ask-1',
        input: { questions: [{ question: '选一个' }] },
      },
    }, base());
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.QUESTION_PERMISSION_REQUEST,
      controlRequestID: 'ask-perm-1',
      toolUseID: 'ask-1',
    });
  });

  test('control_request can_use_tool for regular tool maps to permission request', () => {
    const events = normalizeClaudeEvent({
      type: 'control_request',
      request_id: 'ctrl-bash-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'cat README.md' },
      },
    }, base());

    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.PERMISSION_REQUEST,
      controlRequestID: 'ctrl-bash-1',
      request: {
        request_id: 'ctrl-bash-1',
        tool_name: 'Bash',
        tool_input: { command: 'cat README.md' },
      },
    });
  });

  test('sdk_control_request can_use_tool for regular tool maps to permission request', () => {
    const events = normalizeClaudeEvent({
      type: 'sdk_control_request',
      request_id: 'sdk-bash-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: { command: 'pwd' },
      },
    }, base());

    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.PERMISSION_REQUEST,
      controlRequestID: 'sdk-bash-1',
      request: {
        request_id: 'sdk-bash-1',
        tool_name: 'Bash',
        tool_input: { command: 'pwd' },
      },
    });
  });

  test('unknown control request maps to safe unsupported control event', () => {
    const events = normalizeClaudeEvent({
      type: 'control_request',
      request_id: 'ctrl-new-1',
      request: { subtype: 'new_control_subtype', tool_name: 'Bash' },
    }, base());

    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.UNSUPPORTED_CONTROL_REQUEST,
      controlRequestID: 'ctrl-new-1',
      controlSubtype: 'new_control_subtype',
    });
  });

  test('unknown text-like event falls back to assistant_text', () => {
    const ctx = base();
    const events = normalizeClaudeEvent({ type: 'new_text_delta', text: '增量文本' }, ctx);
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.ASSISTANT_TEXT,
      text: '增量文本',
      fallback: true,
      originalType: 'new_text_delta',
    });
    expect(ctx.replyState.sawAssistantText).toBe(true);
  });

  test('unknown event maps to unknown without crashing', () => {
    const events = normalizeClaudeEvent({ type: 'new_event_type', foo: 'bar' }, base());
    expect(events[0]).toMatchObject({
      type: CHATCC_EVENT_TYPES.UNKNOWN,
      originalType: 'new_event_type',
    });
  });

  test('missing final after tool is deterministic at close', () => {
    const ctx = base();
    normalizeClaudeEvent({
      type: 'assistant',
      message: { content: [{ type: 'text', text: '先检查' }] },
    }, ctx);
    normalizeClaudeEvent({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'echo ok' } }] },
    }, ctx);
    normalizeClaudeEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: '' }] },
    }, ctx);
    normalizeClaudeEvent({ type: 'result', result: '' }, ctx);

    const activeEntry = { replyState: ctx.replyState, finalResultText: '' };
    expect(missingPostToolFinal(ctx.replyState)).toBe(true);
    expect(finalTextForClose(0, activeEntry)).toBe(MISSING_FINAL_AFTER_TOOL_TEXT);
  });
});
