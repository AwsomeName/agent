const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const cliPath = path.join(repoRoot, 'src/cli.js');
const failureFixture = path.join(repoRoot, 'test/fixtures/reset-rm-failure.js');

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-reset-test-'));
  fs.mkdirSync(path.join(home, '.chatcc'), { recursive: true });
  return home;
}

function runReset(home, extraEnv = {}) {
  return spawnSync(process.execPath, [cliPath, 'reset', '--yes'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      ...extraEnv,
    },
    encoding: 'utf8',
  });
}

describe('chatcc reset durable result', () => {
  const homes = [];

  afterEach(() => {
    for (const home of homes.splice(0)) {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('returns nonzero, lists every failed path, and never claims completion', () => {
    const home = makeHome();
    homes.push(home);
    const stateDir = path.join(home, '.chatcc');
    const credentials = path.join(stateDir, 'credentials.json');
    const sessions = path.join(stateDir, 'sessions.json');
    fs.writeFileSync(credentials, '{}');
    fs.writeFileSync(sessions, '{}');

    const existingNodeOptions = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
    const result = runReset(home, {
      CHATCC_TEST_RESET_REJECT_PATH: credentials,
      NODE_OPTIONS: `${existingNodeOptions}--require=${failureFixture}`,
    });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status).toBe(1);
    expect(output).toContain('CCLink Agent reset failed');
    expect(output).toContain(credentials);
    expect(output).toContain('[EACCES]');
    expect(output).toContain('Local Agent state remains');
    expect(output).not.toContain('reset complete');
    expect(output).not.toContain('No local state found');
    expect(fs.existsSync(credentials)).toBe(true);
  });

  test('returns zero and reports completion only after every path is gone', () => {
    const home = makeHome();
    homes.push(home);
    const stateDir = path.join(home, '.chatcc');
    const credentials = path.join(stateDir, 'credentials.json');
    const seq = path.join(stateDir, 'seq.json');
    const staging = path.join(stateDir, 'pair-provision-staging');
    fs.writeFileSync(credentials, '{}');
    fs.writeFileSync(seq, '{}');
    fs.mkdirSync(staging);
    fs.writeFileSync(path.join(staging, 'pending.json'), '{}');

    const result = runReset(home);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status).toBe(0);
    expect(output).toContain('CCLink Agent reset complete. Cleared 3 path(s).');
    expect(output).not.toContain('reset failed');
    expect(fs.existsSync(credentials)).toBe(false);
    expect(fs.existsSync(seq)).toBe(false);
    expect(fs.existsSync(staging)).toBe(false);
  });

  test('removes fixed, contender, private, and legacy owner lock artifacts', () => {
    const home = makeHome();
    homes.push(home);
    const stateDir = path.join(home, '.chatcc');
    const artifacts = [
      'e2ee-state.lock',
      '.e2ee-state.lock.999991.crashed-token',
      '.e2ee-state.lock-private.999992.private-token',
      '.e2ee-state.owner.999993.legacy-token',
    ].map(name => path.join(stateDir, name));
    for (const artifact of artifacts) fs.writeFileSync(artifact, '{}');

    const result = runReset(home);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status).toBe(0);
    expect(output).toContain('CCLink Agent reset complete. Cleared 4 path(s).');
    for (const artifact of artifacts) expect(fs.existsSync(artifact)).toBe(false);
  });

  test('removes the isolated canonical pairing lock directory', () => {
    const home = makeHome();
    homes.push(home);
    const lockDir = path.join(home, '.chatcc', '.paired-clients-state-lock');
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, '.e2ee-state.lock.999994.released-token'), '{}');

    const result = runReset(home);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.status).toBe(0);
    expect(output).toContain('CCLink Agent reset complete. Cleared 1 path(s).');
    expect(fs.existsSync(lockDir)).toBe(false);
  });
});
