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

  test('distinguishes the active bundled version from the external installation', async () => {
    const bundledRoot = path.join(prefix, 'vendor', 'node-pty');
    const report = await collectPtyDiagnostic({
      npmPrefix: prefix, bundledRoot, platformLimited: false,
      probeNodePtySupport: async () => ({ available: true, bundled: true, installedVersion: '1.2.0-beta.15' }),
    });
    expect(report).toMatchObject({
      pty_source: 'bundled',
      bundled_node_pty_version: '1.2.0-beta.15',
      bundled_node_pty_path: bundledRoot,
      bundled_node_pty_reason: '',
      active_node_pty_version: '1.2.0-beta.15',
      installed_node_pty_version: '',
      terminal_workspace_pty: true,
      remediation_command: '',
      terminal_capability: { level: 'pty' },
    });
  });

  test('reports the bundled failure even when external PTY works', async () => {
    const report = await collectPtyDiagnostic({
      npmPrefix: prefix,
      probeNodePtySupport: async () => ({
        available: true, bundled: false, installedVersion: '1.1.0',
        bundledReason: 'node_pty_spawn_failed:EIO',
      }),
    });
    expect(report).toMatchObject({
      pty_source: 'external', active_node_pty_version: '1.1.0',
      bundled_node_pty_reason: 'node_pty_spawn_failed:EIO',
      terminal_workspace_pty_reason: '', remediation_command: '',
    });
  });

  test('points both remediation commands at the failing bundled helper', async () => {
    const helperPath = path.join(prefix, 'Agent copy', 'prebuilds', 'darwin-arm64', 'spawn-helper');
    const reason = 'node_pty_spawn_helper_not_executable';
    const report = await collectPtyDiagnostic({
      npmPrefix: prefix, platformLimited: false, platform: 'darwin',
      probeNodePtySupport: async () => ({
        available: false, reason, bundledReason: reason, helperPath,
      }),
    });
    expect(report).toMatchObject({
      pty_source: 'none', active_node_pty_version: '',
      bundled_node_pty_reason: reason, terminal_workspace_pty_reason: reason,
      remediation_command: `chmod +x '${helperPath}'`,
      terminal_capability: {
        remediation_kind: 'fix_permissions',
        remediation_command: `chmod +x '${helperPath}'`,
      },
    });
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
