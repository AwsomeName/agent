const {
  inspectEnv,
  parseEnvArgs,
  runEnvCommand,
  summarizeEnvKey,
} = require('../src/env-cli');

describe('env CLI', () => {
  test('parses env options', () => {
    expect(parseEnvArgs(['--json'])).toEqual({ json: true });
    expect(parseEnvArgs([])).toEqual({ json: false });
    expect(() => parseEnvArgs(['--bad'])).toThrow('Unknown env option');
  });

  test('redacts sensitive values', () => {
    expect(summarizeEnvKey({ OPENAI_API_KEY: 'sk-secret' }, 'OPENAI_API_KEY')).toBe('set');
    expect(summarizeEnvKey({ CHATCC_CODEX_MODEL: 'gpt-test' }, 'CHATCC_CODEX_MODEL')).toBe('gpt-test');
    expect(summarizeEnvKey({}, 'OPENAI_API_KEY')).toBe('unset');
  });

  test('reports daemon env without leaking secrets', () => {
    const baseEnv = {
      PATH: '',
      HOME: '/home/test',
      OPENAI_API_KEY: 'shell-secret',
      CHATCC_CODEX_MODEL: 'gpt-shell',
    };
    const report = inspectEnv({
      baseEnv,
      buildDaemonEnv: () => ({
        env: {
          PATH: '',
          HOME: '/home/test',
          OPENAI_API_KEY: 'daemon-secret',
          ANTHROPIC_BASE_URL: 'https://example.invalid',
          CHATCC_CODEX_MODEL: 'gpt-daemon',
          CHATCC_HOST_ENV_APPLIED: '/bin/bash -lic',
          CHATCC_HOST_ENV_FILE: '/home/test/.chatcc/agent.env',
        },
        source: '/bin/bash -lic',
        envFile: '/home/test/.chatcc/agent.env',
        addedKeys: ['ANTHROPIC_BASE_URL'],
        changedKeys: ['OPENAI_API_KEY'],
      }),
    });

    expect(report.daemon.provider_env_keys_present).toContain('ANTHROPIC_BASE_URL');
    expect(report.daemon.sensitive_env_keys_present).toContain('OPENAI_API_KEY');
    const formatted = JSON.stringify(report) + '\n' + report.daemon.chatcc_env.map(item => item.value).join('\n');
    expect(formatted).not.toContain('daemon-secret');
    expect(formatted).not.toContain('shell-secret');
    expect(report.daemon.chatcc_env).toContainEqual({ key: 'CHATCC_CODEX_MODEL', value: 'gpt-daemon' });
  });

  test('prints JSON report', () => {
    let output = '';
    const code = runEnvCommand(['--json'], {
      stdout: { write: text => { output += text; } },
      stderr: { write: () => {} },
      baseEnv: { PATH: '', HOME: '/home/test' },
      buildDaemonEnv: () => ({ env: { PATH: '', HOME: '/home/test' }, source: 'none', envFile: '', addedKeys: [], changedKeys: [] }),
    });

    expect(code).toBe(0);
    expect(JSON.parse(output)).toEqual(expect.objectContaining({ shell: expect.any(Object), daemon: expect.any(Object) }));
  });
});
