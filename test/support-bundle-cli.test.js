const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  parseSupportBundleArgs,
  redactText,
  redactJson,
  createSupportBundle,
  runSupportBundleCommand,
} = require('../src/support-bundle-cli');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-support-bundle-test-'));
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
}

function readAllFiles(dir) {
  return fs.readdirSync(dir)
    .filter(name => fs.statSync(path.join(dir, name)).isFile())
    .map(name => fs.readFileSync(path.join(dir, name), 'utf-8'))
    .join('\n');
}

describe('support-bundle CLI', () => {
  test('parses support bundle options', () => {
    expect(parseSupportBundleArgs(['--tail', '10', '--output', '/tmp/bundle', '--no-archive', '--json'])).toEqual({
      tail: 10,
      output: '/tmp/bundle',
      archive: false,
      json: true,
    });
    expect(parseSupportBundleArgs(['--tail=7', '--output=/tmp/x'])).toMatchObject({ tail: 7, output: '/tmp/x' });
    expect(() => parseSupportBundleArgs(['--tail', '0'])).toThrow('--tail must be a positive integer');
    expect(() => parseSupportBundleArgs(['--bad'])).toThrow('Unknown support-bundle option');
  });

  test('redacts common secrets and signed URLs', () => {
    const input = [
      'ANTHROPIC_AUTH_TOKEN=sk-secret-value-1234567890',
      'Authorization: Bearer abcdefghijklmnop',
      'open https://example.test/a.png?token=secret-token&signature=secret-signature',
      'setup CC-ABCDEF1234567890@env-prod',
      ['-----BEGIN PRIVATE', 'KEY-----\nsecret\n-----END PRIVATE KEY-----'].join(' '),
    ].join('\n');
    const output = redactText(input);

    expect(output).toContain('ANTHROPIC_AUTH_TOKEN=***');
    expect(output).toContain('Authorization=***');
    expect(output).toContain('[redacted_signed_url]');
    expect(output).toContain('[redacted_setup_code]');
    expect(output).toContain('[redacted_pem]');
    expect(output).not.toContain('secret-value');
    expect(output).not.toContain('abcdefghijklmnop');
    expect(output).not.toContain('secret-token');
    expect(output).not.toContain('ABCDEF1234567890');
  });

  test('redacts JSON secret fields recursively', () => {
    const output = redactJson({
      ok: 'hello',
      renew_token: 'renew-secret',
      nested: { api_key: 'sk-secret-value-1234567890' },
      list: ['token=abc123456789'],
    });

    expect(output.renew_token).toBe('set');
    expect(output.nested.api_key).toBe('set');
    expect(output.list[0]).toBe('token=***');
  });

  test('creates a local bundle without raw credentials or secret log values', async () => {
    const root = makeTempDir();
    const chatccDir = path.join(root, '.chatcc');
    const outDir = path.join(root, 'bundle');
    fs.mkdirSync(chatccDir, { recursive: true });
    writeJson(path.join(chatccDir, 'credentials.json'), {
      agent_im_user_id: 'agent_test',
      agent_im_user_sig: 'user-sig-secret-1234567890',
      renew_token: 'renew-token-secret-1234567890',
      tcb_env: 'env1',
      expires_at: new Date(Date.now() + 86400000 * 10).toISOString(),
    });
    writeJson(path.join(chatccDir, 'paired-clients.json'), {
      clients: [{ client_id: 'client-1', role: 'owner' }],
    });
    writeJson(path.join(chatccDir, 'sessions.json'), {
      'sess-1': {
        clientID: 'client-1',
        workspacePath: root,
        runtime: 'claude_code',
        runtimeSessionId: 'runtime-1',
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
      },
    });
    fs.writeFileSync(path.join(chatccDir, 'agent-2026-07-11.log'), [
      'normal line',
      'api_key=sk-secret-value-1234567890 token=abc123456789',
      'url=https://example.test/img.png?token=secret-token&signature=secret-signature',
      'setup CC-ABCDEF1234567890@env1',
    ].join('\n'), 'utf-8');

    const result = await createSupportBundle({
      chatccDir,
      output: outDir,
      tail: 20,
      archive: false,
    }, {
      home: root,
      baseEnv: {
        PATH: process.env.PATH,
        OPENAI_API_KEY: 'sk-env-secret-1234567890',
        CHATCC_RUNTIME: 'claude_code',
      },
      now: new Date('2026-07-11T00:00:00Z'),
    });

    expect(result.archive).toBe('');
    expect(result.files).toEqual(expect.arrayContaining([
      'README.txt',
      'manifest.json',
      'status.json',
      'sessions.json',
      'runtimes.json',
      'env.json',
      'logs-tail.txt',
    ]));
    for (const name of result.files) {
      expect(fs.existsSync(path.join(outDir, name))).toBe(true);
    }
    expect(fs.existsSync(path.join(outDir, 'credentials.json'))).toBe(false);

    const all = readAllFiles(outDir);
    expect(all).not.toContain('user-sig-secret');
    expect(all).not.toContain('renew-token-secret');
    expect(all).not.toContain('sk-secret-value');
    expect(all).not.toContain('sk-env-secret');
    expect(all).not.toContain('secret-token');
    expect(all).not.toContain('ABCDEF1234567890');
    expect(all).toContain('[redacted_signed_url]');
    expect(all).toContain('[redacted_setup_code]');
  });

  test('run command prints JSON result', async () => {
    const root = makeTempDir();
    const chatccDir = path.join(root, '.chatcc');
    const outDir = path.join(root, 'bundle');
    fs.mkdirSync(chatccDir, { recursive: true });
    let stdout = '';
    let stderr = '';

    const code = await runSupportBundleCommand(['--output', outDir, '--no-archive', '--json'], {
      chatccDir,
      home: root,
      baseEnv: { PATH: process.env.PATH },
      now: new Date('2026-07-11T00:00:00Z'),
      stdout: { write: text => { stdout += text; } },
      stderr: { write: text => { stderr += text; } },
    });

    expect(code).toBe(0);
    expect(stderr).toBe('');
    const parsed = JSON.parse(stdout);
    expect(parsed.dir).toBe(outDir);
    expect(parsed.archive).toBe('');
    expect(parsed.warnings.join('\n')).toContain('No Agent logs found yet');
  });
});
