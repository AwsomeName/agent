const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const AGENT_DIR = path.resolve(__dirname, '..');

describe('Agent npm release package', () => {
  test('published file list includes the shrinkwrap and excludes local state', () => {
    const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: AGENT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const manifest = JSON.parse(output)[0];
    const files = manifest.files.map(entry => entry.path);

    expect(files).toEqual(expect.arrayContaining([
      'package.json',
      'npm-shrinkwrap.json',
      'SECURITY.md',
      'CONTRIBUTING.md',
      'src/cli.js',
      'src/subscription-probe.js',
      'CODEXHOST.md',
      'CODEXHOST_THREADS.md',
      'src/thread-protocol.js',
      'src/threads/thread-service.js',
      'src/runtimes/codexhost.js',
      'src/codexhost-http.js',
      'src/codexhost-bridge.js',
      'src/redact-credentials.js',
      'src/index.js',
      'src/install.js',
      'src/external-node-pty.js',
      'src/bundled-node-pty.js',
      'src/vendor/node-pty/prebuilds/darwin-arm64/pty.node',
      'src/vendor/node-pty/prebuilds/darwin-x64/pty.node',
      'src/vendor/node-pty/prebuilds/linux-arm64/pty.node',
      'src/vendor/node-pty/prebuilds/linux-x64/pty.node',
      'src/vendor/node-pty/prebuilds/darwin-arm64/spawn-helper',
      'src/vendor/node-pty/prebuilds/darwin-x64/spawn-helper',
      'src/node-pty-helper.js',
      'src/pty-doctor.js',
      'src/native/build-file-atomic.js',
      'src/native/chatcc-file-atomic.c',
    ]));
    expect(files.some(file => file.startsWith('src/native/bin/'))).toBe(false);
    expect(files.some(file => file.startsWith('scripts/'))).toBe(false);
    expect(files).not.toContain('src/pty-upgrade-preservation.js');
    expect(files.some(file => /(^|\/)(tests?|credentials\.json|sessions\.json|seq\.json|\.env)(\/|$)/i.test(file)))
      .toBe(false);
    const packageJSON = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, 'package.json'), 'utf8'));
    expect(packageJSON.scripts.install).toBe('node src/install.js');
  });

  test('published shrinkwrap matches the development lock and Agent version', () => {
    const packageJSON = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, 'package-lock.json'), 'utf8'));
    const shrinkwrap = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, 'npm-shrinkwrap.json'), 'utf8'));

    expect(shrinkwrap).toEqual(lock);
    expect(Object.keys(shrinkwrap.packages).some(name => name.includes('node_modules/@codexhost/'))).toBe(false);
    expect(shrinkwrap.version).toBe(packageJSON.version);
    expect(shrinkwrap.packages[''].version).toBe(packageJSON.version);
    expect(packageJSON.dependencies['node-pty']).toBeUndefined();
    expect(packageJSON.devDependencies?.['node-pty']).toBeUndefined();
    expect(packageJSON.peerDependencies?.['node-pty']).toBeUndefined();
    expect(packageJSON.optionalDependencies?.['node-pty']).toBeUndefined();
    expect(packageJSON.bundledDependencies || []).not.toContain('node-pty');
    expect(shrinkwrap.packages['node_modules/node-pty']).toBeUndefined();
    expect(shrinkwrap.packages['node_modules/node-addon-api']).toBeUndefined();
  });
});
