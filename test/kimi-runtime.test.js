const path = require('path');
const {
  KIMI_CODE_RUNTIME_ID,
  KIMI_MIN_VERSION,
  KimiCodeRuntime,
  parseKimiVersion,
} = require('../src/runtimes/kimi-code');
const { RuntimeRegistry } = require('../src/runtime-registry');
const { collectServerMeta } = require('../src/server-info');

describe('Kimi Code ACP V1 runtime discovery', () => {
  test('uses the frozen descriptor and exposes the conditional ACP approval surface', () => {
    const command = path.join(path.sep, 'opt', 'kimi', 'bin', 'kimi');
    const runtime = new KimiCodeRuntime({
      command,
      version: '0.31.1',
      platform: 'darwin',
      arch: 'arm64',
      nodeVersion: '22.0.0',
    });

    expect(runtime.id).toBe(KIMI_CODE_RUNTIME_ID);
    expect(KIMI_MIN_VERSION).toBe('0.31.1');
    expect(runtime.descriptor).toEqual(expect.objectContaining({
      id: 'kimi_code',
      label: 'Kimi Code',
      command,
      args: ['acp'],
      envKeys: ['KIMI_CODE_HOME'],
      permissionMode: {
        configId: 'mode',
        manualValue: 'default',
      },
    }));
    expect(runtime.preflight()).toEqual(expect.objectContaining({
      ok: true,
      version: '0.31.1',
      resolved_path: command,
      level: 'static',
    }));
    expect(runtime.meta()).toEqual(expect.objectContaining({
      id: 'kimi_code',
      selectable: true,
      adapter: 'acp_v1',
      protocol_version: 1,
      capabilities: expect.objectContaining({
        streaming: true,
        runtime_select: true,
        tools: true,
        approvals: true,
        nativeSessions: false,
      }),
    }));
  });

  test.each([
    ['17.9.0', 'darwin', 'arm64', '0.31.1', 'ACP_NODE_VERSION_UNSUPPORTED'],
    ['22.0.0', 'linux', 'x64', '0.31.1', 'ACP_PLATFORM_UNVERIFIED'],
    ['22.0.0', 'darwin', 'arm64', '0.30.9', 'ACP_VERSION_UNSUPPORTED'],
  ])('fails static preflight with stable code', (nodeVersion, platform, arch, version, code) => {
    const runtime = new KimiCodeRuntime({
      command: '/fake/kimi',
      version,
      nodeVersion,
      platform,
      arch,
    });

    expect(runtime.preflight()).toEqual(expect.objectContaining({ ok: false, code }));
  });

  test('parses the real Kimi version output without accepting malformed versions', () => {
    expect(parseKimiVersion('0.31.1')).toEqual([0, 31, 1]);
    expect(parseKimiVersion('kimi-code 0.31.1')).toEqual([0, 31, 1]);
    expect(parseKimiVersion('unknown')).toBeNull();
  });

  test('protocol preflight performs startup/session validation without sending a prompt', async () => {
    const start = jest.fn(async () => ({
      sessionId: 'preflight-session',
      initialize: {
        protocolVersion: 1,
        authMethods: [],
        agentCapabilities: { loadSession: false },
        agentInfo: { name: 'Kimi Code', version: '0.31.1' },
      },
    }));
    const close = jest.fn(async () => {});
    const connectionFactory = jest.fn(() => ({ start, close }));
    const runtime = new KimiCodeRuntime({
      command: '/fake/kimi',
      version: '0.31.1',
      nodeVersion: '22.0.0',
      platform: 'darwin',
      arch: 'arm64',
      connectionFactory,
    });

    await expect(runtime.protocolPreflight({ cwd: '/tmp' })).resolves.toEqual(expect.objectContaining({
      ok: true,
      code: '',
      level: 'acp_session_new',
      protocol_version: 1,
      resolved_path: '/fake/kimi',
    }));
    expect(connectionFactory).toHaveBeenCalledWith(
      expect.objectContaining({ command: '/fake/kimi', args: ['acp'] }),
      expect.objectContaining({ nodeVersion: '22.0.0' })
    );
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/tmp' }));
    expect(close).toHaveBeenCalledTimes(1);
  });

  test('publishes a verified Kimi runtime without claiming later milestone capabilities', async () => {
    const runtime = new KimiCodeRuntime({
      command: '/fake/kimi',
      version: '0.31.1',
      nodeVersion: '22.0.0',
      platform: 'darwin',
      arch: 'arm64',
    });
    const preflight = runtime.preflight();
    const descriptor = {
      ...runtime.discoverySnapshot(),
      preflight,
      metadata: runtime.meta(),
    };
    const registry = new RuntimeRegistry({
      runtimeIDs: ['kimi_code'],
      defaultRuntimeID: 'kimi_code',
      loadDiscovery: async () => [descriptor],
    });

    const snapshot = await registry.refresh();
    const meta = collectServerMeta({ runtimeSnapshot: snapshot });

    expect(snapshot.availableRuntimes).toEqual([
      expect.objectContaining({ id: 'kimi_code', selectable: true }),
    ]);
    expect(registry.availability('kimi_code')).toEqual(expect.objectContaining({ ok: true }));
    expect(meta.runtimes).toEqual([
      expect.objectContaining({
        id: 'kimi_code',
        label: 'Kimi Code',
        capabilities: expect.objectContaining({
          streaming: true,
          runtime_select: true,
          tools: true,
          approvals: true,
          nativeSessions: false,
          compactContext: false,
        }),
      }),
    ]);
    registry._staleTimer && clearTimeout(registry._staleTimer);
  });

  test('maps an authentication startup failure to a stable diagnostic', async () => {
    const connectionFactory = () => ({
      start: jest.fn(async () => {
        const error = new Error('Please login before creating a session');
        error.code = 'ACP_PROTOCOL_ERROR';
        throw error;
      }),
      close: jest.fn(async () => {}),
    });
    const runtime = new KimiCodeRuntime({
      command: '/fake/kimi',
      version: '0.31.1',
      nodeVersion: '22.0.0',
      platform: 'darwin',
      arch: 'arm64',
      connectionFactory,
    });

    await expect(runtime.protocolPreflight()).resolves.toEqual(expect.objectContaining({
      ok: false,
      code: 'ACP_AUTH_REQUIRED',
    }));
  });

  test('does not expose raw runtime startup errors in discovery metadata', async () => {
    const connectionFactory = () => ({
      start: jest.fn(async () => {
        const error = new Error('transport failed token=secret-marker /private/workspace');
        error.code = 'ACP_PROTOCOL_ERROR';
        throw error;
      }),
      close: jest.fn(async () => {}),
    });
    const runtime = new KimiCodeRuntime({
      command: '/fake/kimi',
      version: '0.31.1',
      nodeVersion: '22.0.0',
      platform: 'darwin',
      arch: 'arm64',
      connectionFactory,
    });

    const result = await runtime.protocolPreflight();

    expect(result).toEqual(expect.objectContaining({ ok: false, code: 'ACP_PROTOCOL_ERROR' }));
    expect(result.message).not.toContain('secret-marker');
    expect(result.message).not.toContain('/private/workspace');
  });
});
