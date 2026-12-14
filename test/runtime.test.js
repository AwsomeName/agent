const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  ClaudeCodeRuntime,
  CLAUDE_CODE_RUNTIME_ID,
  discoverClaudeBinaries,
  resolveClaudeCommand,
  resolveClaudeAdapterInfo,
  resolveClaudeAdapterKind,
} = require('../src/runtimes/claude-code');
const { servicePaths } = require('../src/glm-proxy-service');
const {
  CodexRuntime,
  CODEX_RUNTIME_ID,
  CODEX_CLI_SANDBOX_RUNTIME_ID,
  CODEX_CLI_DIRECT_RUNTIME_ID,
  DEFAULT_CODEX_MODEL,
  bundledCodexCandidates,
  discoverCodexBinaries,
  resolveCodexDesktopCommand,
  resolveCodexCommand,
  resolveCodexSandbox,
  resolveCodexSettings,
} = require('../src/runtimes/codex');
const { createRuntime, getRuntimeMeta, getRuntimeMetas, isRuntimeSupported } = require('../src/runtimes');
const { collectCapabilityProbe, collectServerMeta, inspectServerWorkspaces } = require('../src/server-info');
const { RuntimeBridge } = require('../src/runtime-bridge');
const { __internal: claudeBridgeInternal } = require('../src/claude-bridge');
const { discoverCommandCandidates } = require('../src/runtimes/binary-discovery');
const {
  clearRuntimeSessionId,
  getRuntimeSessionId,
  hydrateSessionRuntime,
  serializeSessionRuntime,
  setRuntimeSessionId,
} = require('../src/runtime-session');

