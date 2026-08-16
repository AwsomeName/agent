const os = require('os');
const fs = require('fs');
const path = require('path');
const {
  handleUserTextMessage,
  isTerminalUserTextGuardDrop,
  sendDroppedUserTextFinalError,
} = require('../src/user-text-route');
const { PERMISSION_ACTIONS, PERMISSION_MODES } = require('../src/constants');
const { CLAUDE_CODE_RUNTIME_ID } = require('../src/runtimes');
const { workspaceID } = require('../src/workspace-discovery');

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
    userID: 'agent-test',
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

function createBridge() {
  return {
    handleUserText: jest.fn(async () => {}),
  };
}

function baseArgs(overrides = {}) {
  const workspacePath = path.join(os.homedir(), 'Desktop');
  const sessions = createSessions({
    'sess-1': {
      id: 'sess-1',
      clientID: 'client-1',
      workspacePath,
      workspaceRestricted: false,
      runtime: CLAUDE_CODE_RUNTIME_ID,
    },
  });
  return {
    from: 'client-1',
    data: {
      cc_type: 'user_text',
      session_id: 'sess-1',
      request_id: 'req-1',
      content: 'hello',
    },
    imClient: createMockIM(),
    bridge: createBridge(),
    sessions,
    runtime: { id: CLAUDE_CODE_RUNTIME_ID },
    sessionsWithTitles: new Set(),
    tempFiles: new Set(),
    traceID: 'trace-1',
    ...overrides,
  };
}

describe('expired user_text terminal response', () => {
  test.each([
    ['startup_replay', 'USER_TEXT_STARTUP_REPLAY'],
    ['stale_request', 'USER_TEXT_STALE_REQUEST'],
  ])('returns a correlated final error for %s', async (reason, code) => {
    const imClient = createMockIM();
    const data = {
      cc_type: 'user_text',
      session_id: 'sess-expired',
      request_id: 'req-expired',
      trace_id: 'trace-expired',
      msg_id: 'msg-expired',
      content: 'must not run',
    };

    await expect(sendDroppedUserTextFinalError({
      from: 'client-1',
      data,
      guard: { drop: true, reason },
      imClient,
    })).resolves.toBe(true);

    expect(imClient.messages).toEqual([{
      to: 'client-1',
      ccType: 'stream_end',
      payload: expect.objectContaining({
        msg_id: 'msg-expired',
        session_id: 'sess-expired',
        request_id: 'req-expired',
        trace_id: 'trace-expired',
        traceId: 'trace-expired',
        exit_code: 1,
        final_state: 'final_error',
        code,
        retryable: true,
      }),
    }]);
  });

  test('does not turn duplicate or non-user_text drops into generation terminal events', async () => {
    const imClient = createMockIM();

    expect(isTerminalUserTextGuardDrop(
      { cc_type: 'user_text' },
      { drop: true, reason: 'duplicate_request' }
    )).toBe(false);
    await expect(sendDroppedUserTextFinalError({
      from: 'client-1',
      data: { cc_type: 'session_sync_request', request_id: 'sync-old' },
      guard: { drop: true, reason: 'stale_request' },
      imClient,
    })).resolves.toBe(false);
    expect(imClient.messages).toEqual([]);
  });
});

