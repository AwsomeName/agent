const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  pingCloud,
  runPingCommand,
} = require('../src/ping-cli');

function makeTempChatccDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-ping-test-'));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf-8');
}

describe('ping CLI', () => {
  test('calls cloud agentPing with local credentials and stores local success time', async () => {
    const dir = makeTempChatccDir();
    writeJson(path.join(dir, 'credentials.json'), {
      agent_im_user_id: 'agent_ping',
      renew_token: 'tok_ping',
      tcb_env: 'chatcc-test',
    });

    const calls = [];
    const result = await pingCloud({
      chatccDir: dir,
      now: () => new Date('2026-07-12T01:02:03.000Z'),
      readRawCredentials: () => JSON.parse(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf-8')),
      callCloudFunction: async (action, payload, env) => {
        calls.push({ action, payload, env });
        return {
          code: 'OK',
          data: {
            server_time: '2026-07-12T01:02:04.000Z',
            paired_client_count: 2,
          },
        };
      },
    });

    expect(result).toEqual(expect.objectContaining({
      ok: true,
      code: 'OK',
      agent_id: 'agent_ping',
      paired_client_count: 2,
    }));
    expect(calls).toEqual([{
      action: 'agentPing',
      payload: {
        agent_im_user_id: 'agent_ping',
        renew_token: 'tok_ping',
      },
      env: 'chatcc-test',
    }]);
    const cached = JSON.parse(fs.readFileSync(path.join(dir, 'cloud-ping.json'), 'utf-8'));
    expect(cached.last_ok_at).toBe('2026-07-12T01:02:03.000Z');
    expect(cached.server_time).toBe('2026-07-12T01:02:04.000Z');
  });

  test('prints OK only for human success output', async () => {
    let output = '';
    const code = await runPingCommand([], {
      stdout: { write: text => { output += text; } },
      stderr: { write: () => {} },
      readRawCredentials: () => ({
        agent_im_user_id: 'agent_ping',
        renew_token: 'tok_ping',
        tcb_env: 'chatcc-test',
      }),
      callCloudFunction: async () => ({ code: 'OK', data: {} }),
      chatccDir: makeTempChatccDir(),
    });

    expect(code).toBe(0);
    expect(output).toBe('OK\n');
  });

  test('fails without local credentials', async () => {
    let error = '';
    const code = await runPingCommand([], {
      stdout: { write: () => {} },
      stderr: { write: text => { error += text; } },
      readRawCredentials: () => null,
    });

    expect(code).toBe(1);
    expect(error).toContain('No Agent credentials found');
  });
});