describe('Agent runtimes', () => {
  function tempHome() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-runtime-'));
  }

  function withEnv(overrides, fn) {
    const previous = {};
    for (const key of Object.keys(overrides)) {
      previous[key] = process.env[key];
      if (overrides[key] === undefined) delete process.env[key];
      else process.env[key] = overrides[key];
    }
    try {
      return fn();
    } finally {
      for (const key of Object.keys(overrides)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  }

  function writeGlmProxyConfig(home) {
    const paths = servicePaths(home);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.envFile, 'LITELLM_MASTER_KEY=sk-test\n');
    fs.writeFileSync(paths.stateFile, JSON.stringify({
      enabled: true,
      base_url: 'http://127.0.0.1:4000',
      port: 4000,
      model: 'glm-5.1',
    }));
  }

  test('claude_code runtime exposes stable capabilities', () => {
    const runtime = new ClaudeCodeRuntime({ command: 'claude-test', version: '2.1.178' });

    expect(runtime.id).toBe(CLAUDE_CODE_RUNTIME_ID);
    expect(runtime.meta()).toEqual(expect.objectContaining({
      id: 'claude_code',
      label: 'Claude Code',
      command: 'claude-test',
      version: '2.1.178',
      capabilities: expect.objectContaining({
        streaming: true,
        tools: true,
        files: true,
        file_download: true,
        images: true,
        image_input: true,
        terminal: true,
        terminal_basic: true,
        approvals: true,
        selectQuestions: true,
        runtime_select: true,
        stream_json_input: true,
        claude_agent_sdk: expect.any(Boolean),
        terminal_pty: expect.any(Boolean),
      }),
    }));
  });

  test('claude_code runtime exposes selected adapter', () => {
    const original = process.env.CHATCC_CLAUDE_ADAPTER;
    const home = tempHome();
    try {
      process.env.CHATCC_CLAUDE_ADAPTER = 'cli';
      expect(resolveClaudeAdapterKind(process.env, home)).toBe('cli');
      let runtime = new ClaudeCodeRuntime({ command: 'claude-test', version: '2.1.178', home });
      expect(runtime.meta()).toEqual(expect.objectContaining({
        adapter: 'cli',
        adapter_status: 'legacy_fallback',
        adapter_reason: 'manual_legacy_cli_override',
        legacy_cli_bridge: true,
        legacy_cli_deprecated: true,
        capabilities: expect.objectContaining({ claude_agent_sdk: false }),
      }));

      process.env.CHATCC_CLAUDE_ADAPTER = 'sdk';
      expect(resolveClaudeAdapterKind(process.env, home)).toBe('sdk');
      runtime = new ClaudeCodeRuntime({ command: 'claude-test', version: '2.1.178', home });
      expect(runtime.meta()).toEqual(expect.objectContaining({
        adapter: 'sdk',
        adapter_status: 'primary',
        adapter_reason: 'manual_sdk_override',
        legacy_cli_bridge: false,
        legacy_cli_deprecated: false,
        capabilities: expect.objectContaining({ claude_agent_sdk: true }),
      }));
    } finally {
      if (original === undefined) delete process.env.CHATCC_CLAUDE_ADAPTER;
      else process.env.CHATCC_CLAUDE_ADAPTER = original;
    }
  });

  test('claude_code runtime forces cli adapter when GLM proxy is enabled', () => {
    const original = process.env.CHATCC_CLAUDE_ADAPTER;
    const home = tempHome();
    try {
      writeGlmProxyConfig(home);
      process.env.CHATCC_CLAUDE_ADAPTER = 'sdk';

      expect(resolveClaudeAdapterKind(process.env, home)).toBe('cli');
      expect(resolveClaudeAdapterInfo(process.env, home)).toEqual(expect.objectContaining({
        adapter: 'cli',
        status: 'legacy_fallback',
        reason: 'glm_compat_litellm_requires_cli',
        legacyCli: true,
        deprecated: true,
      }));
      const runtime = new ClaudeCodeRuntime({ command: 'claude-test', version: '2.1.178', home });
      expect(runtime.meta()).toEqual(expect.objectContaining({
        adapter: 'cli',
        adapter_status: 'legacy_fallback',
        adapter_reason: 'glm_compat_litellm_requires_cli',
        legacy_cli_bridge: true,
        legacy_cli_deprecated: true,
        capabilities: expect.objectContaining({ claude_agent_sdk: false }),
      }));
    } finally {
      if (original === undefined) delete process.env.CHATCC_CLAUDE_ADAPTER;
      else process.env.CHATCC_CLAUDE_ADAPTER = original;
    }
  });

  test('claude_code bridge cache key changes after background metadata refresh', () => {
    const original = process.env.CHATCC_CLAUDE_ADAPTER;
    const home = tempHome();
    try {
      process.env.CHATCC_CLAUDE_ADAPTER = 'sdk';
      const runtime = new ClaudeCodeRuntime({ command: 'claude-test', version: '2.1.178', home });
      expect(runtime.bridgeCacheKey()).toBe('claude_code:sdk');

      writeGlmProxyConfig(home);
      expect(runtime.bridgeCacheKey()).toBe('claude_code:sdk');
      runtime.refreshMetadata();
      expect(runtime.bridgeCacheKey()).toBe('claude_code:cli');
    } finally {
      if (original === undefined) delete process.env.CHATCC_CLAUDE_ADAPTER;
      else process.env.CHATCC_CLAUDE_ADAPTER = original;
    }
  });

  test('runtime bridge creates a fresh bridge after the active turn ends and cache key changes', async () => {
    const im = {};
    let key = 'mock:sdk';
    const created = [];
    const runtime = {
      id: 'mock',
      bridgeCacheKey: () => key,
      createBridge: () => {
        const bridge = {
          key,
          handleUserText: jest.fn(),
          getQueueStatus: () => ({ activeCount: 0, queuedCount: 0 }),
        };
        created.push(bridge);
        return bridge;
      },
    };
    const bridge = new RuntimeBridge(im, { runtime });

    await bridge.handleUserText('client', 'first', 'sess-1', { runtime });
    key = 'mock:cli';
    await bridge.handleUserText('client', 'second', 'sess-1', { runtime });

    expect(created).toHaveLength(2);
    expect(created[0].handleUserText).toHaveBeenCalledWith(
      'client',
      'first',
      'sess-1',
      expect.objectContaining({ runtime })
    );
    expect(created[1].handleUserText).toHaveBeenCalledWith(
      'client',
      'second',
      'sess-1',
      expect.objectContaining({ runtime })
    );
  });

  test('runtime bridge exposes bounded background turn summaries for event-loop diagnostics', () => {
    const runtime = {
      id: 'mock',
      createBridge: () => ({
        getQueueStatus: () => ({ activeCount: 2, queuedCount: 0 }),
        activeSummary: jest.fn(limit => [
          { kind: 'runtime_turn', runtime: 'mock', msg_id: 'msg-1' },
          { kind: 'runtime_turn', runtime: 'mock', msg_id: 'msg-2' },
        ].slice(0, limit)),
      }),
    };
    const bridge = new RuntimeBridge({}, { runtime });

    expect(bridge.activeSummary(1)).toEqual([
      expect.objectContaining({ kind: 'runtime_turn', msg_id: 'msg-1' }),
    ]);
  });

  test('runtime bridge closes one idle session through its concrete cached bridge', async () => {
    const closeSession = jest.fn(async () => true);
    const runtime = {
      id: 'fake_acp',
      createBridge: () => ({
        handleUserText: jest.fn(async () => {}),
        closeSession,
        getQueueStatus: () => ({ activeCount: 0, queuedCount: 0 }),
      }),
    };
    const bridge = new RuntimeBridge({}, { runtime });

    await bridge.handleUserText('owner', 'hello', 'session-idle', { runtime });
    await expect(bridge.closeSession({
      sessionID: 'session-idle',
      runtimeID: 'fake_acp',
      from: 'owner',
      reason: 'session_deleted',
    })).resolves.toBe(true);

    expect(closeSession).toHaveBeenCalledWith('session-idle', {
      from: 'owner',
      reason: 'session_deleted',
    });
  });

  test('session lifecycle close reaches every indexed bridge after a cache-key refresh', async () => {
    let key = 'fake:first';
    const firstClose = jest.fn(async () => true);
    const secondClose = jest.fn(async () => false);
    const runtime = {
      id: 'fake_acp',
      bridgeCacheKey: () => key,
      createBridge: () => ({
        handleUserText: jest.fn(async () => {}),
        closeSession: key === 'fake:first' ? firstClose : secondClose,
        getQueueStatus: () => ({ activeCount: 0, queuedCount: 0 }),
      }),
    };
    const bridge = new RuntimeBridge({}, { runtime });

    await bridge.handleUserText('owner', 'first', 'session-refresh', { runtime });
    key = 'fake:second';
    await bridge.handleUserText('owner', 'second', 'session-refresh', { runtime });
    await expect(bridge.closeSession({
      sessionID: 'session-refresh',
      runtimeID: 'fake_acp',
      from: 'owner',
      reason: 'session_deleted',
    })).resolves.toBe(true);

    expect(firstClose).toHaveBeenCalledTimes(1);
    expect(secondClose).toHaveBeenCalledTimes(1);
  });

  test('failed lifecycle close keeps the exact session binding available for retry', async () => {
    const closeSession = jest.fn()
      .mockRejectedValueOnce(new Error('close failed'))
      .mockResolvedValueOnce(true);
    const runtime = {
      id: 'fake_acp',
      createBridge: () => ({
        handleUserText: jest.fn(async () => {}),
        closeSession,
        getQueueStatus: () => ({ activeCount: 0, queuedCount: 0 }),
      }),
    };
    const bridge = new RuntimeBridge({}, { runtime });

    await bridge.handleUserText('owner', 'hello', 'session-retry', { runtime });
    const closeOptions = {
      sessionID: 'session-retry',
      runtimeID: 'fake_acp',
      from: 'owner',
      reason: 'client_unpaired',
    };
    await expect(bridge.closeSession(closeOptions)).rejects.toThrow('close failed');
    await expect(bridge.closeSession(closeOptions)).resolves.toBe(true);

    expect(closeSession).toHaveBeenCalledTimes(2);
  });

  test('runtime registry defaults to claude_code', () => {
    const runtime = createRuntime();
    expect(runtime.id).toBe('claude_code');
    expect(getRuntimeMeta(runtime).capabilities.streaming).toBe(true);
    expect(isRuntimeSupported('claude_code')).toBe(true);
    expect(isRuntimeSupported('codex')).toBe(true);
    expect(isRuntimeSupported('codex_cli_sandbox')).toBe(true);
    expect(isRuntimeSupported('codex_cli_direct')).toBe(true);
    expect(isRuntimeSupported('unknown_runtime')).toBe(false);
  });

  test('codex runtime exposes publishable Agent-side capabilities', () => {
    const runtime = new CodexRuntime({
      command: 'codex-test',
      version: 'codex-cli test',
      preflightResult: { ok: true, version: 'codex-cli test' },
    });

    expect(runtime.id).toBe(CODEX_RUNTIME_ID);
    expect(runtime.meta()).toEqual(expect.objectContaining({
      id: 'codex',
      label: 'Codex',
      command: 'codex-test',
      command_source: 'option',
      version: 'codex-cli test',
      adapter: 'cli_jsonl',
      adapter_status: 'available',
      adapter_reason: 'codex_cli_available',
      model: DEFAULT_CODEX_MODEL,
      model_source: 'agent_default',
      sandbox: 'read-only',
      sandbox_source: 'agent_default',
      safety_policy: 'read_only_sandbox_no_app_approval',
      permission_model: 'sandbox_only',
      approval_mode: 'unsupported',
      command_policy: 'codex_runtime_event_observed_only',
      file_change_policy: 'codex_runtime_event_observed_only',
      capabilities: expect.objectContaining({
        streaming: true,
        tools: false,
        image_input: true,
        terminal: false,
        terminal_basic: false,
        approvals: false,
        nativeSessions: false,
        compactContext: false,
        codex_exec_json: true,
        codex_command_events: true,
        codex_file_change_events: true,
        codex_sandbox_only: true,
      }),
    }));
  });

  test('codex CLI runtime variants expose distinct sandbox policies', () => {
    const sandboxRuntime = new CodexRuntime({
      id: CODEX_CLI_SANDBOX_RUNTIME_ID,
      command: 'codex-test',
      version: 'codex-cli test',
      preflightResult: { ok: true, version: 'codex-cli test' },
    });
    const directRuntime = new CodexRuntime({
      id: CODEX_CLI_DIRECT_RUNTIME_ID,
      command: 'codex-test',
      version: 'codex-cli test',
      preflightResult: { ok: true, version: 'codex-cli test' },
    });

    expect(sandboxRuntime.meta()).toEqual(expect.objectContaining({
      id: 'codex_cli_sandbox',
      base_runtime: 'codex',
      runtime_kind: 'codex_cli',
      cli_mode: 'sandbox',
      sandbox: 'read-only',
      unsafe_sandbox_allowed: false,
      permission_model: 'sandbox_only',
    }));
    expect(directRuntime.meta()).toEqual(expect.objectContaining({
      id: 'codex_cli_direct',
      base_runtime: 'codex',
      runtime_kind: 'codex_cli',
      cli_mode: 'direct',
      sandbox: 'danger-full-access',
      unsafe_sandbox_allowed: true,
      permission_model: 'host_direct',
      safety_policy: 'trusted_host_direct_no_app_approval',
    }));
  });

  test('codex runtime settings summarize local config without exposing secrets', () => {
    const home = tempHome();
    const configDir = path.join(home, '.codex');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'config.toml'), [
      'model = "fixture-model"',
      'model_provider = "fixture_provider"',
      'sandbox_mode = "danger-full-access"',
      '[model_providers.fixture_provider]',
      'base_url = "https://token.example.invalid/secret"',
      'env_key = "OPENAI_API_KEY"',
    ].join('\n'));

    const settings = resolveCodexSettings({
      HOME: home,
      PATH: '/usr/bin:/bin',
      CODEX_MODEL: 'env-model',
      OPENAI_API_KEY: 'sk-secret-should-not-leak',
      HTTPS_PROXY: 'http://proxy.example.invalid:8080',
    });

    expect(settings).toEqual(expect.objectContaining({
      config_exists: true,
      config_model: 'fixture-model',
      config_model_provider: 'fixture_provider',
      config_sandbox: 'danger-full-access',
      model: 'env-model',
      model_source: 'CODEX_MODEL',
      model_provider: 'fixture_provider',
      sandbox: 'read-only',
      provider_env_keys_present: expect.arrayContaining(['CODEX_MODEL', 'HTTPS_PROXY']),
      sensitive_env_keys_present: expect.arrayContaining(['OPENAI_API_KEY']),
      warnings: expect.arrayContaining([
        'config_model_overridden_by_agent',
        'config_sandbox_overridden_by_agent',
      ]),
    }));
    expect(JSON.stringify(settings)).not.toContain('sk-secret-should-not-leak');
  });

  test('codex sandbox resolver blocks unsafe sandbox unless explicitly enabled', () => {
    expect(resolveCodexSandbox('danger-full-access', {})).toEqual(expect.objectContaining({
      sandbox: 'read-only',
      requested_sandbox: 'danger-full-access',
      sandbox_blocked: true,
      unsafe_sandbox_allowed: false,
    }));
    expect(resolveCodexSandbox('danger-full-access', { CHATCC_CODEX_ALLOW_UNSAFE_SANDBOX: '1' })).toEqual(expect.objectContaining({
      sandbox: 'danger-full-access',
      requested_sandbox: 'danger-full-access',
      sandbox_blocked: false,
      unsafe_sandbox_allowed: true,
    }));
    expect(resolveCodexSettings({
      HOME: tempHome(),
      PATH: '/usr/bin:/bin',
      CHATCC_CODEX_SANDBOX: 'danger-full-access',
    })).toEqual(expect.objectContaining({
      sandbox: 'read-only',
      requested_sandbox: 'danger-full-access',
      sandbox_source: 'agent_safety_override',
      warnings: expect.arrayContaining(['unsafe_sandbox_blocked_by_agent']),
    }));
  });

  test('codex command resolver honors explicit Agent override first', () => {
    const home = tempHome();
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-codex-explicit-'));
    const explicitCodex = path.join(binDir, 'codex-explicit');
    fs.writeFileSync(explicitCodex, '#!/bin/sh\necho codex-cli explicit fixture\n');
    fs.chmodSync(explicitCodex, 0o755);

    expect(resolveCodexCommand({
      CHATCC_CODEX_BIN: explicitCodex,
      CODEX_BIN: '/opt/other/codex',
      PATH: '/usr/bin:/bin',
      HOME: home,
    })).toEqual(expect.objectContaining({
      command: explicitCodex,
      source: 'CHATCC_CODEX_BIN',
      binary_candidates: expect.arrayContaining([
        expect.objectContaining({
          command: explicitCodex,
          source: 'CHATCC_CODEX_BIN',
          selected: true,
          executable: true,
        }),
      ]),
    }));
  });

  test('codex command resolver does not fallback when explicit override is broken', () => {
    const home = tempHome();
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-codex-fallback-'));
    const pathCodex = path.join(binDir, 'codex');
    const missingCodex = path.join(binDir, 'missing-codex');
    fs.writeFileSync(pathCodex, '#!/bin/sh\necho codex-cli path fixture\n');
    fs.chmodSync(pathCodex, 0o755);

    expect(resolveCodexCommand({
      CHATCC_CODEX_BIN: missingCodex,
      PATH: binDir,
      HOME: home,
    })).toEqual(expect.objectContaining({
      command: missingCodex,
      source: 'CHATCC_CODEX_BIN',
      binary_candidates: expect.arrayContaining([
        expect.objectContaining({
          command: missingCodex,
          source: 'CHATCC_CODEX_BIN',
          selected: true,
          executable: false,
        }),
        expect.objectContaining({
          command: pathCodex,
          source: 'path',
          selected: false,
          executable: true,
        }),
      ]),
    }));
  });

  test('codex command resolver discovers codex from PATH', () => {
    const home = tempHome();
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-codex-bin-'));
    const codexPath = path.join(binDir, 'codex');
    fs.writeFileSync(codexPath, '#!/bin/sh\necho codex-cli fixture\n');
    fs.chmodSync(codexPath, 0o755);

    expect(resolveCodexCommand({
      PATH: `${binDir}:/usr/bin:/bin`,
      HOME: home,
    })).toEqual(expect.objectContaining({
      command: codexPath,
      source: 'path',
      binary_candidates: expect.arrayContaining([
        expect.objectContaining({
          command: codexPath,
          source: 'path',
          selected: true,
          executable: true,
        }),
      ]),
    }));
  });

  test('codex command resolver falls back to bundled Codex.app CLI', () => {
    const home = tempHome();
    const bundleCodex = path.join(home, 'Applications/Codex.app/Contents/Resources/codex');
    fs.mkdirSync(path.dirname(bundleCodex), { recursive: true });
    fs.writeFileSync(bundleCodex, '#!/bin/sh\necho codex-cli bundle fixture\n');
    fs.chmodSync(bundleCodex, 0o755);
    const systemBundle = '/Applications/Codex.app/Contents/Resources/codex';
    const expectedCommand = fs.existsSync(systemBundle) ? systemBundle : bundleCodex;

    expect(resolveCodexCommand({
      PATH: '/usr/bin:/bin',
      HOME: home,
    })).toEqual(expect.objectContaining({
      command: expectedCommand,
      source: 'codex_app_bundle',
      binary_candidates: expect.arrayContaining([
        expect.objectContaining({ command: bundleCodex, source: 'codex_app_bundle', executable: true }),
      ]),
    }));
  });

  test('codex bundled app candidates prefer system Applications before user Applications', () => {
    const home = tempHome();

    expect(bundledCodexCandidates({ HOME: home })).toEqual([
      { path: '/Applications/Codex.app/Contents/Resources/codex', source: 'codex_app_bundle' },
      { path: path.join(home, 'Applications/Codex.app/Contents/Resources/codex'), source: 'codex_app_bundle' },
    ]);
    expect(resolveCodexDesktopCommand({ PATH: '/usr/bin:/bin', HOME: home })).toEqual(expect.objectContaining({
      command: '/Applications/Codex.app/Contents/Resources/codex',
      source: 'codex_app_bundle',
      binary_candidates: [
        expect.objectContaining({ command: '/Applications/Codex.app/Contents/Resources/codex', selected: true }),
        expect.objectContaining({ command: path.join(home, 'Applications/Codex.app/Contents/Resources/codex'), selected: false }),
      ],
    }));
  });

  test('codex binary inventory keeps multiple PATH candidates', () => {
    const home = tempHome();
    const firstBin = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-codex-first-'));
    const secondBin = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-codex-second-'));
    for (const [dir, version] of [[firstBin, 'codex-cli first'], [secondBin, 'codex-cli second']]) {
      const codexPath = path.join(dir, 'codex');
      fs.writeFileSync(codexPath, `#!/bin/sh\necho ${version}\n`);
      fs.chmodSync(codexPath, 0o755);
    }

    const candidates = discoverCodexBinaries({
      PATH: `${firstBin}:${secondBin}`,
      HOME: home,
    });

    expect(candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: path.join(firstBin, 'codex'), version: 'codex-cli first' }),
      expect.objectContaining({ command: path.join(secondBin, 'codex'), version: 'codex-cli second' }),
    ]));
  });

  test('claude command resolver exposes selected binary and candidates', () => {
    const home = tempHome();
    const firstBin = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-claude-first-'));
    const secondBin = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-claude-second-'));
    for (const [dir, version] of [[firstBin, '2.1.122 (Claude Code)'], [secondBin, '2.1.190 (Claude Code)']]) {
      const claudePath = path.join(dir, 'claude');
      fs.writeFileSync(claudePath, `#!/bin/sh\necho "${version}"\n`);
      fs.chmodSync(claudePath, 0o755);
    }

    const env = {
      PATH: `${firstBin}:${secondBin}`,
      HOME: home,
    };
    expect(discoverClaudeBinaries(env)).toEqual([
      expect.objectContaining({ command: path.join(firstBin, 'claude'), version: '2.1.122 (Claude Code)' }),
      expect.objectContaining({ command: path.join(secondBin, 'claude'), version: '2.1.190 (Claude Code)' }),
    ]);
    expect(resolveClaudeCommand(env)).toEqual(expect.objectContaining({
      command: path.join(firstBin, 'claude'),
      source: 'path',
      binary_candidates: expect.arrayContaining([
        expect.objectContaining({ command: path.join(firstBin, 'claude'), selected: true }),
        expect.objectContaining({ command: path.join(secondBin, 'claude'), selected: false }),
      ]),
    }));
  });

  test('server meta and Claude bridge resolve the same selected binary', () => {
    const home = tempHome();
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-claude-selected-'));
    const selectedClaude = path.join(binDir, 'claude-selected');
    fs.writeFileSync(selectedClaude, '#!/bin/sh\necho "2.1.250 (Claude Code)"\n');
    fs.chmodSync(selectedClaude, 0o755);

    withEnv({
      CHATCC_RUNTIME: 'claude_code',
      CHATCC_PLATFORM_PROFILE: undefined,
      CLAUDE_CODE_BIN: selectedClaude,
      HOME: home,
      PATH: binDir,
    }, () => {
      const runtimeResolved = resolveClaudeCommand(process.env);
      const bridgeResolved = claudeBridgeInternal.resolveClaudeCommand();
      const meta = collectServerMeta({
        skillInventory: { version: 1, roots: [], skills: [] },
      });
      const claudeMeta = meta.runtimes.find(runtime => runtime.id === 'claude_code');
      const claudeDiagnostic = meta.runtime_inventory.runtimes.find(runtime => runtime.id === 'claude_code');

      expect(runtimeResolved).toEqual(expect.objectContaining({
        command: selectedClaude,
        source: 'CLAUDE_CODE_BIN',
        resolved_path: selectedClaude,
      }));
      expect(bridgeResolved).toBe(selectedClaude);
      expect(meta.runtime).toBe('claude_code');
      expect(meta.claude_version).toBe('2.1.250 (Claude Code)');
      expect(claudeMeta).toEqual(expect.objectContaining({
        command: selectedClaude,
        command_source: 'CLAUDE_CODE_BIN',
        command_resolved_path: selectedClaude,
        version: '2.1.250 (Claude Code)',
        preflight_ok: true,
      }));
      expect(claudeDiagnostic).toEqual(expect.objectContaining({
        command: selectedClaude,
        command_source: 'CLAUDE_CODE_BIN',
        command_resolved_path: selectedClaude,
        preflight_ok: true,
      }));
    });
  });

  test('windows command discovery resolves PATHEXT wrappers', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-win-claude-'));
    const claudeCmd = path.join(binDir, 'claude.cmd');
    fs.writeFileSync(claudeCmd, '@echo off\r\necho 2.1.204 (Claude Code)\r\n');

    const candidates = discoverCommandCandidates({
      commandName: 'claude',
      env: {
        PATH: binDir,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
      },
      platform: 'win32',
    });

    expect(candidates).toEqual([
      expect.objectContaining({
        command: claudeCmd,
        resolved_path: claudeCmd,
        executable: true,
        source: 'path',
      }),
    ]);
  });

  test('native Windows limited profile exposes only Claude Code runtime', () => {
    const previous = process.env.CHATCC_PLATFORM_PROFILE;
    process.env.CHATCC_PLATFORM_PROFILE = 'native_windows_limited';
    try {
      expect(isRuntimeSupported('claude_code')).toBe(true);
      expect(isRuntimeSupported('codex')).toBe(false);
      expect(getRuntimeMetas({ includeUnavailable: true }).map(meta => meta.id)).toEqual(['claude_code']);
    } finally {
      if (previous === undefined) delete process.env.CHATCC_PLATFORM_PROFILE;
      else process.env.CHATCC_PLATFORM_PROFILE = previous;
    }
  });

  test('native Windows limited profile trims Claude capabilities', () => {
    const previous = process.env.CHATCC_PLATFORM_PROFILE;
    process.env.CHATCC_PLATFORM_PROFILE = 'native_windows_limited';
    try {
      const runtime = new ClaudeCodeRuntime({ command: 'claude-test', version: '2.1.204' });
      expect(runtime.capabilities()).toEqual(expect.objectContaining({
        file_tree: true,
        file_read: true,
        file_download: false,
        file_mkdir: false,
        images: false,
        image_input: false,
        runtime_select: false,
        terminal_basic: false,
        terminal_pty: false,
      }));
    } finally {
      if (previous === undefined) delete process.env.CHATCC_PLATFORM_PROFILE;
      else process.env.CHATCC_PLATFORM_PROFILE = previous;
    }
  });

  test('runtime meta list can include available codex runtime', () => {
    const metas = getRuntimeMetas({ includeUnavailable: true });
    expect(metas.map(meta => meta.id)).toEqual(expect.arrayContaining([
      'claude_code',
      'codex',
      'codex_cli_sandbox',
      'codex_cli_direct',
      'codex_desktop',
    ]));
  });

  test('server meta includes runtime declaration and capabilities', () => {
    const meta = collectServerMeta({
      runtimeMeta: {
        id: 'claude_code',
        label: 'Claude Code',
        command: 'claude',
        version: '2.1.178',
        adapter: 'sdk',
        adapter_status: 'primary',
        adapter_reason: 'sdk_available',
        legacy_cli_bridge: false,
        legacy_cli_deprecated: false,
        capabilities: { streaming: true, images: true },
      },
      runtimeDiagnostics: [
        {
          id: 'claude_code',
          label: 'Claude Code',
          command: 'claude',
          command_source: 'path',
          command_resolved_path: '/usr/local/bin/claude',
          binary_candidates: [
            {
              command: '/usr/local/bin/claude',
              source: 'path',
              version: '2.1.178',
              executable: true,
              selected: true,
              resolved_path: '/usr/local/bin/claude',
              error: '',
            },
          ],
          version: '2.1.178',
          preflight_ok: true,
          capabilities: { streaming: true, images: true },
        },
        {
          id: 'codex',
          label: 'Codex',
          command: '/missing/codex',
          command_source: 'path',
          preflight_ok: false,
          preflight_error: 'Codex CLI not found or not executable: /missing/codex',
          capabilities: { streaming: true, runtime_select: true },
        },
      ],
      skillInventory: {
        version: 1,
        roots: [{ scope: 'agents', path: '~/.agents/skills' }],
        skills: [{
          skill_id: 'grill-me',
          name: 'grill-me',
          description: 'Review plans strictly',
          triggers: ['/grilling'],
          installed: true,
          scope: 'agents',
          install_path: '~/.agents/skills/grill-me',
          source: 'local',
          disable_model_invocation: true,
        }],
      },
    });

    expect(meta.runtime).toBe('claude_code');
    expect(meta.runtime_label).toBe('Claude Code');
    expect(meta.runtime_version).toBe('2.1.178');
    expect(meta.runtime_adapter).toBe('sdk');
    expect(meta.runtime_adapter_status).toBe('primary');
    expect(meta.runtime_adapter_reason).toBe('sdk_available');
    expect(meta.legacy_cli_bridge).toBe(false);
    expect(meta.legacy_cli_deprecated).toBe(false);
    expect(meta.claude_version).toBe('2.1.178');
    expect(meta.capabilities).toEqual(expect.objectContaining({
      streaming: true,
      images: true,
      file_download: true,
    }));
    expect(meta.capability_list).toEqual(expect.arrayContaining([
      'file_download',
      'skill_inventory',
      'tool_approval_ack',
      'question_answer_ack',
      'question_lifecycle_v1',
    ]));
    expect(meta.capabilities.tool_approval_ack).toBe(true);
    expect(meta.capabilities.question_answer_ack).toBe(true);
    expect(meta.capabilities.question_lifecycle_v1).toBe(true);
    expect(meta.manifest).toEqual(expect.objectContaining({
      version: expect.any(String),
      protocol_version: 2,
      min_protocol_version: 2,
      capabilities: expect.objectContaining({
        file_download: true,
        tool_approval_ack: true,
        question_answer_ack: true,
        question_lifecycle_v1: true,
      }),
    }));
    expect(meta.runtime_capabilities).toEqual(expect.objectContaining({
      streaming: true,
      images: true,
      file_download: true,
    }));
    expect(meta.runtimes).toEqual([
      expect.objectContaining({
        id: 'claude_code',
        version: '2.1.178',
        capabilities: expect.objectContaining({ streaming: true, images: true, file_download: true }),
      }),
    ]);
    expect(meta.runtime_inventory).toEqual(expect.objectContaining({
      version: 1,
      runtimes: expect.arrayContaining([
        expect.objectContaining({ id: 'claude_code', preflight_ok: true }),
        expect.objectContaining({
          id: 'codex',
          preflight_ok: false,
          preflight_error: expect.stringContaining('Codex CLI not found'),
          capabilities: expect.objectContaining({ runtime_select: true }),
        }),
      ]),
    }));
    expect(meta.skill_inventory).toEqual(expect.objectContaining({
      version: 1,
      skills: [
        expect.objectContaining({
          skill_id: 'grill-me',
          triggers: ['/grilling'],
          scope: 'agents',
          install_path: '~/.agents/skills/grill-me',
          disable_model_invocation: true,
        }),
      ],
    }));
  });

  test('server meta advertises a writable diagnostic workspace under Agent home', async () => {
    const home = tempHome();
    const workspaceSnapshot = await inspectServerWorkspaces({ homeDir: home });
    const meta = collectServerMeta({
      agentID: 'agent-runtime-test',
      homeDir: home,
      runtimeMeta: {
        id: 'claude_code',
        label: 'Claude Code',
        command: 'claude',
        version: '2.1.178',
        capabilities: { streaming: true },
      },
      runtimeMetas: [],
      runtimeDiagnostics: [],
      skillInventory: { version: 1, roots: [], skills: [] },
      workspaceSnapshot,
    });
    const expectedPath = path.join(home, '.chatcc', 'diagnostic-workspace');

    expect(meta.diagnostic_workspace).toEqual(expect.objectContaining({
      name: 'ChatCC Diagnostic Workspace',
      path: expectedPath,
      kind: 'diagnostic',
    }));
    expect(meta.agent_id).toBe('agent-runtime-test');
    expect(meta.capability_list).toContain('workspace_list');
    expect(meta.capabilities.workspace_list).toBe(true);
    expect(fs.statSync(expectedPath).isDirectory()).toBe(true);
    expect(meta.suggestedWorkspaces).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: expectedPath, kind: 'diagnostic' }),
    ]));
  });

  test('capability probe reports core capabilities and only a runtime probe summary', () => {
    const probe = collectCapabilityProbe({
      traceID: 'trace-runtime-capability',
      runtimeMeta: {
        id: 'claude_code',
        label: 'Claude Code',
        version: '2.1.178',
        capabilities: { streaming: true, images: true },
      },
      runtimeDiagnostics: [
        {
          id: 'claude_code',
          label: 'Claude Code',
          version: '2.1.178',
          preflight_ok: true,
          capabilities: { streaming: true },
        },
      ],
    });

    expect(probe).toEqual(expect.objectContaining({
      agentVersion: expect.any(String),
      protocolVersion: 2,
      protocol_version: 2,
      minProtocolVersion: 2,
      min_protocol_version: 2,
      traceId: 'trace-runtime-capability',
      trace_id: 'trace-runtime-capability',
      runtime: 'claude_code',
      capability_probe_complete: true,
    }));
    expect(probe.capabilities).toEqual(expect.objectContaining({
      file: expect.objectContaining({ tree: true, read: true, download: true }),
      shell: expect.objectContaining({ terminal_basic: true }),
      agent: expect.objectContaining({ server_meta: true, capability_probe: true, workspace_list: true, runtime_select: true }),
      session: expect.objectContaining({ create: true, sync: true, streaming: true }),
    }));
    expect(probe.capability_map).toEqual(expect.objectContaining({
      capability_probe: true,
      file_download: true,
      streaming: true,
    }));
    expect(probe.runtime_probe).toEqual(expect.objectContaining({
      version: 1,
      refresh_state: 'direct',
      stale: false,
    }));
    expect(probe.runtime_probe).not.toHaveProperty('runtimes');
  });

  test('server meta applies native Windows limited capability policy', () => {
    const previous = process.env.CHATCC_PLATFORM_PROFILE;
    process.env.CHATCC_PLATFORM_PROFILE = 'native_windows_limited';
    try {
      const meta = collectServerMeta({
        runtimeMeta: {
          id: 'claude_code',
          label: 'Claude Code',
          command: 'claude',
          version: '2.1.204',
          capabilities: {
            streaming: true,
            file_tree: true,
            file_read: true,
            file_download: true,
            terminal_basic: true,
            runtime_select: true,
            skill_inventory: true,
          },
        },
        runtimeMetas: [],
        runtimeDiagnostics: [],
      });

      expect(meta.capabilities).toEqual(expect.objectContaining({
        file_tree: true,
        file_read: true,
        file_download: false,
        terminal_basic: false,
        runtime_select: false,
        skill_inventory: false,
      }));
      expect(meta.capability_list).toEqual(expect.arrayContaining(['stream_json_input', 'file_tree', 'file_read']));
      expect(meta.capability_list).not.toEqual(expect.arrayContaining(['file_download', 'terminal_basic', 'runtime_select']));
      expect(meta.skill_inventory).toEqual(expect.objectContaining({
        disabled: true,
        reason: 'capability_disabled',
      }));
    } finally {
      if (previous === undefined) delete process.env.CHATCC_PLATFORM_PROFILE;
      else process.env.CHATCC_PLATFORM_PROFILE = previous;
    }
  });

  test('server meta can advertise multiple available runtimes', () => {
    const meta = collectServerMeta({
      runtimeMeta: {
        id: 'claude_code',
        label: 'Claude Code',
        command: 'claude',
        version: '2.1.178',
        adapter: 'sdk',
        adapter_status: 'primary',
        adapter_reason: 'sdk_available',
        capabilities: { streaming: true, images: true },
      },
      runtimeMetas: [
        {
          id: 'claude_code',
          label: 'Claude Code',
          version: '2.1.178',
          capabilities: { streaming: true },
        },
        {
          id: 'codex',
          label: 'Codex',
          version: 'codex-cli test',
          adapter: 'cli_jsonl',
          adapter_status: 'available',
          model: 'gpt-5.5',
          capabilities: { streaming: true, codex_exec_json: true, compactContext: false },
        },
      ],
    });

    expect(meta.runtimes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'claude_code' }),
      expect.objectContaining({
        id: 'codex',
        model: 'gpt-5.5',
        capabilities: expect.objectContaining({
          streaming: true,
          codex_exec_json: true,
          compactContext: false,
        }),
      }),
    ]));
  });

  test('session runtime helpers preserve legacy claude session compatibility', () => {
    const legacy = hydrateSessionRuntime({ id: 's1', claudeSessionId: 'claude-sess-1' });

    expect(legacy.runtime).toBe('claude_code');
    expect(legacy.runtimeSessionId).toBe('claude-sess-1');
    expect(legacy.claudeSessionId).toBe('claude-sess-1');
    expect(getRuntimeSessionId(legacy)).toBe('claude-sess-1');

    setRuntimeSessionId(legacy, 'runtime-sess-2');
    expect(legacy.runtimeSessionId).toBe('runtime-sess-2');
    expect(legacy.claudeSessionId).toBe('runtime-sess-2');
    expect(serializeSessionRuntime(legacy)).toEqual({
      runtime: 'claude_code',
      runtime_session_id: 'runtime-sess-2',
      claude_session_id: 'runtime-sess-2',
    });

    clearRuntimeSessionId(legacy);
    expect(legacy.runtimeSessionId).toBeNull();
    expect(legacy.claudeSessionId).toBeNull();
  });

  test('runtime bridge maps generic runtime session options to claude bridge options', () => {
    const fakeBridge = {
      handleUserText: jest.fn(),
      handleCompact: jest.fn(),
      getQueueStatus: jest.fn(() => ({ running: 0, queued: 0 })),
      killAll: jest.fn(),
      cancelGeneration: jest.fn(),
      resolveToolApproval: jest.fn(),
      resolveQuestionAnswer: jest.fn(),
    };
    const fakeRuntime = {
      id: 'fake_runtime',
      createBridge: jest.fn(() => fakeBridge),
    };
    const onRuntimeSessionId = jest.fn();
    const bridge = new RuntimeBridge({ send: jest.fn() }, {
      runtime: fakeRuntime,
      maxConcurrency: 2,
      queueTimeoutMs: 3000,
    });

    expect(fakeRuntime.createBridge).toHaveBeenCalledWith(expect.any(Object), {
      maxConcurrency: 2,
      queueTimeoutMs: 3000,
    });

    bridge.handleUserText('ccu_1', 'hello', 'sess_1', {
      runtimeSessionId: 'runtime-sess-1',
      onRuntimeSessionId,
    });

    expect(fakeBridge.handleUserText).toHaveBeenCalledWith('ccu_1', 'hello', 'sess_1', expect.objectContaining({
      runtimeSessionId: 'runtime-sess-1',
      claudeSessionId: 'runtime-sess-1',
      onRuntimeSessionId,
      onClaudeSessionId: onRuntimeSessionId,
    }));

    bridge.handleCompact('ccu_1', 'sess_1', { runtimeSessionId: 'runtime-sess-1' });
    expect(fakeBridge.handleCompact).toHaveBeenCalledWith('ccu_1', 'sess_1', expect.objectContaining({
      runtimeSessionId: 'runtime-sess-1',
      claudeSessionId: 'runtime-sess-1',
    }));
  });
});