describe('handleUserTextMessage', () => {
  test('defaults missing permissions to auto_all before calling bridge', async () => {
    const args = baseArgs();

    await handleUserTextMessage(args);

    expect(args.bridge.handleUserText).toHaveBeenCalledTimes(1);
    const [, content, sessionID, options] = args.bridge.handleUserText.mock.calls[0];
    expect(content).toBe('hello');
    expect(sessionID).toBe('sess-1');
    expect(options).toMatchObject({
      cwd: path.join(os.homedir(), 'Desktop'),
      runtime: CLAUDE_CODE_RUNTIME_ID,
      runtimeSessionId: null,
      claudeSessionId: null,
      workspaceRestricted: false,
      imagePaths: [],
      requestId: 'req-1',
      traceId: 'trace-1',
      permissions: {
        defaultMode: PERMISSION_MODES.AUTO_ALL,
        fileRead: PERMISSION_ACTIONS.AUTO_ALLOW,
        fileEdit: PERMISSION_ACTIONS.AUTO_ALLOW,
        codeExec: PERMISSION_ACTIONS.AUTO_ALLOW,
      },
    });
  });

  test('keeps explicit confirm_every strict', async () => {
    const args = baseArgs({
      data: {
        cc_type: 'user_text',
        session_id: 'sess-1',
        request_id: 'req-confirm',
        content: 'edit file',
        permissions: { default_mode: PERMISSION_MODES.CONFIRM_EVERY },
      },
    });

    await handleUserTextMessage(args);

    const options = args.bridge.handleUserText.mock.calls[0][3];
    expect(options.permissions).toEqual({
      defaultMode: PERMISSION_MODES.CONFIRM_EVERY,
      fileRead: PERMISSION_ACTIONS.CONFIRM,
      fileEdit: PERMISSION_ACTIONS.CONFIRM,
      codeExec: PERMISSION_ACTIONS.CONFIRM,
    });
  });

  test('passes runtime session id as claudeSessionId for resume', async () => {
    const args = baseArgs({
      sessions: createSessions({
        'sess-1': {
          id: 'sess-1',
          clientID: 'client-1',
          workspacePath: path.join(os.homedir(), 'Desktop'),
          runtime: CLAUDE_CODE_RUNTIME_ID,
          runtimeSessionId: 'claude-runtime-1',
        },
      }),
    });

    await handleUserTextMessage(args);

    const options = args.bridge.handleUserText.mock.calls[0][3];
    expect(options.runtimeSessionId).toBe('claude-runtime-1');
    expect(options.claudeSessionId).toBe('claude-runtime-1');
  });

  test('passes session-level codex runtime variant to bridge', async () => {
    const args = baseArgs({
      sessions: createSessions({
        'sess-1': {
          id: 'sess-1',
          clientID: 'client-1',
          workspacePath: path.join(os.homedir(), 'Desktop'),
          runtime: 'codex_cli_direct',
        },
      }),
    });

    await handleUserTextMessage(args);

    const options = args.bridge.handleUserText.mock.calls[0][3];
    expect(options.runtime).toBe('codex_cli_direct');
    expect(options.cwd).toBe(path.join(os.homedir(), 'Desktop'));
  });


  test('stores new runtime session id from bridge callback', async () => {
    const args = baseArgs();

    await handleUserTextMessage(args);

    const options = args.bridge.handleUserText.mock.calls[0][3];
    options.onRuntimeSessionId('claude-runtime-2');
    expect(args.sessions.get('sess-1').runtimeSessionId).toBe('claude-runtime-2');
    expect(args.sessions.get('sess-1').claudeSessionId).toBe('claude-runtime-2');
  });

  test('rejects wrong client owner before bridge call', async () => {
    const args = baseArgs({ from: 'client-2' });

    await handleUserTextMessage(args);

    expect(args.bridge.handleUserText).not.toHaveBeenCalled();
    expect(args.imClient.messages).toContainEqual(expect.objectContaining({
      to: 'client-2',
      ccType: 'error',
      payload: expect.objectContaining({
        type: 'user_text',
        session_id: 'sess-1',
        message: 'Not your session',
      }),
    }));
  });

  test('missing session sends stream_end and does not call bridge', async () => {
    const args = baseArgs({
      sessions: createSessions(),
      data: {
        cc_type: 'user_text',
        session_id: 'missing-session',
        request_id: 'req-missing',
        content: 'hello',
      },
    });

    await handleUserTextMessage(args);

    expect(args.bridge.handleUserText).not.toHaveBeenCalled();
    expect(args.imClient.messages).toContainEqual(expect.objectContaining({
      to: 'client-1',
      ccType: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-missing',
        session_id: 'missing-session',
        final_state: 'final_error',
        code: 'SESSION_NOT_FOUND',
      }),
    }));
  });

  test('pending runtime sends one correlated final stream_end without starting the bridge', async () => {
    const args = baseArgs({
      data: {
        cc_type: 'user_text',
        session_id: 'sess-1',
        msg_id: 'msg-pending',
        request_id: 'req-pending',
        trace_id: 'trace-pending',
        content: 'hello',
      },
    });
    args.bridge.runtimeRegistry = {
      availability: jest.fn(() => ({
        ok: false,
        pending: true,
        code: 'RUNTIME_STATUS_PENDING',
        message: 'Runtime discovery is still running',
      })),
      get: jest.fn(() => null),
    };

    await handleUserTextMessage(args);

    expect(args.bridge.handleUserText).not.toHaveBeenCalled();
    expect(args.imClient.messages.filter(message => message.ccType === 'stream_end')).toEqual([
      expect.objectContaining({
        to: 'client-1',
        payload: expect.objectContaining({
          msg_id: 'msg-pending',
          request_id: 'req-pending',
          session_id: 'sess-1',
          trace_id: 'trace-1',
          traceId: 'trace-1',
          final_state: 'final_error',
          code: 'RUNTIME_STATUS_PENDING',
        }),
      }),
    ]);
    expect(args.imClient.messages.some(message => message.ccType === 'error')).toBe(false);
  });

  test('next user_text runs after Registry refresh makes the session runtime available', async () => {
    const args = baseArgs();
    let ready = false;
    args.bridge.runtimeRegistry = {
      availability: jest.fn(() => ready
        ? { ok: true, pending: false, code: '', message: '' }
        : {
          ok: false,
          pending: true,
          code: 'RUNTIME_STATUS_PENDING',
          message: 'Runtime discovery is still running',
        }),
      get: jest.fn(() => (ready ? { id: CLAUDE_CODE_RUNTIME_ID } : null)),
    };

    await handleUserTextMessage(args);
    ready = true;
    await handleUserTextMessage({
      ...args,
      data: { ...args.data, request_id: 'req-ready', msg_id: 'msg-ready' },
    });

    expect(args.bridge.handleUserText).toHaveBeenCalledTimes(1);
    expect(args.bridge.handleUserText).toHaveBeenCalledWith(
      'client-1',
      'hello',
      'sess-1',
      expect.objectContaining({ runtime: CLAUDE_CODE_RUNTIME_ID, requestId: 'req-ready' })
    );
  });

  test('remote workspace re-reads live Session and canonicalizes cwd immediately before bridge', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-live-session-'));
    const link = `${root}-link`;
    fs.symlinkSync(root, link);
    const canonical = await fs.promises.realpath(root);
    const liveSession = {
      id: 'sess-live',
      clientID: 'client-1',
      workspaceID: workspaceID(canonical),
      workspacePath: canonical,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
      runtime: CLAUDE_CODE_RUNTIME_ID,
    };
    const sessions = createSessions({ 'sess-live': liveSession });
    const args = baseArgs({
      sessions,
      data: {
        cc_type: 'user_text',
        session_id: 'sess-live',
        request_id: 'req-live',
        trace_id: 'trace-live',
        agent_id: 'agent-test',
        workspace_id: workspaceID(canonical),
        workspace_path: canonical,
        project_mode: 'remote_workspace',
        content: 'pwd',
      },
    });

    await handleUserTextMessage(args);

    expect(sessions.get.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(args.bridge.handleUserText).toHaveBeenCalledWith(
      'client-1',
      'pwd',
      'sess-live',
      expect.objectContaining({
        cwd: canonical,
        workspaceRestricted: true,
      })
    );
    fs.rmSync(link, { force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('remote workspace owner revocation before bridge invocation fails closed', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-live-revoke-'));
    const canonical = await fs.promises.realpath(root);
    const initial = {
      id: 'sess-live-revoke',
      clientID: 'client-1',
      workspaceID: workspaceID(canonical),
      workspacePath: canonical,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
      runtime: CLAUDE_CODE_RUNTIME_ID,
    };
    let reads = 0;
    const sessions = {
      get: jest.fn(() => {
        reads += 1;
        return reads === 1 ? initial : { ...initial, clientID: 'client-2' };
      }),
      set: jest.fn(),
    };
    const args = baseArgs({
      sessions,
      pairedClientIDs: new Set(['client-1']),
      data: {
        cc_type: 'user_text',
        session_id: 'sess-live-revoke',
        request_id: 'req-live-revoke',
        trace_id: 'trace-live-revoke',
        agent_id: 'agent-test',
        workspace_id: workspaceID(canonical),
        workspace_path: canonical,
        project_mode: 'remote_workspace',
        content: 'pwd',
      },
    });

    await handleUserTextMessage(args);

    expect(args.bridge.handleUserText).not.toHaveBeenCalled();
    expect(args.imClient.messages.filter(item => item.ccType === 'stream_end')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          request_id: 'req-live-revoke',
          session_id: 'sess-live-revoke',
          trace_id: 'trace-1',
          code: 'SESSION_AUTHORIZATION_CHANGED',
        }),
      }),
    ]);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.each([
    ['unavailable', { ok: false, pending: false, code: 'RUNTIME_UNAVAILABLE', message: 'Runtime binary missing' }, 'RUNTIME_UNAVAILABLE'],
    ['unsupported', { ok: false, pending: false, code: 'UNSUPPORTED_RUNTIME', message: 'Unsupported runtime' }, 'UNSUPPORTED_RUNTIME'],
    ['instance missing', { ok: true, pending: false, code: '', message: '' }, 'RUNTIME_INSTANCE_UNAVAILABLE'],
  ])('%s runtime state sends one concrete final stream_end', async (_name, availability, expectedCode) => {
    const args = baseArgs({
      data: {
        cc_type: 'user_text',
        session_id: 'sess-1',
        msg_id: `msg-${expectedCode}`,
        request_id: `req-${expectedCode}`,
        content: 'hello',
      },
    });
    args.bridge.runtimeRegistry = {
      availability: jest.fn(() => availability),
      get: jest.fn(() => null),
    };

    await handleUserTextMessage(args);

    expect(args.bridge.handleUserText).not.toHaveBeenCalled();
    expect(args.imClient.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(args.imClient.messages[0]).toEqual(expect.objectContaining({
      ccType: 'stream_end',
      payload: expect.objectContaining({
        request_id: `req-${expectedCode}`,
        session_id: 'sess-1',
        code: expectedCode,
        final_state: 'final_error',
      }),
    }));
  });
});
