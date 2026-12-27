const fs = require('fs');
const path = require('path');
const { isNodeAbiMismatch } = require('./external-node-pty');

// Agent-owned node-pty copy (see scripts/vendor-node-pty.js).
// It never touches the user's external node-pty prefix.
const BUNDLED_NODE_PTY_VERSION = '1.2.0-beta.15';

function bundledNodePtyRoot(options = {}) {
  return options.bundledRoot || path.join(__dirname, 'vendor', 'node-pty');
}

function bundlePaths(options) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const root = bundledNodePtyRoot(options);
  const dir = path.join(root, 'prebuilds', `${platform}-${arch}`);
  return {
    base: { bundled: true, packagePath: root, installedVersion: BUNDLED_NODE_PTY_VERSION },
    prebuild: path.join(dir, 'pty.node'),
    helper: platform === 'darwin' ? path.join(dir, 'spawn-helper') : null,
  };
}

function unsupported(base) {
  return { ...base, available: false, reason: 'node_pty_bundled_platform_unsupported', module: null };
}

function loadBundledNodePty(options = {}) {
  const fsImpl = options.fsImpl || fs;
  const { base, prebuild, helper } = bundlePaths(options);
  if (!fsImpl.existsSync(prebuild)) return unsupported(base);
  if (helper) {
    try {
      fsImpl.accessSync(helper, fs.constants.X_OK);
    } catch (error) {
      if (error?.code === 'EACCES') {
        try { fsImpl.chmodSync(helper, 0o755); } catch { /* reported by helper inspection */ }
      }
    }
  }
  return loadModule(base, options);
}

async function loadBundledNodePtyAsync(options = {}) {
  const io = options.fsPromises || fs.promises;
  const { base, prebuild, helper } = bundlePaths(options);
  try { await io.access(prebuild); } catch { return unsupported(base); }
  if (helper) {
    try {
      await io.access(helper, fs.constants.X_OK);
    } catch (error) {
      if (error?.code === 'EACCES') {
        try { await io.chmod(helper, 0o755); } catch { /* reported by helper inspection */ }
      }
    }
  }
  return loadModule(base, options);
}

function loadModule(base, options) {
  const root = base.packagePath;
  try {
    const nodePty = options.loadBundledModule
      ? options.loadBundledModule(root)
      : require(root.endsWith('index.js') ? root : path.join(root, 'lib', 'index.js'));
    if (!nodePty || typeof nodePty.spawn !== 'function') {
      return { ...base, available: false, reason: 'node_pty_bundled_api_invalid', module: null };
    }
    return { ...base, available: true, reason: '', module: nodePty };
  } catch (error) {
    const code = /^[A-Z0-9_:-]{1,80}$/i.test(String(error?.code || '')) ? error.code : 'UNKNOWN';
    const reason = isNodeAbiMismatch(error)
      ? 'node_pty_bundled_abi_mismatch'
      : `node_pty_bundled_load_failed:${code}`;
    return { ...base, available: false, reason, module: null };
  }
}

module.exports = { BUNDLED_NODE_PTY_VERSION, bundledNodePtyRoot, loadBundledNodePty, loadBundledNodePtyAsync };
