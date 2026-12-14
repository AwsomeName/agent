const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { provisionCredentials } = require('../src/config');

describe('chatcc pair local identity preflight', () => {
  let home;
  let stateDir;
  let credentialsFile;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-pair-cli-'));
    stateDir = path.join(home, '.chatcc');
    fs.mkdirSync(stateDir);
    credentialsFile = path.join(stateDir, 'credentials.json');
  });

  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  function runPair() {
    return spawnSync(process.execPath, [path.resolve(__dirname, '../src/cli.js'), 'pair'], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      input: '\n',
      encoding: 'utf8',
      timeout: 10000,
    });
  }

  function expiredCredentials() {
    return {
      agent_im_user_id: 'agent_old_laptop',
      agent_im_user_sig: 'old-sig',
      sdk_app_id: 123,
      tcb_env: 'test-env',
      renew_token: 'old-renew-token',
      expires_at: '2000-01-01T00:00:00.000Z',
    };
  }

  test('expired legacy identity without sequence state fails before asking for a code', () => {
    const oldCredentials = JSON.stringify(expiredCredentials());
    fs.writeFileSync(credentialsFile, oldCredentials);
    fs.writeFileSync(path.join(stateDir, 'paired-clients.json'), '{"clients":[]}');

    const result = runPair();
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(output).toContain('Sequence state for this Agent identity is missing or corrupt');
    expect(output).toContain('chatcc reset --yes');
    expect(output).not.toContain('Enter Setup Code:');
    expect(output).not.toContain('Cloud pairing succeeded');
    expect(fs.readFileSync(credentialsFile, 'utf8')).toBe(oldCredentials);
    expect(fs.existsSync(path.join(stateDir, 'seq.json'))).toBe(false);
  });

  test('expired credentials with valid sequence state keep the existing identity pairing path', () => {
    provisionCredentials(expiredCredentials(), { credentialsFile });
    fs.writeFileSync(path.join(stateDir, 'paired-clients.json'), JSON.stringify({
      clients: [{ client_id: 'client_existing', role: 'owner' }],
    }));
    const oldCredentials = fs.readFileSync(credentialsFile, 'utf8');
    const oldSequence = fs.readFileSync(path.join(stateDir, 'seq.json'), 'utf8');

    const result = runPair();
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1); // Blank input exits without a cloud request.
    expect(output).toContain('Pair this Agent with another CCLink App');
    expect(output).toContain('Invalid format');
    expect(output).not.toContain('Setup failed');
    expect(fs.readFileSync(credentialsFile, 'utf8')).toBe(oldCredentials);
    expect(fs.readFileSync(path.join(stateDir, 'seq.json'), 'utf8')).toBe(oldSequence);
  });
});
