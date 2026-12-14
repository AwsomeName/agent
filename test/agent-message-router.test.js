const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgentMessageRouter } = require('../src/agent-message-router');
const { CLAUDE_CODE_RUNTIME_ID } = require('../src/runtimes');
const { __testing: agentProbeTesting } = require('../src/agent-probe');
const { RecentToolApprovalCache } = require('../src/tool-approval-dedupe');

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

function createBridge(im) {
  return {
    getQueueStatus: () => ({ activeCount: 0, queuedCount: 0 }),
    handleUserText: jest.fn((from, content, sessionID, options = {}) => {
      options.onRuntimeSessionId?.('router-runtime-session');
      im.sendCustomMessage(from, 'stream_start', {
        request_id: options.requestId,
        session_id: sessionID,
      });
      im.sendCustomMessage(from, 'agent_text', {
        request_id: options.requestId,
        session_id: sessionID,
        content: `echo:${content}`,
      });
      im.sendCustomMessage(from, 'stream_end', {
        request_id: options.requestId,
        session_id: sessionID,
        exit_code: 0,
        final_text: `echo:${content}`,
      });
    }),
    handleCompact: jest.fn(),
    cancelGeneration: jest.fn(() => true),
    resolveToolApproval: jest.fn(() => false),
    resolveQuestionAnswer: jest.fn(() => false),
  };
}

function createProbeRuntime({ text = 'OK', streamEndPayload = { exit_code: 0 } } = {}) {
  return {
    id: CLAUDE_CODE_RUNTIME_ID,
    meta: () => ({
      id: CLAUDE_CODE_RUNTIME_ID,
      label: 'Claude Code',
      adapter: 'sdk',
      adapter_status: 'primary',
      preflight_ok: true,
    }),
    createBridge: (captureIM) => ({
      killAll: jest.fn(async () => {}),
      handleUserText: jest.fn(async (from, content, sessionID, options) => {
        await captureIM.sendCustomMessage(from, 'agent_status', {
          session_id: sessionID,
          request_id: options.requestId,
          status: 'thinking',
          code: 'SDK_QUERY_START',
          message: 'started',
        });
        await captureIM.sendCustomMessage(from, 'agent_text', {
          session_id: sessionID,
          request_id: options.requestId,
          content: text,
        });
        await captureIM.sendCustomMessage(from, 'stream_end', {
          session_id: sessionID,
          request_id: options.requestId,
          ...streamEndPayload,
        });
      }),
    }),
  };
}

function createRouterHarness(options = {}) {
  const im = createMockIM();
  const sessions = createSessions(options.sessions);
  const bridge = createBridge(im);
  const fileService = options.fileService || {
    handleTreeRequest: jest.fn(async () => {}),
    handleReadRequest: jest.fn(async () => {}),
    handleDownloadRequest: jest.fn(async () => {}),
    handleSearchRequest: jest.fn(async () => {}),
    handleMkdirRequest: jest.fn(async () => {}),
    handlePermissionResponse: jest.fn(),
  };
  const termBridge = options.termBridge || {
    handleCommand: jest.fn(async () => {}),
    handleInput: jest.fn(async () => {}),
    handleCancel: jest.fn(async () => {}),
  };
  const maintenanceService = options.maintenanceService || {
    handle: jest.fn(async () => true),
  };
  const router = createAgentMessageRouter({
    imClient: im,
    bridge,
    sessions,
    runtime: options.runtime || { id: CLAUDE_CODE_RUNTIME_ID },
    fileService,
    termBridge,
    config: { agentUserID: 'agent-test' },
    sessionsWithTitles: new Set(),
    tempFiles: new Set(),
    workspaceDiscoveryOptions: options.workspaceDiscoveryOptions || {},
    pairedClientIDs: options.pairedClientIDs || new Set(),
    clientListHandler: options.clientListHandler,
    clientRemoveHandler: options.clientRemoveHandler,
    pairingReconcileHandler: options.pairingReconcileHandler,
    skillProbeHandler: options.skillProbeHandler,
    maintenanceService,
    workspacePtyManager: options.workspacePtyManager,
    questionAnswerReceiptTtlMs: options.questionAnswerReceiptTtlMs,
    maxQuestionAnswerReceipts: options.maxQuestionAnswerReceipts,
    now: options.now,
    recentToolApprovals: options.recentToolApprovals,
  });
  return { im, sessions, bridge, fileService, termBridge, maintenanceService, router };
}

