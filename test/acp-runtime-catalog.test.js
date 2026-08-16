const {
  ACP_RUNTIME_IDS,
  BUILTIN_ACP_DESCRIPTORS,
  acpRuntimeIDs,
  createDescriptorAcpRuntime,
} = require('../src/runtimes/acp-catalog');
const { DescriptorAcpRuntime } = require('../src/runtimes/acp-descriptor');
const { AcpBridge } = require('../src/acp-bridge');
const { RuntimeRegistry } = require('../src/runtime-registry');
const {
  createRuntime,
  discoverRuntimeDescriptors,
  knownRuntimeIDs,
} = require('../src/runtimes');

const EXPECTED_LAUNCH = Object.freeze({
  kimi_code: ['kimi', ['acp']],
  qwen_code: ['qwen', ['--acp']],
  codebuddy_code: ['codebuddy', ['--acp']],
  gemini_cli: ['gemini', ['--acp']],
  opencode: ['opencode', ['acp']],
  cursor_agent: ['cursor-agent', ['acp']],
  github_copilot: ['copilot', ['--acp']],
  goose: ['goose', ['acp']],
  mistral_vibe: ['vibe-acp', []],
  qoder_cli: ['qodercli', ['--acp']],
  deepagents: ['deepagents-acp', []],
});

