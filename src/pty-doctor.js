const {
  inspectExternalNodePtyMetadata,
  SUPPORTED_NODE_PTY_VERSION,
} = require('./external-node-pty');
const { BUNDLED_NODE_PTY_VERSION, bundledNodePtyRoot } = require('./bundled-node-pty');
const { probeNodePtySupport } = require('./terminal-capabilities');
const { buildTerminalCapability } = require('./terminal-capability-summary');

async function collectPtyDiagnostic(options = {}) {
  const probed = await (options.probeNodePtySupport || probeNodePtySupport)(options);
  // Read only the manifest if the probe did not need the external package.
  const external = probed.bundled === false && probed.npmPrefix !== undefined
    ? probed
    : inspectExternalNodePtyMetadata(options);
  const source = probed.available ? (probed.bundled ? 'bundled' : 'external') : 'none';
  const capability = buildTerminalCapability({
    ...options,
    ptyAvailable: Boolean(probed.available),
    reason: probed.reason || '',
    helperPath: probed.helperPath || options.helperPath,
    location: external,
  });
  return {
    node_executable: process.execPath,
    node_version: process.version,
    node_modules_abi: process.versions.modules || '',
    platform: options.platform || process.platform,
    architecture: options.arch || process.arch,
    npm_prefix: external.npmPrefix,
    expected_node_pty_path: external.packagePath,
    supported_node_pty_version: SUPPORTED_NODE_PTY_VERSION,
    installed_node_pty_version: external.installedVersion || '',
    pty_source: source,
    bundled_node_pty_version: BUNDLED_NODE_PTY_VERSION,
    bundled_node_pty_path: bundledNodePtyRoot(options),
    bundled_node_pty_reason: probed.bundledReason || '',
    active_node_pty_version: probed.available
      ? probed.installedVersion || (probed.bundled ? BUNDLED_NODE_PTY_VERSION : external.installedVersion)
      : '',
    terminal_workspace_pty: Boolean(probed.available),
    terminal_workspace_pty_status: probed.available ? 'available' : 'unavailable',
    terminal_workspace_pty_reason: probed.reason || '',
    remediation_command: capability.remediation_command,
    terminal_capability: capability,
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
