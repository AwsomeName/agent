// Run the same pretest and Jest suite with disposable user and Agent state.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-test-'));
try {
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(home);
  fs.mkdirSync(tmp);
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
    CHATCC_LOAD_HOST_ENV: '0',
    PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
  };
  for (const key of ['USER', 'LANG', 'LC_ALL', 'SystemRoot', 'ComSpec', 'PATHEXT']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const cwd = path.resolve(__dirname, '..');
  for (const args of [
    [path.join(cwd, 'src/native/build-file-atomic.js')],
    [require.resolve('jest/bin/jest'), '--runInBand', '--testPathPattern', 'test', ...process.argv.slice(2)],
  ]) {
    const result = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      break;
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
