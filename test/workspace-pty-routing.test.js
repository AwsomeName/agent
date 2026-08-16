const fs = require('fs');
const path = require('path');
const {
  AGENT_MESSAGE_CATALOG,
  routeDefinitionFor,
} = require('../src/agent-message-catalog');
const { requiredCapabilityForMessage } = require('../src/protocol-compat');
const { collectCapabilityProbe, collectServerMeta } = require('../src/server-info');
const { createAgentMessageRouter } = require('../src/agent-message-router');

const PTY_TYPES = [
  'terminal_pty_open',
  'terminal_pty_input',
  'terminal_pty_resize',
  'terminal_pty_interrupt',
  'terminal_pty_close',
  'terminal_pty_keepalive',
  'terminal_pty_attach',
];

describe('workspace PTY route and capability contract', () => {
  test('catalog and compatibility map every new message to terminal_workspace_pty', () => {
    for (const ccType of PTY_TYPES) {
      expect(routeDefinitionFor(ccType)).toEqual(expect.objectContaining({
        cc_type: ccType,
        handler: 'workspace-pty-manager',
      }));
      expect(requiredCapabilityForMessage({ cc_type: ccType })).toBe('terminal_workspace_pty');
    }
    expect(new Set(AGENT_MESSAGE_CATALOG.map(item => item.cc_type)).size)
      .toBe(AGENT_MESSAGE_CATALOG.length);
  });

  test('server_meta and capability probe report independent true and unavailable states', () => {
    const runtimeMeta = {
      id: 'claude_code',
      label: 'Claude Code',
      capabilities: { terminal_pty: false },
    };
    const available = {
      terminal_workspace_pty: true,
      terminal_workspace_pty_status: 'available',
      terminal_workspace_pty_reason: '',
    };
    const unavailable = {
      terminal_workspace_pty: false,
      terminal_workspace_pty_status: 'unavailable',
      terminal_workspace_pty_reason: 'node_pty_unavailable',
    };

    const meta = collectServerMeta({
      runtimeMeta,
      runtimeMetas: [],
      runtimeDiagnostics: [],
      workspacePtyCapability: available,
    });
    expect(meta.capabilities).toEqual(expect.objectContaining({
      terminal_pty: false,
      terminal_workspace_pty: true,
    }));
    expect(meta.capability_list).toContain('terminal_workspace_pty');
    expect(meta.terminal_workspace_pty_status).toBe('available');

    const probe = collectCapabilityProbe({
      runtimeMeta,
      runtimeDiagnostics: [],
      workspacePtyCapability: unavailable,
    });
    expect(probe.capability_map.terminal_workspace_pty).toBe(false);
    expect(probe.capability_list).not.toContain('terminal_workspace_pty');
    expect(probe.capabilities.shell).toEqual(expect.objectContaining({
      terminal_basic: true,
      terminal_workspace_pty: false,
    }));
    expect(probe.terminal_workspace_pty_status).toBe('unavailable');
    expect(probe.terminal_workspace_pty_reason).toBe('node_pty_unavailable');
  });

  test('production index has one daemon manager and no PTY message switch fallback', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', '..', 'agent', 'src', 'index.js'),
      'utf8'
    );
    const routerSource = fs.readFileSync(
      path.join(__dirname, '..', '..', 'agent', 'src', 'agent-message-router.js'),
      'utf8'
    );

    expect(source.match(/new WorkspacePtyManager\(/g)).toHaveLength(1);
    expect(source.indexOf('await workspacePtyManager.ready()'))
      .toBeLessThan(source.indexOf('// Notify all paired clients'));
    expect(routerSource).toContain('workspacePtyManager.handle(from, data)');
    expect(source).not.toMatch(/case ['\"]terminal_pty_/);
    expect(routerSource).not.toMatch(/switch\\s*\\(data\\.cc_type\\)/);
  });

  test('real AgentMessageRouter delegates all PTY messages to the shared manager', async () => {
    const workspacePtyManager = {
      handle: jest.fn(async () => true),
      capability: jest.fn(() => ({
        terminal_workspace_pty: true,
        terminal_workspace_pty_status: 'available',
        terminal_workspace_pty_reason: '',
      })),
    };
    const router = createAgentMessageRouter({
      imClient: { sendCustomMessage: jest.fn(async () => {}) },
      sessions: new Map(),
      pairedClientIDs: new Set(['studio-client']),
      workspacePtyManager,
      maintenanceService: { handle: jest.fn(async () => true) },
    });

    for (const ccType of PTY_TYPES) {
      await expect(router.handle('studio-client', {
        cc_type: ccType,
        request_id: `req-${ccType}`,
        trace_id: `trace-${ccType}`,
      })).resolves.toBe(true);
    }
    expect(workspacePtyManager.handle).toHaveBeenCalledTimes(PTY_TYPES.length);
    for (const ccType of PTY_TYPES) {
      expect(workspacePtyManager.handle).toHaveBeenCalledWith(
        'studio-client',
        expect.objectContaining({ cc_type: ccType })
      );
    }
  });

  test('Session deletion and client removal close bound PTYs through the same manager', async () => {
    const sessions = new Map([
      ['session-delete-me', {
        clientID: 'studio-client',
        workspacePath: '/workspace',
        runtime: 'kimi_code',
      }],
    ]);
    const bridge = {
      closeSession: jest.fn(async () => true),
    };
    const workspacePtyManager = {
      handle: jest.fn(async () => true),
      closeBySession: jest.fn(async () => {}),
      closeByClient: jest.fn(async () => {}),
      capability: jest.fn(() => ({ terminal_workspace_pty: true })),
    };
    const originalCleanup = jest.fn(async () => true);
    const clientRemoveHandler = jest.fn(async (imClient, from, data, paired, options) => {
      await options.onClientRemoved(data.client_id);
    });
    const router = createAgentMessageRouter({
      imClient: { sendCustomMessage: jest.fn(async () => {}) },
      bridge,
      sessions,
      pairedClientIDs: new Set(['studio-client', 'removed-client']),
      workspacePtyManager,
      clientRemoveHandler,
      clientRemoveOptions: { onClientRemoved: originalCleanup },
      maintenanceService: { handle: jest.fn(async () => true) },
    });

    await router.handle('studio-client', {
      cc_type: 'session_delete',
      session_id: 'session-delete-me',
    });
    await router.handle('studio-client', {
      cc_type: 'client_remove',
      request_id: 'remove-1',
      client_id: 'removed-client',
    });

    expect(workspacePtyManager.closeBySession)
      .toHaveBeenCalledWith('session-delete-me', 'session_deleted');
    expect(bridge.closeSession).toHaveBeenCalledWith({
      sessionID: 'session-delete-me',
      runtimeID: 'kimi_code',
      from: 'studio-client',
      reason: 'session_deleted',
    });
    expect(workspacePtyManager.closeByClient)
      .toHaveBeenCalledWith('removed-client', 'client_unpaired');
    expect(originalCleanup).toHaveBeenCalledWith('removed-client');
  });
});
