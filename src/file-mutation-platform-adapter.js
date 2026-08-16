const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const util = require('util');
const { execFile } = require('child_process');

const execFileAsync = util.promisify(execFile);
const MACOS_PRIMITIVE = 'renameatx_np(RENAME_EXCL)';
const LINUX_PRIMITIVE = 'renameat2(RENAME_NOREPLACE)';
const STAGING_PREFIX = '.chatcc-create-';
let defaultProbePromise = null;

function codedError(code, message, cause = null) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function helperError(error) {
  const stderr = String(error?.stderr || '').trim();
  const errnoMatch = /^ERRNO\s+(\d+)$/.exec(stderr);
  if (errnoMatch) {
    const errno = Number(errnoMatch[1]);
    let code = 'EIO';
    try {
      code = util.getSystemErrorName(-errno);
    } catch {
      // Unknown errno remains fail-closed as EIO.
    }
    return codedError(code, `Native atomic file operation failed: ${code}`, error);
  }
  const statusMatch = /^STATUS\s+([A-Z0-9_]+)$/.exec(stderr);
  if (statusMatch) {
    const status = statusMatch[1];
    const code = status === 'OWNERSHIP_MISMATCH_UNRESTORED'
      ? 'EOWNERUNCERTAIN'
      : 'ESTALE';
    const result = codedError(code, `Native staging ownership check failed: ${status}`, error);
    result.nativeStatus = status;
    return result;
  }
  return codedError(
    'EIO',
    'Native atomic file helper failed without a recognized result',
    error
  );
}

async function defaultRunHelper(helperPath, args) {
  try {
    return await execFileAsync(helperPath, args, {
      encoding: 'utf8',
      maxBuffer: 4096,
      windowsHide: true,
    });
  } catch (error) {
    throw helperError(error);
  }
}

async function syncDirectory(io, directory) {
  let handle;
  let primaryError = null;
  try {
    handle = await io.open(directory, 'r');
    await handle.sync();
  } catch (error) {
    primaryError = error;
  }
  try {
    await handle?.close();
  } catch (error) {
    if (!primaryError) primaryError = error;
  }
  if (primaryError) throw primaryError;
}

function unavailableAdapters(platform, reasons = {}) {
  const renameReason = reasons.rename
    || `native_no_replace_not_verified_for_${platform}`;
  const createReason = reasons.create
    || `ownership_safe_create_not_verified_for_${platform}`;
  return {
    platform,
    probeResult: { available: false, reason: renameReason },
    renameAdapter: {
      available: false,
      atomicNoReplace: false,
      reason: renameReason,
    },
    createFileAdapter: {
      available: false,
      atomicNoReplace: false,
      ownershipSafeDiscard: false,
      reason: createReason,
    },
  };
}

function validateStaging(staging) {
  if (!staging || typeof staging !== 'object'
    || typeof staging.path !== 'string'
    || typeof staging.parent_path !== 'string'
    || path.dirname(staging.path) !== staging.parent_path
    || !path.basename(staging.path).startsWith(STAGING_PREFIX)
    || typeof staging.operation_id !== 'string'
    || typeof staging.owner?.device !== 'string'
    || typeof staging.owner?.inode !== 'string') {
    throw codedError('EINVAL', 'Invalid owned staging descriptor');
  }
}

function createAtomicRenameAdapter(options = {}) {
  const helperPath = options.helperPath;
  const runHelper = options.runHelper || defaultRunHelper;
  const platform = options.platform || 'darwin';
  return {
    available: true,
    atomicNoReplace: true,
    platform,
    primitive: platform === 'linux' ? LINUX_PRIMITIVE : MACOS_PRIMITIVE,
    async renameNoReplace(source, destination) {
      await runHelper(helperPath, ['rename-no-replace', source, destination]);
    },
  };
}

function createMacOSRenameAdapter(options = {}) {
  return createAtomicRenameAdapter({ ...options, platform: 'darwin' });
}

