const fs = require('fs');
const os = require('os');
const path = require('path');

const { isSensitivePath } = require('./file-service');
const { BLOCKED_ROOTS } = require('./security');
const { workspaceID } = require('./workspace-discovery');

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function within(candidate, root, allowRoot = true) {
  return (allowRoot && candidate === root) || candidate.startsWith(`${root}${path.sep}`);
}

async function assertNoSymlinks(io, root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative === '.') return;
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = await io.lstat(current);
    if (stat.isSymbolicLink()) {
      throw codedError('FILE_SYMLINK_DENIED', 'Markdown path contains a symbolic link');
    }
  }
}

async function resolveMarkdownWorkspace(options = {}) {
  const io = options.fsPromises || fs.promises;
  const homeDir = options.homeDir || os.homedir();
  const requested = options.workspacePath;
  if (typeof requested !== 'string' || !path.isAbsolute(requested)) {
    throw codedError('FILE_WORKSPACE_DENIED', 'workspace_path must be absolute');
  }
  const home = await io.realpath(homeDir);
  const lexical = path.resolve(requested);
  const canonical = await io.realpath(lexical);
  if (canonical !== lexical || canonical === home || !within(canonical, home, false)
    || workspaceID(canonical) !== options.workspaceID
    || BLOCKED_ROOTS.some(blocked => within(canonical, blocked))) {
    throw codedError('FILE_WORKSPACE_DENIED', 'Markdown workspace is not authorized');
  }
  const stat = await io.lstat(canonical);
  if (!stat.isDirectory()) {
    throw codedError('FILE_WORKSPACE_DENIED', 'Markdown workspace is not a directory');
  }
  await assertNoSymlinks(io, home, canonical);
  return { canonical, workspaceID: options.workspaceID };
}

async function resolveMarkdownTarget(options = {}) {
  const io = options.fsPromises || fs.promises;
  const workspace = options.workspace;
  const requested = options.relativePath;
  if (!workspace?.canonical
    || typeof requested !== 'string'
    || !requested
    || path.isAbsolute(requested)
    || path.extname(requested).toLowerCase() !== '.md'
    || path.normalize(requested) !== requested
    || requested === '.'
    || requested === '..') {
    throw codedError('FILE_WORKSPACE_DENIED', 'Markdown path is invalid');
  }
  const lexical = path.resolve(workspace.canonical, requested);
  if (!within(lexical, workspace.canonical, false) || isSensitivePath(lexical)) {
    throw codedError('FILE_WORKSPACE_DENIED', 'Markdown path is not authorized');
  }
  await assertNoSymlinks(io, workspace.canonical, lexical);
  const canonical = await io.realpath(lexical);
  if (canonical !== lexical || !within(canonical, workspace.canonical, false)) {
    throw codedError('FILE_SYMLINK_DENIED', 'Markdown target is a symbolic link');
  }
  const stat = await io.lstat(lexical);
  if (stat.isSymbolicLink()) {
    throw codedError('FILE_SYMLINK_DENIED', 'Markdown target is a symbolic link');
  }
  if (!stat.isFile()) throw codedError('FILE_NOT_REGULAR', 'Markdown target is not a regular file');
  if (Number(stat.nlink) !== 1) {
    throw codedError('FILE_HARDLINK_DENIED', 'Markdown hard links are not supported');
  }
  return { workspace, lexical, canonical, stat, relativePath: requested };
}

module.exports = {
  resolveMarkdownTarget,
  resolveMarkdownWorkspace,
};
