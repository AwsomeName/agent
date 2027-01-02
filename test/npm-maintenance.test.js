const {
  npmOutput,
  runNpmUpdateCheck,
  runNpmUpgrade,
} = require('../src/npm-maintenance');

describe('npm maintenance jobs', () => {
  test.each([
    ['0.8.63', false],
    ['0.9.0-beta.1+build.2', false],
    ['0.9.0-beta.2', true],
    ['0.9.0-rc.1', true],
    ['0.9.0', true],
  ])('checks %s against the installed beta', (output, expected) => {
    const result = runNpmUpdateCheck({ currentVersion: '0.9.0-beta.1' }, {
      npmOutputResult: () => ({ output }),
    });
    expect(result.update_available).toBe(expected);
  });

  test.each(['0.8.63', ''])('never replaces a beta with an old or unresolved latest (%s)', output => {
    const install = jest.fn();
    const result = runNpmUpgrade({ oldVersion: '0.9.0-beta.1' }, {
      currentNpmPrefix: () => '/opt/chatcc',
      manualUpgradeCommand: () => 'manual command',
      npmOutputResult: () => ({ output }),
      installPackageWithRenameRepair: install,
    });
    expect(install).not.toHaveBeenCalled();
    if (output) expect(result.no_update).toBe(true);
    else expect(result.success).toBe(false);
  });

  test('keeps successful npm install stderr so npm warnings remain diagnosable', () => {
    const output = npmOutput(['install', '-g', 'chatcc-agent@0.8.27'], {
      command: '/fake/npm',
      spawnSync: jest.fn(() => ({
        status: 0,
        stdout: 'added 10 packages\n',
        stderr: 'npm warn deprecated example-package\n',
      })),
    });

    expect(output).toContain('added 10 packages');
    expect(output).toContain('deprecated example-package');
  });

  test('returns structured update metadata', () => {
    const result = runNpmUpdateCheck({ currentVersion: '0.8.11' }, {
      npmOutputResult: jest.fn(() => ({
        output: '0.8.12\n',
        registry: 'https://registry.npmmirror.com',
        retried: true,
      })),
    });

    expect(result).toEqual({
      current_version: '0.8.11',
      latest_version: '0.8.12',
      update_available: true,
      npm_registry: 'https://registry.npmmirror.com',
      npm_registry_retried: true,
    });
  });

  test('returns no_update without installing', () => {
    const install = jest.fn();
    const result = runNpmUpgrade({ oldVersion: '0.8.11' }, {
      currentNpmPrefix: () => '/opt/chatcc',
      manualUpgradeCommand: () => 'manual command',
      npmOutputResult: () => ({ output: '0.8.11', registry: '', retried: false }),
      installPackageWithRenameRepair: install,
    });

    expect(result).toEqual(expect.objectContaining({
      success: true,
      no_update: true,
      old_version: '0.8.11',
      new_version: '0.8.11',
      latest_version: '0.8.11',
      npm_prefix: '/opt/chatcc',
    }));
    expect(install).not.toHaveBeenCalled();
  });

  test('installs and validates an explicit target version', () => {
    const install = jest.fn(() => ({
      repaired: true,
      registry: 'https://registry.npmmirror.com',
      registry_retried: true,
    }));
    const result = runNpmUpgrade({ oldVersion: '0.8.11', targetVersion: 'v0.8.12' }, {
      currentNpmPrefix: () => '/opt/chatcc',
      manualUpgradeCommand: () => 'manual command',
      installPackageWithRenameRepair: install,
      npmInstallGlobalArgs: jest.fn(),
      npmOutput: jest.fn(),
      errorDetails: error => error.message,
      installedAgentVersion: () => '0.8.12',
      probeInstalledNodePty: () => ({ available: false, reason: 'node_pty_external_not_installed' }),
    });

    expect(install).toHaveBeenCalledWith(expect.objectContaining({
      packageSpec: 'chatcc-agent@0.8.12',
      prefix: '/opt/chatcc',
      timeout: 45000,
      fallbackTimeout: 120000,
    }));
    expect(result).toEqual(expect.objectContaining({
      success: true,
      old_version: '0.8.11',
      new_version: '0.8.12',
      npm_repair_applied: true,
      npm_registry_retried: true,
    }));
  });

  test('converts npm failures into a structured visible result', () => {
    const result = runNpmUpgrade({ oldVersion: '0.8.11', targetVersion: '0.8.12' }, {
      currentNpmPrefix: () => '/opt/chatcc',
      manualUpgradeCommand: (_error, target) => `manual ${target}`,
      installPackageWithRenameRepair: () => { throw new Error('ETIMEDOUT'); },
      upgradeErrorMessage: () => '连接 npm registry 失败',
    });

    expect(result).toEqual(expect.objectContaining({
      success: false,
      old_version: '0.8.11',
      target_version: '0.8.12',
      manual_command: 'manual 0.8.12',
      error: '连接 npm registry 失败',
    }));
  });
});
