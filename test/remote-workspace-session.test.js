const fs = require('fs');
const os = require('os');
const path = require('path');

const { createAgentMessageRouter } = require('../src/agent-message-router');
const {
  handleSessionCreate,
  handleSessionSync,
  handleSessionUpdateSettings,
} = require('../src/session-handler');
const { SessionStore } = require('../src/session-store');
const { handleUserTextMessage } = require('../src/user-text-route');
const { handleWorkspaceListRequest, workspaceID } = require('../src/workspace-discovery');

function createMemorySessions(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    get: jest.fn(id => data.get(id)),
    set: jest.fn((id, value) => {
      data.set(id, value);
      return true;
    }),
    delete: jest.fn(id => data.delete(id)),
    getAll: jest.fn(() => Object.fromEntries(data.entries())),
  };
}

function createMockIM(userID = 'agent-config-id') {
  const messages = [];
  return {
    userID,
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

function readyRuntimeRegistry() {
  return {
    defaultRuntimeID: 'claude_code',
    availability: jest.fn(() => ({ ok: true })),
    get: jest.fn(() => ({ id: 'claude_code' })),
  };
}

function remoteRequest(workspacePath, overrides = {}) {
  return {
    cc_type: 'session_create',
    request_id: 'req-remote-1',
    session_id: 'sess-remote-1',
    workspace_id: workspaceID(workspacePath),
    workspace_path: workspacePath,
    workspace_restricted: true,
    project_mode: 'remote_workspace',
    runtime: 'claude_code',
    ...overrides,
  };
}

describe('remote workspace session contract', () => {
  let root;
  let workspace;
  let workspaceLink;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.homedir(), '.chatcc-remote-workspace-test-'));
    workspace = path.join(root, 'project');
    workspaceLink = path.join(root, 'project-link');
    fs.mkdirSync(workspace, { recursive: true });
    fs.symlinkSync(workspace, workspaceLink, 'dir');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('legacy iPhone/iPad session_create remains compatible without project fields', async () => {
    const im = createMockIM();
    const sessions = createMemorySessions();

    await handleSessionCreate(im, 'iphone-client', {
      session_id: 'legacy-session',
      workspace_path: workspace,
    }, sessions, { runtimeRegistry: readyRuntimeRegistry() });

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0]).toEqual(expect.objectContaining({
      ccType: 'session_response',
      payload: expect.objectContaining({
        status: 'ok',
        session_id: 'legacy-session',
        workspace_path: workspace,
      }),
    }));
    expect(sessions.get('legacy-session')).toEqual(expect.objectContaining({
      workspacePath: workspace,
      clientID: 'iphone-client',
    }));
  });

  test('legacy session_create does not use synchronous workspace filesystem APIs', async () => {
    const im = createMockIM();
    const sessions = createMemorySessions();
    const statSync = jest.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('legacy session_create must not call statSync');
    });
    const realpathSync = jest.spyOn(fs, 'realpathSync').mockImplementation(() => {
      throw new Error('legacy session_create must not call realpathSync');
    });

    try {
      await handleSessionCreate(im, 'ipad-client', {
        request_id: 'req-legacy-async',
        session_id: 'legacy-async',
        workspace_path: workspace,
      }, sessions, {
        runtimeRegistry: readyRuntimeRegistry(),
        fsPromises: fs.promises,
      });
    } finally {
      statSync.mockRestore();
      realpathSync.mockRestore();
    }

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      status: 'ok',
      session_id: 'legacy-async',
      workspace_path: workspace,
    }));
    expect(sessions.get('legacy-async')).toEqual(expect.objectContaining({
      workspacePath: workspace,
      clientID: 'ipad-client',
    }));
  });

  test('legacy session_create yields to timers while asynchronous workspace stat is slow', async () => {
    const im = createMockIM();
    const sessions = createMemorySessions();
    const originalStatSync = fs.statSync.bind(fs);
    const statSync = jest.spyOn(fs, 'statSync').mockImplementation((...args) => {
      const deadline = Date.now() + 60;
      while (Date.now() < deadline) {}
      return originalStatSync(...args);
    });
    const delayedFS = {
      ...fs.promises,
      realpath: async value => {
        await new Promise(resolve => setTimeout(resolve, 20));
        return fs.promises.realpath(value);
      },
      stat: async value => {
        await new Promise(resolve => setTimeout(resolve, 20));
        return fs.promises.stat(value);
      },
    };
    let timerFired = false;
    const timer = setTimeout(() => { timerFired = true; }, 0);
    let timerFiredWhenHandlerCompleted;

    try {
      await handleSessionCreate(im, 'iphone-client', {
        request_id: 'req-legacy-yield',
        session_id: 'legacy-yield',
        workspace_path: workspace,
      }, sessions, {
        runtimeRegistry: readyRuntimeRegistry(),
        fsPromises: delayedFS,
      });
      timerFiredWhenHandlerCompleted = timerFired;
    } finally {
      statSync.mockRestore();
      clearTimeout(timer);
    }

    expect(timerFiredWhenHandlerCompleted).toBe(true);
    expect(im.messages[0].payload.status).toBe('ok');
  });

  test('session_sync does not use synchronous workspace filesystem APIs', async () => {
    const sessions = createMemorySessions({
      'legacy-sync': {
        clientID: 'ipad-client',
        workspacePath: workspace,
        workspaceRestricted: false,
        runtime: 'claude_code',
      },
    });
    const im = createMockIM();
    const statSync = jest.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('session_sync must not call statSync');
    });
    const realpathSync = jest.spyOn(fs, 'realpathSync').mockImplementation(() => {
      throw new Error('session_sync must not call realpathSync');
    });

    try {
      await handleSessionSync(im, 'ipad-client', { request_id: 'sync-async' }, sessions, {
        fsPromises: fs.promises,
      });
    } finally {
      statSync.mockRestore();
      realpathSync.mockRestore();
    }

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload.sessions).toEqual([
      expect.objectContaining({
        session_id: 'legacy-sync',
        workspace_path: workspace,
      }),
    ]);
  });

  test('workspace_id without remote project mode is rejected without persistence', async () => {
    const im = createMockIM();
    const sessions = createMemorySessions();

    await handleSessionCreate(im, 'studio-client', {
      request_id: 'req-mode-required',
      session_id: 'sess-mode-required',
      workspace_id: workspaceID(workspace),
      workspace_path: workspace,
      workspace_restricted: true,
    }, sessions, { runtimeRegistry: readyRuntimeRegistry(), agentID: 'agent-live-id' });

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      status: 'error',
      code: 'REMOTE_WORKSPACE_MODE_REQUIRED',
    }));
    expect(sessions.getAll()).toEqual({});
  });

  test.each(['local', 'REMOTE_WORKSPACE', ' remote_workspace '])(
    'unsupported project_mode %p is rejected without persistence',
    async projectMode => {
      const im = createMockIM();
      const sessions = createMemorySessions();

      await handleSessionCreate(im, 'studio-client', {
        request_id: 'req-mode-unsupported',
        session_id: 'sess-mode-unsupported',
        workspace_path: workspace,
        project_mode: projectMode,
      }, sessions, { runtimeRegistry: readyRuntimeRegistry(), agentID: 'agent-live-id' });

      expect(im.messages).toHaveLength(1);
      expect(im.messages[0].payload).toEqual(expect.objectContaining({
        status: 'error',
        code: 'PROJECT_MODE_UNSUPPORTED',
      }));
      expect(sessions.getAll()).toEqual({});
    }
  );

  test('remote workspace creation fails when the actual Agent identity is unavailable', async () => {
    const im = createMockIM('');
    const sessions = createMemorySessions();

    await handleSessionCreate(im, 'studio-client', remoteRequest(workspace), sessions, {
      runtimeRegistry: readyRuntimeRegistry(),
      agentID: '',
    });

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-remote-1',
      session_id: 'sess-remote-1',
      status: 'error',
      code: 'SESSION_AGENT_ID_UNAVAILABLE',
    }));
    expect(sessions.getAll()).toEqual({});
  });

  test.each([
    ['request_id', { request_id: undefined }, 'SESSION_REQUEST_ID_REQUIRED', 'sess-remote-1'],
    ['session_id', { session_id: undefined }, 'SESSION_ID_REQUIRED', ''],
    ['workspace_id', { workspace_id: undefined }, 'SESSION_WORKSPACE_ID_REQUIRED', 'sess-remote-1'],
    ['workspace_path', { workspace_path: undefined }, 'SESSION_WORKSPACE_PATH_REQUIRED', 'sess-remote-1'],
    ['workspace_restricted missing', { workspace_restricted: undefined }, 'SESSION_WORKSPACE_RESTRICTED_REQUIRED', 'sess-remote-1'],
    ['workspace_restricted false', { workspace_restricted: false }, 'SESSION_WORKSPACE_RESTRICTED_REQUIRED', 'sess-remote-1'],
    ['workspace_id mismatch', { workspace_id: 'ws_wrong' }, 'SESSION_WORKSPACE_MISMATCH', 'sess-remote-1'],
    ['workspace outside policy', { workspace_path: '/etc', workspace_id: workspaceID('/etc') }, 'SESSION_WORKSPACE_NOT_ALLOWED', 'sess-remote-1'],
    ['workspace path missing on disk', {
      workspace_path: path.join(os.homedir(), '.chatcc-remote-workspace-does-not-exist'),
      workspace_id: workspaceID(path.join(os.homedir(), '.chatcc-remote-workspace-does-not-exist')),
    }, 'SESSION_WORKSPACE_NOT_FOUND', 'sess-remote-1'],
  ])('rejects remote workspace with invalid %s exactly once', async (_label, overrides, code, expectedSessionID) => {
    const im = createMockIM();
    const sessions = createMemorySessions();
    const data = remoteRequest(workspace, overrides);
    const unhandled = [];
    const onUnhandled = error => unhandled.push(error);
    process.on('unhandledRejection', onUnhandled);

    try {
      await handleSessionCreate(im, 'studio-client', data, sessions, {
        agentID: 'agent-live-id',
        runtimeRegistry: readyRuntimeRegistry(),
      });
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0]).toEqual({
      to: 'studio-client',
      ccType: 'session_response',
      payload: expect.objectContaining({
        request_id: data.request_id || '',
        session_id: expectedSessionID,
        status: 'error',
        code,
      }),
    });
    expect(sessions.getAll()).toEqual({});
    expect(unhandled).toEqual([]);
  });

  test('requires workspace_id to match the stable discovery ID exactly', async () => {
    const im = createMockIM();
    const sessions = createMemorySessions();

    await handleSessionCreate(im, 'studio-client', remoteRequest(workspace, {
      workspace_id: ` ${workspaceID(workspace)} `,
    }), sessions, {
      agentID: 'agent-live-id',
      runtimeRegistry: readyRuntimeRegistry(),
    });

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      status: 'error',
      code: 'SESSION_WORKSPACE_MISMATCH',
    }));
    expect(sessions.getAll()).toEqual({});
  });

  test('canonicalizes symlink asynchronously and returns the complete remote binding', async () => {
    const im = createMockIM();
    const sessions = createMemorySessions();
    const statSync = jest.spyOn(fs, 'statSync').mockImplementation(() => {
      throw new Error('session_create must not call statSync');
    });
    const realpathSync = jest.spyOn(fs, 'realpathSync').mockImplementation(() => {
      throw new Error('session_create must not call realpathSync');
    });

    try {
      await handleSessionCreate(im, 'studio-client', remoteRequest(workspaceLink, {
        workspace_id: workspaceID(workspace),
      }), sessions, {
        agentID: 'agent-live-id',
        runtimeRegistry: readyRuntimeRegistry(),
      });
    } finally {
      statSync.mockRestore();
      realpathSync.mockRestore();
    }

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-remote-1',
      status: 'ok',
      session_id: 'sess-remote-1',
      agent_id: 'agent-live-id',
      workspace_id: workspaceID(workspace),
      workspace_path: workspace,
      workspace_restricted: true,
      project_mode: 'remote_workspace',
      runtime: 'claude_code',
    }));
    expect(sessions.get('sess-remote-1')).toEqual(expect.objectContaining({
      workspaceID: workspaceID(workspace),
      workspacePath: workspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
    }));
  });

  test('accepts the canonical ID and path returned by workspace discovery for a symlink', async () => {
    const listIM = createMockIM();
    await handleWorkspaceListRequest({
      imClient: listIM,
      from: 'studio-client',
      data: { request_id: 'workspace-list-1' },
      sessions: createMemorySessions(),
      agentID: 'agent-live-id',
      options: { homeDir: root, configuredWorkspaces: [workspaceLink] },
    });
    const discovered = listIM.messages[0].payload.workspaces[0];
    const createIM = createMockIM();
    const sessions = createMemorySessions();

    await handleSessionCreate(createIM, 'studio-client', remoteRequest(discovered.path, {
      workspace_id: discovered.id,
    }), sessions, {
      agentID: 'agent-live-id',
      runtimeRegistry: readyRuntimeRegistry(),
      workspaceDiscoveryOptions: { homeDir: root, configuredWorkspaces: [workspaceLink] },
    });

    expect(discovered).toEqual(expect.objectContaining({
      id: workspaceID(workspace),
      path: workspace,
    }));
    expect(createIM.messages).toHaveLength(1);
    expect(createIM.messages[0].payload).toEqual(expect.objectContaining({
      status: 'ok',
      workspace_id: workspaceID(workspace),
      workspace_path: workspace,
    }));
  });

  test('rejects a non-directory remote workspace without creating a Session', async () => {
    const filePath = path.join(root, 'not-a-directory.txt');
    fs.writeFileSync(filePath, 'not a workspace');
    const im = createMockIM();
    const sessions = createMemorySessions();

    await handleSessionCreate(im, 'studio-client', remoteRequest(filePath), sessions, {
      agentID: 'agent-live-id',
      runtimeRegistry: readyRuntimeRegistry(),
    });

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-remote-1',
      session_id: 'sess-remote-1',
      status: 'error',
      code: 'SESSION_WORKSPACE_NOT_DIRECTORY',
    }));
    expect(sessions.getAll()).toEqual({});
  });

  test('allows an external workspace only when it is explicitly configured', async () => {
    const syntheticHome = path.join(root, 'synthetic-home');
    fs.mkdirSync(syntheticHome);
    const im = createMockIM();
    const sessions = createMemorySessions();

    await handleSessionCreate(im, 'studio-client', remoteRequest(workspace), sessions, {
      agentID: 'agent-live-id',
      runtimeRegistry: readyRuntimeRegistry(),
      workspaceDiscoveryOptions: {
        homeDir: syntheticHome,
        configuredWorkspaces: [workspace],
      },
    });

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      status: 'ok',
      workspace_id: workspaceID(workspace),
      workspace_path: workspace,
    }));
  });

  test('real AgentMessageRouter supplies the live IM Agent identity', async () => {
    const im = createMockIM('agent-from-im-client');
    const sessions = createMemorySessions();
    const router = createAgentMessageRouter({
      imClient: im,
      sessions,
      bridge: {},
      runtime: { id: 'claude_code' },
      runtimeRegistry: readyRuntimeRegistry(),
      config: { agentUserID: 'agent-from-config' },
    });

    await expect(router.handle('studio-client', remoteRequest(workspace))).resolves.toBe(true);

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      status: 'ok',
      agent_id: 'agent-from-im-client',
      workspace_id: workspaceID(workspace),
    }));
  });

  test('persists and syncs the complete remote workspace binding after reload', async () => {
    const storePath = path.join(root, 'sessions.json');
    const im = createMockIM();
    const sessions = new SessionStore(storePath, { flushDelayMs: 60_000 });

    await handleSessionCreate(im, 'studio-client', remoteRequest(workspace), sessions, {
      agentID: 'agent-live-id',
      runtimeRegistry: readyRuntimeRegistry(),
    });
    await expect(sessions.flush()).resolves.toBe(true);

    const reloaded = new SessionStore(storePath, { flushDelayMs: 60_000 });
    expect(reloaded.get('sess-remote-1')).toEqual(expect.objectContaining({
      workspaceID: workspaceID(workspace),
      workspacePath: workspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
    }));

    const syncIM = createMockIM();
    await handleSessionSync(syncIM, 'studio-client', { request_id: 'sync-remote' }, reloaded);
    expect(syncIM.messages[0].payload.sessions).toEqual([
      expect.objectContaining({
        session_id: 'sess-remote-1',
        workspace_id: workspaceID(workspace),
        workspace_path: workspace,
        workspace_restricted: true,
        project_mode: 'remote_workspace',
      }),
    ]);
  });

  test('session_update_settings cannot remove or mutate a remote workspace binding', async () => {
    const sessions = createMemorySessions({
      'sess-remote-1': {
        clientID: 'studio-client',
        workspaceID: workspaceID(workspace),
        workspacePath: workspace,
        workspaceRestricted: true,
        projectMode: 'remote_workspace',
        runtime: 'claude_code',
      },
    });
    const im = createMockIM();

    await handleSessionUpdateSettings(im, 'studio-client', {
      request_id: 'settings-1',
      session_id: 'sess-remote-1',
      workspace_restricted: false,
      workspace_id: 'ws_other',
      workspace_path: root,
      project_mode: 'local',
    }, sessions);

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      status: 'error',
      session_id: 'sess-remote-1',
      code: 'REMOTE_WORKSPACE_BINDING_IMMUTABLE',
    }));
    expect(sessions.get('sess-remote-1')).toEqual(expect.objectContaining({
      workspaceID: workspaceID(workspace),
      workspacePath: workspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
    }));
  });

  test('a second session_create cannot rebind an existing remote Session', async () => {
    const otherWorkspace = path.join(root, 'other-project');
    fs.mkdirSync(otherWorkspace);
    const sessions = createMemorySessions({
      'sess-remote-1': {
        clientID: 'studio-client',
        workspaceID: workspaceID(workspace),
        workspacePath: workspace,
        workspaceRestricted: true,
        projectMode: 'remote_workspace',
        runtime: 'claude_code',
      },
    });
    const im = createMockIM();

    await handleSessionCreate(im, 'studio-client', remoteRequest(otherWorkspace, {
      workspace_id: workspaceID(otherWorkspace),
    }), sessions, {
      agentID: 'agent-live-id',
      runtimeRegistry: readyRuntimeRegistry(),
    });

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      status: 'error',
      code: 'REMOTE_WORKSPACE_BINDING_IMMUTABLE',
    }));
    expect(sessions.get('sess-remote-1')).toEqual(expect.objectContaining({
      workspaceID: workspaceID(workspace),
      workspacePath: workspace,
    }));
  });

  test('legacy session_create cannot downgrade an existing remote Session', async () => {
    const sessions = createMemorySessions({
      'sess-remote-1': {
        clientID: 'studio-client',
        workspaceID: workspaceID(workspace),
        workspacePath: workspace,
        workspaceRestricted: true,
        projectMode: 'remote_workspace',
        runtime: 'claude_code',
      },
    });
    const im = createMockIM();

    await handleSessionCreate(im, 'studio-client', {
      request_id: 'req-legacy-downgrade',
      session_id: 'sess-remote-1',
      workspace_path: root,
      workspace_restricted: false,
      runtime: 'claude_code',
    }, sessions, {
      agentID: 'agent-live-id',
      runtimeRegistry: readyRuntimeRegistry(),
    });

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-legacy-downgrade',
      status: 'error',
      code: 'REMOTE_WORKSPACE_BINDING_IMMUTABLE',
    }));
    expect(sessions.get('sess-remote-1')).toEqual(expect.objectContaining({
      workspaceID: workspaceID(workspace),
      workspacePath: workspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
    }));
  });

  test('missing remote workspace session cannot be restored from user_text payload', async () => {
    const im = createMockIM();
    const sessions = createMemorySessions();
    const restoreSessionFromClient = jest.fn(() => ({
      clientID: 'studio-client',
      workspacePath: workspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
      runtime: 'claude_code',
    }));
    const bridge = {
      runtimeRegistry: readyRuntimeRegistry(),
      handleUserText: jest.fn(),
    };

    await handleUserTextMessage({
      from: 'studio-client',
      data: {
        request_id: 'req-text-restore',
        trace_id: 'trace-text-restore',
        session_id: 'missing-remote-session',
        project_mode: 'remote_workspace',
        workspace_id: workspaceID(workspace),
        workspace_path: workspace,
        content: 'hello',
      },
      imClient: im,
      bridge,
      sessions,
      runtime: { id: 'claude_code' },
      sessionsWithTitles: new Set(),
      tempFiles: new Set(),
      restoreSessionFromClient,
    });

    expect(restoreSessionFromClient).not.toHaveBeenCalled();
    expect(bridge.handleUserText).not.toHaveBeenCalled();
    expect(im.messages).toHaveLength(1);
    expect(im.messages[0]).toEqual(expect.objectContaining({
      ccType: 'stream_end',
      payload: expect.objectContaining({
        request_id: 'req-text-restore',
        session_id: 'missing-remote-session',
        code: 'SESSION_NOT_FOUND',
      }),
    }));
  });

  test('remote workspace user_text only accepts the stored canonical path or no path', async () => {
    const session = {
      clientID: 'studio-client',
      workspaceID: workspaceID(workspace),
      workspacePath: workspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
      runtime: 'claude_code',
    };
    const sessions = createMemorySessions({ 'sess-remote-1': session });
    const im = createMockIM();
    const bridge = {
      runtimeRegistry: readyRuntimeRegistry(),
      handleUserText: jest.fn(),
    };

    await handleUserTextMessage({
      from: 'studio-client',
      data: {
        request_id: 'req-alias',
        session_id: 'sess-remote-1',
        workspace_path: workspaceLink,
        content: 'must not run',
      },
      imClient: im,
      bridge,
      sessions,
      runtime: { id: 'claude_code' },
      sessionsWithTitles: new Set(),
      tempFiles: new Set(),
    });

    expect(bridge.handleUserText).not.toHaveBeenCalled();
    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-alias',
      session_id: 'sess-remote-1',
      code: 'SESSION_WORKSPACE_MISMATCH',
    }));
  });

  test('remote workspace user_text accepts an omitted or exact canonical workspace path', async () => {
    const session = {
      clientID: 'studio-client',
      workspaceID: workspaceID(workspace),
      workspacePath: workspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
      runtime: 'claude_code',
    };
    const sessions = createMemorySessions({ 'sess-remote-1': session });
    const im = createMockIM();
    const bridge = {
      runtimeRegistry: readyRuntimeRegistry(),
      handleUserText: jest.fn(() => Promise.resolve()),
    };
    const base = {
      from: 'studio-client',
      imClient: im,
      bridge,
      sessions,
      runtime: { id: 'claude_code' },
      sessionsWithTitles: new Set(),
      tempFiles: new Set(),
    };

    await handleUserTextMessage({
      ...base,
      data: {
        request_id: 'req-no-path',
        session_id: 'sess-remote-1',
        content: 'no path',
      },
    });
    await handleUserTextMessage({
      ...base,
      data: {
        request_id: 'req-canonical-path',
        session_id: 'sess-remote-1',
        workspace_id: workspaceID(workspace),
        workspace_path: workspace,
        project_mode: 'remote_workspace',
        content: 'canonical path',
      },
    });

    expect(bridge.handleUserText).toHaveBeenCalledTimes(2);
    expect(bridge.handleUserText.mock.calls.map(call => call[3].cwd)).toEqual([workspace, workspace]);
    expect(im.messages).toEqual([]);
  });
});