function createOwnershipSafeCreateFileAdapter(options = {}) {
  const helperPath = options.helperPath;
  const runHelper = options.runHelper || defaultRunHelper;
  const io = options.fsPromises || fs.promises;
  const platform = options.platform || 'darwin';
  const primitive = options.primitive
    || (platform === 'linux' ? LINUX_PRIMITIVE : MACOS_PRIMITIVE);
  return {
    available: true,
    atomicNoReplace: true,
    ownershipSafeDiscard: true,
    platform,
    primitive,
    async createStaging({
      parent_path: parentPath,
      operation_id: operationID,
      mode = 0o600,
    }) {
      if (!path.isAbsolute(parentPath)
        || typeof operationID !== 'string'
        || operationID.length < 1
        || operationID.length > 128) {
        throw codedError('EINVAL', 'Invalid staging request');
      }
      const safeOperationID = operationID.replace(/[^0-9A-Za-z-]/g, '_');
      const stagingPath = path.join(
        parentPath,
        `${STAGING_PREFIX}${safeOperationID}-${crypto.randomUUID()}.stage`
      );
      let handle = null;
      let staging = null;
      try {
        handle = await io.open(stagingPath, 'wx', mode & 0o600);
        const stat = await handle.stat({ bigint: true });
        if (!stat.isFile()) throw codedError('EINVAL', 'Staging target is not a regular file');
        staging = {
          path: stagingPath,
          parent_path: parentPath,
          operation_id: operationID,
          owner: {
            device: stat.dev.toString(),
            inode: stat.ino.toString(),
          },
          handle,
        };
        await syncDirectory(io, parentPath);
        return staging;
      } catch (error) {
        try {
          await handle?.close();
        } catch {
          // The original create/fsync error remains primary.
        }
        if (staging) {
          try {
            const quarantine = path.join(
              parentPath,
              `.chatcc-discard-${crypto.randomUUID()}.stage`
            );
            await runHelper(helperPath, [
              'discard-owned',
              staging.path,
              quarantine,
              staging.owner.device,
              staging.owner.inode,
            ]);
            await syncDirectory(io, parentPath);
          } catch {
            error.cleanupUncertain = true;
          }
        }
        throw error;
      }
    },
    async publishNoReplace(staging, target) {
      validateStaging(staging);
      if (path.dirname(target) !== staging.parent_path) {
        throw codedError('EXDEV', 'Staging and target must share a parent directory');
      }
      await runHelper(helperPath, [
        'publish-owned',
        staging.path,
        target,
        staging.owner.device,
        staging.owner.inode,
      ]);
      staging.published = true;
    },
    async discardOwned(staging) {
      validateStaging(staging);
      if (staging.published === true) {
        return {
          proven: false,
          parent_synced: false,
          reason: 'staging_already_published',
        };
      }
      const quarantine = path.join(
        staging.parent_path,
        `.chatcc-discard-${crypto.randomUUID()}.stage`
      );
      try {
        await runHelper(helperPath, [
          'discard-owned',
          staging.path,
          quarantine,
          staging.owner.device,
          staging.owner.inode,
        ]);
      } catch (error) {
        if (['ENOENT', 'ESTALE'].includes(error.code)) {
          return {
            proven: false,
            parent_synced: false,
            reason: error.code === 'ENOENT' ? 'staging_missing' : 'ownership_changed',
          };
        }
        throw error;
      }
      await syncDirectory(io, staging.parent_path);
      staging.discarded = true;
      return { proven: true, parent_synced: true };
    },
  };
}

async function closeProbeStaging(staging) {
  if (!staging?.handle) return;
  await staging.handle.sync();
  await staging.handle.close();
  staging.handle = null;
}

