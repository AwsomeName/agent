const fs = require('fs');
const path = require('path');
const { inferPrefixFromPackageRoot } = require('./npm-prefix');
const { globalNodeModulesDir } = require('./npm-upgrade');

const SUPPORTED_NODE_PTY_VERSION = '1.1.0';

function safeErrorCode(error, fallback = 'UNKNOWN') {
  const value = String(error?.code || fallback);
  return /^[A-Z0-9_:-]{1,80}$/i.test(value) ? value : fallback;
}

function externalNodePtyLocation(options = {}) {
  const packageRoot = options.agentPackageRoot || path.resolve(__dirname, '..');
  const npmPrefix = options.npmPrefix !== undefined
    ? String(options.npmPrefix || '').trim()
    : inferPrefixFromPackageRoot(packageRoot);
  const globalModulesRoot = globalNodeModulesDir(
    npmPrefix,
    options.platform || process.platform
  );
  const packagePath = globalModulesRoot
    ? path.join(globalModulesRoot, 'node-pty')
    : '';
  return {
    npmPrefix,
    globalModulesRoot,
    packagePath,
    packageJsonPath: packagePath ? path.join(packagePath, 'package.json') : '',
  };
}

function isNodeAbiMismatch(error) {
  const message = String(error?.message || '');
  return /NODE_MODULE_VERSION\s+\d+[\s\S]*NODE_MODULE_VERSION\s+\d+/i.test(message)
    || /compiled against a different Node\.js version/i.test(message)
    || /module was compiled against a different Node\.js version/i.test(message);
}

function inspectExternalNodePtyMetadata(options = {}) {
  const location = externalNodePtyLocation(options);
  const base = {
    ...location,
    supportedVersion: options.supportedVersion || SUPPORTED_NODE_PTY_VERSION,
    installedVersion: '',
  };
  if (!location.npmPrefix || !location.packageJsonPath) {
    return {
      ...base,
      available: false,
      reason: 'node_pty_global_prefix_unresolved',
      module: null,
    };
  }

  const fsImpl = options.fsImpl || fs;
  let manifest;
  try {
    manifest = JSON.parse(fsImpl.readFileSync(location.packageJsonPath, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        ...base,
        available: false,
        reason: 'node_pty_external_not_installed',
        module: null,
      };
    }
    const code = error instanceof SyntaxError
      ? 'INVALID_JSON'
      : safeErrorCode(error);
    return {
      ...base,
      available: false,
      reason: `node_pty_external_metadata_failed:${code}`,
      module: null,
    };
  }

  const installedVersion = String(manifest?.version || '').trim();
  const withVersion = { ...base, installedVersion };
  if (manifest?.name !== 'node-pty' || !installedVersion) {
    return {
      ...withVersion,
      available: false,
      reason: 'node_pty_external_metadata_invalid',
      module: null,
    };
  }
  if (installedVersion !== withVersion.supportedVersion) {
    return {
      ...withVersion,
      available: false,
      reason: 'node_pty_external_version_unsupported',
      module: null,
    };
  }

  return { ...withVersion, available: true, reason: '' };
}

function loadExternalNodePty(options = {}) {
  const withVersion = inspectExternalNodePtyMetadata(options);
  if (!withVersion.available) return withVersion;
  try {
    const nodePty = options.loadModule
      ? options.loadModule(withVersion.packagePath)
      : require(withVersion.packagePath);
    if (!nodePty || typeof nodePty.spawn !== 'function') {
      return {
        ...withVersion,
        available: false,
        reason: 'node_pty_external_api_invalid',
        module: null,
      };
    }
    return {
      ...withVersion,
      available: true,
      reason: '',
      module: nodePty,
    };
  } catch (error) {
    const reason = isNodeAbiMismatch(error)
      ? 'node_pty_external_abi_mismatch'
      : `node_pty_external_load_failed:${safeErrorCode(error)}`;
    return {
      ...withVersion,
      available: false,
      reason,
      module: null,
    };
  }
}

function externalNodePtyInstallCommand(location, options = {}) {
  const version = options.supportedVersion || SUPPORTED_NODE_PTY_VERSION;
  const prefix = String(location?.npmPrefix || '').trim();
  const prefixArg = prefix
    ? ` --prefix '${prefix.replace(/'/g, `'\\''`)}'`
    : '';
  return `npm install -g${prefixArg} node-pty@${version}`;
}

// Read-only: reports whether a pre-ownership-model copy still sits inside the
// Agent package. It is never loaded; callers only use it to hint at migration.
function detectLegacyEmbeddedNodePty(options = {}) {
  const packageRoot = options.agentPackageRoot || path.resolve(__dirname, '..');
  const fsImpl = options.fsImpl || fs;
  try {
    return fsImpl.existsSync(path.join(packageRoot, 'node_modules', 'node-pty', 'package.json'));
  } catch {
    return false;
  }
}

module.exports = {
  detectLegacyEmbeddedNodePty,
  externalNodePtyInstallCommand,
  externalNodePtyLocation,
  inspectExternalNodePtyMetadata,
  isNodeAbiMismatch,
  loadExternalNodePty,
  SUPPORTED_NODE_PTY_VERSION,
};