describe('AgentMessageRouter fake IM harness', () => {
  const workspace = path.join(os.homedir(), `.chatcc-router-test-${Date.now()}`);
  const originalProbeMinInterval = process.env.CHATCC_AGENT_PROBE_MIN_INTERVAL_MS;
  const originalProbeTimeout = process.env.CHATCC_AGENT_PROBE_TIMEOUT_MS;

  beforeAll(() => {
    fs.mkdirSync(workspace, { recursive: true });
  });

  beforeEach(() => {
    agentProbeTesting.activeProbeClients.clear();
    agentProbeTesting.lastProbeAtByClient.clear();
    process.env.CHATCC_AGENT_PROBE_MIN_INTERVAL_MS = '0';
    process.env.CHATCC_AGENT_PROBE_TIMEOUT_MS = '1000';
  });

  afterAll(() => {
    if (originalProbeMinInterval === undefined) {
      delete process.env.CHATCC_AGENT_PROBE_MIN_INTERVAL_MS;
    } else {
      process.env.CHATCC_AGENT_PROBE_MIN_INTERVAL_MS = originalProbeMinInterval;
    }
    if (originalProbeTimeout === undefined) {
      delete process.env.CHATCC_AGENT_PROBE_TIMEOUT_MS;
    } else {
      process.env.CHATCC_AGENT_PROBE_TIMEOUT_MS = originalProbeTimeout;
    }
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  test('routes App session_create and user_text through bridge with runtime session persistence', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();

    expect(await router.handle('ipad-client', {
      cc_type: 'session_create',
      request_id: 'req-create-ipad',
      session_id: 'sess-ipad',
      workspace_path: workspace,
    })).toBe(true);
    expect(await router.handle('ipad-client', {
      cc_type: 'user_text',
      session_id: 'sess-ipad',
      request_id: 'req-ipad',
      content: 'hello',
    }, { traceID: 'trace-ipad' })).toBe(true);

    expect(bridge.handleUserText).toHaveBeenCalledWith(
      'ipad-client',
      'hello',
      'sess-ipad',
      expect.objectContaining({
        cwd: workspace,
        requestId: 'req-ipad',
        traceId: 'trace-ipad',
        runtime: CLAUDE_CODE_RUNTIME_ID,
      })
    );
    expect(sessions.get('sess-ipad')).toEqual(expect.objectContaining({
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtimeSessionId: 'router-runtime-session',
      claudeSessionId: 'router-runtime-session',
    }));
    expect(im.messages.map(message => message.ccType)).toEqual([
      'session_response',
      'stream_start',
      'agent_text',
      'stream_end',
    ]);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-create-ipad',
      session_id: 'sess-ipad',
      status: 'ok',
    }));
    expect(im.messages.at(-1).payload).toEqual(expect.objectContaining({
      request_id: 'req-ipad',
      session_id: 'sess-ipad',
      exit_code: 0,
      final_text: 'echo:hello',
    }));
  });

  test('assembles App user_text chunks before routing to bridge', async () => {
    const { bridge, router } = createRouterHarness();
    await router.handle('ipad-client', {
      cc_type: 'session_create',
      session_id: 'sess-chunk',
      workspace_path: workspace,
    });

    await router.handle('ipad-client', {
      cc_type: 'user_text_chunk',
      session_id: 'sess-chunk',
      request_id: 'req-chunk',
      chunk_id: 'chunk-1',
      chunk_index: 0,
      chunk_count: 2,
      content: 'hello ',
    });
    expect(bridge.handleUserText).not.toHaveBeenCalled();

    await router.handle('ipad-client', {
      cc_type: 'user_text_chunk',
      session_id: 'sess-chunk',
      request_id: 'req-chunk',
      chunk_id: 'chunk-1',
      chunk_index: 1,
      chunk_count: 2,
      content: 'world',
    });

    expect(bridge.handleUserText).toHaveBeenCalledWith(
      'ipad-client',
      'hello world',
      'sess-chunk',
      expect.objectContaining({ requestId: 'req-chunk' })
    );
  });

  test('rejects wrong-client cancel and compact without touching bridge', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-owned', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
      runtimeSessionId: 'owned-runtime',
      claudeSessionId: 'owned-runtime',
    });

    await router.handle('iphone-client', {
      cc_type: 'cancel_generation',
      session_id: 'sess-owned',
      request_id: 'req-cancel',
    });
    await router.handle('iphone-client', {
      cc_type: 'compact_request',
      session_id: 'sess-owned',
      request_id: 'req-compact',
    });

    expect(bridge.cancelGeneration).not.toHaveBeenCalled();
    expect(bridge.handleCompact).not.toHaveBeenCalled();
    expect(sessions.get('sess-owned')).toEqual(expect.objectContaining({
      clientID: 'ipad-client',
      runtimeSessionId: 'owned-runtime',
    }));
    expect(im.messages).toContainEqual(expect.objectContaining({
      to: 'iphone-client',
      ccType: 'error',
      payload: expect.objectContaining({
        request_id: 'req-cancel',
        code: 'CONTROL_SESSION_OWNER_MISMATCH',
      }),
    }));
    expect(im.messages).toContainEqual(expect.objectContaining({
      to: 'iphone-client',
      ccType: 'compact_response',
      payload: expect.objectContaining({
        request_id: 'req-compact',
        success: false,
      }),
    }));
  });

  test('routes approval and cancel with SessionStore runtime authority', async () => {
    const recentToolApprovals = new RecentToolApprovalCache();
    const { im, sessions, bridge, router } = createRouterHarness({ recentToolApprovals });
    sessions.set('sess-control', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: 'runtime-control',
      runtimeSessionId: 'native-control',
    });
    bridge.resolveToolApproval.mockReturnValue(true);

    await router.handle('ipad-client', {
      cc_type: 'tool_approval_response',
      session_id: 'sess-control',
      request_id: 'approval-1',
      tool_use_id: 'call-001',
      approved: true,
      explicit_user_decision: true,
      runtime: 'untrusted-app-runtime',
    });
    await router.handle('ipad-client', {
      cc_type: 'cancel_generation',
      session_id: 'sess-control',
      request_id: 'cancel-1',
      target_request_id: 'generation-1',
      runtime_session_id: 'native-control',
    });

    expect(bridge.resolveToolApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tool_approval',
        sessionID: 'sess-control',
        runtimeID: 'runtime-control',
        runtimeSessionID: 'native-control',
        from: 'ipad-client',
        controlID: 'call-001',
      }),
      true,
      { explicitUserDecision: true }
    );
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'tool_approval_ack',
      payload: expect.objectContaining({
        session_id: 'sess-control',
        request_id: 'approval-1',
        tool_use_id: 'call-001',
        approved: true,
        status: 'accepted',
      }),
    }));
    expect(bridge.cancelGeneration).toHaveBeenCalledWith(expect.objectContaining({
      type: 'cancel',
      sessionID: 'sess-control',
      runtimeID: 'runtime-control',
      from: 'ipad-client',
      requestID: 'cancel-1',
      targetRequestID: 'generation-1',
      runtimeSessionID: 'native-control',
      requestedRuntimeSessionID: 'native-control',
    }));
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'cancel_generation_ack',
      payload: expect.objectContaining({
        session_id: 'sess-control',
        request_id: 'cancel-1',
        target_request_id: 'generation-1',
        runtime_session_id: 'native-control',
        status: 'accepted',
      }),
    }));
  });

  test('approval replay is idempotent and an opposite decision cannot overwrite it', async () => {
    const recentToolApprovals = new RecentToolApprovalCache();
    const { im, sessions, bridge, router } = createRouterHarness({ recentToolApprovals });
    sessions.set('sess-approval-replay', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    bridge.resolveToolApproval.mockReturnValue(true);
    const payload = {
      cc_type: 'tool_approval_response',
      session_id: 'sess-approval-replay',
      request_id: 'approval-replay',
      tool_use_id: 'call-replay',
      approved: true,
    };

    await router.handle('ipad-client', payload);
    await router.handle('ipad-client', payload);
    await router.handle('ipad-client', { ...payload, approved: false });

    expect(bridge.resolveToolApproval).toHaveBeenCalledTimes(1);
    expect(im.messages.filter(message => message.ccType === 'tool_approval_ack')).toHaveLength(2);
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'error',
      payload: expect.objectContaining({
        request_id: 'approval-replay',
        code: 'CONTROL_ALREADY_RESOLVED',
        retryable: false,
      }),
    }));
  });

  test('late approval returns the cached terminal error without calling Runtime', async () => {
    const recentToolApprovals = new RecentToolApprovalCache();
    const { im, sessions, bridge, router } = createRouterHarness({ recentToolApprovals });
    sessions.set('sess-ended-approval', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    recentToolApprovals.markTerminal({
      from: 'ipad-client',
      sessionID: 'sess-ended-approval',
      toolUseID: 'call-ended',
      result: {
        ok: false,
        delivered: false,
        code: 'CONTROL_REQUEST_CANCELLED',
        message: '该工具审批请求已取消。',
        retryable: false,
      },
    });

    await router.handle('ipad-client', {
      cc_type: 'tool_approval_response',
      session_id: 'sess-ended-approval',
      request_id: 'approval-after-stop',
      tool_use_id: 'call-ended',
      approved: true,
    });

    expect(bridge.resolveToolApproval).not.toHaveBeenCalled();
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'error',
      payload: expect.objectContaining({
        request_id: 'approval-after-stop',
        code: 'CONTROL_REQUEST_CANCELLED',
        retryable: false,
      }),
    }));
  });

  test.each([
    ['missing', undefined],
    ['string', 'true'],
    ['number', 1],
    ['null', null],
  ])('rejects %s approved value as a protocol error', async (_label, approved) => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-invalid-approval', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    const payload = {
      cc_type: 'tool_approval_response',
      session_id: 'sess-invalid-approval',
      request_id: `approval-invalid-${_label}`,
      tool_use_id: '00000000-0000-4000-8000-000000000104',
    };
    if (_label !== 'missing') payload.approved = approved;

    await router.handle('ipad-client', payload);

    expect(bridge.resolveToolApproval).not.toHaveBeenCalled();
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'error',
      payload: expect.objectContaining({
        request_id: `approval-invalid-${_label}`,
        code: 'CONTROL_DECISION_REQUIRED',
        retryable: false,
      }),
    }));
  });

  test('failed approval delivery is not cached as success and can be retried', async () => {
    const recentToolApprovals = new RecentToolApprovalCache();
    const { im, sessions, bridge, router } = createRouterHarness({ recentToolApprovals });
    sessions.set('sess-approval-retry', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    bridge.resolveToolApproval
      .mockResolvedValueOnce({
        ok: false,
        delivered: false,
        code: 'CONTROL_RESPONSE_WRITE_FAILED',
        retryable: false,
        message: 'stdin write failed',
      })
      .mockResolvedValueOnce({
        ok: true,
        delivered: true,
        code: 'CONTROL_ACCEPTED',
        retryable: false,
      });
    const payload = {
      cc_type: 'tool_approval_response',
      session_id: 'sess-approval-retry',
      request_id: 'approval-retry',
      tool_use_id: 'call-retry',
      approved: true,
    };

    await router.handle('ipad-client', payload);
    await router.handle('ipad-client', payload);

    expect(bridge.resolveToolApproval).toHaveBeenCalledTimes(2);
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'error',
      payload: expect.objectContaining({
        request_id: 'approval-retry',
        code: 'CONTROL_RESPONSE_WRITE_FAILED',
        retryable: false,
      }),
    }));
  });

  test('control messages without a known owned session fail before invoking the bridge', async () => {
    const { im, bridge, router } = createRouterHarness();

    await router.handle('ipad-client', {
      cc_type: 'tool_approval_response',
      request_id: 'approval-missing-session',
      tool_use_id: 'call-missing',
      approved: true,
    });
    await router.handle('ipad-client', {
      cc_type: 'cancel_generation',
      session_id: 'unknown-session',
      request_id: 'cancel-unknown-session',
    });

    expect(bridge.resolveToolApproval).not.toHaveBeenCalled();
    expect(bridge.cancelGeneration).not.toHaveBeenCalled();
    expect(im.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        ccType: 'error',
        payload: expect.objectContaining({ code: 'CONTROL_SESSION_ID_REQUIRED' }),
      }),
      expect.objectContaining({
        ccType: 'error',
        payload: expect.objectContaining({ code: 'CONTROL_SESSION_NOT_FOUND' }),
      }),
    ]));
  });

  test('question answer sends correlated acknowledgement only after the runtime accepts it', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-question', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    bridge.resolveQuestionAnswer.mockReturnValue(true);

    await router.handle('ipad-client', {
      cc_type: 'question_answer',
      session_id: 'sess-question',
      request_id: 'question-answer-1',
      trace_id: 'trace-question-1',
      tool_use_id: 'ask-1',
      answers: { Continue: 'Yes' },
    });

    expect(bridge.resolveQuestionAnswer).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'question_answer',
        sessionID: 'sess-question',
        runtimeID: CLAUDE_CODE_RUNTIME_ID,
        from: 'ipad-client',
        controlID: 'ask-1',
      }),
      { Continue: 'Yes' }
    );
    expect(im.messages).toContainEqual({
      to: 'ipad-client',
      ccType: 'question_answer_ack',
      payload: expect.objectContaining({
        session_id: 'sess-question',
        request_id: 'question-answer-1',
        trace_id: 'trace-question-1',
        traceId: 'trace-question-1',
        tool_use_id: 'ask-1',
        status: 'accepted',
      }),
    });
  });

  test('new Agent accepts the legacy App question answer payload and emits only an additive acknowledgement', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-question-legacy-app', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    bridge.resolveQuestionAnswer.mockReturnValue(true);

    await router.handle('ipad-client', {
      cc_type: 'question_answer',
      session_id: 'sess-question-legacy-app',
      request_id: 'question-answer-legacy-app-1',
      tool_use_id: 'ask-legacy-app-1',
      answers: { Continue: 'Yes' },
    });

    expect(bridge.resolveQuestionAnswer).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: 'sess-question-legacy-app',
        runtimeID: CLAUDE_CODE_RUNTIME_ID,
        from: 'ipad-client',
        controlID: 'ask-legacy-app-1',
      }),
      { Continue: 'Yes' }
    );
    expect(im.messages).toEqual([expect.objectContaining({
      to: 'ipad-client',
      ccType: 'question_answer_ack',
      payload: expect.objectContaining({
        request_id: 'question-answer-legacy-app-1',
        tool_use_id: 'ask-legacy-app-1',
        status: 'accepted',
      }),
    })]);
  });

  test('accepted question answer replay resends ack without resolving the runtime twice', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-question-replay', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    bridge.resolveQuestionAnswer.mockReturnValueOnce(true).mockReturnValue(false);
    const payload = {
      cc_type: 'question_answer',
      session_id: 'sess-question-replay',
      request_id: 'question-answer-replay-1',
      trace_id: 'trace-question-replay',
      tool_use_id: 'ask-replay-1',
      answers: { Continue: 'Yes' },
    };

    await router.handle('ipad-client', payload);
    await router.handle('ipad-client', payload);

    expect(bridge.resolveQuestionAnswer).toHaveBeenCalledTimes(1);
    expect(im.messages.filter(message => (
      message.ccType === 'question_answer_ack'
      && message.payload.request_id === payload.request_id
    ))).toHaveLength(2);
  });

  test('question answer retry resends a lost acknowledgement without resolving the runtime twice', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-question-lost-ack', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    bridge.resolveQuestionAnswer.mockReturnValueOnce(true).mockReturnValue(false);
    const originalSend = im.sendCustomMessage.getMockImplementation();
    let ackAttempts = 0;
    im.sendCustomMessage.mockImplementation(async (to, ccType, payload) => {
      if (ccType === 'question_answer_ack' && ++ackAttempts === 1) {
        throw new Error('simulated acknowledgement loss');
      }
      return originalSend(to, ccType, payload);
    });
    const payload = {
      cc_type: 'question_answer',
      session_id: 'sess-question-lost-ack',
      request_id: 'question-answer-lost-ack-1',
      trace_id: 'trace-question-lost-ack',
      tool_use_id: 'ask-lost-ack-1',
      answers: { Continue: 'Yes' },
    };

    await router.handle('ipad-client', payload);
    await router.handle('ipad-client', payload);

    expect(ackAttempts).toBe(2);
    expect(bridge.resolveQuestionAnswer).toHaveBeenCalledTimes(1);
    expect(im.messages.filter(message => (
      message.ccType === 'question_answer_ack'
      && message.payload.request_id === payload.request_id
    ))).toEqual([expect.objectContaining({
      to: 'ipad-client',
      payload: expect.objectContaining({
        trace_id: payload.trace_id,
        tool_use_id: payload.tool_use_id,
        status: 'accepted',
      }),
    })]);
  });

  test('expired question answer starts one same-session fallback turn and offline retries stay idempotent', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-question-expired', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    const expired = {
      ok: false,
      delivered: false,
      code: 'QUESTION_ANSWER_EXPIRED',
      fallback_action: 'start_new_turn',
      expired_question: {
        source_request_id: 'original-turn-1',
        questions: [{ question: 'Continue?' }],
        permissions: { default_mode: 'confirm_every' },
      },
    };
    bridge.resolveQuestionAnswer.mockReturnValue(expired);
    const originalSend = im.sendCustomMessage.getMockImplementation();
    let ackAttempts = 0;
    im.sendCustomMessage.mockImplementation(async (to, ccType, payload) => {
      if (ccType === 'question_answer_ack' && ++ackAttempts === 1) {
        throw new Error('offline before acknowledgement');
      }
      return originalSend(to, ccType, payload);
    });
    const payload = {
      cc_type: 'question_answer',
      session_id: 'sess-question-expired',
      request_id: 'late-answer-1',
      trace_id: 'trace-late-answer-1',
      tool_use_id: 'ask-expired-1',
      answers: { 'Continue?': 'Yes' },
    };

    await router.handle('ipad-client', payload);
    await router.handle('ipad-client', payload);
    await router.handle('ipad-client', { ...payload, request_id: 'late-answer-retry-new-id' });

    expect(bridge.handleUserText).toHaveBeenCalledTimes(1);
    expect(bridge.handleUserText).toHaveBeenCalledWith(
      'ipad-client',
      expect.stringContaining('Continue?\n  答案：Yes'),
      'sess-question-expired',
      expect.objectContaining({
        requestId: 'question-fallback-late-answer-1',
        permissions: expect.objectContaining({ defaultMode: 'confirm_every' }),
      })
    );
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'question_status',
      payload: expect.objectContaining({
        tool_use_id: 'ask-expired-1',
        status: 'resolved',
        resolution: 'new_turn',
        new_turn_request_id: 'question-fallback-late-answer-1',
      }),
    }));
    expect(im.messages.filter(message => message.ccType === 'question_answer_ack')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            status: 'accepted_as_new_turn',
            resolution: 'new_turn',
            new_turn_request_id: 'question-fallback-late-answer-1',
          }),
        }),
      ])
    );
  });

  test('expired question fallback rejects a conflicting duplicate answer', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-question-expired-conflict', {
      clientID: 'ipad-client', workspacePath: workspace, runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    bridge.resolveQuestionAnswer.mockReturnValue({
      ok: false,
      code: 'QUESTION_ANSWER_EXPIRED',
      fallback_action: 'start_new_turn',
      expired_question: {
        source_request_id: 'original-turn-conflict',
        questions: [{ question: 'Continue' }],
      },
    });
    const base = {
      cc_type: 'question_answer',
      session_id: 'sess-question-expired-conflict',
      tool_use_id: 'ask-expired-conflict',
    };

    await router.handle('ipad-client', {
      ...base, request_id: 'late-conflict-1', answers: { Continue: 'Yes' },
    });
    await router.handle('ipad-client', {
      ...base, request_id: 'late-conflict-2', answers: { Continue: 'No' },
    });

    expect(bridge.handleUserText).toHaveBeenCalledTimes(1);
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'error',
      payload: expect.objectContaining({
        request_id: 'late-conflict-2',
        code: 'QUESTION_ANSWER_IDEMPOTENCY_CONFLICT',
        retryable: false,
      }),
    }));
  });

  test('question answer idempotency key is isolated by client session tool and answer payload', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-question-isolation', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    bridge.resolveQuestionAnswer.mockReturnValueOnce(true).mockReturnValue(false);

    await router.handle('ipad-client', {
      cc_type: 'question_answer',
      session_id: 'sess-question-isolation',
      request_id: 'question-answer-isolation',
      tool_use_id: 'ask-isolation',
      answers: { Continue: 'Yes' },
    });
    await router.handle('ipad-client', {
      cc_type: 'question_answer',
      session_id: 'sess-question-isolation',
      request_id: 'question-answer-isolation',
      tool_use_id: 'ask-isolation',
      answers: { Continue: 'No' },
    });

    expect(bridge.resolveQuestionAnswer).toHaveBeenCalledTimes(1);
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'error',
      payload: expect.objectContaining({
        request_id: 'question-answer-isolation',
        code: 'QUESTION_ANSWER_IDEMPOTENCY_CONFLICT',
      }),
    }));
  });

  test('question answer receipt cache is bounded and expires without crossing request identities', async () => {
    let now = 1_000;
    const { im, sessions, bridge, router } = createRouterHarness({
      maxQuestionAnswerReceipts: 2,
      questionAnswerReceiptTtlMs: 100,
      now: () => now,
    });
    sessions.set('sess-receipt-bound', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });
    bridge.resolveQuestionAnswer
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    const answer = requestID => ({
      cc_type: 'question_answer',
      session_id: 'sess-receipt-bound',
      request_id: requestID,
      tool_use_id: `tool-${requestID}`,
      answers: { Continue: 'Yes' },
    });

    await router.handle('ipad-client', answer('receipt-1'));
    await router.handle('ipad-client', answer('receipt-2'));
    await router.handle('ipad-client', answer('receipt-3'));
    await router.handle('ipad-client', answer('receipt-1'));
    expect(bridge.resolveQuestionAnswer).toHaveBeenCalledTimes(4);
    expect(im.messages.filter(message => (
      message.ccType === 'question_answer_ack' && message.payload.request_id === 'receipt-1'
    ))).toHaveLength(1);

    now += 101;
    await router.handle('ipad-client', answer('receipt-3'));
    expect(bridge.resolveQuestionAnswer).toHaveBeenCalledTimes(5);
  });

  test('question answer rejects wrong owner without invoking the runtime', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-question-owned', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    });

    await router.handle('iphone-client', {
      cc_type: 'question_answer',
      session_id: 'sess-question-owned',
      request_id: 'question-answer-wrong-owner',
      trace_id: 'trace-question-wrong-owner',
      tool_use_id: 'ask-owned',
      answers: { Continue: 'No' },
    });

    expect(bridge.resolveQuestionAnswer).not.toHaveBeenCalled();
    expect(im.messages).toContainEqual(expect.objectContaining({
      to: 'iphone-client',
      ccType: 'error',
      payload: expect.objectContaining({
        request_id: 'question-answer-wrong-owner',
        code: 'QUESTION_ANSWER_NOT_AUTHORIZED',
        retryable: true,
      }),
    }));
  });

  test('contains a rejected compact Promise and returns one correlated error response', async () => {
    const { im, sessions, bridge, router } = createRouterHarness();
    sessions.set('sess-compact-reject', {
      clientID: 'ipad-client',
      workspacePath: workspace,
      runtime: CLAUDE_CODE_RUNTIME_ID,
      runtimeSessionId: 'runtime-compact-reject',
      claudeSessionId: 'runtime-compact-reject',
    });
    const compactFailure = Promise.reject(new Error('compact bridge rejected'));
    bridge.handleCompact.mockReturnValue(compactFailure);

    await router.handle('ipad-client', {
      cc_type: 'compact_request',
      session_id: 'sess-compact-reject',
      request_id: 'req-compact-reject',
      trace_id: 'trace-compact-reject',
    });
    await expect(compactFailure).rejects.toThrow('compact bridge rejected');

    const responses = im.messages.filter(message => message.ccType === 'compact_response');
    expect(responses).toHaveLength(1);
    expect(responses[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-compact-reject',
      trace_id: 'trace-compact-reject',
      success: false,
      code: 'COMPACT_BRIDGE_FAILED',
    }));
  });

  test('unknown message type receives a correlated error from the shared router', async () => {
    const { im, router } = createRouterHarness();

    await expect(router.handle('ipad-client', {
      cc_type: 'future_unknown_request',
      request_id: 'req-unknown',
    })).resolves.toBe(true);

    expect(im.messages.at(-1)).toEqual({
      to: 'ipad-client',
      ccType: 'unknown_type_error',
      payload: {
        request_id: 'req-unknown',
        original_type: 'future_unknown_request',
        message: 'Unknown cc_type: future_unknown_request',
      },
    });
  });

  test.each(['restart_agent', 'upgrade_agent'])('routes %s through maintenance service', async (ccType) => {
    const { maintenanceService, router } = createRouterHarness();
    const data = { cc_type: ccType, request_id: `req-${ccType}` };

    await expect(router.handle('ipad-client', data)).resolves.toBe(true);

    expect(maintenanceService.handle).toHaveBeenCalledWith('ipad-client', data, {
      traceID: `req-${ccType}`,
    });
  });

  test('turns unexpected handler rejection into a correlated visible error', async () => {
    const maintenanceService = {
      handle: jest.fn(async () => { throw new Error('maintenance exploded'); }),
    };
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const { im, router } = createRouterHarness({ maintenanceService });

    await expect(router.handle('ipad-client', {
      cc_type: 'upgrade_agent',
      request_id: 'req-handler-failed',
      trace_id: 'trace-handler-failed',
    })).rejects.toThrow('maintenance exploded');

    expect(im.messages.at(-1)).toEqual({
      to: 'ipad-client',
      ccType: 'error',
      payload: expect.objectContaining({
        request_id: 'req-handler-failed',
        traceId: 'trace-handler-failed',
        trace_id: 'trace-handler-failed',
        type: 'agent_handler_failed',
        code: 'AGENT_HANDLER_FAILED',
        route_handler: 'agent-maintenance-service',
        route_priority: 'P2',
      }),
    });
    errorSpy.mockRestore();
  });

  test('routes an owned terminal command from the stored workspace', async () => {
    const { sessions, termBridge, router } = createRouterHarness({
      sessions: {
        'sess-terminal': {
          clientID: 'ipad-client',
          workspacePath: workspace,
          lastActiveAt: 1,
        },
      },
    });

    await expect(router.handle('ipad-client', {
      cc_type: 'terminal_command',
      request_id: 'req-terminal-command',
      session_id: 'sess-terminal',
      workspace_path: workspace,
      content: 'pwd',
      advanced_mode: true,
    }, { traceID: 'trace-terminal-command' })).resolves.toBe(true);

    expect(termBridge.handleCommand).toHaveBeenCalledWith(
      'ipad-client',
      'pwd',
      'sess-terminal',
      {
        cwd: workspace,
        requestId: 'req-terminal-command',
        traceId: 'trace-terminal-command',
        advancedMode: true,
      }
    );
    expect(sessions.get('sess-terminal').lastActiveAt).toBeGreaterThan(1);
  });

  test.each([
    [{}, 'SESSION_ID_MISSING'],
    [{ session_id: 'missing-session' }, 'SESSION_NOT_FOUND'],
  ])('rejects terminal commands without a usable session %#', async (fields, code) => {
    const { im, termBridge, router } = createRouterHarness();

    await expect(router.handle('ipad-client', {
      cc_type: 'terminal_command',
      request_id: `req-${code}`,
      content: 'pwd',
      ...fields,
    })).resolves.toBe(true);

    expect(termBridge.handleCommand).not.toHaveBeenCalled();
    expect(im.messages.at(-1)).toEqual(expect.objectContaining({
      ccType: 'terminal_output',
      payload: expect.objectContaining({
        request_id: `req-${code}`,
        code,
        exit_code: -1,
      }),
    }));
  });

  test('rejects another client and mismatched workspace before terminal execution', async () => {
    const { im, termBridge, router } = createRouterHarness({
      sessions: {
        'sess-terminal': {
          clientID: 'ipad-client',
          workspacePath: workspace,
        },
      },
    });

    await router.handle('iphone-client', {
      cc_type: 'terminal_command',
      request_id: 'req-terminal-owner',
      session_id: 'sess-terminal',
      content: 'pwd',
    });
    await router.handle('ipad-client', {
      cc_type: 'terminal_command',
      request_id: 'req-terminal-workspace',
      session_id: 'sess-terminal',
      workspace_path: os.homedir(),
      content: 'pwd',
    });

    expect(termBridge.handleCommand).not.toHaveBeenCalled();
    expect(im.messages.map(message => message.payload.code)).toEqual([
      'SESSION_FORBIDDEN',
      'SESSION_WORKSPACE_MISMATCH',
    ]);
  });

  test('routes terminal input and cancel with stable request and trace identifiers', async () => {
    const { termBridge, router } = createRouterHarness();

    await router.handle('ipad-client', {
      cc_type: 'terminal_input',
      request_id: 'req-terminal-input',
      session_id: 'sess-terminal',
      content: 'yes\n',
    }, { traceID: 'trace-terminal-input' });
    await router.handle('ipad-client', {
      cc_type: 'terminal_cancel',
      request_id: 'req-terminal-cancel',
      session_id: 'sess-terminal',
    }, { traceID: 'trace-terminal-cancel' });

    expect(termBridge.handleInput).toHaveBeenCalledWith('ipad-client', 'yes\n', 'sess-terminal', {
      requestId: 'req-terminal-input',
      traceId: 'trace-terminal-input',
    });
    expect(termBridge.handleCancel).toHaveBeenCalledWith('ipad-client', 'sess-terminal', {
      requestId: 'req-terminal-cancel',
      traceId: 'trace-terminal-cancel',
    });
  });

  test('routes client list and removal through shared handlers', async () => {
    const clientListHandler = jest.fn(async () => {});
    const clientRemoveHandler = jest.fn(async () => {});
    const pairedClientIDs = new Set(['ipad-client', 'iphone-client']);
    const { im, router } = createRouterHarness({
      pairedClientIDs,
      clientListHandler,
      clientRemoveHandler,
    });
    const listData = { cc_type: 'client_list', request_id: 'req-client-list' };
    const removeData = {
      cc_type: 'client_remove',
      request_id: 'req-client-remove',
      client_id: 'iphone-client',
    };

    await expect(router.handle('ipad-client', listData)).resolves.toBe(true);
    await expect(router.handle('ipad-client', removeData)).resolves.toBe(true);

    expect(clientListHandler).toHaveBeenCalledWith(im, 'ipad-client', listData, pairedClientIDs);
    expect(clientRemoveHandler).toHaveBeenCalledWith(
      im,
      'ipad-client',
      removeData,
      pairedClientIDs,
      expect.objectContaining({
        onClientRemoved: expect.any(Function),
      })
    );
  });

  test('reconciles unpair from canonical state without trusting client target ids', async () => {
    const pairingReconcileHandler = jest.fn(async () => ({
      ok: true,
      removedClientCount: 2,
    }));
    const { im, router } = createRouterHarness({ pairingReconcileHandler });

    await expect(router.handle('ipad-client', {
      cc_type: 'pairing_reconcile_request',
      request_id: 'req-reconcile',
      trace_id: 'trace-reconcile',
      client_ids: ['forged-target'],
    })).resolves.toBe(true);

    expect(pairingReconcileHandler).toHaveBeenCalledWith({
      from: 'ipad-client',
      requestID: 'req-reconcile',
      traceID: 'trace-reconcile',
    });
    expect(im.messages.at(-1)).toEqual({
      to: 'ipad-client',
      ccType: 'pairing_reconcile_response',
      payload: expect.objectContaining({
        request_id: 'req-reconcile',
        trace_id: 'trace-reconcile',
        status: 'ok',
        removed_client_count: 2,
      }),
    });
  });

  test('routes skill probes with registry metadata and correlation identifiers', async () => {
    const runtimeMeta = {
      id: CLAUDE_CODE_RUNTIME_ID,
      label: 'Claude Code',
      capabilities: { streaming: true },
    };
    const skillProbeHandler = jest.fn(() => ({
      ok: true,
      status: 'verified',
      skill_id: 'review',
      runtime: CLAUDE_CODE_RUNTIME_ID,
    }));
    const runtimeRegistry = {
      defaultRuntimeID: CLAUDE_CODE_RUNTIME_ID,
      status: jest.fn(() => runtimeMeta),
    };
    const { im } = createRouterHarness({ skillProbeHandler });

    const routed = createAgentMessageRouter({
      imClient: im,
      bridge: createBridge(im),
      sessions: createSessions(),
      runtime: { id: CLAUDE_CODE_RUNTIME_ID },
      fileService: {},
      termBridge: {},
      config: { agentUserID: 'agent-test' },
      runtimeRegistry,
      skillProbeHandler,
    });
    await expect(routed.handle('ipad-client', {
      cc_type: 'skill_probe_request',
      request_id: 'req-skill-probe',
      trace_id: 'trace-skill-probe',
      skill_id: 'review',
      trigger: '/review',
    })).resolves.toBe(true);

    expect(skillProbeHandler).toHaveBeenCalledWith({
      skillID: 'review',
      trigger: '/review',
      runtimeMeta,
    });
    expect(im.messages.at(-1)).toEqual(expect.objectContaining({
      ccType: 'skill_probe_response',
      payload: expect.objectContaining({
        request_id: 'req-skill-probe',
        traceId: 'trace-skill-probe',
        trace_id: 'trace-skill-probe',
        status: 'verified',
        skill_id: 'review',
      }),
    }));
  });

  test.each([
    ['file_tree_request', 'handleTreeRequest'],
    ['file_read_request', 'handleReadRequest'],
    ['file_download_request', 'handleDownloadRequest'],
    ['file_search_request', 'handleSearchRequest'],
    ['file_mkdir_request', 'handleMkdirRequest'],
  ])('routes owned %s with the restricted workspace constraint', async (ccType, method) => {
    const { fileService, router } = createRouterHarness({
      sessions: {
        'sess-files': {
          clientID: 'ipad-client',
          workspacePath: workspace,
          workspaceRestricted: true,
        },
      },
    });
    const data = {
      cc_type: ccType,
      request_id: `req-${ccType}`,
      session_id: 'sess-files',
    };

    await expect(router.handle('ipad-client', data)).resolves.toBe(true);

    expect(fileService[method]).toHaveBeenCalledWith(
      'ipad-client',
      data,
      { workspacePath: workspace }
    );
  });

  test('rejects another client file request before calling the file service', async () => {
    const { im, fileService, router } = createRouterHarness({
      sessions: {
        'sess-files': {
          clientID: 'ipad-client',
          workspacePath: workspace,
          workspaceRestricted: true,
        },
      },
    });

    await expect(router.handle('iphone-client', {
      cc_type: 'file_read_request',
      request_id: 'req-wrong-owner',
      session_id: 'sess-files',
    })).resolves.toBe(true);

    expect(fileService.handleReadRequest).not.toHaveBeenCalled();
    expect(im.messages).toContainEqual(expect.objectContaining({
      to: 'iphone-client',
      ccType: 'file_read_response',
      payload: {
        request_id: 'req-wrong-owner',
        error: 'Access denied',
      },
    }));
  });

  test('routes explicit server-scoped file requests without a workspace constraint', async () => {
    const { fileService, router } = createRouterHarness();
    const data = {
      cc_type: 'file_tree_request',
      request_id: 'req-server-files',
      file_scope: 'server',
    };

    await expect(router.handle('studio-client', data)).resolves.toBe(true);

    expect(fileService.handleTreeRequest).toHaveBeenCalledWith('studio-client', data, null);
  });

  test('routes permission responses back to the pending file operation', async () => {
    const { fileService, router } = createRouterHarness();
    const data = {
      cc_type: 'permission_response',
      request_id: 'req-file-permission',
      approved: true,
    };

    await expect(router.handle('ipad-client', data)).resolves.toBe(true);

    expect(fileService.handlePermissionResponse).toHaveBeenCalledWith(data, 'ipad-client');
  });

  test('routes workspace_list_request with stable Agent identity and recent workspaces', async () => {
    const { im, router } = createRouterHarness({
      sessions: {
        'session-workspace': {
          workspacePath: workspace,
          createdAt: 100,
          lastActiveAt: 200,
        },
      },
      workspaceDiscoveryOptions: {
        homeDir: os.homedir(),
        configuredWorkspaces: [],
      },
    });

    await expect(router.handle('studio-client', {
      cc_type: 'workspace_list_request',
      request_id: 'req-workspaces',
      limit: 25,
    })).resolves.toBe(true);

    expect(im.messages).toContainEqual(expect.objectContaining({
      to: 'studio-client',
      ccType: 'workspace_list_response',
      payload: expect.objectContaining({
        request_id: 'req-workspaces',
        agent_id: 'agent-test',
        client_id: 'studio-client',
        version: 1,
        workspaces: [expect.objectContaining({
          path: workspace,
          kind: 'recent',
          lastUsedAt: 200,
          exists: true,
        })],
      }),
    }));
  });

  test('routes agent_probe_request through shared probe handler with immediate agent_received progress', async () => {
    const { im, router } = createRouterHarness({ runtime: createProbeRuntime() });

    await expect(router.handle('android-client', {
      cc_type: 'agent_probe_request',
      request_id: 'req-probe',
      probe_id: 'probe-router',
      trace: 'trace-router',
    })).resolves.toBe(true);

    expect(im.messages.map(message => message.ccType)).toEqual([
      'agent_probe_progress',
      'agent_probe_progress',
      'agent_probe_progress',
      'agent_probe_result',
    ]);
    expect(im.messages[0]).toEqual(expect.objectContaining({
      to: 'android-client',
      ccType: 'agent_probe_progress',
      payload: expect.objectContaining({
        probe_id: 'probe-router',
        request_id: 'req-probe',
        trace: 'trace-router',
        agent_id: 'agent-test',
        client_id: 'android-client',
        stage: 'agent_received',
        status: 'ok',
        last_stage: 'agent_received',
      }),
    }));
    expect(im.messages.at(-1)).toEqual(expect.objectContaining({
      to: 'android-client',
      ccType: 'agent_probe_result',
      payload: expect.objectContaining({
        probe_id: 'probe-router',
        request_id: 'req-probe',
        trace: 'trace-router',
        agent_id: 'agent-test',
        client_id: 'android-client',
        success: true,
        stage: 'done',
        status: 'ok',
        last_stage: 'model_reply',
      }),
    }));
  });

  test('routes capability_probe_request with grouped capabilities and trace identifiers', async () => {
    const { im, router } = createRouterHarness();

    await expect(router.handle('android-client', {
      cc_type: 'capability_probe_request',
      request_id: 'req-capability',
      trace_id: 'trace-capability',
    })).resolves.toBe(true);

    expect(im.messages).toContainEqual(expect.objectContaining({
      to: 'android-client',
      ccType: 'capability_probe_response',
      payload: expect.objectContaining({
        request_id: 'req-capability',
        agent_id: 'agent-test',
        client_id: 'android-client',
        traceId: 'trace-capability',
        trace_id: 'trace-capability',
        protocolVersion: 2,
        protocol_version: 2,
        capabilities: expect.objectContaining({
          file: expect.objectContaining({ read: true, download: true }),
          shell: expect.objectContaining({ terminal_basic: true }),
          agent: expect.objectContaining({ server_meta: true, capability_probe: true }),
          session: expect.objectContaining({ create: true, sync: true }),
        }),
        runtime_probe: expect.objectContaining({
          version: 1,
          count: 1,
        }),
        capability_probe_complete: true,
      }),
    }));
    const response = im.messages.find(message => (
      message.ccType === 'capability_probe_response'
      && message.payload.request_id === 'req-capability'
    ));
    expect(response.payload.runtime_probe).not.toHaveProperty('runtimes');
  });

  test('waits for capability response send failure and logs correlation fields', async () => {
    const { im, router } = createRouterHarness();
    const sendError = Object.assign(new Error('budget too small'), {
      code: 'IM_CAPABILITY_PROBE_FAILURE_TOO_LARGE',
      request_id: 'req-capability-failed',
      trace_id: 'trace-capability-failed',
      agent_version: '0.8.test',
      protocol_version: 2,
      minimum_bytes: 260,
      max_bytes: 128,
    });
    im.sendCustomMessage.mockRejectedValueOnce(sendError);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(router.handle('android-client', {
      cc_type: 'capability_probe_request',
      request_id: 'req-capability-failed',
      trace_id: 'trace-capability-failed',
    })).resolves.toBe(true);

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        'request_id=req-capability-failed trace_id=trace-capability-failed'
      ),
      expect.any(String)
    );
    expect(errorSpy.mock.calls[0][0]).toContain('minimum_bytes=260 max_bytes=128');
    errorSpy.mockRestore();
  });

  test('capability probe waits for the bounded PTY probe and returns its live result', async () => {
    let ready = false;
    const workspacePtyManager = {
      ready: jest.fn(async () => {
        await new Promise(resolve => setImmediate(resolve));
        ready = true;
        return {
          terminal_workspace_pty: true,
          terminal_workspace_pty_status: 'available',
          terminal_workspace_pty_reason: '',
        };
      }),
      capability: jest.fn(() => ({
        terminal_workspace_pty: ready,
        terminal_workspace_pty_status: ready ? 'available' : 'unavailable',
        terminal_workspace_pty_reason: ready ? '' : 'node_pty_probe_pending',
      })),
    };
    const { im, router } = createRouterHarness({ workspacePtyManager });

    await router.handle('android-client', {
      cc_type: 'capability_probe_request',
      request_id: 'req-pty-live',
      trace_id: 'trace-pty-live',
    });

    expect(workspacePtyManager.ready).toHaveBeenCalledTimes(1);
    expect(im.messages).toContainEqual(expect.objectContaining({
      ccType: 'capability_probe_response',
      payload: expect.objectContaining({
        request_id: 'req-pty-live',
        terminal_workspace_pty_status: 'available',
        capability_map: expect.objectContaining({
          terminal_workspace_pty: true,
        }),
      }),
    }));
  });
});
