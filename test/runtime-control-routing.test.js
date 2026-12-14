const { RuntimeBridge } = require('../src/runtime-bridge');
const { ClaudeBridge } = require('../src/claude-bridge');
const { resolveSessionControlContext } = require('../src/session-control-route');

function concreteBridge() {
  return {
    handleUserText: jest.fn(() => new Promise(() => {})),
    handleCompact: jest.fn(() => new Promise(() => {})),
    resolveToolApproval: jest.fn(() => true),
    resolveQuestionAnswer: jest.fn(() => true),
    cancelGeneration: jest.fn(() => true),
    getActiveTurn: jest.fn((sessionID, from) => ({
      session_id: sessionID,
      request_id: `request-${sessionID}`,
      owner: from,
    })),
  };
}

function runtime(id, bridge) {
  return {
    id,
    createBridge: jest.fn(() => bridge),
  };
}

describe('runtime control routing', () => {
  test('routes approval answer and cancel to the session-bound bridge only', async () => {
    const bridgeA = concreteBridge();
    const bridgeB = concreteBridge();
    const runtimeA = runtime('runtime-a', bridgeA);
    const runtimeB = runtime('runtime-b', bridgeB);
    const bridge = new RuntimeBridge({}, { runtime: runtimeA });

    bridge.handleUserText('client', 'a', 'session-a', { runtime: runtimeA });
    bridge.handleUserText('client', 'b', 'session-b', { runtime: runtimeB });

    const approval = {
      type: 'tool_approval',
      sessionID: 'session-a',
      runtimeID: 'runtime-a',
      from: 'client',
      controlID: 'call-001',
    };
    await expect(bridge.resolveToolApproval(approval, true)).resolves.toEqual(
      expect.objectContaining({ ok: true, delivered: true })
    );
    expect(bridgeA.resolveToolApproval).toHaveBeenCalledWith(
      'call-001',
      true,
      'client',
      'session-a'
    );
    expect(bridgeB.resolveToolApproval).not.toHaveBeenCalled();

    const answer = {
      type: 'question_answer',
      sessionID: 'session-b',
      runtimeID: 'runtime-b',
      from: 'client',
      controlID: 'call-001',
    };
    await expect(bridge.resolveQuestionAnswer(answer, { Continue: 'Yes' })).resolves.toEqual(
      expect.objectContaining({ ok: true, delivered: true })
    );
    expect(bridgeB.resolveQuestionAnswer).toHaveBeenCalledWith(
      'call-001',
      { Continue: 'Yes' },
      'client',
      'session-b'
    );
    expect(bridgeA.resolveQuestionAnswer).not.toHaveBeenCalled();

    await expect(bridge.cancelGeneration({
      type: 'cancel',
      sessionID: 'session-a',
      runtimeID: 'runtime-a',
      from: 'client',
      requestID: 'cancel-a',
      targetRequestID: 'request-a',
      runtimeSessionID: 'runtime-session-a',
      requestedRuntimeSessionID: 'runtime-session-a',
      traceID: 'trace-a',
    })).resolves.toEqual(expect.objectContaining({ ok: true, delivered: true }));
    expect(bridgeA.cancelGeneration).toHaveBeenCalledWith('session-a', 'client', {
      cancelRequestID: 'cancel-a',
      targetRequestID: 'request-a',
      runtimeSessionID: 'runtime-session-a',
      requestedRuntimeSessionID: 'runtime-session-a',
      traceID: 'trace-a',
    });
    expect(bridgeB.cancelGeneration).not.toHaveBeenCalled();
  });

  test('projects active turn only from the currently bound concrete bridge', () => {
    const bridgeA = concreteBridge();
    const bridgeB = concreteBridge();
    const runtimeA = runtime('runtime-a', bridgeA);
    const runtimeB = runtime('runtime-b', bridgeB);
    const bridge = new RuntimeBridge({}, { runtime: runtimeA });
    bridge.handleUserText('client', 'a', 'session-a', { runtime: runtimeA });
    bridge.handleUserText('client', 'b', 'session-b', { runtime: runtimeB });

    expect(bridge.getActiveTurn({
      sessionID: 'session-a',
      runtimeID: 'runtime-a',
      from: 'client',
    })).toEqual(expect.objectContaining({
      session_id: 'session-a',
      request_id: 'request-session-a',
      owner: 'client',
    }));
    expect(bridge.getActiveTurn({
      sessionID: 'session-a',
      runtimeID: 'runtime-b',
      from: 'client',
    })).toBeNull();
    expect(bridgeB.getActiveTurn).not.toHaveBeenCalledWith('session-a', 'client');
  });

  test('rejects a control context whose runtime does not match the session binding', async () => {
    const bridgeA = concreteBridge();
    const runtimeA = runtime('runtime-a', bridgeA);
    const bridge = new RuntimeBridge({}, { runtime: runtimeA });
    bridge.handleUserText('client', 'a', 'session-a', { runtime: runtimeA });

    await expect(bridge.resolveToolApproval({
      sessionID: 'session-a',
      runtimeID: 'runtime-b',
      from: 'client',
      controlID: 'call-001',
    }, true)).resolves.toEqual(expect.objectContaining({
      ok: false,
      code: 'CONTROL_RUNTIME_MISMATCH',
    }));
    expect(bridgeA.resolveToolApproval).not.toHaveBeenCalled();
  });

  test('keeps an active session on its original bridge across runtime refreshes', () => {
    const firstBridge = concreteBridge();
    const secondBridge = concreteBridge();
    const firstRuntime = {
      ...runtime('runtime-a', firstBridge),
      _registryBridgeKey: 'runtime-a-v1',
    };
    const secondRuntime = {
      ...runtime('runtime-a', secondBridge),
      _registryBridgeKey: 'runtime-a-v2',
    };
    let currentRuntime = firstRuntime;
    const runtimeRegistry = {
      defaultRuntimeID: 'runtime-a',
      get: jest.fn(() => currentRuntime),
    };
    const bridge = new RuntimeBridge({}, { runtimeRegistry });
    bridge.handleUserText('client', 'before', 'session-old', { runtime: 'runtime-a' });
    currentRuntime = secondRuntime;
    bridge.handleUserText('client', 'after', 'session-new', { runtime: 'runtime-a' });

    bridge.cancelGeneration({
      sessionID: 'session-old',
      runtimeID: 'runtime-a',
      from: 'client',
    });
    bridge.cancelGeneration({
      sessionID: 'session-new',
      runtimeID: 'runtime-a',
      from: 'client',
    });

    expect(firstBridge.cancelGeneration).toHaveBeenCalledWith(
      'session-old',
      'client',
      expect.objectContaining({ targetRequestID: '' })
    );
    expect(secondBridge.cancelGeneration).toHaveBeenCalledWith(
      'session-new',
      'client',
      expect.objectContaining({ targetRequestID: '' })
    );
  });

  test('same-session re-entry after refresh remains pinned to the old active bridge', async () => {
    const pendingTurns = [];
    const firstBridge = concreteBridge();
    firstBridge.handleUserText.mockImplementation(() => new Promise(resolve => {
      pendingTurns.push(resolve);
    }));
    const secondBridge = concreteBridge();
    const firstRuntime = {
      ...runtime('runtime-a', firstBridge),
      _registryBridgeKey: 'runtime-a-v1',
    };
    const secondRuntime = {
      ...runtime('runtime-a', secondBridge),
      _registryBridgeKey: 'runtime-a-v2',
    };
    let currentRuntime = firstRuntime;
    const runtimeRegistry = {
      defaultRuntimeID: 'runtime-a',
      get: jest.fn(() => currentRuntime),
    };
    const bridge = new RuntimeBridge({}, { runtimeRegistry });

    const firstTurn = bridge.handleUserText('client', 'before', 'session-shared', {
      runtime: 'runtime-a',
    });
    currentRuntime = secondRuntime;
    const reenteredTurn = bridge.handleUserText('client', 'after', 'session-shared', {
      runtime: 'runtime-a',
    });

    expect(firstBridge.handleUserText).toHaveBeenCalledTimes(2);
    expect(secondBridge.handleUserText).not.toHaveBeenCalled();

    await expect(bridge.resolveToolApproval({
      type: 'tool_approval',
      sessionID: 'session-shared',
      runtimeID: 'runtime-a',
      from: 'client',
      controlID: 'call-shared',
    }, true)).resolves.toEqual(expect.objectContaining({ ok: true }));
    expect(firstBridge.resolveToolApproval).toHaveBeenCalledTimes(1);
    expect(secondBridge.resolveToolApproval).not.toHaveBeenCalled();

    for (const resolve of pendingTurns) resolve();
    await Promise.all([firstTurn, reenteredTurn]);

    bridge.handleUserText('client', 'next turn', 'session-shared', {
      runtime: 'runtime-a',
    });
    expect(secondBridge.handleUserText).toHaveBeenCalledTimes(1);
  });

  test('late question answer reaches the historical Bridge after the original turn releases its active binding', async () => {
    const historicalBridge = concreteBridge();
    historicalBridge.handleUserText.mockResolvedValue(undefined);
    historicalBridge.resolveQuestionAnswer.mockReturnValue({
      ok: false,
      delivered: false,
      code: 'QUESTION_ANSWER_EXPIRED',
      fallback_action: 'start_new_turn',
    });
    const runtimeA = runtime('runtime-a', historicalBridge);
    const bridge = new RuntimeBridge({}, { runtime: runtimeA });

    await bridge.handleUserText('client', 'before timeout', 'session-a', { runtime: runtimeA });
    expect(bridge.getActiveTurn({
      sessionID: 'session-a', runtimeID: 'runtime-a', from: 'client',
    })).toBeNull();
    const context = {
      type: 'question_answer',
      sessionID: 'session-a',
      runtimeID: 'runtime-a',
      from: 'client',
      requestID: 'late-answer-1',
      controlID: 'ask-expired-1',
    };

    expect(bridge.hasQuestionAnswerRoute(context)).toBe(true);
    await expect(bridge.resolveQuestionAnswer(context, { Continue: 'Yes' })).resolves.toEqual(
      expect.objectContaining({ code: 'QUESTION_ANSWER_EXPIRED' })
    );
    expect(historicalBridge.resolveQuestionAnswer).toHaveBeenCalledWith(
      'ask-expired-1',
      { Continue: 'Yes' },
      'client',
      'session-a',
      { requestID: 'late-answer-1', traceID: '' }
    );
  });

  test('builds runtime authority from SessionStore and rejects missing or foreign sessions', () => {
    const session = {
      clientID: 'client',
      runtime: 'runtime-a',
      runtimeSessionId: 'native-a',
    };
    const sessions = { get: jest.fn(id => id === 'session-a' ? session : null) };

    expect(resolveSessionControlContext({
      sessions,
      from: 'client',
      data: { session_id: 'session-a', request_id: 'request-a' },
      type: 'cancel',
    })).toEqual({
      ok: true,
      context: expect.objectContaining({
        sessionID: 'session-a',
        runtimeID: 'runtime-a',
        runtimeSessionID: 'native-a',
        from: 'client',
      }),
    });
    expect(resolveSessionControlContext({
      sessions,
      from: 'client',
      data: {},
      type: 'cancel',
    })).toEqual(expect.objectContaining({ ok: false, code: 'CONTROL_SESSION_ID_REQUIRED' }));
    expect(resolveSessionControlContext({
      sessions,
      from: 'other-client',
      data: { session_id: 'session-a' },
      type: 'cancel',
    })).toEqual(expect.objectContaining({ ok: false, code: 'CONTROL_SESSION_OWNER_MISMATCH' }));
  });

  test('Claude Runtime permission requests with the same App tool id remain isolated by session', async () => {
    const bridge = new ClaudeBridge({ sendCustomMessage: jest.fn() });
    const keyA = bridge._controlKey('session-a', 'call-001');
    const keyB = bridge._controlKey('session-b', 'call-001');
    const writesA = [];
    const writesB = [];
    bridge._activeProcesses.set('message-a', {
      proc: { stdin: { writable: true, write: jest.fn(line => writesA.push(JSON.parse(line))) } },
    });
    bridge._activeProcesses.set('message-b', {
      proc: { stdin: { writable: true, write: jest.fn(line => writesB.push(JSON.parse(line))) } },
    });
    bridge._pendingPermissionRequests.set(keyA, {
      requestId: 'runtime-request-a',
      msgID: 'message-a',
      replyTo: 'client',
      sessionID: 'session-a',
      toolUseID: 'call-001',
      runtimeToolID: 'runtime-tool-a',
    });
    bridge._pendingPermissionRequests.set(keyB, {
      requestId: 'runtime-request-b',
      msgID: 'message-b',
      replyTo: 'client',
      sessionID: 'session-b',
      toolUseID: 'call-001',
      runtimeToolID: 'runtime-tool-b',
    });

    await expect(bridge.resolveToolApproval(
      'call-001',
      true,
      'client',
      'session-a'
    )).resolves.toEqual(expect.objectContaining({ ok: true }));
    expect(bridge._pendingPermissionRequests.has(keyA)).toBe(false);
    expect(bridge._pendingPermissionRequests.has(keyB)).toBe(true);
    expect(writesA).toHaveLength(1);
    expect(writesB).toHaveLength(0);
  });
});
