const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  cleanupRetiredPackageDirs,
  globalNodeModulesDir,
  installPackageWithRenameRepair,
  isNpmNetworkFailure,
  isNpmRetiredRenameConflict,
  npmArgsWithRegistry,
  npmOutputWithRegistryFallback,
  repairCommand,
} = require('../src/npm-upgrade');
const { runNpmUpgrade } = require('../src/npm-maintenance');

describe('npm upgrade repair', () => {
  let tmp;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-npm-upgrade-'));
    fs.mkdirSync(globalNodeModulesDir(tmp), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('detects npm retired package rename conflicts', () => {
    const details = [
      'npm error code ENOTEMPTY',
      'npm error syscall rename',
      `npm error path ${globalNodeModulesDir(tmp)}/chatcc-agent`,
      `npm error dest ${globalNodeModulesDir(tmp)}/.chatcc-agent-69NTUhJu`,
    ].join('\n');

    expect(isNpmRetiredRenameConflict(details)).toBe(true);
    expect(isNpmRetiredRenameConflict('npm error code EACCES')).toBe(false);
  });

  test('cleans only retired chatcc-agent package directories', () => {
    const nodeModules = globalNodeModulesDir(tmp);
    fs.mkdirSync(path.join(nodeModules, '.chatcc-agent-abc123'));
    fs.mkdirSync(path.join(nodeModules, '.chatcc-agent-XYZ_99'));
    fs.mkdirSync(path.join(nodeModules, '.other-agent-abc123'));
    fs.mkdirSync(path.join(nodeModules, 'chatcc-agent'));

    const removed = cleanupRetiredPackageDirs(tmp);

    expect(removed).toHaveLength(2);
    expect(fs.existsSync(path.join(nodeModules, '.chatcc-agent-abc123'))).toBe(false);
    expect(fs.existsSync(path.join(nodeModules, '.chatcc-agent-XYZ_99'))).toBe(false);
    expect(fs.existsSync(path.join(nodeModules, '.other-agent-abc123'))).toBe(true);
    expect(fs.existsSync(path.join(nodeModules, 'chatcc-agent'))).toBe(true);
  });

  test('retries npm install once after cleaning rename leftovers', () => {
    const nodeModules = globalNodeModulesDir(tmp);
    fs.mkdirSync(path.join(nodeModules, '.chatcc-agent-leftover'));
    let calls = 0;
    const npmOutput = jest.fn(() => {
      calls += 1;
      if (calls === 1) {
        const error = new Error('npm failed');
        error.stderr = Buffer.from(`npm error code ENOTEMPTY\nnpm error syscall rename\nnpm error path ${nodeModules}/chatcc-agent\nnpm error dest ${nodeModules}/.chatcc-agent-leftover`);
        throw error;
      }
      return 'ok';
    });

    const result = installPackageWithRenameRepair({
      packageSpec: 'chatcc-agent@0.7.99',
      prefix: tmp,
      npmInstallArgs: (spec, prefix) => ['install', '-g', '--prefix', prefix, spec],
      npmOutput,
      errorDetails: error => [error.message, error.stderr?.toString()].filter(Boolean).join('\n'),
      logger: { warn: jest.fn() },
    });

    expect(result.repaired).toBe(true);
    expect(result.output).toBe('ok');
    expect(npmOutput).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(path.join(nodeModules, '.chatcc-agent-leftover'))).toBe(false);
  });

  test('adds registry argument only when a registry is provided', () => {
    expect(npmArgsWithRegistry(['install', '-g', 'chatcc-agent@latest'], 'https://registry.npmmirror.com')).toEqual([
      'install', '-g', 'chatcc-agent@latest', '--registry', 'https://registry.npmmirror.com',
    ]);
    expect(npmArgsWithRegistry(['install', '-g', '--registry', 'https://custom.example', 'chatcc-agent@latest'], 'https://registry.npmmirror.com')).toEqual([
      'install', '-g', '--registry', 'https://custom.example', 'chatcc-agent@latest',
    ]);
  });

  test('falls back to mirror registry after npm network failures', () => {
    const npmOutput = jest.fn((args) => {
      if (!args.includes('--registry')) {
        const error = new Error('npm timed out');
        error.stderr = Buffer.from('npm error code ETIMEDOUT');
        throw error;
      }
      return '0.7.99';
    });

    const result = npmOutputWithRegistryFallback({
      args: ['view', 'chatcc-agent', 'version'],
      npmOutput,
      errorDetails: error => [error.message, error.stderr?.toString()].filter(Boolean).join('\n'),
      logger: { warn: jest.fn() },
      timeout: 1000,
      fallbackTimeout: 2000,
      registries: ['https://registry.npmmirror.com'],
    });

    expect(result).toEqual({
      output: '0.7.99',
      registry: 'https://registry.npmmirror.com',
      retried: true,
    });
    expect(npmOutput).toHaveBeenLastCalledWith(
      ['view', 'chatcc-agent', 'version', '--registry', 'https://registry.npmmirror.com'],
      { timeout: 2000 },
    );
  });

  test('does not fallback for non-network npm failures', () => {
    const npmOutput = jest.fn(() => {
      const error = new Error('npm failed');
      error.stderr = Buffer.from('npm error code E404');
      throw error;
    });

    expect(() => npmOutputWithRegistryFallback({
      args: ['view', 'missing-package', 'version'],
      npmOutput,
      errorDetails: error => [error.message, error.stderr?.toString()].filter(Boolean).join('\n'),
      logger: { warn: jest.fn() },
      registries: ['https://registry.npmmirror.com'],
    })).toThrow('npm failed');
    expect(npmOutput).toHaveBeenCalledTimes(1);
    expect(isNpmNetworkFailure('npm error code E404')).toBe(false);
  });

  test('manual repair command removes retired package dirs before install', () => {
    const command = repairCommand('/tmp/chatcc prefix', 'chatcc-agent@0.7.99');
    expect(command).toContain("rm -rf '/tmp/chatcc prefix/lib/node_modules/.chatcc-agent-*'");
    expect(command).toContain("npm install -g --include=optional --foreground-scripts --prefix '/tmp/chatcc prefix' chatcc-agent@0.7.99");
    expect(command).toContain('chatcc restart');
  });

  test('agent upgrade handler serializes npm installs', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'agent', 'src', 'agent-maintenance-service.js'), 'utf8');
    expect(source).toContain('this.upgradeInProgress = false');
    expect(source).toContain('if (this.upgradeInProgress)');
    expect(source).toContain('Agent 升级已在进行，请稍后刷新状态');
    expect(source).toContain('this.upgradeInProgress = true');
    expect(source).toContain('finally');
    expect(source).toContain('this.upgradeInProgress = false');
  });

  test('reports an explicit capability regression from read-only probes', () => {
    const installer = jest.fn(() => ({
      output: 'updated chatcc-agent',
      repaired: false,
      registry: '',
      registry_retried: false,
    }));

    expect(runNpmUpgrade({
      oldVersion: '0.8.14',
      targetVersion: '0.8.16',
    }, {
      currentNpmPrefix: () => '/opt/chatcc',
      installPackageWithRenameRepair: installer,
      installedAgentVersion: () => '0.8.16',
      probeInstalledNodePty: jest.fn()
        .mockReturnValueOnce({ available: true, reason: '' })
        .mockReturnValueOnce({ available: false, reason: 'node_pty_external_abi_mismatch' }),
      logger: { warn: jest.fn() },
    })).toEqual(expect.objectContaining({
      success: true,
      old_version: '0.8.14',
      new_version: '0.8.16',
      target_version: '0.8.16',
      upgrade_status: 'degraded',
      capability_degraded: true,
      degraded_capabilities: ['terminal_workspace_pty'],
      terminal_workspace_pty: false,
      terminal_workspace_pty_reason: 'node_pty_external_abi_mismatch',
    }));
    expect(installer).toHaveBeenCalledTimes(1);
  });

  test('reports a complete upgrade when the external PTY remains available', () => {
    const result = runNpmUpgrade({
      oldVersion: '0.8.26',
      targetVersion: '0.8.27',
    }, {
      currentNpmPrefix: () => '/home/lc/.npm-global',
      installPackageWithRenameRepair: () => ({
        output: 'updated chatcc-agent',
        repaired: false,
        registry: '',
        registry_retried: false,
      }),
      installedAgentVersion: () => '0.8.27',
      probeInstalledNodePty: jest.fn()
        .mockReturnValueOnce({ available: true, reason: '' })
        .mockReturnValueOnce({ available: true, reason: '' }),
      logger: { warn: jest.fn() },
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      upgrade_status: 'complete',
      capability_degraded: false,
      degraded_capabilities: [],
      terminal_workspace_pty: true,
      terminal_workspace_pty_reason: '',
    }));
    expect(result).not.toHaveProperty('terminal_workspace_pty_preserved');
    expect(result).not.toHaveProperty('npm_node_pty_install_failed');
  });
});
