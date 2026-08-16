const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  inferNpmGlobalPrefix,
  npmInstallGlobalArgs,
  npmListGlobalArgs,
  manualUpgradeCommand: buildManualUpgradeCommand,
} = require('./npm-prefix');
const {
  installPackageWithRenameRepair,
  isNpmNetworkFailure,
  isNpmRetiredRenameConflict,
  npmArgsWithRegistry,
  npmOutputWithRegistryFallback,
  npmRegistryFallbacks,
  repairCommand: npmRenameRepairCommand,
  globalNodeModulesDir,
} = require('./npm-upgrade');

function npmCommand() {
  const localNpm = path.join(
    path.dirname(process.execPath),
    process.platform === 'win32' ? 'npm.cmd' : 'npm'
  );
  if (fs.existsSync(localNpm)) return localNpm;
  return 'npm';
}

function npmOutput(args, options = {}) {
  const run = options.spawnSync || spawnSync;
  const result = run(options.command || npmCommand(), args, {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: options.timeout || 30000,
  });
  if (result?.error || result?.status !== 0) {
    const error = result?.error || new Error(`npm exited with status ${result?.status}`);
    error.stdout = result?.stdout || '';
    error.stderr = result?.stderr || '';
    throw error;
  }
  const stdout = String(result.stdout || '');
  const stderr = String(result.stderr || '');
  return args[0] === 'install'
    ? [stdout, stderr].filter(Boolean).join('\n')
    : stdout;
}

function errorDetails(error) {
  const parts = [
    error?.message,
    error?.stderr?.toString?.(),
    error?.stdout?.toString?.(),
  ].filter(Boolean).join('\n').trim();
  return parts.slice(0, 1000) || 'Unknown error';
}

function safeErrorCode(error, fallback = 'UNKNOWN') {
  const value = String(error?.code || fallback);
  return /^[A-Z0-9_:-]{1,80}$/i.test(value) ? value : fallback;
}

function npmOutputResult(args, options = {}) {
  return npmOutputWithRegistryFallback({
    args,
    npmOutput,
    errorDetails,
    logger: options.logger || console,
    timeout: options.timeout || 30000,
    fallbackTimeout: options.fallbackTimeout || options.timeout || 30000,
    registries: options.registries || npmRegistryFallbacks(),
  });
}

function currentNpmPrefix() {
  return inferNpmGlobalPrefix({
    packageRoot: path.resolve(__dirname, '..'),
    resolveCommand: true,
  });
}

function upgradeErrorMessage(error) {
  const details = errorDetails(error);
  if (isNpmRetiredRenameConflict(details)) {
    return 'npm 全局目录存在上次升级残留，请清理 chatcc-agent 临时目录后重试';
  }
  if (/EACCES|EPERM|permission denied|access denied/i.test(details)) {
    return 'npm 全局目录无写权限，请在服务器终端手动执行升级命令';
  }
  if (/ENOENT|not found|command not found/i.test(details)) {
    return 'Agent 找不到 npm 命令，请在服务器终端确认 Node.js/npm 已安装并在 PATH 中';
  }
  if (isNpmNetworkFailure(details)) {
    return '连接 npm registry 失败，请检查服务器网络，或使用国内 registry 重试';
  }
  return details;
}

function manualUpgradeCommand(error = null, targetVersion = '', registry = '') {
  const prefix = currentNpmPrefix();
  const packageSpec = targetVersion ? `chatcc-agent@${targetVersion}` : 'chatcc-agent@latest';
  const details = error ? errorDetails(error) : '';
  if (isNpmRetiredRenameConflict(details)) {
    return npmRenameRepairCommand(prefix, packageSpec);
  }
  const prefixArg = prefix ? ` --prefix '${String(prefix).replace(/'/g, `'\\''`)}'` : '';
  const registryFallback = registry || (isNpmNetworkFailure(details) ? npmRegistryFallbacks()[0] : '');
  const registryArg = registryFallback ? ` --registry '${String(registryFallback).replace(/'/g, `'\\''`)}'` : '';
  const command = `npm install -g --include=optional --foreground-scripts${prefixArg}${registryArg} ${packageSpec} && chatcc restart`;
  if (prefix) return command;
  if (/EACCES|EPERM|permission denied|access denied/i.test(details)) {
    return `sudo npm install -g --include=optional --foreground-scripts${registryArg} ${packageSpec} && chatcc restart`;
  }
  return command || buildManualUpgradeCommand('');
}

