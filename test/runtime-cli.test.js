const {
  inspectRuntimes,
  parseRuntimeArgs,
  runRuntimesCommand,
} = require('../src/runtime-cli');

describe('runtime CLI', () => {
  test('parses runtime options', () => {
    expect(parseRuntimeArgs(['--json'])).toEqual({ json: true });
    expect(parseRuntimeArgs([])).toEqual({ json: false });
    expect(() => parseRuntimeArgs(['--bad'])).toThrow('Unknown runtimes option');
  });

  test('uses daemon env while preserving caller process env', async () => {
    const previous = process.env.CHATCC_RUNTIME_TEST_MARKER;
    process.env.CHATCC_RUNTIME_TEST_MARKER = 'caller';

    try {
      const report = await inspectRuntimes({
        buildDaemonEnv: () => ({
          env: { PATH: '/daemon/bin', CHATCC_RUNTIME_TEST_MARKER: 'daemon' },
          source: '/bin/zsh -lic',
          envFile: '/home/test/.chatcc/agent.env',
          addedKeys: ['PATH'],
          changedKeys: [],
        }),
        getRuntimeMetas: () => [{
          id: 'codex',
          label: 'Codex',
          command: '/daemon/bin/codex',
          command_source: 'path',
          command_resolved_path: '/daemon/bin/codex',
          version: 'codex 1.2.3',
          preflight_ok: true,
          capabilities: { streaming: true, approvals: false },
          provider_env_keys_present: ['CODEX_MODEL'],
          sensitive_env_keys_present: ['OPENAI_API_KEY'],
        }],
      });

      expect(report.env_source).toBe('/bin/zsh -lic');
      expect(report.runtimes[0]).toEqual(expect.objectContaining({
        id: 'codex',
        status: 'ok',
        command_resolved_path: '/daemon/bin/codex',
        capabilities: ['streaming'],
      }));
      expect(process.env.CHATCC_RUNTIME_TEST_MARKER).toBe('caller');
    } finally {
      if (previous === undefined) delete process.env.CHATCC_RUNTIME_TEST_MARKER;
      else process.env.CHATCC_RUNTIME_TEST_MARKER = previous;
    }
  });

  test('prints JSON report', async () => {
    let output = '';
    const code = await runRuntimesCommand(['--json'], {
      stdout: { write: text => { output += text; } },
      stderr: { write: () => {} },
      buildDaemonEnv: () => ({ env: {}, source: 'none', envFile: '', addedKeys: [], changedKeys: [] }),
      getRuntimeMetas: () => [],
    });

    expect(code).toBe(0);
    expect(JSON.parse(output)).toEqual(expect.objectContaining({ count: 0, runtimes: [] }));
  });

  test('reports ACP protocol diagnostics without making an unselectable runtime available', async () => {
    const report = await inspectRuntimes({
      buildDaemonEnv: () => ({ env: { HOME: '/tmp/test-home' }, source: 'test', envFile: '' }),
      discoverRuntimeDescriptors: jest.fn(async () => [{
        id: 'kimi_code',
        command: '/tmp/test-home/.kimi-code/bin/kimi',
        commandSource: 'kimi_code_home',
        resolvedPath: '/tmp/test-home/.kimi-code/bin/kimi',
        binaryCandidates: [],
        adapterInfo: { adapter: 'acp_v1', protocolVersion: 1 },
        preflight: {
          ok: true,
          code: '',
          level: 'acp_session_new',
          version: '0.31.1',
          resolved_path: '/tmp/test-home/.kimi-code/bin/kimi',
          protocol_version: 1,
          load_session: true,
        },
        metadata: {
          id: 'kimi_code',
          label: 'Kimi Code',
          selectable: false,
          adapter: 'acp_v1',
          capabilities: { streaming: true, runtime_select: false },
        },
      }]),
    });

    expect(report.runtimes).toEqual([
      expect.objectContaining({
        id: 'kimi_code',
        status: 'ok',
        selectable: false,
        preflight_level: 'acp_session_new',
        protocol_version: 1,
        load_session: true,
        capabilities: expect.arrayContaining(['session_resume']),
      }),
    ]);
  });
});
