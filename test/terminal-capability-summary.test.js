const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildTerminalCapability } = require('../src/terminal-capability-summary');

describe('buildTerminalCapability', () => {
  const location = { npmPrefix: '/opt/npm', packagePath: '/opt/npm/lib/node_modules/node-pty' };
  const noLegacy = () => false;

  test('available PTY is level pty with no remediation', () => {
    const cap = buildTerminalCapability({ ptyAvailable: true, location, platformLimited: false });
    expect(cap).toEqual(expect.objectContaining({
      level: 'pty', pty_status: 'available', pty_reason: '', remediation_kind: 'none', remediation_command: '',
    }));
  });

  test('missing node-pty degrades to command_only with the prefixed install command', () => {
    const cap = buildTerminalCapability({
      ptyAvailable: false, reason: 'node_pty_external_not_installed', location, platformLimited: false, detectLegacy: noLegacy,
    });
    expect(cap.level).toBe('command_only');
    expect(cap.remediation_kind).toBe('install');
    expect(cap.remediation_command).toBe("npm install -g --prefix '/opt/npm' node-pty@1.1.0");
    expect(cap.can_remote_install).toBe(false);
    expect(cap.restart_required_after_fix).toBe(true);
  });

  test('native Windows is level none, never offers an install command', () => {
    const cap = buildTerminalCapability({
      ptyAvailable: true, reason: '', location, platformLimited: true,
    });
    expect(cap).toEqual(expect.objectContaining({
      level: 'none', pty_reason: 'platform_unsupported', remediation_kind: 'unsupported_platform', remediation_command: '', can_remote_install: false,
    }));
    expect(cap.restart_required_after_fix).toBe(false);
  });

  test('non-executable macOS spawn-helper gets a chmod command, not a reinstall', () => {
    const cap = buildTerminalCapability({
      ptyAvailable: false, reason: 'node_pty_spawn_helper_not_executable', location,
      platformLimited: false, platform: 'darwin', arch: 'arm64',
    });
    expect(cap.remediation_kind).toBe('fix_permissions');
    expect(cap.remediation_command).toMatch(/^chmod \+x '.*spawn-helper'$/);
  });

  test('uses the probed bundled helper path ahead of the external prefix', () => {
    const helperPath = '/opt/Agent copy/src/vendor/node-pty/prebuilds/darwin-arm64/spawn-helper';
    const cap = buildTerminalCapability({
      platformLimited: false, platform: 'darwin', location, helperPath,
      reason: 'node_pty_spawn_helper_not_executable',
    });
    expect(cap.remediation_command).toBe(`chmod +x '${helperPath}'`);
  });

  test.each([
    ['node_pty_bundled_platform_unsupported', 'install'],
    ['node_pty_bundled_load_failed:ERR_DLOPEN_FAILED', 'install'],
    ['node_pty_bundled_abi_mismatch', 'install'],
    ['node_pty_bundled_api_invalid', 'install'],
    ['node_pty_external_abi_mismatch', 'reinstall'],
    ['node_pty_external_version_unsupported', 'install'],
    ['node_pty_external_load_failed:ERR_DLOPEN_FAILED', 'reinstall'],
    ['node_pty_spawn_timeout', 'reinstall'],
    ['node_pty_disabled', 'enable_env'],
    ['node_pty_global_prefix_unresolved', 'resolve_prefix'],
    ['node_pty_probe_pending', 'diagnose'],
  ])('%s -> %s', (reason, kind) => {
    const cap = buildTerminalCapability({
      ptyAvailable: false, reason, location, platformLimited: false, detectLegacy: noLegacy,
    });
    expect(cap.remediation_kind).toBe(kind);
    expect(cap.level).toBe('command_only');
  });

  test('flags an ignored legacy embedded copy', () => {
    const cap = buildTerminalCapability({
      ptyAvailable: false, reason: 'node_pty_external_not_installed', location, platformLimited: false,
      detectLegacy: () => true,
    });
    expect(cap.legacy_nested_detected).toBe(true);
    expect(cap.remediation_steps.join(' ')).toMatch(/old copy/);
  });

  test('detectLegacyEmbeddedNodePty is read-only and finds the nested copy', () => {
    const { detectLegacyEmbeddedNodePty } = require('../src/external-node-pty');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-legacy-'));
    try {
      expect(detectLegacyEmbeddedNodePty({ agentPackageRoot: root })).toBe(false);
      fs.mkdirSync(path.join(root, 'node_modules', 'node-pty'), { recursive: true });
      fs.writeFileSync(path.join(root, 'node_modules', 'node-pty', 'package.json'), '{}');
      expect(detectLegacyEmbeddedNodePty({ agentPackageRoot: root })).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
