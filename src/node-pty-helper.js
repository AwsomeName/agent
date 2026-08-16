const fs = require('fs');
const path = require('path');

function resolveNodePtySpawnHelper(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') return null;
  const packageRoot = options.packageRoot || '';
  if (!packageRoot) return null;
  const arch = options.arch || process.arch;
  const candidates = [
    path.join(packageRoot, 'prebuilds', `darwin-${arch}`, 'spawn-helper'),
    path.join(packageRoot, 'build', 'Release', 'spawn-helper'),
    path.join(packageRoot, 'build', 'Debug', 'spawn-helper'),
  ];
  const fsImpl = options.fsImpl || fs;
  return candidates.find(candidate => fsImpl.existsSync(candidate)) || candidates[0];
}

function inspectNodePtySpawnHelper(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') {
    return { required: false, available: true, reason: '' };
  }
  const fsImpl = options.fsImpl || fs;
  const helperPath = options.helperPath || resolveNodePtySpawnHelper(options);
  if (!helperPath) {
    return {
      required: true,
      available: false,
      reason: 'node_pty_spawn_helper_missing',
      helperPath: '',
    };
  }
  try {
    const stat = fsImpl.statSync(helperPath);
    if (!stat.isFile()) {
      return {
        required: true,
        available: false,
        reason: 'node_pty_spawn_helper_missing',
        helperPath,
      };
    }
    fsImpl.accessSync(helperPath, fs.constants.X_OK);
    return { required: true, available: true, reason: '', helperPath };
  } catch (error) {
    return {
      required: true,
      available: false,
      reason: error?.code === 'EACCES'
        ? 'node_pty_spawn_helper_not_executable'
        : 'node_pty_spawn_helper_missing',
      helperPath,
    };
  }
}

async function inspectNodePtySpawnHelperAsync(options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') {
    return { required: false, available: true, reason: '' };
  }
  const fsPromises = options.fsPromises || fs.promises;
  const helperPath = options.helperPath || resolveNodePtySpawnHelper(options);
  if (!helperPath) {
    return {
      required: true,
      available: false,
      reason: 'node_pty_spawn_helper_missing',
      helperPath: '',
    };
  }
  try {
    const stat = await fsPromises.stat(helperPath);
    if (!stat.isFile()) {
      return {
        required: true,
        available: false,
        reason: 'node_pty_spawn_helper_missing',
        helperPath,
      };
    }
    await fsPromises.access(helperPath, fs.constants.X_OK);
    return { required: true, available: true, reason: '', helperPath };
  } catch (error) {
    return {
      required: true,
      available: false,
      reason: error?.code === 'EACCES'
        ? 'node_pty_spawn_helper_not_executable'
        : 'node_pty_spawn_helper_missing',
      helperPath,
    };
  }
}

module.exports = {
  inspectNodePtySpawnHelper,
  inspectNodePtySpawnHelperAsync,
  resolveNodePtySpawnHelper,
};
