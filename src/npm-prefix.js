const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PACKAGE_NAME = 'chatcc-agent';

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function inferPrefixFromPackageRoot(packageRoot, options = {}) {
  if (!packageRoot) return '';
  const resolved = path.resolve(packageRoot);
  const parts = resolved.split(path.sep).filter(Boolean);
  const tail = parts.slice(-3);
  if (tail[0] === 'lib' && tail[1] === 'node_modules' && tail[2] === PACKAGE_NAME) {
    const prefixParts = parts.slice(0, -3);
    return path.sep + prefixParts.join(path.sep);
  }
  const platform = options.platform || process.platform;
  const windowsTail = parts.slice(-2);
  if (platform === 'win32'
      && windowsTail[0] === 'node_modules'
      && windowsTail[1] === PACKAGE_NAME) {
    return parts.slice(0, -2).join(path.sep);
  }
  return '';
}

function inferPrefixFromChatccBin(binPath) {
  if (!binPath) return '';
  let resolved = String(binPath).trim();
  if (!resolved) return '';
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    resolved = path.resolve(resolved);
  }
  const base = path.basename(resolved).toLowerCase();
  const parent = path.basename(path.dirname(resolved)).toLowerCase();
  if ((base === 'chatcc' || base === 'chatcc.cmd') && parent === 'bin') {
    return path.dirname(path.dirname(resolved));
  }
  return '';
}

function commandOutput(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: options.timeout || 5000,
    }).trim();
  } catch {
    return '';
  }
}

function inferNpmGlobalPrefix(options = {}) {
  const packageRoot = options.packageRoot || path.resolve(__dirname, '..');
  const fromPackage = inferPrefixFromPackageRoot(packageRoot);
  if (fromPackage) return fromPackage;

  const explicitBin = inferPrefixFromChatccBin(options.chatccBinPath);
  if (explicitBin) return explicitBin;

  if (options.resolveCommand !== false) {
    const command = process.platform === 'win32' ? 'where' : 'sh';
    const args = process.platform === 'win32' ? ['chatcc'] : ['-lc', 'command -v chatcc'];
    const found = commandOutput(command, args, { timeout: 5000 }).split(/\r?\n/)[0];
    const fromBin = inferPrefixFromChatccBin(found);
    if (fromBin) return fromBin;
  }

  return '';
}

function npmInstallGlobalArgs(packageSpec, prefix = '') {
  const args = ['install', '-g', '--include=optional', '--foreground-scripts'];
  if (prefix) args.push('--prefix', prefix);
  args.push(packageSpec);
  return args;
}

function npmListGlobalArgs(packageName = PACKAGE_NAME, prefix = '') {
  const args = ['list', '-g'];
  if (prefix) args.push('--prefix', prefix);
  args.push(packageName, '--json', '--depth=0');
  return args;
}

function manualUpgradeCommand(prefix = '') {
  const prefixArg = prefix ? ` --prefix ${shellQuote(prefix)}` : '';
  return `npm install -g --include=optional --foreground-scripts${prefixArg} chatcc-agent@latest && chatcc restart`;
}

module.exports = {
  inferPrefixFromPackageRoot,
  inferPrefixFromChatccBin,
  inferNpmGlobalPrefix,
  npmInstallGlobalArgs,
  npmListGlobalArgs,
  manualUpgradeCommand,
  shellQuote,
};
