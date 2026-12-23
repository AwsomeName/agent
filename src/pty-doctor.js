const {
  externalNodePtyInstallCommand,
  externalNodePtyLocation,
  loadExternalNodePty,
  SUPPORTED_NODE_PTY_VERSION,
} = require('./external-node-pty');
const { probeNodePtySupport } = require('./terminal-capabilities');
const { buildTerminalCapability } = require('./terminal-capability-summary');

async function collectPtyDiagnostic(options = {}) {
  const location = externalNodePtyLocation(options);
  const loaded = loadExternalNodePty(options);
  const probed = await (options.probeNodePtySupport || probeNodePtySupport)(options);
  return {
    node_executable: process.execPath,
    node_version: process.version,
    node_modules_abi: process.versions.modules || '',
    platform: options.platform || process.platform,
    architecture: options.arch || process.arch,
    npm_prefix: location.npmPrefix,
    expected_node_pty_path: location.packagePath,
    supported_node_pty_version: SUPPORTED_NODE_PTY_VERSION,
    installed_node_pty_version: loaded.installedVersion || '',
    terminal_workspace_pty: Boolean(probed.available),
    terminal_workspace_pty_status: probed.available ? 'available' : 'unavailable',
    terminal_workspace_pty_reason: probed.reason || '',
    remediation_command: probed.available
      ? ''
      : externalNodePtyInstallCommand(location),
    terminal_capability: buildTerminalCapability({
      ...options,
      ptyAvailable: Boolean(probed.available),
      reason: probed.reason || '',
      location,
    }),
  };
}

async function runPtyDoctor(options = {}) {
  const report = await collectPtyDiagnostic(options);
  const stdout = options.stdout || process.stdout;
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.terminal_workspace_pty ? 0 : 1;
}

module.exports = {
  collectPtyDiagnostic,
  runPtyDoctor,
};