function installedAgentVersion(prefix = currentNpmPrefix()) {
  try {
    const json = npmOutput(npmListGlobalArgs('chatcc-agent', prefix), { timeout: 15000 });
    const parsed = JSON.parse(json);
    return parsed?.dependencies?.['chatcc-agent']?.version || '';
  } catch {
    try {
      const pkgPath = path.join(__dirname, '..', 'package.json');
      return JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version || '';
    } catch {
      return '';
    }
  }
}

function probeInstalledNodePty(prefix, options = {}) {
  if (options.probeInstalledNodePty) return options.probeInstalledNodePty(prefix);
  const modulesRoot = globalNodeModulesDir(prefix, options.platform || process.platform);
  if (!modulesRoot) {
    return { available: false, reason: 'node_pty_global_prefix_unresolved' };
  }
  const capabilityModule = path.join(
    modulesRoot,
    'chatcc-agent',
    'src',
    'terminal-capabilities.js'
  );
  const script = [
    "const target = process.argv[1];",
    "const { probeNodePtySupport } = require(target);",
    "probeNodePtySupport().then(result => {",
    "  process.stdout.write(JSON.stringify({ available: Boolean(result.available), reason: result.reason || '' }));",
    "}).catch(error => {",
    "  process.stdout.write(JSON.stringify({ available: false, reason: 'node_pty_probe_failed:' + String(error.code || 'UNKNOWN') }));",
    "});",
  ].join('\n');
  const run = options.spawnSync || spawnSync;
  const result = run(process.execPath, ['-e', script, capabilityModule], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: options.timeout || 7000,
  });
  if (result?.error || result?.status !== 0) {
    return {
      available: false,
      reason: `node_pty_probe_process_failed:${safeErrorCode(result?.error, `EXIT_${result?.status ?? 'UNKNOWN'}`)}`,
    };
  }
  try {
    const parsed = JSON.parse(String(result.stdout || '').trim());
    return {
      available: Boolean(parsed.available),
      reason: String(parsed.reason || ''),
    };
  } catch {
    return { available: false, reason: 'node_pty_probe_process_invalid_output' };
  }
}

function parseVersionParts(version) {
  return String(version || '')
    .trim()
    .replace(/^v/i, '')
    .split(/[.-]/)
    .map(part => {
      const match = part.match(/^\d+/);
      return match ? Number(match[0]) : 0;
    });
}

function isVersionNewer(latestVersion, currentVersion) {
  const latest = parseVersionParts(latestVersion);
  const current = parseVersionParts(currentVersion);
  const length = Math.max(latest.length, current.length, 3);
  for (let index = 0; index < length; index += 1) {
    const left = latest[index] || 0;
    const right = current[index] || 0;
    if (left > right) return true;
    if (left < right) return false;
  }
  return false;
}

function normalizeNpmPackageVersion(value) {
  const version = String(value || '').trim().replace(/^[vV]/, '');
  return /^\d+(?:\.\d+){1,2}(?:[-+][0-9A-Za-z.-]+)?$/.test(version) ? version : '';
}

function runNpmUpdateCheck(payload = {}, options = {}) {
  const outputResult = options.npmOutputResult || npmOutputResult;
  const versionNewer = options.isVersionNewer || isVersionNewer;
  const currentVersion = String(payload.currentVersion || '').trim();
  const latestResult = outputResult(
    ['view', 'chatcc-agent', 'version'],
    { timeout: 15000, fallbackTimeout: 15000, logger: options.logger }
  );
  const latestVersion = String(latestResult.output || '').trim();
  return {
    current_version: currentVersion,
    latest_version: latestVersion,
    update_available: Boolean(latestVersion && versionNewer(latestVersion, currentVersion)),
    npm_registry: latestResult.registry || '',
    npm_registry_retried: Boolean(latestResult.retried),
  };
}

