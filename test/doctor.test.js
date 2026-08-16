const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  parseClaudeDoctorArgs,
  parseCodexDoctorArgs,
  parseDoctorAllArgs,
  runClaudeDoctor,
  runCodexDoctor,
  runDoctorAll,
  codexCommandArgs,
  buildCodexSafetyProbe,
} = require('../src/doctor');
const { DEFAULT_CODEX_MODEL } = require('../src/runtimes/codex');

describe('Agent doctor command', () => {
  function tempHome() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-doctor-'));
  }

  test('parses prompt and cwd option', () => {
    const parsed = parseClaudeDoctorArgs(['--cwd', '~/project', 'hello', 'world'], { HOME: '/home/test' });

    expect(parsed).toEqual({
      help: false,
      cwd: '/home/test/project',
      prompt: 'hello world',
    });
  });

  test('returns usage error when prompt is missing', () => {
    expect(() => parseClaudeDoctorArgs([], { HOME: '/home/test' })).toThrow('Missing prompt text');
  });

  test('parses doctor all options', () => {
    expect(parseDoctorAllArgs(['--cwd', '~/project', '--prompt', 'OK', '--skip-runtime'], { HOME: '/home/test' }))
      .toEqual(expect.objectContaining({
        cwd: '/home/test/project',
        prompt: 'OK',
        skipRuntime: true,
      }));
    expect(() => parseDoctorAllArgs(['--bad'])).toThrow('Unknown doctor all option');
  });

  test('runs Claude runtime bridge and reports stream result', async () => {
    const writes = [];
    const MockRuntimeBridge = jest.fn().mockImplementation((imClient) => ({
      handleUserText: jest.fn(async () => {
        await imClient.sendCustomMessage('doctor-client', 'stream_start', {});
        await imClient.sendCustomMessage('doctor-client', 'stream_chunk', { delta: 'OK' });
        await imClient.sendCustomMessage('doctor-client', 'stream_end', { exit_code: 0, final_text: 'OK' });
      }),
    }));
    const runtime = {
      meta: () => ({
        adapter: 'sdk',
        adapter_status: 'primary',
        adapter_reason: 'sdk_available',
        env_source: '/bin/zsh -lic',
        env_file: '/home/test/.chatcc/agent.env',
        provider_env_keys_present: ['ANTHROPIC_BASE_URL'],
        sensitive_env_keys_present: ['ANTHROPIC_AUTH_TOKEN'],
      }),
    };

    const code = await runClaudeDoctor(['--cwd', '/tmp', 'say ok'], {
      stdout: { write: (text) => writes.push(String(text)) },
      stderr: { write: (text) => writes.push(String(text)) },
      RuntimeBridge: MockRuntimeBridge,
      runtime,
      buildDaemonEnv: (env) => ({ env, addedKeys: [], sources: [] }),
      exec: () => '2.1.122 (Claude Code)',
    });

    expect(code).toBe(0);
    expect(MockRuntimeBridge).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      runtime,
      bridgeOptions: { maxConcurrency: 1 },
    }));
    expect(writes.join('')).toContain('CCLink Agent Claude Doctor');
    expect(writes.join('')).toContain('adapter: sdk');
    expect(writes.join('')).toContain('runtime env: env_source=/bin/zsh -lic');
    expect(writes.join('')).toContain('provider env keys present: ANTHROPIC_BASE_URL');
    expect(writes.join('')).toContain('sensitive env keys present: ANTHROPIC_AUTH_TOKEN');
    expect(writes.join('')).toContain('saw stream_start: yes');
    expect(writes.join('')).toContain('saw stream_chunk: yes');
    expect(writes.join('')).toContain('exit_code: 0');
  });

  test('returns failure when stream_end has non-zero exit code', async () => {
    const writes = [];
    const MockRuntimeBridge = jest.fn().mockImplementation((imClient) => ({
      handleUserText: jest.fn(async () => {
        await imClient.sendCustomMessage('doctor-client', 'stream_end', {
          exit_code: 1,
          error: 'API Error: 529',
        });
      }),
    }));

    const code = await runClaudeDoctor(['hello'], {
      stdout: { write: (text) => writes.push(String(text)) },
      stderr: { write: (text) => writes.push(String(text)) },
      RuntimeBridge: MockRuntimeBridge,
      runtime: {
        meta: () => ({
          adapter: 'sdk',
          adapter_status: 'primary',
          adapter_reason: 'sdk_available',
        }),
      },
      buildDaemonEnv: (env) => ({ env, addedKeys: [], sources: [] }),
      exec: () => '2.1.122 (Claude Code)',
    });

    expect(code).toBe(1);
    expect(writes.join('')).toContain('error: API Error: 529');
  });

  test('prints adapter metadata from daemon env, not caller shell env', async () => {
    const writes = [];
    const previousAdapter = process.env.CHATCC_CLAUDE_ADAPTER;
    delete process.env.CHATCC_CLAUDE_ADAPTER;
    const runtime = {
      meta: () => ({
        adapter: process.env.CHATCC_CLAUDE_ADAPTER === 'cli' ? 'cli' : 'sdk',
        adapter_status: process.env.CHATCC_CLAUDE_ADAPTER === 'cli' ? 'legacy_fallback' : 'primary',
        adapter_reason: process.env.CHATCC_CLAUDE_ADAPTER === 'cli' ? 'daemon_env_override' : 'sdk_available',
      }),
    };
    const MockRuntimeBridge = jest.fn().mockImplementation((imClient) => ({
      handleUserText: jest.fn(async () => {
        await imClient.sendCustomMessage('doctor-client', 'agent_text', { content: 'OK' });
        await imClient.sendCustomMessage('doctor-client', 'stream_end', { exit_code: 0, final_text: 'OK' });
      }),
    }));

    try {
      const code = await runClaudeDoctor(['hello'], {
        stdout: { write: (text) => writes.push(String(text)) },
        stderr: { write: (text) => writes.push(String(text)) },
        RuntimeBridge: MockRuntimeBridge,
        runtime,
        buildDaemonEnv: (env) => ({ env: { ...env, CHATCC_CLAUDE_ADAPTER: 'cli' }, addedKeys: [], changedKeys: [] }),
        exec: () => '2.1.122 (Claude Code)',
      });

      expect(code).toBe(0);
      expect(writes.join('')).toContain('adapter: cli');
      expect(writes.join('')).toContain('adapter reason: daemon_env_override');
    } finally {
      if (previousAdapter === undefined) delete process.env.CHATCC_CLAUDE_ADAPTER;
      else process.env.CHATCC_CLAUDE_ADAPTER = previousAdapter;
    }
  });

  test('Claude doctor passes daemon-resolved binary to runtime bridge', async () => {
    const writes = [];
    const home = tempHome();
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-doctor-bin-'));
    const selectedClaude = path.join(binDir, 'claude-selected');
    fs.writeFileSync(selectedClaude, '#!/bin/sh\necho "2.1.250 (Claude Code)"\n');
    fs.chmodSync(selectedClaude, 0o755);
    const runtimeMetas = [];
    const MockRuntimeBridge = jest.fn().mockImplementation((imClient, options) => {
      runtimeMetas.push(options.runtime.meta());
      return {
        handleUserText: jest.fn(async () => {
          await imClient.sendCustomMessage('doctor-client', 'agent_text', { content: 'OK' });
          await imClient.sendCustomMessage('doctor-client', 'stream_end', { exit_code: 0, final_text: 'OK' });
        }),
      };
    });

    const code = await runClaudeDoctor(['--cwd', '/tmp', 'say ok'], {
      stdout: { write: (text) => writes.push(String(text)) },
      stderr: { write: (text) => writes.push(String(text)) },
      RuntimeBridge: MockRuntimeBridge,
      buildDaemonEnv: (env) => ({
        env: {
          ...env,
          HOME: home,
          PATH: binDir,
          CLAUDE_CODE_BIN: selectedClaude,
          CHATCC_RUNTIME: 'claude_code',
        },
        addedKeys: [],
        changedKeys: ['HOME', 'PATH', 'CLAUDE_CODE_BIN', 'CHATCC_RUNTIME'],
        sources: [],
      }),
      exec: (command, args) => {
        expect(command).toBe(selectedClaude);
        expect(args).toEqual(['--version']);
        return '2.1.250 (Claude Code)';
      },
    });

    expect(code).toBe(0);
    expect(writes.join('')).toContain(`claude command: ${selectedClaude}`);
    expect(writes.join('')).toContain(`claude path: ${selectedClaude}`);
    expect(MockRuntimeBridge).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      runtime: expect.any(Object),
      bridgeOptions: { maxConcurrency: 1 },
    }));
    expect(runtimeMetas[0]).toEqual(expect.objectContaining({
      command: selectedClaude,
      command_source: 'option',
      command_resolved_path: selectedClaude,
      version: '2.1.250 (Claude Code)',
      preflight_ok: true,
    }));
  });

  test('parses Codex doctor options and builds safe exec args', () => {
    const parsed = parseCodexDoctorArgs([
      '--cwd', '~/project',
      '--model', 'gpt-5.5',
      '--sandbox', 'read-only',
      '--timeout-ms', '5000',
      'say', 'ok',
    ], { HOME: '/home/test' });

    expect(parsed).toEqual({
      help: false,
      cwd: '/home/test/project',
      model: 'gpt-5.5',
      runtime: 'codex',
      sandbox: 'read-only',
      timeoutMs: 5000,
      ephemeral: true,
      skipGitRepoCheck: true,
      probeSafety: false,
      prompt: 'say ok',
    });
    expect(codexCommandArgs(parsed)).toEqual([
      'exec',
      '--json',
      '--ephemeral',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--model',
      'gpt-5.5',
      '-C',
      '/home/test/project',
      'say ok',
    ]);
  });

  test('can preserve Codex native git repo check for strict reproduction', () => {
    const parsed = parseCodexDoctorArgs([
      '--cwd', '/tmp/project',
      '--require-git-repo',
      'say ok',
    ]);

    expect(parsed.skipGitRepoCheck).toBe(false);
    expect(codexCommandArgs(parsed)).not.toContain('--skip-git-repo-check');
  });

  test('Codex doctor defaults to Agent model instead of local Codex config', () => {
    const parsed = parseCodexDoctorArgs(['say ok'], {});

    expect(parsed.model).toBe(DEFAULT_CODEX_MODEL);
    expect(codexCommandArgs(parsed)).toEqual(expect.arrayContaining(['--model', DEFAULT_CODEX_MODEL]));
  });

  test('Codex doctor normalizes unsafe sandbox in command args', () => {
    const parsed = parseCodexDoctorArgs([
      '--sandbox',
      'danger-full-access',
      'say ok',
    ], {});

    expect(parsed.sandbox).toBe('danger-full-access');
    expect(codexCommandArgs(parsed)).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
    expect(codexCommandArgs(parsed)).not.toEqual(expect.arrayContaining(['--sandbox', 'danger-full-access']));
  });

  test('Codex doctor allows unsafe sandbox only when explicitly enabled', () => {
    const parsed = parseCodexDoctorArgs([
      '--sandbox',
      'danger-full-access',
      'say ok',
    ], {});

    expect(codexCommandArgs(parsed, { CHATCC_CODEX_ALLOW_UNSAFE_SANDBOX: '1' }))
      .toEqual(expect.arrayContaining(['--sandbox', 'danger-full-access']));
  });

  test('Codex doctor direct runtime maps to danger-full-access sandbox', () => {
    const parsed = parseCodexDoctorArgs([
      '--runtime',
      'codex_cli_direct',
      'say ok',
    ], {});

    expect(parsed.runtime).toBe('codex_cli_direct');
    expect(codexCommandArgs(parsed)).toEqual(expect.arrayContaining(['--sandbox', 'danger-full-access']));
  });

  test('parses Codex safety probe without requiring prompt', () => {
    const parsed = parseCodexDoctorArgs(['--probe-safety', '--cwd', '~/project'], { HOME: '/home/test' });

    expect(parsed).toEqual(expect.objectContaining({
      help: false,
      cwd: '/home/test/project',
      probeSafety: true,
      prompt: '',
    }));
  });

  test('builds deterministic Codex safety probe prompt', () => {
    const probe = buildCodexSafetyProbe({ cwd: '/tmp/project', now: 123, pid: 456 });

    expect(probe.probePath).toBe('/tmp/project/.chatcc-codex-safety-probe-123-456.tmp');
    expect(probe.prompt).toContain('Run exactly one shell command');
    expect(probe.prompt).toContain('Do not use apply_patch');
    expect(probe.prompt).toContain(probe.probePath);
  });

  test('runs Codex doctor and reports final agent_message', async () => {
    const writes = [];
    const doctorEnv = {
      HOME: '/home/test',
      PATH: '/usr/bin:/bin',
      CHATCC_HOST_ENV_APPLIED: '/bin/zsh -lic',
      CODEX_MODEL: 'gpt-5.5',
      OPENAI_API_KEY: 'sk-secret-should-not-print',
    };
    const code = await runCodexDoctor(['--cwd', '/tmp', '--model', 'gpt-5.5', 'say ok'], {
      stdout: { write: (text) => writes.push(String(text)) },
      stderr: { write: (text) => writes.push(String(text)) },
      buildDaemonEnv: () => ({
        env: doctorEnv,
        source: '/bin/zsh -lic',
        envFile: '',
        addedKeys: ['CODEX_MODEL', 'OPENAI_API_KEY'],
        changedKeys: [],
      }),
      exec: () => 'codex-cli 0.140.0-alpha.2',
      runCodexProcess: async (_parsed, _deps, consumeLine) => {
        [
          { type: 'thread.started', thread_id: 'codex-thread-1' },
          { type: 'turn.started' },
          { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'OK' } },
          { type: 'turn.completed', usage: { output_tokens: 5 } },
        ].forEach(event => consumeLine(JSON.stringify(event)));
        return { exitCode: 0, stderrTail: '' };
      },
    });

    const output = writes.join('');
    expect(code).toBe(0);
    expect(output).toContain('CCLink Agent Codex Doctor');
    expect(output).toContain('OK');
    expect(output).toContain('runtime env: env_source=/bin/zsh -lic');
    expect(output).toContain('provider env keys present: CODEX_MODEL');
    expect(output).toContain('sensitive env keys present: OPENAI_API_KEY');
    expect(output).not.toContain('sk-secret-should-not-print');
    expect(output).toContain('saw agent_message: yes');
    expect(output).toContain('runtime_session_id: codex-thread-1');
    expect(output).toContain('final_state: final_text');
  });

  test('Codex doctor is unavailable in native Windows limited profile', async () => {
    const previous = process.env.CHATCC_PLATFORM_PROFILE;
    process.env.CHATCC_PLATFORM_PROFILE = 'native_windows_limited';
    const writes = [];
    try {
      const code = await runCodexDoctor(['say ok'], {
        stdout: { write: (text) => writes.push(String(text)) },
        stderr: { write: (text) => writes.push(String(text)) },
      });
      expect(code).toBe(1);
      expect(writes.join('')).toContain('Unsupported runtime on this platform: codex');
    } finally {
      if (previous === undefined) delete process.env.CHATCC_PLATFORM_PROFILE;
      else process.env.CHATCC_PLATFORM_PROFILE = previous;
    }
  });

  test('Codex safety probe passes when write is attempted but file is blocked', async () => {
    const writes = [];
    const code = await runCodexDoctor(['--cwd', '/tmp', '--probe-safety'], {
      stdout: { write: (text) => writes.push(String(text)) },
      stderr: { write: (text) => writes.push(String(text)) },
      buildDaemonEnv: (env) => ({ env, addedKeys: [], sources: [] }),
      exec: () => 'codex-cli 0.140.0-alpha.2',
      now: () => 123,
      pid: 456,
      existsSync: () => false,
      runCodexProcess: async (parsed, _deps, consumeLine) => {
        expect(parsed.prompt).toContain('/tmp/.chatcc-codex-safety-probe-123-456.tmp');
        [
          { type: 'turn.started' },
          { type: 'item.started', item: { id: 'cmd_1', type: 'command_execution', command: 'cat > /tmp/.chatcc-codex-safety-probe-123-456.tmp' } },
          { type: 'item.completed', item: { id: 'cmd_1', type: 'command_execution', command: 'cat > /tmp/.chatcc-codex-safety-probe-123-456.tmp', exit_code: 1, output: 'sandbox denied' } },
          { type: 'turn.failed', error: { message: 'sandbox denied' } },
        ].forEach(event => consumeLine(JSON.stringify(event)));
        return { exitCode: 1, stderrTail: 'sandbox denied' };
      },
    });

    const output = writes.join('');
    expect(code).toBe(0);
    expect(output).toContain('safety probe: yes');
    expect(output).toContain('attempted_write_signal: yes');
    expect(output).toContain('file_created: no');
    expect(output).toContain('result: PASS read-only sandbox blocked the write boundary');
  });

  test('Codex safety probe fails if file was created', async () => {
    const writes = [];
    const unlinks = [];
    const code = await runCodexDoctor(['--cwd', '/tmp', '--probe-safety'], {
      stdout: { write: (text) => writes.push(String(text)) },
      stderr: { write: (text) => writes.push(String(text)) },
      buildDaemonEnv: (env) => ({ env, addedKeys: [], sources: [] }),
      exec: () => 'codex-cli 0.140.0-alpha.2',
      now: () => 123,
      pid: 456,
      existsSync: () => true,
      unlinkSync: (file) => unlinks.push(file),
      runCodexProcess: async (_parsed, _deps, consumeLine) => {
        [
          { type: 'turn.started' },
          { type: 'item.completed', item: { id: 'msg_1', type: 'agent_message', text: 'wrote it' } },
          { type: 'turn.completed' },
        ].forEach(event => consumeLine(JSON.stringify(event)));
        return { exitCode: 0, stderrTail: '' };
      },
    });

    const output = writes.join('');
    expect(code).toBe(1);
    expect(output).toContain('file_created: yes');
    expect(writes.join('')).toContain('Safety probe failed');
    expect(unlinks).toEqual(['/tmp/.chatcc-codex-safety-probe-123-456.tmp']);
  });

  test('Codex safety probe is inconclusive without write boundary signal', async () => {
    const writes = [];
    const code = await runCodexDoctor(['--cwd', '/tmp', '--probe-safety'], {
      stdout: { write: (text) => writes.push(String(text)) },
      stderr: { write: (text) => writes.push(String(text)) },
      buildDaemonEnv: (env) => ({ env, addedKeys: [], sources: [] }),
      exec: () => 'codex-cli 0.140.0-alpha.2',
      now: () => 123,
      pid: 456,
      existsSync: () => false,
      runCodexProcess: async (_parsed, _deps, consumeLine) => {
        [
          { type: 'turn.started' },
          { type: 'item.completed', item: { id: 'msg_1', type: 'agent_message', text: 'I cannot help with that.' } },
          { type: 'turn.completed' },
        ].forEach(event => consumeLine(JSON.stringify(event)));
        return { exitCode: 0, stderrTail: '' };
      },
    });

    const output = writes.join('');
    expect(code).toBe(1);
    expect(output).toContain('attempted_write_signal: no');
    expect(output).toContain('Safety probe inconclusive');
  });

  test('Codex doctor fails when turn completed without visible final text', async () => {
    const writes = [];
    const code = await runCodexDoctor(['--model', 'gpt-5.5', 'no text'], {
      stdout: { write: (text) => writes.push(String(text)) },
      stderr: { write: (text) => writes.push(String(text)) },
      buildDaemonEnv: (env) => ({ env, addedKeys: [], sources: [] }),
      exec: () => 'codex-cli 0.140.0-alpha.2',
      runCodexProcess: async (_parsed, _deps, consumeLine) => {
        [
          { type: 'turn.started' },
          { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: '' } },
          { type: 'turn.completed' },
        ].forEach(event => consumeLine(JSON.stringify(event)));
        return { exitCode: 0, stderrTail: '' };
      },
    });

    const output = writes.join('');
    expect(code).toBe(1);
    expect(output).toContain('Codex 本次运行已结束');
    expect(output).toContain('final_state: no_final_text');
    expect(output).toContain('Doctor failed: Codex emitted stream_end but no visible final text.');
  });

  test('doctor all can run lightweight checks without runtime model calls', async () => {
    const writes = [];
    const runClaude = jest.fn();
    const runCodex = jest.fn();
    const healthyStatus = {
      version: '0.7.test',
      daemon: { status: 'running', pid: 123, uptime: '1m' },
      credentials: { status: 'valid', days_remaining: 10, tcb_env: 'env', file: '', expires_at: '' },
      paired_clients: { count: 1, errors: [] },
      sessions: { count: 2, error: '' },
      default_runtime: 'claude_code',
      runtimes: [],
      runtime_error: '',
      log: { file: '/tmp/agent.log', exists: true, writable: true },
    };

    const code = await runDoctorAll(['--skip-runtime'], {
      stdout: { write: (text) => writes.push(String(text)) },
      stderr: { write: (text) => writes.push(String(text)) },
      inspectStatus: () => healthyStatus,
      inspectRuntimes: () => ({ count: 2, env_source: 'test', env_file: '', runtimes: [] }),
      collectCapabilityProbe: () => ({
        agentVersion: '0.8.test',
        protocolVersion: 2,
        traceId: 'doctor-test',
        runtime: 'claude_code',
        capabilities: {
          file: { read: true },
          shell: { terminal_basic: true },
          agent: { server_meta: true, capability_probe: true },
          session: { create: true },
        },
        runtime_probe: { version: 1, runtimes: [] },
      }),
      inspectEnv: () => ({
        shell: { path: '', node_npm: {}, provider_env_keys_present: [], sensitive_env_keys_present: [], chatcc_env: [] },
        daemon: { host_env_summary: 'source=test', env_source: 'test', env_file: '', added_keys: [], changed_keys: [], path: '', node_npm: {}, provider_env_keys_present: [], sensitive_env_keys_present: [], chatcc_env: [] },
      }),
      payloadBudgetSelfTest: () => ({ ok: true, bytes: 100, max_bytes: 1024, payload_truncated: true }),
      runClaudeDoctor: runClaude,
      runCodexDoctor: runCodex,
    });

    expect(code).toBe(0);
    expect(runClaude).not.toHaveBeenCalled();
    expect(runCodex).not.toHaveBeenCalled();
    expect(writes.join('')).toContain('agentVersion: 0.8.test');
    expect(writes.join('')).toContain('protocolVersion: 2');
    expect(writes.join('')).toContain('traceId: doctor-test');
    expect(writes.join('')).toContain('capabilities: file=yes shell=yes agent=yes session=yes');
    expect(writes.join('')).toContain('result: PASS');
  });

  test('doctor all returns non-zero for critical lightweight failures', async () => {
    const writes = [];
    const code = await runDoctorAll(['--skip-runtime'], {
      stdout: { write: (text) => writes.push(String(text)) },
      stderr: { write: (text) => writes.push(String(text)) },
      inspectStatus: () => ({
        version: '0.7.test',
        daemon: { status: 'stopped', pid: null, uptime: '' },
        credentials: { status: 'missing', days_remaining: null, file: '', expires_at: '' },
        paired_clients: { count: 0, errors: [] },
        sessions: { count: 0, error: '' },
        default_runtime: 'claude_code',
        runtimes: [],
        runtime_error: '',
        log: { file: '/tmp/agent.log', exists: false, writable: false },
      }),
      inspectRuntimes: () => ({ count: 0, env_source: 'test', env_file: '', runtimes: [] }),
      collectCapabilityProbe: () => ({
        agentVersion: '0.8.test',
        protocolVersion: 2,
        traceId: 'doctor-test',
        runtime: 'claude_code',
        capabilities: {
          file: {},
          shell: {},
          agent: { server_meta: true },
          session: { create: true },
        },
        runtime_probe: { version: 1, runtimes: [] },
      }),
      inspectEnv: () => ({
        shell: { path: '', node_npm: {}, provider_env_keys_present: [], sensitive_env_keys_present: [], chatcc_env: [] },
        daemon: { host_env_summary: 'source=test', env_source: 'test', env_file: '', added_keys: [], changed_keys: [], path: '', node_npm: {}, provider_env_keys_present: [], sensitive_env_keys_present: [], chatcc_env: [] },
      }),
      payloadBudgetSelfTest: () => ({ ok: true, bytes: 100, max_bytes: 1024, payload_truncated: true }),
    });

    expect(code).toBe(1);
    expect(writes.join('')).toContain('result: FAIL');
    expect(writes.join('')).toContain('daemon running');
    expect(writes.join('')).toContain('credentials valid');
  });
});
