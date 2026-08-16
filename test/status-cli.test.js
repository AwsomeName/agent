const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  inspectStatus,
  runStatusCommand,
} = require('../src/status-cli');

function makeTempChatccDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-status-test-'));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf-8');
}

describe('status CLI', () => {
  test('summarizes local state without mutating paired client files', async () => {
    const dir = makeTempChatccDir();
    const pairedPath = path.join(dir, 'paired-client.json');
    writeJson(path.join(dir, 'credentials.json'), {
      expires_at: new Date(2000000000000).toISOString(),
      tcb_env: 'chatcc-test',
      agent_im_user_id: 'agent_1',
    });
    writeJson(pairedPath, { client_id: 'client-legacy', paired_at: '2026-07-01T00:00:00.000Z' });
    writeJson(path.join(dir, 'cloud-ping.json'), {
      last_ok_at: '2026-07-12T01:02:03.000Z',
      server_time: '2026-07-12T01:02:04.000Z',
    });
    writeJson(path.join(dir, 'sessions.json'), {
      'sess-1': {
        clientID: 'client-legacy',
        workspacePath: os.homedir(),
        runtimeSessionId: 'runtime-1',
        createdAt: 1,
        lastActiveAt: 2,
      },
    });
    const before = fs.readFileSync(pairedPath, 'utf-8');

    const report = await inspectStatus({
      chatccDir: dir,
      now: 1900000000000,
      isRunning: () => true,
      baseEnv: { PATH: '', CHATCC_RUNTIME: 'codex' },
      inspectRuntimes: async () => ({ runtimes: [] }),
    });

    expect(fs.readFileSync(pairedPath, 'utf-8')).toBe(before);
    expect(report.credentials.status).toBe('valid');
    expect(report.paired_clients.count).toBe(1);
    expect(report.pairing.status).toBe('paired');
    expect(report.pairing.latest_paired_at).toBe('2026-07-01T00:00:00.000Z');
    expect(report.cloud.last_ok_at).toBe('2026-07-12T01:02:03.000Z');
    expect(report.sessions.count).toBe(1);
    expect(report.default_runtime).toBe('codex');
  });

  test('prints JSON report', async () => {
    const dir = makeTempChatccDir();
    let output = '';
    const code = await runStatusCommand(['--json'], {
      chatccDir: dir,
      stdout: { write: text => { output += text; } },
      stderr: { write: () => {} },
      baseEnv: { PATH: '' },
      inspectRuntimes: async () => ({ runtimes: [] }),
    });

    expect(code).toBe(0);
    expect(JSON.parse(output)).toEqual(expect.objectContaining({
      daemon: expect.any(Object),
      credentials: expect.any(Object),
      pairing: expect.any(Object),
      cloud: expect.any(Object),
      log: expect.any(Object),
    }));
  });

  test('human report shows pairing and last successful cloud contact', async () => {
    const dir = makeTempChatccDir();
    writeJson(path.join(dir, 'credentials.json'), {
      expires_at: new Date(2000000000000).toISOString(),
      tcb_env: 'chatcc-test',
      agent_im_user_id: 'agent_1',
    });
    writeJson(path.join(dir, 'paired-clients.json'), {
      clients: [
        { client_id: 'client-a', paired_at: '2026-07-01T00:00:00.000Z' },
        { client_id: 'client-b', paired_at: '2026-07-02T00:00:00.000Z' },
      ],
    });
    writeJson(path.join(dir, 'cloud-ping.json'), {
      last_ok_at: '2026-07-12T01:02:03.000Z',
    });

    let output = '';
    const code = await runStatusCommand([], {
      chatccDir: dir,
      stdout: { write: text => { output += text; } },
      stderr: { write: () => {} },
      now: 1900000000000,
      baseEnv: { PATH: '' },
      inspectRuntimes: async () => ({ runtimes: [] }),
    });

    expect(code).toBe(0);
    expect(output).toContain('pairing: paired latest_paired_at=2026-07-02T00:00:00.000Z');
    expect(output).toContain('cloud_last_ok: 2026-07-12T01:02:03.000Z');
  });

  test('awaits runtime discovery before returning status', async () => {
    const dir = makeTempChatccDir();
    const report = await inspectStatus({
      chatccDir: dir,
      baseEnv: { PATH: '' },
      inspectRuntimes: async () => ({
        runtimes: [{
          id: 'kimi_code',
          status: 'ok',
          version: '0.31.1',
          command_resolved_path: '/opt/kimi/bin/kimi',
          adapter: 'acp_v1',
          preflight_error: '',
        }],
      }),
    });

    expect(report.runtime_error).toBe('');
    expect(report.runtimes).toEqual([
      expect.objectContaining({ id: 'kimi_code', status: 'ok', version: '0.31.1' }),
    ]);
  });
});