describe('built-in ACP runtime descriptor catalog', () => {
  test('generic ACP transport and bridge contain no concrete runtime branches', () => {
    const agentSource = path.join(__dirname, '..', '..', 'agent', 'src');
    const sources = [
      path.join(agentSource, 'acp-bridge.js'),
      path.join(agentSource, 'acp', 'process-launcher.js'),
      path.join(agentSource, 'runtimes', 'acp.js'),
      path.join(agentSource, 'runtimes', 'acp-descriptor.js'),
    ].map(file => fs.readFileSync(file, 'utf8')).join('\n');
    for (const runtimeID of acpRuntimeIDs()) {
      expect(sources).not.toContain(runtimeID);
    }
  });

  test('contains eleven concrete runtimes with reviewed argv arrays', () => {
    expect(acpRuntimeIDs()).toEqual([
      ACP_RUNTIME_IDS.KIMI_CODE,
      ACP_RUNTIME_IDS.QWEN_CODE,
      ACP_RUNTIME_IDS.CODEBUDDY_CODE,
      ACP_RUNTIME_IDS.GEMINI_CLI,
      ACP_RUNTIME_IDS.OPENCODE,
      ACP_RUNTIME_IDS.CURSOR_AGENT,
      ACP_RUNTIME_IDS.GITHUB_COPILOT,
      ACP_RUNTIME_IDS.GOOSE,
      ACP_RUNTIME_IDS.MISTRAL_VIBE,
      ACP_RUNTIME_IDS.QODER_CLI,
      ACP_RUNTIME_IDS.DEEPAGENTS,
    ]);
    expect(BUILTIN_ACP_DESCRIPTORS).toHaveLength(11);
    for (const descriptor of BUILTIN_ACP_DESCRIPTORS) {
      expect([descriptor.commandName, descriptor.args]).toEqual(EXPECTED_LAUNCH[descriptor.id]);
      expect(descriptor.verifiedPlatforms).toContainEqual({ platform: 'darwin', arch: 'arm64' });
      expect(Array.isArray(descriptor.args)).toBe(true);
    }
    expect(BUILTIN_ACP_DESCRIPTORS.find(item => item.id === 'kimi_code').envKeys)
      .toEqual(['KIMI_CODE_HOME']);
    expect(knownRuntimeIDs()).toEqual(expect.arrayContaining(Object.keys(EXPECTED_LAUNCH)));
  });

  test('all eleven runtimes are instances of the same generic ACP runtime', () => {
    for (const runtimeID of acpRuntimeIDs()) {
      const runtime = createRuntime(runtimeID, {
        command: `/fake/${runtimeID}`,
        version: runtimeID === 'kimi_code' ? '0.31.1' : '1.2.3',
        nodeVersion: '22.0.0',
        platform: 'darwin',
        arch: 'arm64',
      });
      expect(runtime).toBeInstanceOf(DescriptorAcpRuntime);
      expect(runtime.descriptor).toEqual(expect.objectContaining({
        id: runtimeID,
        command: `/fake/${runtimeID}`,
        args: EXPECTED_LAUNCH[runtimeID][1],
      }));
      expect(runtime.preflight()).toEqual(expect.objectContaining({ ok: true }));
      expect(runtime.meta()).toEqual(expect.objectContaining({
        id: runtimeID,
        adapter: 'acp_v1',
        permission_model: 'runtime_default_with_once_when_requested',
      }));
    }
  });

  test('Kimi and Qwen create isolated instances of the same AcpBridge implementation', () => {
    const imClient = { sendCustomMessage: jest.fn(async () => {}) };
    const kimi = createRuntime('kimi_code', {
      command: '/fake/kimi',
      version: '0.31.1',
      nodeVersion: '22.0.0',
      platform: 'darwin',
      arch: 'arm64',
    });
    const qwen = createRuntime('qwen_code', {
      command: '/fake/qwen',
      version: '1.2.3',
      nodeVersion: '22.0.0',
      platform: 'darwin',
      arch: 'arm64',
    });

    const kimiBridge = kimi.createBridge(imClient);
    const qwenBridge = qwen.createBridge(imClient);
    expect(kimiBridge).toBeInstanceOf(AcpBridge);
    expect(qwenBridge).toBeInstanceOf(AcpBridge);
    expect(kimiBridge).not.toBe(qwenBridge);
    expect(kimiBridge.descriptor.id).toBe('kimi_code');
    expect(qwenBridge.descriptor.id).toBe('qwen_code');
  });

  test('registry exposes only descriptors whose real preflight passed', async () => {
    const discoveries = ['kimi_code', 'qwen_code', 'opencode'].map((runtimeID) => {
      const runtime = createRuntime(runtimeID, {
        command: `/fake/${runtimeID}`,
        version: runtimeID === 'kimi_code' ? '0.31.1' : '1.2.3',
        nodeVersion: '22.0.0',
        platform: 'darwin',
        arch: 'arm64',
      });
      const preflight = runtime.preflight();
      if (runtimeID === 'opencode') {
        preflight.ok = false;
        preflight.code = 'ACP_AUTH_REQUIRED';
        preflight.message = 'OpenCode is not logged in.';
      }
      return {
        ...runtime.discoverySnapshot(),
        preflight,
        metadata: runtime.meta(),
      };
    });
    const registry = new RuntimeRegistry({
      runtimeIDs: ['kimi_code', 'qwen_code', 'opencode'],
      defaultRuntimeID: 'kimi_code',
      loadDiscovery: async () => discoveries,
    });

    const snapshot = await registry.refresh();
    expect(snapshot.availableRuntimes.map(item => item.id)).toEqual(['kimi_code', 'qwen_code']);
    expect(snapshot.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'opencode', preflight_code: 'ACP_AUTH_REQUIRED' }),
    ]));
    registry._staleTimer && clearTimeout(registry._staleTimer);
  });

  test('runs the same initialize and session/new preflight for every ACP descriptor', async () => {
    const starts = [];
    const closes = [];
    for (const runtimeID of acpRuntimeIDs()) {
      const start = jest.fn(async () => ({
        sessionId: `${runtimeID}-session`,
        initialize: {
          protocolVersion: 1,
          authMethods: [],
          agentCapabilities: { loadSession: false },
        },
      }));
      const close = jest.fn(async () => {});
      starts.push(start);
      closes.push(close);
      const runtime = createDescriptorAcpRuntime(runtimeID, {
        command: `/fake/${runtimeID}`,
        version: runtimeID === 'kimi_code' ? '0.31.1' : '1.2.3',
        nodeVersion: '22.0.0',
        platform: 'darwin',
        arch: 'arm64',
        connectionFactory: () => ({ start, close }),
      });

      await expect(runtime.protocolPreflight({ cwd: '/tmp/workspace' })).resolves.toEqual(
        expect.objectContaining({
          ok: true,
          level: 'acp_session_new',
          runtime_session_created: true,
          load_session: false,
        })
      );
    }
    for (const start of starts) {
      expect(start).toHaveBeenCalledWith({ cwd: '/tmp/workspace' });
    }
    for (const close of closes) expect(close).toHaveBeenCalledTimes(1);
  });

  test('publishes loadSession from the live ACP handshake instead of the runtime name', async () => {
    for (const [runtimeID, loadSession] of [
      ['kimi_code', true],
      ['qwen_code', false],
    ]) {
      const runtime = createDescriptorAcpRuntime(runtimeID, {
        command: `/fake/${runtimeID}`,
        version: runtimeID === 'kimi_code' ? '0.31.1' : '1.2.3',
        nodeVersion: '22.0.0',
        platform: 'darwin',
        arch: 'arm64',
        connectionFactory: () => ({
          async start() {
            return {
              sessionId: `${runtimeID}-session`,
              initialize: {
                protocolVersion: 1,
                agentCapabilities: { loadSession },
              },
            };
          },
          async close() {},
        }),
      });

      await runtime.protocolPreflight({ cwd: '/tmp/workspace' });
      expect(runtime.meta()).toEqual(expect.objectContaining({
        load_session: loadSession,
        capabilities: expect.objectContaining({ session_resume: loadSession }),
      }));
    }
  });

  test('discovery returns unavailable diagnostics for missing runtimes without hiding them', async () => {
    const descriptors = await discoverRuntimeDescriptors({
      env: { HOME: '/tmp/no-acp-runtimes', PATH: '' },
      nodeVersion: '22.0.0',
      platform: 'darwin',
      arch: 'arm64',
    });
    const byID = new Map(descriptors.map(item => [item.id, item]));
    for (const runtimeID of acpRuntimeIDs()) {
      expect(byID.get(runtimeID)).toEqual(expect.objectContaining({
        id: runtimeID,
        preflight: expect.objectContaining({
          ok: false,
          code: 'ACP_BINARY_NOT_FOUND',
        }),
        metadata: expect.objectContaining({
          id: runtimeID,
          label: expect.any(String),
        }),
      }));
    }
  });

  test('fails closed on unknown versions and unverified platforms before process launch', async () => {
    const connectionFactory = jest.fn();
    const unknownVersion = createDescriptorAcpRuntime('qwen_code', {
      command: '/fake/qwen',
      version: 'Qwen Code development build',
      nodeVersion: '22.0.0',
      platform: 'darwin',
      arch: 'arm64',
      connectionFactory,
    });
    const wrongPlatform = createDescriptorAcpRuntime('opencode', {
      command: '/fake/opencode',
      version: '1.2.3',
      nodeVersion: '22.0.0',
      platform: 'linux',
      arch: 'x64',
      connectionFactory,
    });

    await expect(unknownVersion.protocolPreflight()).resolves.toEqual(expect.objectContaining({
      ok: false,
      code: 'ACP_VERSION_UNVERIFIED',
    }));
    await expect(wrongPlatform.protocolPreflight()).resolves.toEqual(expect.objectContaining({
      ok: false,
      code: 'ACP_PLATFORM_UNVERIFIED',
    }));
    expect(connectionFactory).not.toHaveBeenCalled();
  });
});
const fs = require('fs');
const path = require('path');
