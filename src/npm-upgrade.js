const fs = require('fs');
const path = require('path');

const PACKAGE_NAME = 'chatcc-agent';
const DEFAULT_REGISTRY_FALLBACKS = ['https://registry.npmmirror.com'];

function globalNodeModulesDir(prefix = '', platform = process.platform) {
  const normalized = String(prefix || '').trim();
  if (!normalized) return '';
  if (platform === 'win32') return path.join(normalized, 'node_modules');
  return path.join(normalized, 'lib', 'node_modules');
}

function retiredPackageDirPattern(packageName = PACKAGE_NAME) {
  return new RegExp(`^\\.${packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[A-Za-z0-9_-]+$`);
}

function cleanupRetiredPackageDirs(prefix = '', packageName = PACKAGE_NAME) {
  const nodeModulesDir = globalNodeModulesDir(prefix);
  if (!nodeModulesDir) return [];
  let entries;
  try {
    entries = fs.readdirSync(nodeModulesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const pattern = retiredPackageDirPattern(packageName);
  const removed = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !pattern.test(entry.name)) continue;
    const fullPath = path.join(nodeModulesDir, entry.name);
    fs.rmSync(fullPath, { recursive: true, force: true });
    removed.push(fullPath);
  }
  return removed;
}

function isNpmRetiredRenameConflict(details, packageName = PACKAGE_NAME) {
  const text = String(details || '');
  if (!/ENOTEMPTY/i.test(text) || !/\brename\b/i.test(text)) return false;
  return text.includes(`/node_modules/${packageName}`)
    || text.includes(`\\node_modules\\${packageName}`)
    || text.includes(`/node_modules/.${packageName}-`)
    || text.includes(`\\node_modules\\.${packageName}-`);
}

function repairCommand(prefix = '', packageSpec = `${PACKAGE_NAME}@latest`) {
  const nodeModulesDir = globalNodeModulesDir(prefix);
  const cleanup = nodeModulesDir
    ? `rm -rf '${path.join(nodeModulesDir, `.${PACKAGE_NAME}-*`).replace(/'/g, `'\\''`)}'`
    : `find "$(npm root -g)" -maxdepth 1 -name '.${PACKAGE_NAME}-*' -type d -exec rm -rf {} +`;
  const prefixArg = prefix ? ` --prefix '${String(prefix).replace(/'/g, `'\\''`)}'` : '';
  return `${cleanup} && npm install -g --include=optional --foreground-scripts${prefixArg} ${packageSpec} && chatcc restart`;
}

function normalizeRegistry(value = '') {
  const registry = String(value || '').trim();
  if (!registry) return '';
  return registry.replace(/\/+$/, '');
}

function npmRegistryFallbacks(env = process.env) {
  if (Object.prototype.hasOwnProperty.call(env, 'CHATCC_NPM_REGISTRY_FALLBACKS')) {
    return String(env.CHATCC_NPM_REGISTRY_FALLBACKS || '')
      .split(',')
      .map(normalizeRegistry)
      .filter(Boolean);
  }
  return DEFAULT_REGISTRY_FALLBACKS;
}

function npmArgsWithRegistry(args = [], registry = '') {
  const normalized = normalizeRegistry(registry);
  if (!normalized) return [...args];
  if (args.includes('--registry')) return [...args];
  return [...args, '--registry', normalized];
}

function isNpmNetworkFailure(details = '') {
  return /ETIMEDOUT|ESOCKETTIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|network|timed out|socket timeout/i.test(String(details || ''));
}

function npmOutputWithRegistryFallback({
  args,
  npmOutput,
  errorDetails,
  logger = console,
  timeout = 30000,
  fallbackTimeout = timeout,
  registries = npmRegistryFallbacks(),
}) {
  try {
    return {
      output: npmOutput(args, { timeout }),
      registry: '',
      retried: false,
    };
  } catch (error) {
    const details = errorDetails(error);
    if (!isNpmNetworkFailure(details)) throw error;
    let lastError = error;
    for (const registry of registries) {
      const normalized = normalizeRegistry(registry);
      if (!normalized) continue;
      logger.warn?.(`[Upgrade] npm network failure; retrying with registry ${normalized}`);
      try {
        return {
          output: npmOutput(npmArgsWithRegistry(args, normalized), { timeout: fallbackTimeout }),
          registry: normalized,
          retried: true,
        };
      } catch (fallbackError) {
        lastError = fallbackError;
      }
    }
    throw lastError;
  }
}

function installPackageWithRenameRepair({
  packageSpec,
  prefix = '',
  npmInstallArgs,
  npmOutput,
  errorDetails,
  logger = console,
  timeout = 120000,
  fallbackTimeout = timeout,
  registries = npmRegistryFallbacks(),
}) {
  const runInstall = () => npmOutputWithRegistryFallback({
    args: npmInstallArgs(packageSpec, prefix),
    npmOutput,
    errorDetails,
    logger,
    timeout,
    fallbackTimeout,
    registries,
  });
  try {
    const result = runInstall();
    return {
      output: result.output,
      repaired: false,
      removed: [],
      registry: result.registry,
      registry_retried: result.retried,
    };
  } catch (error) {
    const details = errorDetails(error);
    if (!isNpmRetiredRenameConflict(details)) throw error;
    const removed = cleanupRetiredPackageDirs(prefix);
    logger.warn?.(`[Upgrade] npm ENOTEMPTY rename conflict; removed ${removed.length} retired package dir(s) before retry`);
    const result = runInstall();
    return {
      output: result.output,
      repaired: true,
      removed,
      registry: result.registry,
      registry_retried: result.retried,
    };
  }
}

module.exports = {
  cleanupRetiredPackageDirs,
  DEFAULT_REGISTRY_FALLBACKS,
  globalNodeModulesDir,
  installPackageWithRenameRepair,
  isNpmNetworkFailure,
  isNpmRetiredRenameConflict,
  npmArgsWithRegistry,
  npmOutputWithRegistryFallback,
  npmRegistryFallbacks,
  repairCommand,
};
