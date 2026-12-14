const fs = require('fs');
const os = require('os');
const path = require('path');
const { ClaudeSdkBridge, __testing } = require('../src/claude-sdk-bridge');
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

describe('ClaudeSdkBridge', () => {
  const originalBashToolIdleTimeout = process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS;

  afterEach(() => {
    jest.useRealTimers();
    if (originalBashToolIdleTimeout === undefined) {
      delete process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS;
    } else {
      process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS = originalBashToolIdleTimeout;
    }
  });

  test('uses inline ask settings so App policy owns tool approval', () => {
    expect(__testing.sdkPermissionSettings({ defaultMode: PERMISSION_MODES.CONFIRM_EVERY })).toEqual({
      permissions: expect.objectContaining({
        ask: expect.arrayContaining(['Bash(*)', 'Read', 'Write', 'Edit']),
        defaultMode: 'default',
      }),
    });
  });

  test('canUseTool waits for App approval and resolves allow', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const msgID = 'msg-sdk-1';
    bridge._activeProcesses.set(msgID, {
      sessionID: 'sess-1',
      requestID: 'req-1',
      abortController: { abort: jest.fn() },
      lastTool: null,
      lastControlRequest: null,
    });

    const approval = bridge._sdkCanUseTool({
      toolName: 'Bash',
      toolInput: { command: 'touch sdk.txt' },
      permissionOptions: {
        requestId: 'control-1',
        toolUseID: 'tool-1',
        description: 'Create sdk.txt',
      },
      replyTo: 'user1',
      msgID,
      sessionID: 'sess-1',
      cwd: '/tmp',
      workspaceRestricted: false,
      permissions: {
        defaultMode: PERMISSION_MODES.CONFIRM_EVERY,
        fileRead: PERMISSION_ACTIONS.CONFIRM,
        fileEdit: PERMISSION_ACTIONS.CONFIRM,
        codeExec: PERMISSION_ACTIONS.CONFIRM,
      },
      sendStreamEnd: jest.fn(),
      requestId: 'req-1',
    });

    await new Promise(resolve => setImmediate(resolve));
    const card = im.messages.find(message => message.ccType === 'agent_tool');
    expect(card).toEqual(expect.objectContaining({
      ccType: 'agent_tool',
      payload: expect.objectContaining({
        tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
        state: 'pending',
        requires_approval: true,
      }),
    }));

    expect(bridge.resolveToolApproval(card.payload.tool_use_id, true, 'user1')).toEqual(
      expect.objectContaining({ ok: true, delivered: true })
    );
    await expect(approval).resolves.toEqual(expect.objectContaining({
      behavior: 'allow',
      toolUseID: 'tool-1',
      updatedInput: { command: 'touch sdk.txt' },
    }));
  });

  test('canUseTool approval from wrong client does not clear pending request', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const msgID = 'msg-sdk-wrong-client';
    bridge._activeProcesses.set(msgID, {
      sessionID: 'sess-1',
      requestID: 'req-1',
      abortController: { abort: jest.fn() },
      lastTool: null,
      lastControlRequest: null,
    });

    const approval = bridge._sdkCanUseTool({
      toolName: 'Bash',
      toolInput: { command: 'touch sdk.txt' },
      permissionOptions: {
        requestId: 'control-wrong-client',
        toolUseID: 'tool-wrong-client',
        description: 'Create sdk.txt',
      },
      replyTo: 'owner',
      msgID,
      sessionID: 'sess-1',
      cwd: '/tmp',
      workspaceRestricted: false,
      permissions: {
        defaultMode: PERMISSION_MODES.CONFIRM_EVERY,
        fileRead: PERMISSION_ACTIONS.CONFIRM,
        fileEdit: PERMISSION_ACTIONS.CONFIRM,
        codeExec: PERMISSION_ACTIONS.CONFIRM,
      },
      sendStreamEnd: jest.fn(),
      requestId: 'req-1',
    });

    await new Promise(resolve => setImmediate(resolve));
    const appToolUseID = im.messages.find(message => message.ccType === 'agent_tool').payload.tool_use_id;
    const pendingKey = bridge._controlKey('sess-1', appToolUseID);
    expect(bridge.resolveToolApproval(appToolUseID, true)).toEqual(
      expect.objectContaining({ ok: false })
    );
    expect(bridge._pendingPermissionRequests.has(pendingKey)).toBe(true);

    expect(bridge.resolveToolApproval(appToolUseID, true, 'intruder')).toEqual(
      expect.objectContaining({ ok: false })
    );
    expect(bridge._pendingPermissionRequests.has(pendingKey)).toBe(true);

    expect(bridge.resolveToolApproval(appToolUseID, true, 'owner')).toEqual(
      expect.objectContaining({ ok: true, delivered: true })
    );
    await expect(approval).resolves.toEqual(expect.objectContaining({
      behavior: 'allow',
      toolUseID: 'tool-wrong-client',
    }));
  });

  test('auto_all is configured on the Runtime instead of decided in canUseTool', () => {
    expect(__testing.sdkPermissionSettings({ defaultMode: PERMISSION_MODES.AUTO_ALL })).toEqual({
      permissions: { defaultMode: 'bypassPermissions' },
    });
  });

  test('missing permissions do not override Runtime settings', () => {
    expect(__testing.sdkPermissionSettings()).toBeUndefined();
  });

  test('AskUserQuestion waits for the matching App answer even in auto_all mode', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const msgID = 'msg-sdk-question-auto-all';
    bridge._activeProcesses.set(msgID, {
      sessionID: 'sess-question',
      requestID: 'req-question',
      replyTo: 'owner-client',
      abortController: { abort: jest.fn() },
      lastTool: null,
      lastControlRequest: null,
    });

    let settled = false;
    const decisionPromise = bridge._sdkCanUseTool({
      toolName: 'AskUserQuestion',
      toolInput: {
        questions: [{ question: '请选择 A 还是 B？', options: [{ label: 'A' }, { label: 'B' }] }],
      },
      permissionOptions: {
        requestId: 'control-question-1',
        toolUseID: 'call-question-1',
      },
      replyTo: 'owner-client',
      msgID,
      sessionID: 'sess-question',
      cwd: '/tmp',
      workspaceRestricted: false,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: 'req-question',
      sendStreamEnd: jest.fn(async () => {}),
    }).then((decision) => {
      settled = true;
      return decision;
    });

    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(im.messages.filter(message => message.ccType === 'user_question')).toHaveLength(1);
    expect(bridge.resolveQuestionAnswer(
      'call-question-1',
      { '请选择 A 还是 B？': 'A' },
      'owner-client',
      'sess-question'
    )).toEqual(expect.objectContaining({ ok: true, delivered: true }));
    await expect(decisionPromise).resolves.toEqual(expect.objectContaining({
      behavior: 'allow',
      toolUseID: 'call-question-1',
      updatedInput: expect.objectContaining({
        answers: { '请选择 A 还是 B？': 'A' },
      }),
    }));
  });

  test('SDK pending question exists before the question card send resolves', async () => {
    let bridge;
    let acceptedDuringSend = false;
    const im = {
      sendCustomMessage: jest.fn(async (to, ccType) => {
        if (ccType === 'user_question') {
          acceptedDuringSend = bridge.resolveQuestionAnswer(
            'call-immediate-answer',
            { Continue: 'Yes' },
            'owner-client',
            'sess-immediate-answer'
          ).ok;
        }
      }),
    };
    bridge = new ClaudeSdkBridge(im);
    bridge._activeProcesses.set('msg-immediate-answer', {
      sessionID: 'sess-immediate-answer',
      requestID: 'req-immediate-answer',
      abortController: { abort: jest.fn() },
      lastTool: null,
      lastControlRequest: null,
    });

    const decision = await bridge._sdkCanUseTool({
      toolName: 'AskUserQuestion',
      toolInput: { questions: [{ question: 'Continue?' }] },
      permissionOptions: { requestId: 'control-immediate-answer', toolUseID: 'call-immediate-answer' },
      replyTo: 'owner-client',
      msgID: 'msg-immediate-answer',
      sessionID: 'sess-immediate-answer',
      cwd: '/tmp',
      workspaceRestricted: false,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      sendStreamEnd: jest.fn(),
      requestId: 'req-immediate-answer',
    });

    expect(acceptedDuringSend).toBe(true);
    expect(decision).toEqual(expect.objectContaining({
      behavior: 'allow',
      updatedInput: expect.objectContaining({ answers: { Continue: 'Yes' } }),
    }));
  });

  test('SDK question answer from the wrong Session is rejected without resolving the Promise', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const msgID = 'msg-sdk-question-session';
    bridge._activeProcesses.set(msgID, {
      sessionID: 'sess-owner',
      requestID: 'req-owner',
      replyTo: 'owner-client',
      abortController: { abort: jest.fn() },
      lastTool: null,
      lastControlRequest: null,
    });
    const decisionPromise = bridge._sdkCanUseTool({
      toolName: 'AskUserQuestion',
      toolInput: { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] },
      permissionOptions: { requestId: 'control-session', toolUseID: 'call-session' },
      replyTo: 'owner-client',
      msgID,
      sessionID: 'sess-owner',
      cwd: '/tmp',
      workspaceRestricted: false,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      requestId: 'req-owner',
      sendStreamEnd: jest.fn(async () => {}),
    });

    await new Promise(resolve => setImmediate(resolve));
    expect(
      bridge.resolveQuestionAnswer('call-session', { Continue: 'Yes' }, 'owner-client', 'sess-other')
    ).toEqual(expect.objectContaining({ ok: false }));
    expect(
      bridge.resolveQuestionAnswer('call-session', { Continue: 'Yes' }, 'owner-client', 'sess-owner')
    ).toEqual(expect.objectContaining({ ok: true, delivered: true }));
    await expect(decisionPromise).resolves.toEqual(expect.objectContaining({ behavior: 'allow' }));
  });

  test('SDK question rejects wrong client and duplicate answer without changing the first decision', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const msgID = 'msg-sdk-question-owner';
    bridge._activeProcesses.set(msgID, {
      sessionID: 'sess-owner',
      requestID: 'req-owner',
      abortController: { abort: jest.fn() },
      lastTool: null,
      lastControlRequest: null,
    });
    const decisionPromise = bridge._sdkCanUseTool({
      toolName: 'AskUserQuestion',
      toolInput: { questions: [{ question: 'Continue?' }] },
      permissionOptions: { requestId: 'control-owner', toolUseID: 'call-owner' },
      replyTo: 'owner-client',
      msgID,
      sessionID: 'sess-owner',
      cwd: '/tmp',
      workspaceRestricted: false,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      sendStreamEnd: jest.fn(),
      requestId: 'req-owner',
    });

    await new Promise(resolve => setImmediate(resolve));
    expect(
      bridge.resolveQuestionAnswer('call-owner', { 'Continue?': 'No' }, 'intruder', 'sess-owner')
    ).toEqual(expect.objectContaining({ ok: false }));
    expect(
      bridge.resolveQuestionAnswer('call-owner', { 'Continue?': 'Yes' }, 'owner-client', 'sess-owner')
    ).toEqual(expect.objectContaining({ ok: true, delivered: true }));
    expect(
      bridge.resolveQuestionAnswer('call-owner', { 'Continue?': 'No' }, 'owner-client', 'sess-owner')
    ).toEqual(expect.objectContaining({ ok: false }));
    await expect(decisionPromise).resolves.toEqual(expect.objectContaining({
      updatedInput: expect.objectContaining({ answers: { 'Continue?': 'Yes' } }),
    }));
  });

  test('cancelling an SDK question settles its canUseTool Promise exactly once', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const msgID = 'msg-sdk-question-cancel';
    const abort = jest.fn();
    bridge._activeProcesses.set(msgID, {
      replyTo: 'owner-client',
      sessionID: 'sess-cancel-question',
      requestID: 'req-cancel-question',
      proc: { pid: null, stdin: { writable: false }, kill: () => { abort(); return true; } },
      abortController: { abort },
      lastTool: null,
      lastControlRequest: null,
    });
    const decisionPromise = bridge._sdkCanUseTool({
      toolName: 'AskUserQuestion',
      toolInput: { questions: [{ question: 'Continue?' }] },
      permissionOptions: { requestId: 'control-cancel-question', toolUseID: 'call-cancel-question' },
      replyTo: 'owner-client',
      msgID,
      sessionID: 'sess-cancel-question',
      cwd: '/tmp',
      workspaceRestricted: false,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      sendStreamEnd: jest.fn(),
      requestId: 'req-cancel-question',
    });

    await new Promise(resolve => setImmediate(resolve));
    expect(bridge.cancelGeneration('sess-cancel-question', 'owner-client')).toBe(true);
    await expect(decisionPromise).resolves.toEqual(expect.objectContaining({
      behavior: 'deny',
      message: 'Question cancelled by user',
    }));
    expect(bridge._pendingSdkQuestionRequests.size).toBe(0);
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'question_status',
      payload: expect.objectContaining({
        session_id: 'sess-cancel-question',
        tool_use_id: 'call-cancel-question',
        status: 'cancelled',
        reason_code: 'QUESTION_CANCELLED',
      }),
    }));
    expect(bridge.resolveQuestionAnswer(
      'call-cancel-question',
      { 'Continue?': 'Yes' },
      'owner-client',
      'sess-cancel-question'
    )).toEqual(expect.objectContaining({ ok: false, code: 'QUESTION_CANCELLED' }));
  });

  test('targeted SDK cancellation does not terminate a newer active request', () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const kill = jest.fn(() => true);
    bridge._activeProcesses.set('msg-new-sdk', {
      replyTo: 'owner-client',
      sessionID: 'sess-targeted-sdk',
      requestID: 'request-new-sdk',
      proc: { pid: null, stdin: { writable: false }, kill },
    });
    bridge._queue.cancelRequest = jest.fn(() => 0);
    bridge._queue.cancelSession = jest.fn(() => 0);

    expect(bridge.cancelGeneration('sess-targeted-sdk', 'owner-client', {
      targetRequestID: 'request-old-sdk',
    })).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    expect(bridge._queue.cancelRequest).toHaveBeenCalledWith(
      'sess-targeted-sdk',
      'request-old-sdk',
      'Cancelled by user'
    );
    expect(bridge._queue.cancelSession).not.toHaveBeenCalled();
  });

  test('canUseTool forwards an inside-workspace Write without deciding it', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-write-inside-'));
    const filePath = path.join(cwd, 'nested', 'result.md');
    const msgID = 'msg-sdk-write-inside';
    bridge._activeProcesses.set(msgID, {});

    const decision = bridge._sdkCanUseTool({
      toolName: 'Write',
      toolInput: { file_path: filePath, content: 'OK' },
      permissionOptions: { requestId: 'control-write-inside', toolUseID: 'tool-write-inside' },
      replyTo: 'user1',
      msgID,
      sessionID: 'sess-write',
      cwd,
      workspaceRestricted: true,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      sendStreamEnd: jest.fn(),
      requestId: 'req-write-inside',
    });

    await new Promise(resolve => setImmediate(resolve));
    const card = im.messages.find(message => message.ccType === 'agent_tool');
    expect(card.payload).toEqual(expect.objectContaining({
      tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      state: 'pending',
      resolved_paths: [filePath],
    }));
    expect(bridge.resolveToolApproval(card.payload.tool_use_id, true, 'user1', 'sess-write'))
      .toEqual(expect.objectContaining({ ok: true }));
    await expect(decision).resolves.toEqual(expect.objectContaining({
      behavior: 'allow', toolUseID: 'tool-write-inside',
    }));
    expect(bridge._activeProcesses.get(msgID).lastTool).toEqual(expect.objectContaining({
      id: card.payload.tool_use_id,
      name: 'Write',
      resolvedPaths: [filePath],
    }));
  });

  test('canUseTool forwards an outside-workspace Write without Agent denial', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-write-cwd-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-write-outside-'));
    const outsidePath = path.join(outside, 'escape.md');

    bridge._activeProcesses.set('msg-sdk-write-outside', { abortController: { abort: jest.fn() } });
    const decision = bridge._sdkCanUseTool({
      toolName: 'Write',
      toolInput: { file_path: outsidePath, content: 'NO' },
      permissionOptions: { requestId: 'control-write-outside', toolUseID: 'tool-write-outside' },
      replyTo: 'user1',
      msgID: 'msg-sdk-write-outside',
      sessionID: 'sess-write',
      cwd,
      workspaceRestricted: true,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      sendStreamEnd: jest.fn(),
      requestId: 'req-write-outside',
    });

    await new Promise(resolve => setImmediate(resolve));
    const card = im.messages.find(message => message.ccType === 'agent_tool');
    expect(card.payload).toEqual(expect.objectContaining({
      tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      state: 'pending',
      resolved_paths: [outsidePath],
    }));
    expect(card.payload).not.toHaveProperty('workspace_violation');
    bridge.resolveToolApproval(card.payload.tool_use_id, false, 'user1', 'sess-write');
    await expect(decision).resolves.toEqual(expect.objectContaining({
      behavior: 'deny', toolUseID: 'tool-write-outside',
    }));
  });

  test('pre-aborted SDK permission signal does not send a stale pending card', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const runtimeAbort = new AbortController();
    runtimeAbort.abort();
    bridge._activeProcesses.set('msg-sdk-pre-abort', {});

    await expect(bridge._sdkCanUseTool({
      toolName: 'Bash',
      toolInput: { command: 'pwd' },
      permissionOptions: {
        requestId: 'control-sdk-pre-abort',
        toolUseID: 'tool-sdk-pre-abort',
        signal: runtimeAbort.signal,
      },
      replyTo: 'user1',
      msgID: 'msg-sdk-pre-abort',
      sessionID: 'sess-sdk-pre-abort',
      cwd: '/tmp',
      requestId: 'req-sdk-pre-abort',
    })).resolves.toMatchObject({ behavior: 'deny', toolUseID: 'tool-sdk-pre-abort' });

    expect(im.messages.filter(message => message.ccType === 'agent_tool')).toHaveLength(0);
    expect(bridge._pendingPermissionRequests.size).toBe(0);
  });

  test('SDK abort during permission-card send closes the visible card with the same App ID', async () => {
    const messages = [];
    let releasePendingSend;
    const pendingSend = new Promise(resolve => { releasePendingSend = resolve; });
    const im = {
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        messages.push({ to, ccType, payload });
        if (ccType === 'agent_tool' && payload.state === 'pending') await pendingSend;
      }),
    };
    const bridge = new ClaudeSdkBridge(im);
    const runtimeAbort = new AbortController();
    bridge._activeProcesses.set('msg-sdk-racing-abort', {});

    const decision = bridge._sdkCanUseTool({
      toolName: 'Bash',
      toolInput: { command: 'pwd' },
      permissionOptions: {
        requestId: 'control-sdk-racing-abort',
        toolUseID: 'tool-sdk-racing-abort',
        signal: runtimeAbort.signal,
      },
      replyTo: 'user1',
      msgID: 'msg-sdk-racing-abort',
      sessionID: 'sess-sdk-racing-abort',
      cwd: '/tmp',
      requestId: 'req-sdk-racing-abort',
    });

    await new Promise(resolve => setImmediate(resolve));
    runtimeAbort.abort();
    releasePendingSend();
    await expect(decision).resolves.toMatchObject({
      behavior: 'deny', toolUseID: 'tool-sdk-racing-abort',
    });

    const cards = messages.filter(message => message.ccType === 'agent_tool');
    expect(cards.map(message => message.payload.state)).toEqual(['pending', 'failed']);
    expect(cards[1].payload.tool_use_id).toBe(cards[0].payload.tool_use_id);
    expect(cards[1].payload.requires_approval).toBe(false);
    expect(bridge._pendingPermissionRequests.size).toBe(0);
  });

  test('user Stop during permission-card send closes the later visible pending card', async () => {
    const messages = [];
    let releasePendingSend;
    const pendingSend = new Promise(resolve => { releasePendingSend = resolve; });
    const im = {
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        messages.push({ to, ccType, payload });
        if (ccType === 'agent_tool' && payload.state === 'pending') await pendingSend;
      }),
    };
    const bridge = new ClaudeSdkBridge(im);
    bridge._activeProcesses.set('msg-sdk-stop-during-send', {
      sessionID: 'sess-sdk-stop-during-send',
      requestID: 'req-sdk-stop-during-send',
      replyTo: 'user1',
    });

    const decision = bridge._sdkCanUseTool({
      toolName: 'Bash',
      toolInput: { command: 'pwd' },
      permissionOptions: {
        requestId: 'control-sdk-stop-during-send',
        toolUseID: 'tool-sdk-stop-during-send',
      },
      replyTo: 'user1',
      msgID: 'msg-sdk-stop-during-send',
      sessionID: 'sess-sdk-stop-during-send',
      cwd: '/tmp',
      requestId: 'req-sdk-stop-during-send',
    });

    await new Promise(resolve => setImmediate(resolve));
    expect(bridge.cancelGeneration('sess-sdk-stop-during-send', 'user1')).toBe(true);
    releasePendingSend();
    await expect(decision).resolves.toMatchObject({
      behavior: 'deny', toolUseID: 'tool-sdk-stop-during-send',
    });
    await new Promise(resolve => setImmediate(resolve));

    const cards = messages.filter(message => message.ccType === 'agent_tool');
    expect(cards.map(message => message.payload.state)).toEqual(['pending', 'failed']);
    expect(cards[1].payload.tool_use_id).toBe(cards[0].payload.tool_use_id);
    expect(bridge._pendingPermissionRequests.size).toBe(0);
  });

  test('App auto-approval during permission-card send does not emit a false failed card', async () => {
    const messages = [];
    let bridge;
    const im = {
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        messages.push({ to, ccType, payload });
        if (ccType === 'agent_tool' && payload.state === 'pending') {
          expect(bridge.resolveToolApproval(
            payload.tool_use_id, true, 'user1', 'sess-sdk-immediate-auto-allow'
          )).toMatchObject({ ok: true });
        }
      }),
    };
    bridge = new ClaudeSdkBridge(im);
    bridge._activeProcesses.set('msg-sdk-immediate-auto-allow', {});

    await expect(bridge._sdkCanUseTool({
      toolName: 'Bash',
      toolInput: { command: 'pwd' },
      permissionOptions: {
        requestId: 'control-sdk-immediate-auto-allow',
        toolUseID: 'tool-sdk-immediate-auto-allow',
      },
      replyTo: 'user1',
      msgID: 'msg-sdk-immediate-auto-allow',
      sessionID: 'sess-sdk-immediate-auto-allow',
      cwd: '/tmp',
      requestId: 'req-sdk-immediate-auto-allow',
    })).resolves.toMatchObject({ behavior: 'allow', toolUseID: 'tool-sdk-immediate-auto-allow' });

    expect(messages.filter(message => message.ccType === 'agent_tool').map(message => (
      message.payload.state
    ))).toEqual(['pending']);
  });

  test('permission card delivered before send error is closed with the same App ID', async () => {
    const messages = [];
    const abort = jest.fn();
    let firstPending = true;
    const im = {
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        messages.push({ to, ccType, payload });
        if (ccType === 'agent_tool' && payload.state === 'pending' && firstPending) {
          firstPending = false;
          throw new Error('transport reported failure after delivery');
        }
      }),
    };
    const bridge = new ClaudeSdkBridge(im);
    bridge._activeProcesses.set('msg-sdk-delivered-send-error', { abortController: { abort } });

    await expect(bridge._sdkCanUseTool({
      toolName: 'Bash',
      toolInput: { command: 'pwd' },
      permissionOptions: {
        requestId: 'control-sdk-delivered-send-error',
        toolUseID: 'tool-sdk-delivered-send-error',
      },
      replyTo: 'user1',
      msgID: 'msg-sdk-delivered-send-error',
      sessionID: 'sess-sdk-delivered-send-error',
      cwd: '/tmp',
      requestId: 'req-sdk-delivered-send-error',
    })).resolves.toMatchObject({ behavior: 'deny', toolUseID: 'tool-sdk-delivered-send-error' });
    await new Promise(resolve => setImmediate(resolve));

    const cards = messages.filter(message => message.ccType === 'agent_tool');
    expect(cards.map(message => message.payload.state)).toEqual(['pending', 'failed']);
    expect(cards[1].payload.tool_use_id).toBe(cards[0].payload.tool_use_id);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(bridge._pendingPermissionRequests.size).toBe(0);
  });

  test.each([
    ['pwd', []],
    ['hostname', []],
    ['ls', []],
    ['ls .', ['.']],
    ['cat README.md', ['README.md']],
    ['stat ./src', ['./src']],
  ])('SDK canUseTool forwards Runtime Bash request %s', async (command) => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-bash-'));
    fs.writeFileSync(path.join(cwd, 'README.md'), 'ok');
    fs.mkdirSync(path.join(cwd, 'src'));

    const msgID = `msg-${command}`;
    bridge._activeProcesses.set(msgID, { abortController: { abort: jest.fn() } });
    const decision = bridge._sdkCanUseTool({
      toolName: 'Bash',
      toolInput: { command },
      permissionOptions: {
        requestId: `control-${command}`,
        toolUseID: `tool-${command}`,
      },
      replyTo: 'studio-owner',
      msgID,
      sessionID: 'sess-sdk-bash',
      cwd,
      workspaceRestricted: true,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      sendStreamEnd: jest.fn(),
      requestId: 'req-sdk-bash',
    });

    await new Promise(resolve => setImmediate(resolve));
    const card = im.messages.find(message => message.ccType === 'agent_tool');
    expect(card.payload.tool_use_id).toMatch(/^[0-9a-f-]{36}$/i);
    bridge.resolveToolApproval(card.payload.tool_use_id, true, 'studio-owner', 'sess-sdk-bash');
    await expect(decision).resolves.toEqual(expect.objectContaining({
      behavior: 'allow',
      toolUseID: `tool-${command}`,
      updatedInput: { command },
    }));
  });

  test('SDK canUseTool leaves symlink policy to Runtime', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-bash-cwd-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-bash-outside-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(outside, path.join(cwd, 'escape'));
    bridge._activeProcesses.set('msg-sdk-escape', {
      requestID: 'req-sdk-escape',
      sessionID: 'sess-sdk-escape',
      traceID: 'trace-sdk-escape',
    });

    const decision = bridge._sdkCanUseTool({
      toolName: 'Bash',
      toolInput: { command: 'cat escape/secret.txt' },
      permissionOptions: {
        requestId: 'control-sdk-escape',
        toolUseID: 'tool-sdk-escape',
      },
      replyTo: 'studio-owner',
      msgID: 'msg-sdk-escape',
      sessionID: 'sess-sdk-escape',
      cwd,
      workspaceRestricted: true,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      sendStreamEnd: jest.fn(),
      requestId: 'req-sdk-escape',
    });

    await new Promise(resolve => setImmediate(resolve));
    const card = im.messages.find(message => message.ccType === 'agent_tool');
    expect(card.payload).toEqual(expect.objectContaining({
      request_id: 'req-sdk-escape',
      session_id: 'sess-sdk-escape',
      tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      state: 'pending',
    }));
    expect(card.payload).not.toHaveProperty('workspace_error_code');
    bridge.resolveToolApproval(card.payload.tool_use_id, false, 'studio-owner', 'sess-sdk-escape');
    await expect(decision).resolves.toEqual(expect.objectContaining({
      behavior: 'deny', toolUseID: 'tool-sdk-escape',
    }));
  });

  test('assistant Write event exposes resolved path even when SDK event uses relative path', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sdk-write-event-'));
    const msgID = 'msg-sdk-write-event';
    bridge._activeProcesses.set(msgID, {
      sessionID: 'sess-write-event',
      requestID: 'req-write-event',
      textSegmentIndex: 1,
      currentTextSegmentID: msgID,
      replyState: {
        sawAssistantText: false,
        textSinceLastTool: false,
        tools: new Map(),
      },
    });

    await bridge._handleSdkAssistantMessage({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'tool-write-event',
          name: 'Write',
          input: { file_path: 'nested/result.md', content: 'OK' },
        }],
      },
    }, {
      replyTo: 'user1',
      msgID,
      streamBuffer: { flush: jest.fn(async () => {}), append: jest.fn() },
      sessionID: 'sess-write-event',
      cwd,
      workspaceRestricted: true,
      permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
      sendStreamEnd: jest.fn(),
      requestId: 'req-write-event',
    });

    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'agent_tool',
      payload: expect.objectContaining({
        tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
        state: 'executing',
        input: expect.objectContaining({ file_path: 'nested/result.md' }),
        resolved_paths: [path.join(cwd, 'nested', 'result.md')],
      }),
    }));
  });

  test('summarizes SDK api_retry diagnostics', () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    expect(bridge._summarizeSdkMessage({
      type: 'system',
      subtype: 'api_retry',
      attempt: 2,
      max_retries: 5,
      error_status: 529,
      error: 'rate_limit api_key=secret-value',
    })).toEqual(expect.objectContaining({
      type: 'system',
      subtype: 'api_retry',
      api_retry_attempt: '2',
      api_retry_max_retries: '5',
      api_retry_error_status: '529',
      api_retry_error: expect.stringContaining('api_key=***'),
    }));
  });

  test('api_retry after tool approval is provider timeout, not tool idle timeout', () => {
    process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS = '60000';
    const now = 10_000;
    const decision = __testing.sdkTimeoutDecision({
      entry: {
        lastEventAt: now - 61_000,
        lastClaudeEvent: {
          type: 'system',
          subtype: 'api_retry',
          api_retry_error_status: '529',
          api_retry_error: 'overloaded',
        },
        lastTool: {
          name: 'Bash',
          state: 'approved_by_user',
          inputSummary: 'find . -type f',
          id: 'tool-1',
        },
      },
      spawnStartedAt: now - 70_000,
      now,
      firstOutputTimeoutMs: 45_000,
      idleTimeoutMs: 75_000,
      toolIdleTimeoutMs: 60_000,
      totalTimeoutMs: 12 * 60_000,
    });

    expect(decision).toEqual(expect.objectContaining({
      code: 'CLAUDE_PROVIDER_RETRY_TIMEOUT',
      action: 'abort',
      timeoutMs: 60_000,
    }));
    expect(decision.error).toContain('模型服务重试超过 60 秒');
    expect(decision.error).toContain('api_retry_status=529');
    expect(decision.error).toContain('last_tool=Bash');
  });

  test('keepalive after api_retry preserves provider retry timeout diagnostics', () => {
    process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS = '60000';
    const now = 120_000;
    const decision = __testing.sdkTimeoutDecision({
      entry: {
        lastEventAt: now - 1_000,
        lastProgressAt: now - 70_000,
        lastClaudeEvent: { type: 'keep_alive' },
        lastApiRetryStartedAt: now - 61_000,
        lastApiRetryAt: now - 1_000,
        lastApiRetrySummary: {
          type: 'system',
          subtype: 'api_retry',
          api_retry_error_status: '529',
          api_retry_error: 'overloaded',
        },
        lastTool: {
          name: 'Bash',
          state: 'approved_by_user',
          inputSummary: 'npm test',
          id: 'tool-retry',
          at: now - 70_000,
        },
      },
      spawnStartedAt: 0,
      now,
      firstOutputTimeoutMs: 45_000,
      idleTimeoutMs: 75_000,
      toolIdleTimeoutMs: 60_000,
      totalTimeoutMs: 0,
    });

    expect(decision).toEqual(expect.objectContaining({
      code: 'CLAUDE_PROVIDER_RETRY_TIMEOUT',
      action: 'abort',
      timeoutMs: 60_000,
    }));
    expect(decision.error).toContain('api_retry_status=529');
    expect(decision.error).toContain('api_retry_error=overloaded');
  });

  test('resume retry suppression does not hide authentication failures', () => {
    expect(__testing.shouldSuppressResumeFailureStreamEnd({
      exit_code: 1,
      code: 'CLAUDE_PROVIDER_RETRY_TIMEOUT',
      error: 'Claude SDK 模型服务重试超过 45 秒没有恢复',
      last_api_retry_error: 'authentication_failed',
    }, 'old-runtime-session', {
      suppressResumeFailureStreamEnd: true,
    })).toBe(false);

    expect(__testing.shouldSuppressResumeFailureStreamEnd({
      exit_code: 1,
      code: 'CLAUDE_PROVIDER_RETRY_TIMEOUT',
      error: 'Claude SDK 模型服务重试超过 45 秒没有恢复',
      last_api_retry_error: 'overloaded',
    }, 'old-runtime-session', {
      suppressResumeFailureStreamEnd: true,
    })).toBe(true);

    expect(__testing.shouldSuppressResumeFailureStreamEnd({
      exit_code: 1,
      code: 'CLAUDE_PROVIDER_RETRY_TIMEOUT',
      error: 'Claude SDK 模型服务重试超过 60 秒没有恢复',
      last_api_retry_error: 'overloaded',
      last_tool_name: 'Bash',
      last_tool_use_id: 'tool-1',
    }, 'old-runtime-session', {
      suppressResumeFailureStreamEnd: true,
    })).toBe(false);

    expect(__testing.shouldSuppressResumeFailureStreamEnd({
      exit_code: 1,
      code: 'CLAUDE_PROVIDER_RETRY_TIMEOUT',
      error: 'Claude SDK 模型服务重试超过 60 秒没有恢复',
      last_api_retry_error: 'overloaded',
    }, 'old-runtime-session', {
      suppressResumeFailureStreamEnd: true,
    }, {
      replyState: { sawAssistantText: true },
    })).toBe(false);
  });

  test('thinking tokens do not reset first visible output timeout', () => {
    const now = 90_000;
    const decision = __testing.sdkTimeoutDecision({
      entry: {
        lastEventAt: now - 1_000,
        lastProgressAt: 0,
        lastClaudeEvent: { type: 'system', subtype: 'thinking_tokens' },
      },
      spawnStartedAt: 0,
      now,
      firstOutputTimeoutMs: 45_000,
      idleTimeoutMs: 75_000,
      toolIdleTimeoutMs: 60_000,
      totalTimeoutMs: 0,
    });

    expect(decision).toEqual(expect.objectContaining({
      code: 'CLAUDE_FIRST_OUTPUT_TIMEOUT',
      action: 'warn',
      timeoutMs: 45_000,
    }));
  });

  test('pending tool timeout uses tool progress clock, not SDK heartbeat clock', () => {
    process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS = '60000';
    const now = 120_000;
    const decision = __testing.sdkTimeoutDecision({
      entry: {
        lastEventAt: now - 1_000,
        lastProgressAt: now - 61_000,
        lastClaudeEvent: { type: 'keep_alive' },
        lastTool: {
          id: 'tool-heartbeat',
          name: 'Bash',
          state: 'task_started',
          inputSummary: 'tail -f app.log',
          at: now - 61_000,
        },
      },
      spawnStartedAt: 0,
      now,
      firstOutputTimeoutMs: 45_000,
      idleTimeoutMs: 75_000,
      toolIdleTimeoutMs: 60_000,
      totalTimeoutMs: 0,
    });

    expect(decision).toEqual(expect.objectContaining({
      code: 'CLAUDE_TOOL_IDLE_TIMEOUT',
      action: 'warn',
      timeoutMs: 60_000,
    }));
  });

  test('bounded 9-minute Bash monitor is not killed by the old 60s tool window', () => {
    const now = 70_000;
    const decision = __testing.sdkTimeoutDecision({
      entry: {
        lastEventAt: 0,
        lastClaudeEvent: {
          type: 'system',
          subtype: 'task_started',
          task_id: 'monitor-1',
          task_tool_use_id: 'tool-monitor-1',
          task_status: 'started',
        },
        lastTask: {
          id: 'monitor-1',
          toolUseID: 'tool-monitor-1',
          status: 'started',
          taskType: 'bash',
          description: 'inline 9-min monitor with 60s status updates',
          at: 0,
        },
        lastTool: {
          id: 'tool-monitor-1',
          name: 'Bash',
          state: 'task_started',
          inputSummary: 'START=$(date +%s); while true; do NOW=$(date +%s); ELAPSED=$((NOW - START)); [ $ELAPSED -ge 540 ] && exit 0; sleep 60; done',
        },
      },
      spawnStartedAt: 0,
      now,
      firstOutputTimeoutMs: 45_000,
      idleTimeoutMs: 75_000,
      toolIdleTimeoutMs: 60_000,
      totalTimeoutMs: 0,
    });

    expect(decision).toBeNull();
  });

  test('total timeout disabled does not stop long-running visible SDK sessions', () => {
    const now = 30 * 60_000;
    const decision = __testing.sdkTimeoutDecision({
      entry: {
        replyState: {
          sawAssistantText: true,
        },
        lastEventAt: now - 1_000,
        lastProgressAt: now - 1_000,
        lastClaudeEvent: { type: 'assistant' },
      },
      spawnStartedAt: 0,
      now,
      firstOutputTimeoutMs: 45_000,
      idleTimeoutMs: 75_000,
      toolIdleTimeoutMs: 60_000,
      totalTimeoutMs: 0,
    });

    expect(decision).toBeNull();
  });

  test('SDK abort without prior stream_end gets explicit cancelled payload', () => {
    const payload = __testing.sdkAbortStreamEndPayload({
      reason: new Error('Cancelled by user'),
    }, {
      lastTool: {
        id: 'tool-cancel',
        name: 'Bash',
        state: 'waiting_client_approval',
        inputSummary: 'sleep 60',
      },
    });

    expect(payload).toEqual(expect.objectContaining({
      exit_code: 1,
      code: 'CLAUDE_SDK_CANCELLED',
      final_state: 'cancelled',
    }));
    expect(payload.error).toContain('已取消');
    expect(payload.last_tool_name).toBe('Bash');
  });

  test('GLM proxy stall after tool result gets a provider-specific timeout code', () => {
    const now = 10_000;
    const decision = __testing.sdkTimeoutDecision({
      entry: {
        routeDiagnostics: {
          provider_route: 'glm_litellm_local_proxy',
          glm_proxy_enabled: '1',
          anthropic_base_url: 'http://127.0.0.1:4000',
          setting_sources: 'local,project',
        },
        lastEventAt: now - 76_000,
        lastClaudeEvent: { type: 'user' },
        lastTool: {
          name: 'Bash',
          state: 'completed',
          inputSummary: 'git diff src/index.js | head -200',
          id: 'tool-1',
        },
        lastToolResult: {
          id: 'tool-1',
          isError: false,
          at: now - 76_000,
        },
      },
      spawnStartedAt: now - 90_000,
      now,
      firstOutputTimeoutMs: 45_000,
      idleTimeoutMs: 75_000,
      toolIdleTimeoutMs: 60_000,
      totalTimeoutMs: 12 * 60_000,
    });

    expect(decision).toEqual(expect.objectContaining({
      code: 'CLAUDE_GLM_PROXY_TOOL_RESULT_STALL',
      action: 'warn',
      timeoutMs: 75_000,
    }));
    expect(decision.error).toContain('GLM 兼容模式');
    expect(decision.error).toContain('provider_route=glm_litellm_local_proxy');
  });

  test('SDK task events update tool/task diagnostics', async () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    const msgID = 'msg-sdk-task';
    bridge._activeProcesses.set(msgID, {
      sessionID: 'sess-task',
      requestID: 'req-task',
      lastTool: {
        id: 'tool-task-1',
        name: 'Bash',
        state: 'approved_by_user',
        inputSummary: 'grep title slide_www.html',
        at: Date.now() - 1000,
      },
    });

    await bridge._handleSdkTaskMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'task-1',
      tool_use_id: 'tool-task-1',
      task_type: 'bash',
      description: 'Bash command running',
    }, { msgID });

    const entry = bridge._activeProcesses.get(msgID);
    expect(entry.lastTask).toEqual(expect.objectContaining({
      id: 'task-1',
      toolUseID: 'tool-task-1',
      status: 'started',
      taskType: 'bash',
      description: 'Bash command running',
    }));
    expect(entry.lastTool).toEqual(expect.objectContaining({
      id: 'tool-task-1',
      state: 'task_started',
    }));
  });

  test('task timeout diagnostic includes task identity', () => {
    process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS = '60000';
    const now = 10_000;
    const decision = __testing.sdkTimeoutDecision({
      entry: {
        lastEventAt: now - 61_000,
        lastClaudeEvent: {
          type: 'system',
          subtype: 'task_started',
          task_id: 'task-1',
          task_tool_use_id: 'tool-1',
          task_status: 'started',
        },
        lastTask: {
          id: 'task-1',
          toolUseID: 'tool-1',
          status: 'started',
          taskType: 'bash',
          description: 'Bash command running',
          at: now - 61_000,
        },
        lastTool: {
          id: 'tool-1',
          name: 'Bash',
          state: 'task_started',
          inputSummary: 'grep title slide_www.html',
        },
      },
      spawnStartedAt: now - 70_000,
      now,
      firstOutputTimeoutMs: 45_000,
      idleTimeoutMs: 75_000,
      toolIdleTimeoutMs: 60_000,
      totalTimeoutMs: 12 * 60_000,
    });

    expect(decision).toEqual(expect.objectContaining({
      code: 'CLAUDE_TOOL_IDLE_TIMEOUT',
      action: 'warn',
    }));
    expect(decision.error).toContain('task_id=task-1');
    expect(decision.error).toContain('task_status=started');
    expect(decision.error).toContain('Bash command running');
  });

  test('SDK tool_progress updates active tool diagnostics', () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    const msgID = 'msg-tool-progress';
    bridge._activeProcesses.set(msgID, {});

    bridge._handleSdkToolProgressMessage({
      type: 'tool_progress',
      tool_use_id: 'tool-progress-1',
      tool_name: 'Bash',
      elapsed_time_seconds: 12.4,
      task_id: 'task-progress-1',
    }, { msgID });

    const entry = bridge._activeProcesses.get(msgID);
    expect(entry.lastTool).toEqual(expect.objectContaining({
      id: 'tool-progress-1',
      name: 'Bash',
      state: 'tool_progress',
      inputSummary: 'Bash running 12s',
    }));
    expect(entry.lastTask).toEqual(expect.objectContaining({
      id: 'task-progress-1',
      toolUseID: 'tool-progress-1',
      status: 'progress',
    }));
  });

  test('SDK task_updated can complete prior task/tool state', async () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    const msgID = 'msg-task-updated';
    bridge._activeProcesses.set(msgID, {
      lastTask: {
        id: 'task-2',
        toolUseID: 'tool-2',
        status: 'started',
        description: 'Bash command running',
      },
      lastTool: {
        id: 'tool-2',
        name: 'Bash',
        state: 'task_started',
      },
    });

    await bridge._handleSdkTaskUpdatedMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'task-2',
      patch: { status: 'completed' },
    }, { msgID });

    const entry = bridge._activeProcesses.get(msgID);
    expect(entry.lastTask.status).toBe('completed');
    expect(entry.lastTool).toEqual(expect.objectContaining({
      id: 'tool-2',
      state: 'completed',
    }));
    expect(entry.lastToolResult).toEqual(expect.objectContaining({
      id: 'tool-2',
      isError: false,
    }));
  });

  test('SDK permission_denied updates tool failure diagnostics', async () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    const msgID = 'msg-permission-denied';
    bridge._activeProcesses.set(msgID, {});

    await bridge._handleSdkPermissionDeniedMessage({
      type: 'system',
      subtype: 'permission_denied',
      tool_name: 'Bash',
      tool_use_id: 'tool-denied-1',
      decision_reason: 'blocked by rule',
      message: 'Tool denied',
    }, { msgID });

    const entry = bridge._activeProcesses.get(msgID);
    expect(entry.lastTool).toEqual(expect.objectContaining({
      id: 'tool-denied-1',
      name: 'Bash',
      state: 'permission_denied',
      inputSummary: 'blocked by rule',
    }));
    expect(entry.lastToolResult).toEqual(expect.objectContaining({
      id: 'tool-denied-1',
      isError: true,
    }));
  });

  test('SDK control_request_progress updates control diagnostics', () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    const msgID = 'msg-control-progress';
    bridge._activeProcesses.set(msgID, {});

    bridge._handleSdkControlProgressMessage({
      type: 'system',
      subtype: 'control_request_progress',
      request_id: 'control-progress-1',
      status: 'api_retry',
      error_status: 529,
    }, { msgID });

    expect(bridge._activeProcesses.get(msgID).lastControlRequest).toEqual(expect.objectContaining({
      requestId: 'control-progress-1',
      behavior: 'progress_api_retry',
    }));
    expect(bridge._summarizeSdkMessage({
      type: 'system',
      subtype: 'control_request_progress',
      request_id: 'control-progress-1',
      status: 'api_retry',
      error_status: 529,
    })).toEqual(expect.objectContaining({
      control_request_id: 'control-progress-1',
      api_retry_error_status: '529',
    }));
  });

  test('SDK informational events leave diagnostic trace without App bubble', async () => {
    const im = createMockIM();
    const bridge = new ClaudeSdkBridge(im);
    const msgID = 'msg-sdk-info';
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    bridge._activeProcesses.set(msgID, {});

    await bridge._handleSdkMessage({
      type: 'system',
      subtype: 'informational',
      level: 'warning',
      content: 'hook blocked continuation',
      prevent_continuation: true,
    }, {
      msgID,
      sessionID: 'sess-info',
      requestId: 'req-info',
    });

    expect(im.messages).toEqual([]);
    expect(bridge._activeProcesses.get(msgID).lastSdkEventDetail).toEqual(expect.objectContaining({
      type: 'system',
      subtype: 'informational',
      level: 'warning',
      content: 'hook blocked continuation',
    }));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[SdkTrace] event type=system/informational'));
    logSpy.mockRestore();
  });

  test('SDK first-output timeout sends long-running status without ending stream', async () => {
    const originalFirstOutputTimeout = process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS;
    const originalIdleTimeout = process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS;
    const originalToolIdleTimeout = process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS;
    const originalTotalTimeout = process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS;

    try {
      process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '1000';
      process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = '10000';
      process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS = '10000';
      process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS = '0';
      jest.useFakeTimers();
      jest.setSystemTime(0);

      const im = createMockIM();
      const bridge = new ClaudeSdkBridge(im);
      let releaseStream;
      const streamStarted = new Promise((resolve) => {
        bridge._sdkQuery = jest.fn(() => (async function* () {
          resolve();
          await new Promise((streamResolve) => {
            releaseStream = streamResolve;
          });
          yield { type: 'result', subtype: 'success', is_error: false };
        })());
      });

      const runPromise = bridge._runSdkClaude('msg-sdk-long-running', 'user1', '只回复 OK', 'sess-long', {
        requestId: 'req-long',
        traceId: 'trace-long',
      });

      await streamStarted;
      expect(im.messages).toContainEqual(expect.objectContaining({
        ccType: 'agent_status',
        payload: expect.objectContaining({
          msg_id: 'msg-sdk-long-running',
          request_id: 'req-long',
          status: 'thinking',
          code: 'SDK_QUERY_START',
        }),
      }));
      jest.setSystemTime(1500);
      await jest.advanceTimersByTimeAsync(1000);

      expect(im.messages).toContainEqual(expect.objectContaining({
        ccType: 'agent_status',
        payload: expect.objectContaining({
          msg_id: 'msg-sdk-long-running',
          status: 'long_running',
          code: 'CLAUDE_FIRST_OUTPUT_TIMEOUT',
        }),
      }));
      expect(im.messages.some(message => message.ccType === 'stream_end')).toBe(false);
      expect(bridge._activeProcesses.get('msg-sdk-long-running').abortController.signal.aborted).toBe(false);

      releaseStream();
      await runPromise;

      expect(im.messages).toContainEqual(expect.objectContaining({
        ccType: 'stream_end',
        payload: expect.objectContaining({
          msg_id: 'msg-sdk-long-running',
          exit_code: 0,
        }),
      }));
    } finally {
      if (originalFirstOutputTimeout === undefined) delete process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS;
      else process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = originalFirstOutputTimeout;
      if (originalIdleTimeout === undefined) delete process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS;
      else process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = originalIdleTimeout;
      if (originalToolIdleTimeout === undefined) delete process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS;
      else process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS = originalToolIdleTimeout;
      if (originalTotalTimeout === undefined) delete process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS;
      else process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS = originalTotalTimeout;
    }
  });

  test('SDK quiet events update diagnostics but do not log trace noise', async () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    const msgID = 'msg-sdk-quiet';
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    bridge._activeProcesses.set(msgID, {});

    await bridge._handleSdkMessage({
      type: 'system',
      subtype: 'thinking_tokens',
      estimated_tokens: 42,
      estimated_tokens_delta: 3,
    }, { msgID });

    expect(bridge._activeProcesses.get(msgID).lastSdkEventDetail).toEqual(expect.objectContaining({
      type: 'system',
      subtype: 'thinking_tokens',
    }));
    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  test('SDK repeated trace logs are throttled', async () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    const msgID = 'msg-sdk-throttle';
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    bridge._activeProcesses.set(msgID, {});
    const event = {
      type: 'tool_progress',
      tool_use_id: 'tool-throttle',
      tool_name: 'Bash',
      elapsed_time_seconds: 1,
    };

    await bridge._handleSdkMessage(event, { msgID });
    await bridge._handleSdkMessage(event, { msgID });

    expect(logSpy).toHaveBeenCalledTimes(1);
    logSpy.mockRestore();
  });

  test('SDK event detail redacts secrets for diagnostics', () => {
    expect(__testing.sdkEventDetail({
      type: 'system',
      subtype: 'informational',
      content: 'api_key=secret-value token=abc123456789012',
    })).toEqual(expect.objectContaining({
      content: expect.stringContaining('api_key=***'),
    }));
  });

  test('SDK assistant diagnostics never serialize tool input', () => {
    const detail = __testing.sdkEventDetail({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'tool-sensitive',
          name: 'Bash',
          input: { command: 'printf secret-command' },
        }],
      },
    });

    expect(detail).toEqual(expect.objectContaining({
      content_types: 'tool_use',
      tool_names: 'Bash',
    }));
    expect(JSON.stringify(detail)).not.toContain('secret-command');
    expect(JSON.stringify(detail)).not.toContain('command');
  });

  test('SDK assistant visually empty text does not create an App bubble', async () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    const msgID = 'msg-empty-text';
    const streamBuffer = {
      append: jest.fn(),
    };
    bridge._activeProcesses.set(msgID, {
      replyState: {
        sawAssistantText: false,
        textSinceLastTool: false,
        tools: new Map(),
      },
    });

    await bridge._handleSdkAssistantMessage({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '\u200c\u200b' }],
      },
    }, {
      msgID,
      sessionID: 'sess-empty',
      requestId: 'req-empty',
      streamBuffer,
    });

    const entry = bridge._activeProcesses.get(msgID);
    expect(streamBuffer.append).not.toHaveBeenCalled();
    expect(entry.replyState.sawAssistantText).toBe(false);
    expect(entry.lastSdkAssistantBlockDetail).toEqual(expect.objectContaining({
      reason: 'ignored_visual_empty_text',
      type: 'text',
    }));
  });

  test('SDK visually empty result is not treated as final text', async () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    const msgID = 'msg-empty-result';
    const streamBuffer = {
      append: jest.fn(),
      flush: jest.fn(async () => {}),
      hasReceivedContent: jest.fn(() => false),
    };
    bridge._activeProcesses.set(msgID, {
      replyState: {
        sawAssistantText: false,
        textSinceLastTool: false,
        tools: new Map(),
      },
      runtimeMetadata: {},
    });

    await bridge._handleSdkResultMessage({
      type: 'result',
      subtype: 'success',
      result: '\u200c',
    }, {
      msgID,
      streamBuffer,
    });

    const entry = bridge._activeProcesses.get(msgID);
    expect(streamBuffer.append).not.toHaveBeenCalled();
    expect(entry.finalResultText).toBe('');
    expect(entry.replyState.finalResultText || '').toBe('');
  });

  test('SDK assistant non-bubble blocks leave diagnostics without App text', async () => {
    const bridge = new ClaudeSdkBridge(createMockIM());
    const msgID = 'msg-server-tool-use';
    const streamBuffer = {
      append: jest.fn(),
    };
    bridge._activeProcesses.set(msgID, {
      replyState: {
        sawAssistantText: false,
        textSinceLastTool: false,
        tools: new Map(),
      },
    });

    await bridge._handleSdkAssistantMessage({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{
          type: 'server_tool_use',
          id: 'srv-tool-1',
          name: 'analyze_image',
          input: { url: 'https://example.test/image.png?token=secret-token&signature=secret-signature' },
        }],
      },
    }, {
      msgID,
      sessionID: 'sess-server-tool',
      requestId: 'req-server-tool',
      streamBuffer,
    });

    const entry = bridge._activeProcesses.get(msgID);
    expect(streamBuffer.append).not.toHaveBeenCalled();
    expect(entry.lastSdkAssistantBlockDetail).toEqual(expect.objectContaining({
      reason: 'non_app_bubble_block',
      type: 'server_tool_use',
      name: 'analyze_image',
    }));
    expect(entry.lastSdkAssistantBlockDetail.input_keys).toBe('url');
    expect(entry.lastSdkAssistantBlockDetail).not.toHaveProperty('input');
    expect(JSON.stringify(entry.lastSdkAssistantBlockDetail)).not.toContain('secret-token');
    expect(JSON.stringify(entry.lastSdkAssistantBlockDetail)).not.toContain('secret-signature');
  });

  test('SDK event detail redacts signed provider URLs', () => {
    const detail = __testing.sdkEventDetail({
      type: 'system',
      subtype: 'informational',
      content: 'fetch https://example.test/image.png?token=secret-token-123456&signature=secret-signature-123456 now',
    });

    expect(detail.content).toContain('[redacted_signed_url]');
    expect(detail.content).not.toContain('secret-token');
    expect(detail.content).not.toContain('secret-signature');
  });
});