async function probeOwnershipSafeCreate(adapter, options = {}) {
  const io = options.fsPromises || fs.promises;
  const probeRoot = options.probeDirectory || os.tmpdir();
  const directory = await io.mkdtemp(path.join(probeRoot, '.chatcc-create-probe-'));
  const operationPrefix = `probe-${crypto.randomUUID()}`;
  let activeStaging = null;
  try {
    await io.chmod(directory, 0o700);

    const successTarget = path.join(directory, 'published');
    activeStaging = await adapter.createStaging({
      parent_path: directory,
      operation_id: `${operationPrefix}-publish`,
    });
    await closeProbeStaging(activeStaging);
    await adapter.publishNoReplace(activeStaging, successTarget);
    activeStaging = null;
    const published = await io.lstat(successTarget);
    if (!published.isFile()) {
      throw codedError('EPROTO', 'Create probe did not publish a regular file');
    }

    const competingTarget = path.join(directory, 'competing');
    activeStaging = await adapter.createStaging({
      parent_path: directory,
      operation_id: `${operationPrefix}-competition`,
    });
    await closeProbeStaging(activeStaging);
    const competitor = await io.open(competingTarget, 'wx', 0o600);
    await competitor.sync();
    await competitor.close();
    let competitionError = null;
    try {
      await adapter.publishNoReplace(activeStaging, competingTarget);
    } catch (error) {
      competitionError = error;
    }
    if (competitionError?.code !== 'EEXIST') {
      throw codedError(
        'EPROTO',
        'Create probe did not reject a competing target',
        competitionError
      );
    }
    const competitionDiscard = await adapter.discardOwned(activeStaging);
    activeStaging = null;
    if (competitionDiscard?.proven !== true
      || competitionDiscard?.parent_synced !== true) {
      throw codedError('EPROTO', 'Create probe could not discard competition staging');
    }

    activeStaging = await adapter.createStaging({
      parent_path: directory,
      operation_id: `${operationPrefix}-discard`,
    });
    await closeProbeStaging(activeStaging);
    const discard = await adapter.discardOwned(activeStaging);
    activeStaging = null;
    if (discard?.proven !== true || discard?.parent_synced !== true) {
      throw codedError('EPROTO', 'Create probe could not prove owned discard');
    }
    return {
      available: true,
      reason: '',
      create_publish: 'ok',
      create_competition: 'ok',
      owned_discard: 'ok',
    };
  } finally {
    if (activeStaging) {
      try {
        await activeStaging.handle?.close();
      } catch {
        // Best effort before the ownership-safe discard below.
      }
      try {
        await adapter.discardOwned(activeStaging);
      } catch {
        // The probe remains unavailable; its private directory is removed below.
      }
    }
    await io.rm(directory, { recursive: true, force: true });
  }
}

async function createFileMutationPlatformAdapters(options = {}) {
  const platform = options.platform || process.platform;
  if (!['darwin', 'linux'].includes(platform)) return unavailableAdapters(platform);
  const helperPath = options.helperPath
    || path.join(__dirname, 'native', 'bin', 'chatcc-file-atomic');
  const runHelper = options.runHelper || defaultRunHelper;
  const probeDirectory = options.probeDirectory || os.tmpdir();
  try {
    await (options.fsPromises || fs.promises).access(
      helperPath,
      fs.constants.X_OK
    );
    await runHelper(helperPath, ['probe', probeDirectory]);
    const createFileAdapter = createOwnershipSafeCreateFileAdapter({
      helperPath,
      runHelper,
      fsPromises: options.fsPromises,
      platform,
    });
    const probeResult = await probeOwnershipSafeCreate(createFileAdapter, {
      fsPromises: options.fsPromises,
      probeDirectory,
    });
    const renameAdapter = createAtomicRenameAdapter({
      helperPath,
      runHelper,
      platform,
    });
    return {
      platform,
      probeResult,
      renameAdapter,
      createFileAdapter,
    };
  } catch (error) {
    const reason = `${platform}_native_atomic_probe_failed:${String(
      error.code || 'unknown'
    )}`;
    return unavailableAdapters(platform, {
      rename: reason,
      create: reason,
    });
  }
}

function getFileMutationPlatformAdapters(options = {}) {
  if (!defaultProbePromise) {
    defaultProbePromise = createFileMutationPlatformAdapters(options);
  }
  return defaultProbePromise;
}

function resetFileMutationPlatformAdapterProbeForTests() {
  defaultProbePromise = null;
}

module.exports = {
  LINUX_PRIMITIVE,
  MACOS_PRIMITIVE,
  createAtomicRenameAdapter,
  createFileMutationPlatformAdapters,
  createMacOSRenameAdapter,
  createOwnershipSafeCreateFileAdapter,
  probeOwnershipSafeCreate,
  getFileMutationPlatformAdapters,
  resetFileMutationPlatformAdapterProbeForTests,
};
