const {
  externalNodePtyInstallCommand,
  externalNodePtyLocation,
  detectLegacyEmbeddedNodePty,
  SUPPORTED_NODE_PTY_VERSION,
} = require('./external-node-pty');
const { resolveNodePtySpawnHelper } = require('./node-pty-helper');
const { isNativeWindowsLimited } = require('./platform-profile');

const LEVEL_PTY = 'pty';
const LEVEL_COMMAND_ONLY = 'command_only';
const LEVEL_NONE = 'none';

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function classifyReason(reason) {
  const value = String(reason || '');
  if (value === 'platform_unsupported') return 'unsupported_platform';
  if (value === 'node_pty_disabled') return 'enable_env';
  if (value === 'node_pty_global_prefix_unresolved') return 'resolve_prefix';
  if (value === 'node_pty_spawn_helper_not_executable') return 'fix_permissions';
  // A failed bundled copy can be bypassed with the independent install.
  if (value.startsWith('node_pty_bundled_')
      || value === 'node_pty_external_not_installed'
      || value === 'node_pty_external_version_unsupported'
      || value.startsWith('node_pty_external_metadata')
      || value === 'node_pty_external_api_invalid') {
    return 'install';
  }
  if (value === 'node_pty_external_abi_mismatch'
      || value.startsWith('node_pty_external_load_failed')
      || value === 'node_pty_spawn_helper_missing'
      || value.startsWith('node_pty_spawn')) {
    return 'reinstall';
  }
  return 'diagnose';
}

/**
 * Pure summary of what Terminal capability a machine offers and how to fix it.
 * Read-only: never installs or modifies anything. `can_remote_install` stays
 * false until an explicit, user-authorised installer exists (plan phase 2/3).
 */
function buildTerminalCapability(options = {}) {
  const platform = options.platform || process.platform;
  const limited = options.platformLimited !== undefined
    ? !!options.platformLimited
    : isNativeWindowsLimited(options);
  const ptyAvailable = !!options.ptyAvailable && !limited;
  const reason = limited ? 'platform_unsupported' : String(options.reason || '');
  const location = options.location || externalNodePtyLocation(options);
  const level = limited ? LEVEL_NONE : (ptyAvailable ? LEVEL_PTY : LEVEL_COMMAND_ONLY);

  const result = {
    level,
    pty_status: ptyAvailable ? 'available' : 'unavailable',
    pty_reason: ptyAvailable ? '' : reason,
    remediation_kind: 'none',
    remediation_command: '',
    remediation_steps: [],
    can_remote_install: false,
    legacy_nested_detected: false,
    restart_required_after_fix: false,
  };
  if (ptyAvailable) return result;

  const kind = classifyReason(reason);
  result.remediation_kind = kind;
  result.restart_required_after_fix = kind !== 'unsupported_platform';

  const installCommand = externalNodePtyInstallCommand(location);
  switch (kind) {
    case 'unsupported_platform':
      result.remediation_steps = [
        'Native Windows does not support persistent Terminal.',
        'Run the Agent inside WSL 2 to use Terminal.',
      ];
      break;
    case 'enable_env':
      result.remediation_steps = [
        'Terminal PTY is disabled by CHATCC_FORCE_TERMINAL_PTY=0.',
        'Unset it and restart the Agent: chatcc restart',
      ];
      break;
    case 'resolve_prefix':
      result.remediation_steps = [
        'The global npm prefix could not be inferred from the Agent install path.',
        'Install the Agent globally (npm install -g chatcc-agent), then run: chatcc doctor pty',
      ];
      break;
    case 'fix_permissions': {
      const helper = options.helperPath
        || resolveNodePtySpawnHelper({
          platform,
          arch: options.arch,
          packageRoot: location.packagePath,
        });
      result.remediation_command = helper ? `chmod +x ${shellQuote(helper)}` : '';
      result.remediation_steps = [
        'The node-pty spawn-helper is not executable.',
        'Run the command above, then: chatcc restart',
      ];
      break;
    }
    case 'install':
    case 'reinstall':
      result.remediation_command = installCommand;
      result.remediation_steps = [
        `Install node-pty@${SUPPORTED_NODE_PTY_VERSION} into the same npm prefix as the Agent.`,
        'Then verify with: chatcc doctor pty',
        'Then restart the Agent: chatcc restart',
      ];
      break;
    default:
      result.remediation_command = 'chatcc doctor pty';
      result.remediation_steps = [
        'Run the read-only diagnostic to see the exact failing layer: chatcc doctor pty',
      ];
  }

  if (kind === 'install' || kind === 'reinstall') {
    const legacy = (options.detectLegacy || detectLegacyEmbeddedNodePty)(options);
    result.legacy_nested_detected = !!legacy;
    if (legacy) {
      result.remediation_steps.push(
        'An old copy under chatcc-agent/node_modules/node-pty is ignored by design; the independent install above is required.'
      );
    }
  }
  return result;
}

module.exports = {
  LEVEL_COMMAND_ONLY,
  LEVEL_NONE,
  LEVEL_PTY,
  buildTerminalCapability,
  classifyReason,
};
