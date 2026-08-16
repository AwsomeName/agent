/**
 * Tests for the message routing logic in index.js
 * Tests the extracted functions that don't require a running IM client.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { isWorkspaceAllowed, isPrivateIP, resolveHomePath } = require('../src/security');
const {
  handleSessionCreate,
  handleSessionDelete,
  handleSessionSync,
  handlePermissionGrant,
} = require('../src/session-handler');

describe('main-entry single-router contract', () => {
  test('delegates every production route without keeping a second cc_type switch', () => {
    const indexSource = fs.readFileSync(path.join(__dirname, '..', '..', 'agent', 'src', 'index.js'), 'utf8');
    const routerSource = fs.readFileSync(path.join(__dirname, '..', '..', 'agent', 'src', 'agent-message-router.js'), 'utf8');
    const extractedTypes = [
      'user_text',
      'user_text_chunk',
      'tool_approval_response',
      'question_answer',
      'terminal_command',
      'terminal_input',
      'terminal_cancel',
      'file_tree_request',
      'file_read_request',
      'file_download_request',
      'file_search_request',
      'file_mkdir_request',
      'session_create',
      'session_update_settings',
      'claude_session_list_request',
      'session_sync_request',
      'session_delete',
      'client_list',
      'client_remove',
      'skill_probe_request',
      'glm_proxy_status_request',
      'glm_proxy_configure_request',
      'glm_proxy_start_request',
      'glm_proxy_probe_request',
      'glm_proxy_stop_request',
      'glm_proxy_delete_request',
      'restart_agent',
      'upgrade_agent',
      'permission_response',
      'permission_grant',
      'cancel_generation',
      'clear_request',
      'compact_request',
      'ping',
      'server_meta_request',
      'workspace_list_request',
      'capability_probe_request',
      'capability_probe',
      'agent_probe_request',
    ];

    expect(indexSource).toContain('await appMessageRouter.handle(from, data, { traceID });');
    expect(indexSource).not.toContain('switch (data.cc_type)');
    expect(indexSource).not.toContain("'unknown_type_error'");
    expect(routerSource).toContain("'unknown_type_error'");
    expect(routerSource).not.toContain('switch (data.cc_type)');
    for (const type of extractedTypes) {
      expect(indexSource).not.toContain(`case '${type}'`);
      expect(routerSource).toContain(`'${type}'`);
    }
  });
});

describe('isWorkspaceAllowed', () => {
  test('allows home directory', () => {
    expect(isWorkspaceAllowed(os.homedir())).toBe(true);
  });

  test('allows subdirectory of home that exists', () => {
    // Desktop is a standard dir that should exist
    const desktop = path.join(os.homedir(), 'Desktop');
    if (fs.existsSync(desktop)) {
      expect(isWorkspaceAllowed(desktop)).toBe(true);
    }
  });

  test('blocks /etc', () => {
    expect(isWorkspaceAllowed('/etc')).toBe(false);
  });

  test('blocks /var', () => {
    expect(isWorkspaceAllowed('/var')).toBe(false);
  });

  test('blocks /tmp', () => {
    expect(isWorkspaceAllowed('/tmp')).toBe(false);
  });

  test('blocks /root', () => {
    expect(isWorkspaceAllowed('/root')).toBe(false);
  });

  test('blocks /sys', () => {
    expect(isWorkspaceAllowed('/sys')).toBe(false);
  });

  test('blocks non-existent paths', () => {
    expect(isWorkspaceAllowed('/nonexistent/path/that/does/not/exist')).toBe(false);
  });

  test('blocks paths outside home directory', () => {
    expect(isWorkspaceAllowed('/usr/local')).toBe(false);
  });
});

describe('isPrivateIP', () => {
  test('detects loopback IPv4', () => {
    expect(isPrivateIP('127.0.0.1')).toBe(true);
    expect(isPrivateIP('127.0.0.2')).toBe(true);
  });

  test('detects loopback IPv6', () => {
    expect(isPrivateIP('::1')).toBe(true);
    expect(isPrivateIP('::')).toBe(true);
  });

  test('detects 10.x.x.x', () => {
    expect(isPrivateIP('10.0.0.1')).toBe(true);
  });

  test('detects 172.16-31.x.x', () => {
    expect(isPrivateIP('172.16.0.1')).toBe(true);
    expect(isPrivateIP('172.31.255.255')).toBe(true);
    expect(isPrivateIP('172.32.0.1')).toBe(false);
  });

  test('detects 192.168.x.x', () => {
    expect(isPrivateIP('192.168.1.1')).toBe(true);
  });

  test('detects link-local', () => {
    expect(isPrivateIP('169.254.1.1')).toBe(true);
  });

  test('detects CGNAT and reserved IPv4 ranges', () => {
    expect(isPrivateIP('100.64.0.1')).toBe(true);
    expect(isPrivateIP('100.127.255.255')).toBe(true);
    expect(isPrivateIP('100.128.0.1')).toBe(false);
    expect(isPrivateIP('198.18.0.1')).toBe(true);
  });

  test('detects IPv4-mapped IPv6', () => {
    expect(isPrivateIP('::ffff:192.168.1.1')).toBe(true);
  });

  test('detects fc00::/7 (unique local)', () => {
    expect(isPrivateIP('fc00::1')).toBe(true);
    expect(isPrivateIP('fd12:3456::1')).toBe(true);
  });

  test('detects fe80:: (link-local)', () => {
    expect(isPrivateIP('fe80::1')).toBe(true);
  });

  test('allows public IP', () => {
    expect(isPrivateIP('8.8.8.8')).toBe(false);
    expect(isPrivateIP('1.1.1.1')).toBe(false);
  });
});

describe('handleSessionCreate (simulated)', () => {
  // Use a directory inside home to avoid BLOCKED_ROOTS
  const testDir = path.join(os.homedir(), '.chatcc-session-test-' + Date.now());

  beforeAll(() => {
    fs.mkdirSync(testDir, { recursive: true });
  });

  afterAll(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function createMockIM() {
    const messages = [];
    return {
      messages,
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        messages.push({ to, ccType, payload });
      }),
    };
  }

  test('creates session for valid workspace', async () => {
    const im = createMockIM();
    const { SessionStore } = require('../src/session-store');
    const storePath = path.join(testDir, 'sess.json');
    const sessions = new SessionStore(storePath);
    await handleSessionCreate(im, 'user1', { request_id: 'req-success', session_id: 's1', workspace_path: testDir }, sessions);
    const reply = im.messages[0];
    expect(reply.ccType).toBe('session_response');
    expect(reply.payload.status).toBe('ok');
    expect(reply.payload.session_id).toBe('s1');
    expect(reply.payload.request_id).toBe('req-success');
    expect(sessions.get('s1')).toBeDefined();
    expect(sessions.get('s1').workspacePath).toBe(testDir);
    expect(sessions.get('s1').workspaceRestricted).toBe(false);
    expect(reply.payload.workspace_restricted).toBe(false);
  });

  test('rejects session_create that would overwrite another client session', async () => {
    const im = createMockIM();
    const { SessionStore } = require('../src/session-store');
    const storePath = path.join(testDir, 'sess-conflict.json');
    const sessions = new SessionStore(storePath);
    await handleSessionCreate(im, 'user1', { request_id: 'req-conflict-owner', session_id: 'shared-session', workspace_path: testDir }, sessions);
    await handleSessionCreate(im, 'user2', { request_id: 'req-conflict', session_id: 'shared-session', workspace_path: os.homedir() }, sessions);

    const conflict = im.messages[1];
    expect(conflict.payload).toMatchObject({
      status: 'error',
      request_id: 'req-conflict',
      session_id: 'shared-session',
      code: 'SESSION_ID_CONFLICT',
    });
    expect(sessions.get('shared-session')).toEqual(expect.objectContaining({
      clientID: 'user1',
      workspacePath: testDir,
    }));
  });

  test('creates session with workspace_restricted=true', async () => {
    const im = createMockIM();
    const { SessionStore } = require('../src/session-store');
    const storePath = path.join(testDir, 'sess-restricted.json');
    const sessions = new SessionStore(storePath);
    await handleSessionCreate(im, 'user1', { session_id: 'sr1', workspace_path: testDir, workspace_restricted: true }, sessions);
    const reply = im.messages[0];
    expect(reply.payload.status).toBe('ok');
    expect(sessions.get('sr1').workspaceRestricted).toBe(true);
    expect(reply.payload.workspace_restricted).toBe(true);
  });

  test('rejects blocked workspace', async () => {
    const im = createMockIM();
    const { SessionStore } = require('../src/session-store');
    const storePath = path.join(testDir, 'sess2.json');
    const sessions = new SessionStore(storePath);
    await handleSessionCreate(im, 'user1', { request_id: 'req-blocked', session_id: 's2', workspace_path: '/etc' }, sessions);
    const reply = im.messages[0];
    expect(reply.payload.status).toBe('error');
    expect(reply.payload.request_id).toBe('req-blocked');
    expect(reply.payload.message).toContain('not allowed');
  });

  test('rejects non-existent path', async () => {
    const im = createMockIM();
    const { SessionStore } = require('../src/session-store');
    const storePath = path.join(testDir, 'sess3.json');
    const sessions = new SessionStore(storePath);
    // Use a non-existent path under home to pass isWorkspaceAllowed first check
    // Actually isWorkspaceAllowed will return false for non-existent paths because realpathSync fails
    await handleSessionCreate(im, 'user1', { request_id: 'req-missing', session_id: 's3', workspace_path: path.join(os.homedir(), 'nonexistent_chatcc_xyz') }, sessions);
    const reply = im.messages[0];
    expect(reply.payload.status).toBe('error');
    expect(reply.payload.request_id).toBe('req-missing');
    // It will be rejected at isWorkspaceAllowed level since realpathSync fails
  });

  test('rejects file path (not directory)', async () => {
    const im = createMockIM();
    const { SessionStore } = require('../src/session-store');
    const storePath = path.join(testDir, 'sess4.json');
    const sessions = new SessionStore(storePath);
    const filePath = path.join(testDir, 'file.txt');
    fs.writeFileSync(filePath, 'hello');
    await handleSessionCreate(im, 'user1', { request_id: 'req-file', session_id: 's4', workspace_path: filePath }, sessions);
    const reply = im.messages[0];
    expect(reply.payload.status).toBe('error');
    expect(reply.payload.request_id).toBe('req-file');
    expect(reply.payload.message).toContain('Not a directory');
  });

  test('expands ~ to home directory', async () => {
    const im = createMockIM();
    const { SessionStore } = require('../src/session-store');
    const storePath = path.join(testDir, 'sess5.json');
    const sessions = new SessionStore(storePath);
    await handleSessionCreate(im, 'user1', { session_id: 's5', workspace_path: '~' }, sessions);
    const reply = im.messages[0];
    expect(reply.payload.status).toBe('ok');
    expect(reply.payload.workspace_path).toBe(os.homedir());
    expect(reply.payload.runtime).toBe('claude_code');
    expect(reply.payload.runtime_session_id).toBeNull();
  });

  test('rejects unsupported runtime before storing session', async () => {
    const im = createMockIM();
    const { SessionStore } = require('../src/session-store');
    const storePath = path.join(testDir, 'sess-runtime.json');
    const sessions = new SessionStore(storePath);

    await handleSessionCreate(im, 'user1', {
      session_id: 's-runtime',
      request_id: 'req-runtime-unsupported',
      workspace_path: testDir,
      runtime: 'unknown_runtime',
    }, sessions);

    const reply = im.messages[0];
    expect(reply.payload.status).toBe('error');
    expect(reply.payload.request_id).toBe('req-runtime-unsupported');
    expect(reply.payload.message).toContain('Unsupported runtime');
    expect(sessions.get('s-runtime')).toBeUndefined();
  });

  test('creates session with codex CLI direct runtime and stores workspace mapping', async () => {
    const oldBin = process.env.CHATCC_CODEX_BIN;
    const codexBin = path.join(testDir, 'codex-fixture');
    fs.writeFileSync(codexBin, '#!/bin/sh\necho codex-cli fixture\n');
    fs.chmodSync(codexBin, 0o755);
    process.env.CHATCC_CODEX_BIN = codexBin;
    try {
      const im = createMockIM();
      const { SessionStore } = require('../src/session-store');
      const storePath = path.join(testDir, 'sess-codex-direct.json');
      const sessions = new SessionStore(storePath);

      await handleSessionCreate(im, 'user1', {
        session_id: 's-codex-direct',
        workspace_path: testDir,
        runtime: 'codex_cli_direct',
      }, sessions);

      const reply = im.messages[0];
      expect(reply.payload).toMatchObject({
        status: 'ok',
        session_id: 's-codex-direct',
        workspace_path: testDir,
        runtime: 'codex_cli_direct',
        runtime_session_id: null,
      });
      expect(sessions.get('s-codex-direct')).toEqual(expect.objectContaining({
        workspacePath: testDir,
        runtime: 'codex_cli_direct',
      }));
    } finally {
      if (oldBin === undefined) delete process.env.CHATCC_CODEX_BIN;
      else process.env.CHATCC_CODEX_BIN = oldBin;
    }
  });

  test('rejects codex runtime when preflight fails before storing session', async () => {
    const oldBin = process.env.CHATCC_CODEX_BIN;
    process.env.CHATCC_CODEX_BIN = path.join(testDir, 'missing-codex-bin');
    try {
      const im = createMockIM();
      const { SessionStore } = require('../src/session-store');
      const storePath = path.join(testDir, 'sess-codex-runtime.json');
      const sessions = new SessionStore(storePath);

      await handleSessionCreate(im, 'user1', {
        session_id: 's-codex-runtime',
        request_id: 'req-runtime-preflight',
        workspace_path: testDir,
        runtime: 'codex',
      }, sessions);

      const reply = im.messages[0];
      expect(reply.payload).toMatchObject({
        status: 'error',
        request_id: 'req-runtime-preflight',
        session_id: 's-codex-runtime',
        runtime: 'codex',
        code: 'RUNTIME_PREFLIGHT_FAILED',
      });
      expect(reply.payload.message).toContain('runtime unavailable');
      expect(sessions.get('s-codex-runtime')).toBeUndefined();
    } finally {
      if (oldBin === undefined) delete process.env.CHATCC_CODEX_BIN;
      else process.env.CHATCC_CODEX_BIN = oldBin;
    }
  });

  test('keeps concurrent session responses correlated when replies complete out of order', async () => {
    const messages = [];
    const im = {
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        await new Promise(resolve => setTimeout(resolve, payload.request_id === 'req-slow' ? 15 : 0));
        messages.push({ to, ccType, payload });
      }),
    };
    const { SessionStore } = require('../src/session-store');
    const sessions = new SessionStore(path.join(testDir, 'sess-concurrent.json'));

    await Promise.all([
      handleSessionCreate(im, 'user1', { request_id: 'req-slow', session_id: 's-slow', workspace_path: testDir }, sessions),
      handleSessionCreate(im, 'user1', { request_id: 'req-fast', session_id: 's-fast', workspace_path: testDir }, sessions),
    ]);

    expect(messages.map(message => message.payload.request_id)).toEqual(['req-fast', 'req-slow']);
    expect(messages.map(message => message.payload.session_id)).toEqual(['s-fast', 's-slow']);
  });

  test('echoes request_id byte-for-byte without normalizing it', async () => {
    const im = createMockIM();
    const { SessionStore } = require('../src/session-store');
    const sessions = new SessionStore(path.join(testDir, 'sess-exact-request.json'));

    await handleSessionCreate(im, 'user1', {
      request_id: ' req-exact ',
      session_id: 's-exact',
      workspace_path: testDir,
    }, sessions);

    expect(im.messages[0].payload.request_id).toBe(' req-exact ');
  });
});

describe('handleSessionSync (simulated)', () => {
  const testDir = path.join(os.homedir(), '.chatcc-session-sync-test-' + Date.now());

  beforeAll(() => {
    fs.mkdirSync(testDir, { recursive: true });
  });

  afterAll(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function createMockIM() {
    const messages = [];
    return {
      messages,
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        messages.push({ to, ccType, payload });
      }),
    };
  }

  test('does not sync empty-workspace or duplicate session records', async () => {
    const im = createMockIM();
    const sessions = {
      getAll: () => ({
        ' sess-valid ': {
          clientID: 'client-a',
          workspacePath: testDir,
          createdAt: 1000,
          lastActiveAt: 2000,
          runtime: 'claude_code',
        },
        'sess-empty-workspace': {
          clientID: 'client-a',
          workspacePath: '',
          createdAt: 1000,
          lastActiveAt: 3000,
        },
        'sess-missing-workspace': {
          clientID: 'client-a',
          workspacePath: path.join(testDir, 'missing'),
          createdAt: 1000,
          lastActiveAt: 4000,
        },
        'sess-other-client': {
          clientID: 'client-b',
          workspacePath: testDir,
          createdAt: 1000,
          lastActiveAt: 5000,
        },
      }),
    };

    await handleSessionSync(im, 'client-a', { request_id: 'sync-1' }, sessions);

    expect(im.messages).toHaveLength(1);
    expect(im.messages[0].ccType).toBe('session_sync_response');
    expect(im.messages[0].payload.sessions).toEqual([
      expect.objectContaining({
        session_id: 'sess-valid',
        workspace_path: testDir,
        active_turn: null,
      }),
    ]);
  });

  test('syncs only sessions owned by the requesting client even in the same workspace', async () => {
    const im = createMockIM();
    const sessions = {
      getAll: () => ({
        'ipad-session': {
          clientID: 'ipad-client',
          workspacePath: testDir,
          createdAt: 1000,
          lastActiveAt: 2000,
          runtime: 'claude_code',
          runtimeSessionId: 'ipad-runtime-session',
          claudeSessionId: 'ipad-runtime-session',
        },
        'iphone-session': {
          clientID: 'iphone-client',
          workspacePath: testDir,
          createdAt: 1100,
          lastActiveAt: 2100,
          runtime: 'claude_code',
          runtimeSessionId: 'iphone-runtime-session',
          claudeSessionId: 'iphone-runtime-session',
        },
      }),
    };

    await handleSessionSync(im, 'ipad-client', { request_id: 'sync-ipad' }, sessions);
    await handleSessionSync(im, 'iphone-client', { request_id: 'sync-iphone' }, sessions);

    const ipadReply = im.messages.find(message => message.payload.request_id === 'sync-ipad');
    const iphoneReply = im.messages.find(message => message.payload.request_id === 'sync-iphone');
    expect(ipadReply.payload.sessions).toEqual([
      expect.objectContaining({
        session_id: 'ipad-session',
        workspace_path: testDir,
        runtime_session_id: 'ipad-runtime-session',
      }),
    ]);
    expect(iphoneReply.payload.sessions).toEqual([
      expect.objectContaining({
        session_id: 'iphone-session',
        workspace_path: testDir,
        runtime_session_id: 'iphone-runtime-session',
      }),
    ]);
  });

  test('session sync includes only a real owner-matched active turn from RuntimeBridge', async () => {
    const im = createMockIM();
    const sessions = {
      getAll: () => ({
        'active-session': {
          clientID: 'ipad-client',
          workspacePath: testDir,
          createdAt: 1000,
          lastActiveAt: 2000,
          runtime: 'kimi_code',
          runtimeSessionId: 'persisted-history-must-not-be-used',
        },
        'idle-session': {
          clientID: 'ipad-client',
          workspacePath: testDir,
          createdAt: 1000,
          lastActiveAt: 2000,
          runtime: 'kimi_code',
          activeTurn: { request_id: 'historical-fake' },
        },
      }),
    };
    const runtimeBridge = {
      getActiveTurn: jest.fn(({ sessionID, runtimeID, from }) => (
        sessionID === 'active-session' && runtimeID === 'kimi_code' && from === 'ipad-client'
          ? {
            owner: 'ipad-client',
            client_id: 'ipad-client',
            session_id: 'active-session',
            request_id: 'active-request',
            trace_id: 'active-trace',
            runtime: 'kimi_code',
            runtime_session_id: 'live-runtime-session',
            status: 'running',
            started_at: 10,
            last_event_at: 20,
            last_progress_at: 15,
            elapsed_ms: 30,
            last_acp_update_type: 'tool_call',
            last_tool: {
              tool_use_id: 'tool-read',
              tool_kind: 'read',
              title: 'Read project metadata',
              status: 'completed',
            },
          }
          : null
      )),
    };

    await handleSessionSync(
      im,
      'ipad-client',
      { request_id: 'sync-active' },
      sessions,
      { runtimeBridge }
    );

    const reply = im.messages[0].payload.sessions;
    expect(reply.find(session => session.session_id === 'active-session').active_turn)
      .toMatchObject({
        request_id: 'active-request',
        trace_id: 'active-trace',
        runtime_session_id: 'live-runtime-session',
        last_acp_update_type: 'tool_call',
        last_tool: expect.objectContaining({ tool_kind: 'read' }),
      });
    expect(reply.find(session => session.session_id === 'idle-session')).toHaveProperty('active_turn', null);
    expect(runtimeBridge.getActiveTurn).toHaveBeenCalledTimes(2);
    expect(runtimeBridge.getActiveTurn).toHaveBeenNthCalledWith(1, {
      sessionID: 'active-session',
      runtimeID: 'kimi_code',
      from: 'ipad-client',
    });
    expect(runtimeBridge.getActiveTurn).toHaveBeenNthCalledWith(2, {
      sessionID: 'idle-session',
      runtimeID: 'kimi_code',
      from: 'ipad-client',
    });
  });
});

describe('handleSessionDelete (simulated)', () => {
  test('wrong client cannot delete another client session', async () => {
    const sessions = {
      get: jest.fn(id => ({
        'shared-workspace-session': {
          clientID: 'ipad-client',
          workspacePath: os.homedir(),
        },
      })[id]),
      delete: jest.fn(),
    };

    await handleSessionDelete({}, 'iphone-client', { session_id: 'shared-workspace-session' }, sessions);

    expect(sessions.delete).not.toHaveBeenCalled();
    expect(sessions.get).toHaveBeenCalledWith('shared-workspace-session');
  });
});

describe('permission_grant (simulated)', () => {
  test('blocks path traversal via ~/../', () => {
    expect(resolveHomePath('~/../etc')).toBeNull();
  });

  test('blocks path outside workspace', () => {
    const grantPath = '/etc/passwd';
    const resolvedGrant = path.resolve(grantPath);
    expect(isWorkspaceAllowed(resolvedGrant)).toBe(false);
  });

  test('allows path inside home directory', () => {
    const resolvedGrant = resolveHomePath('~/Documents');
    if (resolvedGrant && fs.existsSync(resolvedGrant)) {
      expect(isWorkspaceAllowed(resolvedGrant)).toBe(true);
    }
  });

  test('rejects direct permission_grant instead of adding global approval', async () => {
    const messages = [];
    const im = {
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        messages.push({ to, ccType, payload });
      }),
    };
    const fileService = { grantPath: jest.fn() };

    await handlePermissionGrant(im, 'user1', { path: '~/.ssh' }, fileService);

    expect(fileService.grantPath).not.toHaveBeenCalled();
    expect(messages[0]).toMatchObject({
      to: 'user1',
      ccType: 'permission_grant_ack',
      payload: {
        status: 'error',
        code: 'PERMISSION_GRANT_DEPRECATED',
      },
    });
  });
});

describe('file request session routing', () => {
  const { fileSessionDeniedForStore, resolveFileConstraintForStore } = require('../src/index');

  const sessions = {
    get: (id) => ({
      owned: {
        clientID: 'user1',
        workspacePath: '/home/user/work',
        workspaceRestricted: true,
      },
      open: {
        clientID: 'user1',
        workspacePath: '/home/user/open',
        workspaceRestricted: false,
      },
      other: {
        clientID: 'user2',
        workspacePath: '/home/user/other',
        workspaceRestricted: true,
      },
    })[id],
  };

  test('denies file requests without session unless explicitly server-scoped', () => {
    expect(fileSessionDeniedForStore('user1', { cc_type: 'file_read_request' }, sessions)).toBe(true);
    expect(fileSessionDeniedForStore('user1', { cc_type: 'file_read_request', file_scope: 'server' }, sessions)).toBe(false);
  });

  test('denies unknown or other-client sessions', () => {
    expect(fileSessionDeniedForStore('user1', { session_id: 'missing' }, sessions)).toBe(true);
    expect(fileSessionDeniedForStore('user1', { session_id: 'other' }, sessions)).toBe(true);
  });

  test('returns workspace constraint only for owned restricted sessions', () => {
    expect(fileSessionDeniedForStore('user1', { session_id: 'owned' }, sessions)).toBe(false);
    expect(resolveFileConstraintForStore({ session_id: 'owned' }, sessions)).toEqual({ workspacePath: '/home/user/work' });
    expect(resolveFileConstraintForStore({ session_id: 'open' }, sessions)).toBeNull();
    expect(resolveFileConstraintForStore({ file_scope: 'server' }, sessions)).toBeNull();
  });
});

describe('client_list / client_remove (simulated)', () => {
  const {
    addPairedClient,
    removePairedClient,
    readPairedClients,
  } = require('../src/config');
  const CHATCC_DIR = path.join(os.homedir(), '.chatcc');
  const CLIENTS_FILE = path.join(CHATCC_DIR, 'paired-clients.json');
  const OLD_CLIENT_FILE = path.join(CHATCC_DIR, 'paired-client.json');

  let backupClients = null;
  let backupOld = null;
  beforeAll(() => {
    if (fs.existsSync(CLIENTS_FILE)) backupClients = fs.readFileSync(CLIENTS_FILE, 'utf-8');
    if (fs.existsSync(OLD_CLIENT_FILE)) backupOld = fs.readFileSync(OLD_CLIENT_FILE, 'utf-8');
  });
  afterAll(() => {
    if (backupClients !== null) fs.writeFileSync(CLIENTS_FILE, backupClients, 'utf-8');
    else if (fs.existsSync(CLIENTS_FILE)) fs.unlinkSync(CLIENTS_FILE);
    if (backupOld !== null) fs.writeFileSync(OLD_CLIENT_FILE, backupOld, 'utf-8');
    else if (fs.existsSync(OLD_CLIENT_FILE)) fs.unlinkSync(OLD_CLIENT_FILE);
  });
  beforeEach(() => {
    if (fs.existsSync(CLIENTS_FILE)) fs.unlinkSync(CLIENTS_FILE);
    if (fs.existsSync(OLD_CLIENT_FILE)) fs.unlinkSync(OLD_CLIENT_FILE);
  });

  test('all paired clients are stored with equal owner role', () => {
    addPairedClient('owner1', 'owner');
    addPairedClient('member1', 'member');
    const clients = readPairedClients();
    expect(clients.every(c => c.role === 'owner')).toBe(true);
  });

  test('can remove any paired client', () => {
    addPairedClient('owner2', 'owner');
    addPairedClient('member2', 'member');
    const result = removePairedClient('owner2', { removeE2EEClient: jest.fn() });
    expect(result.find(c => c.client_id === 'owner2')).toBeUndefined();
    expect(result.find(c => c.client_id === 'member2')).toBeDefined();
  });

  test('can remove member', () => {
    addPairedClient('owner3', 'owner');
    addPairedClient('member3', 'member');
    const result = removePairedClient('member3', { removeE2EEClient: jest.fn() });
    expect(result.find(c => c.client_id === 'member3')).toBeUndefined();
    expect(result.find(c => c.client_id === 'owner3')).toBeDefined();
  });
});

describe('compact_request routing (simulated)', () => {
  const { SessionStore } = require('../src/session-store');
  const { ClaudeBridge } = require('../src/claude-bridge');

  const testDir = path.join(os.homedir(), '.chatcc-compact-test-' + Date.now());

  beforeAll(() => {
    fs.mkdirSync(testDir, { recursive: true });
  });

  afterAll(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  function createMockIM() {
    const messages = [];
    return {
      messages,
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        messages.push({ to, ccType, payload });
      }),
    };
  }

  test('rejects compact_request for non-existent session', async () => {
    const im = createMockIM();
    const storePath = path.join(testDir, 'sess-compact.json');
    const sessions = new SessionStore(storePath);
    const bridge = new ClaudeBridge(im);

    // Simulate the routing logic from index.js
    const data = { session_id: 'nonexistent', request_id: 'compact-001' };
    const from = 'user1';
    const sess = sessions.get(data.session_id) || null;

    if (!sess || sess.clientID !== from) {
      await im.sendCustomMessage(from, 'compact_response', {
        request_id: data.request_id, success: false, error: '会话不存在或无权限',
      });
    }

    const reply = im.messages[0];
    expect(reply.ccType).toBe('compact_response');
    expect(reply.payload.success).toBe(false);
    expect(reply.payload.error).toContain('不存在');
  });

  test('rejects compact_request from wrong client', async () => {
    const im = createMockIM();
    const storePath = path.join(testDir, 'sess-compact2.json');
    const sessions = new SessionStore(storePath);
    const bridge = { handleCompact: jest.fn() };
    // Create session owned by user1
    await handleSessionCreate(im, 'user1', { session_id: 's1', workspace_path: testDir }, sessions);

    // Try compact from user2
    im.messages.length = 0;
    const data = { session_id: 's1', request_id: 'compact-002' };
    const from = 'user2';
    const sess = sessions.get(data.session_id) || null;

    if (!sess || sess.clientID !== from) {
      await im.sendCustomMessage(from, 'compact_response', {
        request_id: data.request_id, success: false, error: '会话不存在或无权限',
      });
    }

    const reply = im.messages[0];
    expect(reply.ccType).toBe('compact_response');
    expect(reply.payload.success).toBe(false);
    expect(bridge.handleCompact).not.toHaveBeenCalled();
    expect(sessions.get('s1')).toEqual(expect.objectContaining({
      clientID: 'user1',
      workspacePath: testDir,
    }));
  });

  test('routes compact_request to bridge.handleCompact for valid session', async () => {
    const im = createMockIM();
    const storePath = path.join(testDir, 'sess-compact3.json');
    const sessions = new SessionStore(storePath);
    await handleSessionCreate(im, 'user1', { session_id: 's1', workspace_path: testDir }, sessions);

    const bridge = new ClaudeBridge(im);
    bridge.handleCompact = jest.fn(async () => {});

    const data = { session_id: 's1', request_id: 'compact-003' };
    const from = 'user1';
    const sess = sessions.get(data.session_id);

    // Simulate routing
    if (sess && sess.clientID === from) {
      bridge.handleCompact(from, data.session_id, {
        cwd: sess.workspacePath,
        claudeSessionId: sess.runtimeSessionId || sess.claudeSessionId,
        workspaceRestricted: !!sess.workspaceRestricted,
        permissions: null,
        requestId: data.request_id,
      });
    }

    expect(bridge.handleCompact).toHaveBeenCalledWith('user1', 's1', expect.objectContaining({
      requestId: 'compact-003',
      claudeSessionId: null, // new session, no claude session yet
    }));
  });
});