function runNpmUpgrade(payload = {}, options = {}) {
  const prefixResolver = options.currentNpmPrefix || currentNpmPrefix;
  const normalizeVersion = options.normalizeNpmPackageVersion || normalizeNpmPackageVersion;
  const commandBuilder = options.manualUpgradeCommand || manualUpgradeCommand;
  const outputResult = options.npmOutputResult || npmOutputResult;
  const versionNewer = options.isVersionNewer || isVersionNewer;
  const installer = options.installPackageWithRenameRepair || installPackageWithRenameRepair;
  const installArgs = options.npmInstallGlobalArgs || npmInstallGlobalArgs;
  const output = options.npmOutput || npmOutput;
  const details = options.errorDetails || errorDetails;
  const installedVersion = options.installedAgentVersion || installedAgentVersion;
  const argsWithRegistry = options.npmArgsWithRegistry || npmArgsWithRegistry;
  const errorMessage = options.upgradeErrorMessage || upgradeErrorMessage;
  const probePty = prefix => probeInstalledNodePty(prefix, options);
  const logger = options.logger || console;

  const oldVersion = String(payload.oldVersion || '').trim();
  const targetVersion = normalizeVersion(payload.targetVersion);
  const npmPrefix = prefixResolver();
  const manualCommand = commandBuilder(null, targetVersion);
  let resolvedRegistry = '';
  let registryRetried = false;

  try {
    let latestVersion = targetVersion;
    if (!latestVersion) {
      const latestResult = outputResult(
        ['view', 'chatcc-agent', 'version'],
        { timeout: 15000, fallbackTimeout: 15000, logger }
      );
      latestVersion = String(latestResult.output || '').trim();
      resolvedRegistry = latestResult.registry || resolvedRegistry;
      registryRetried = Boolean(latestResult.retried || registryRetried);
    }

    if (latestVersion && !versionNewer(latestVersion, oldVersion)) {
      return {
        success: true,
        old_version: oldVersion,
        new_version: oldVersion,
        latest_version: latestVersion,
        target_version: targetVersion,
        no_update: true,
        manual_command: manualCommand,
        npm_prefix: npmPrefix,
        npm_registry: resolvedRegistry,
        npm_registry_retried: registryRetried,
      };
    }

    const packageSpec = latestVersion ? `chatcc-agent@${latestVersion}` : 'chatcc-agent@latest';
    const ptyBefore = probePty(npmPrefix);
    const installResult = installer({
      packageSpec,
      prefix: npmPrefix,
      npmInstallArgs: installArgs,
      npmOutput: output,
      errorDetails: details,
      logger,
      timeout: 45000,
      fallbackTimeout: 120000,
    });
    resolvedRegistry = installResult.registry || resolvedRegistry;
    registryRetried = Boolean(installResult.registry_retried || registryRetried);
    const newVersion = installedVersion(npmPrefix) || oldVersion;
    if (latestVersion && versionNewer(latestVersion, newVersion)) {
      throw new Error(
        `npm install completed but installed version is still ${newVersion}; expected ${latestVersion}. `
        + `Please run: ${commandBuilder(null, latestVersion, resolvedRegistry)}`
      );
    }
    if (!versionNewer(newVersion, oldVersion) && newVersion === oldVersion) {
      const viewArgs = argsWithRegistry(
        ['view', 'chatcc-agent', 'version'],
        resolvedRegistry
      ).join(' ');
      throw new Error(
        `npm install completed but Agent version did not change (${oldVersion}). `
        + `npm registry/cache may still point to this version. Please run: npm ${viewArgs} && `
        + commandBuilder(null, latestVersion, resolvedRegistry)
      );
    }

    const ptyResult = probePty(npmPrefix);
    const ptyDegraded = Boolean(ptyBefore.available && !ptyResult.available);
    if (ptyDegraded) {
      logger.warn?.(`[Upgrade] PTY capability degraded: ${ptyResult.reason}`);
    }

    return {
      success: true,
      old_version: oldVersion,
      new_version: newVersion,
      latest_version: latestVersion,
      target_version: targetVersion,
      manual_command: manualCommand,
      npm_prefix: npmPrefix,
      npm_repair_applied: Boolean(installResult.repaired),
      npm_registry: resolvedRegistry,
      npm_registry_retried: registryRetried,
      upgrade_status: ptyDegraded ? 'degraded' : 'complete',
      capability_degraded: ptyDegraded,
      degraded_capabilities: ptyDegraded ? ['terminal_workspace_pty'] : [],
      terminal_workspace_pty: Boolean(ptyResult.available),
      terminal_workspace_pty_status: ptyResult.available ? 'available' : 'unavailable',
      terminal_workspace_pty_reason: ptyResult.reason || '',
    };
  } catch (error) {
    return {
      success: false,
      old_version: oldVersion,
      target_version: targetVersion,
      manual_command: commandBuilder(error, targetVersion, resolvedRegistry),
      npm_prefix: npmPrefix,
      npm_registry: resolvedRegistry,
      npm_registry_retried: registryRetried,
      error: errorMessage(error),
    };
  }
}

module.exports = {
  currentNpmPrefix,
  errorDetails,
  installPackageWithRenameRepair,
  installedAgentVersion,
  isVersionNewer,
  manualUpgradeCommand,
  normalizeNpmPackageVersion,
  npmArgsWithRegistry,
  npmCommand,
  npmInstallGlobalArgs,
  npmOutput,
  npmOutputResult,
  parseVersionParts,
  probeInstalledNodePty,
  runNpmUpdateCheck,
  runNpmUpgrade,
  upgradeErrorMessage,
};
