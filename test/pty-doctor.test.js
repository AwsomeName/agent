const fs = require('fs');
const os = require('os');
const path = require('path');
const { collectPtyDiagnostic, runPtyDoctor } = require('../src/pty-doctor');
const { globalNodeModulesDir } = require('../src/npm-upgrade');

describe('PTY doctor terminal_capability', () => {
  test('adds a level and reason-specific remediation without changing existing fields', async () => {
    const report = await collectPtyDiagnostic({
      npmPrefix: '/opt/npm',
      platformLimited: false,
      probeNodePtySupport: async () => ({ available: false, reason: 'node_pty_external_abi_mismatch' }),
    });
    expect(report.terminal_capability).toEqual(expect.objectContaining({
      level: 'command_only',
      pty_reason: 'node_pty_external_abi_mismatch',
      remediation_kind: 'reinstall',
    }));
  });
});

describe('read-only PTY doctor', () => {
  let prefix;

  beforeEach(() => {
    prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-pty-doctor-'));
  });

  afterEach(() => {
    fs.rmSync(prefix, { recursive: true, force: true });
  });

  test('reports the exact external path and actionable missing-package command', async () => {
    const report = await collectPtyDiagnostic({
      npmPrefix: prefix,
      probeNodePtySupport: jest.fn(async () => ({
        available: false,
        reason: 'node_pty_external_not_installed',
      })),
    });

    expect(report).toEqual(expect.objectContaining({
      node_executable: process.execPath,
      node_version: process.version,
      node_modules_abi: process.versions.modules,
      npm_prefix: prefix,
      expected_node_pty_path: path.join(globalNodeModulesDir(prefix), 'node-pty'),
      supported_node_pty_version: '1.1.0',
      installed_node_pty_version: '',
      terminal_workspace_pty: false,
      terminal_workspace_pty_status: 'unavailable',
      terminal_workspace_pty_reason: 'node_pty_external_not_installed',
    }));
    expect(report.remediation_command).toBe(
      `npm install -g --prefix '${prefix}' node-pty@1.1.0`
    );
  });

  test('prints JSON and does not mutate an existing external package', async () => {
    const packageRoot = path.join(globalNodeModulesDir(prefix), 'node-pty');
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'node-pty',
      version: '1.1.0',
    }));
    const marker = path.join(packageRoot, 'compiled-by-user');
    fs.writeFileSync(marker, 'unchanged', { mode: 0o640 });
    const chunks = [];

    await expect(runPtyDoctor({
      npmPrefix: prefix,
      loadModule: () => ({ spawn() {} }),
      probeNodePtySupport: jest.fn(async () => ({ available: true, reason: '' })),
      stdout: { write: chunk => chunks.push(chunk) },
    })).resolves.toBe(0);

    expect(JSON.parse(chunks.join(''))).toEqual(expect.objectContaining({
      terminal_workspace_pty: true,
      terminal_workspace_pty_reason: '',
      remediation_command: '',
    }));
    expect(fs.readFileSync(marker, 'utf8')).toBe('unchanged');
    expect(fs.statSync(marker).mode & 0o777).toBe(0o640);
  });
});
