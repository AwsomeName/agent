const crypto = require('crypto');
const path = require('path');
const { codedError, safeErrorCode, safeMessage, errorTerminal } = require('./file-mutation-outcome');
const {
  sha256, isMissing, markdownIdentityToken, observeFile, successWitness, postMutationFailure,
} = require('./file-mutation-witness');

async function closeHandle(handle, originalError = null) {
  if (!handle) return;
  try {
    await handle.close();
  } catch (closeError) {
    if (originalError) {
      originalError.closeError = closeError;
      return;
    }
    throw closeError;
  }
}

async function syncDirectory(io, directory) {
  const handle = await io.open(directory, 'r');
  let syncError = null;
  try {
    await handle.sync();
  } catch (error) {
    syncError = error;
  }
  try {
    await handle.close();
  } catch (closeError) {
    if (syncError) syncError.closeError = closeError;
    else throw closeError;
  }
  if (syncError) throw syncError;
}

async function executeMarkdownSave(prepared, { io, faultInjector }) {
  const conflict = () => ({
    status: 'conflict',
    code: 'FILE_CONTENT_CONFLICT',
    disk_state: 'unchanged',
  });
  let handle = null;
  let temporary = '';
  let renamed = false;
  try {
    const initial = await prepared.revalidate();
    if (initial.sha256 !== prepared.expectedSha256
      || initial.fileIdentity !== prepared.expectedFileIdentity) {
      return conflict();
    }

    const parent = path.dirname(initial.lexical);
    const candidate = path.join(
      parent,
      `.chatcc-markdown-${process.pid}-${crypto.randomUUID()}.tmp`
    );
    handle = await io.open(candidate, 'wx', 0o600);
    temporary = candidate;
    await handle.writeFile(prepared.content);
    await handle.chmod(initial.stat.mode & 0o777);
    await handle.sync();
    await closeHandle(handle);
    handle = null;
    await faultInjector('markdown_after_temp_fsync', { prepared, temporary });

    const beforeCommit = await prepared.revalidate();
    if (beforeCommit.sha256 !== prepared.expectedSha256
      || beforeCommit.fileIdentity !== prepared.expectedFileIdentity) {
      await io.unlink(temporary).catch(() => {});
      temporary = '';
      return conflict();
    }

    await io.rename(temporary, beforeCommit.lexical);
    renamed = true;
    temporary = '';
    await faultInjector('markdown_after_rename', { prepared });
    await syncDirectory(io, parent);

    const post = await prepared.revalidate();
    if (post.sha256 !== prepared.contentSha256) {
      throw codedError(
        'FILE_MUTATION_STATE_UNCERTAIN',
        'Saved Markdown content could not be verified',
        { diskState: 'unknown' }
      );
    }
    return {
      status: 'saved',
      disk_state: 'changed',
      previous_sha256: prepared.expectedSha256,
      content_sha256: prepared.contentSha256,
      total_bytes: prepared.content.length,
      file_identity: post.fileIdentity,
    };
  } catch (error) {
    await closeHandle(handle, error);
    if (temporary) await io.unlink(temporary).catch(() => {});
    if (!renamed && error?.code === 'FILE_CONTENT_CONFLICT') return conflict();
    return {
      status: 'error',
      code: renamed
        ? 'FILE_MUTATION_STATE_UNCERTAIN'
        : safeErrorCode(error),
      message: safeMessage(error, 'Markdown save failed'),
      disk_state: renamed ? 'unknown' : 'unchanged',
    };
  }
}

async function mutateWrite(prepared, preflight, { io, recheck }) {
  let currentStat = await recheck();
  const current = await io.readFile(preflight.target.canonical);
  if (sha256(current) !== preflight.currentHash) {
    return {
      premutationFailure: errorTerminal(
        'FILE_CONTENT_CONFLICT',
        'File content changed before mutation',
        false,
        'unchanged'
      ),
    };
  }
  if (prepared.authorization.scope === 'paired_workspace_markdown'
    && (Number(currentStat.nlink) !== 1
      || markdownIdentityToken(
        prepared.authorization.workspace_id,
        prepared.request.path,
        currentStat,
        preflight.currentHash
      ) !== prepared.request.expected_file_identity)) {
    return {
      premutationFailure: errorTerminal(
        'FILE_CONTENT_CONFLICT',
        'Markdown file identity changed before mutation',
        false,
        'unchanged'
      ),
    };
  }
  const parent = path.dirname(preflight.target.lexical);
  const temporary = path.join(
    parent,
    `.chatcc-mutation-${process.pid}-${crypto.randomUUID()}.tmp`
  );
  let handle = null;
  let renamed = false;
  let owned = false;
  try {
    handle = await io.open(temporary, 'wx', 0o600);
    owned = true;
    await handle.writeFile(preflight.content);
    await handle.chmod(preflight.target.stat.mode & 0o777);
    await handle.sync();
    await closeHandle(handle);
    handle = null;
    currentStat = await recheck();
    if (prepared.authorization.scope === 'paired_workspace_markdown') {
      const beforeRename = await io.readFile(preflight.target.canonical);
      const beforeRenameHash = sha256(beforeRename);
      if (Number(currentStat.nlink) !== 1
        || beforeRenameHash !== prepared.request.expected_sha256
        || markdownIdentityToken(
          prepared.authorization.workspace_id,
          prepared.request.path,
          currentStat,
          beforeRenameHash
        ) !== prepared.request.expected_file_identity) {
        throw codedError(
          'FILE_CONTENT_CONFLICT',
          'Markdown content changed before atomic replacement',
          { diskState: 'unchanged' }
        );
      }
    }
    await io.rename(temporary, preflight.target.lexical);
    renamed = true;
    await syncDirectory(io, parent);
  } catch (error) {
    await closeHandle(handle, error);
    if (owned && !renamed) {
      try {
        await io.unlink(temporary);
      } catch (cleanupError) {
        if (!isMissing(cleanupError)) {
          error.cleanupError = cleanupError;
          error.message = `${error.message}; temporary cleanup failed (${cleanupError.code || 'error'})`;
        }
      }
    }
    if (renamed) {
      return postMutationFailure(io, prepared, preflight, error, {
        file_fsync: 'ok',
        parent_fsync: 'failed',
      });
    }
    if (error.code === 'FILE_CONTENT_CONFLICT') {
      return {
        premutationFailure: errorTerminal(
          'FILE_CONTENT_CONFLICT',
          safeMessage(error, 'Markdown content changed before mutation'),
          false,
          'unchanged'
        ),
      };
    }
    throw error;
  }
  const post = await observeFile(io, preflight.target.lexical);
  return {
    witness: successWitness(prepared, {
      operation: 'write',
      path: prepared.request.path,
      size: preflight.content.length,
      sha256: prepared.request.content_sha256,
      previous_sha256: prepared.request.expected_sha256,
    }, { target: post }, { file_fsync: 'ok', parent_fsync: 'ok' }),
  };
}

async function mutateCreateFile(prepared, preflight, { io, createFileAdapter, recheckMissing }) {
  try {
    await recheckMissing('create_file');
  } catch (error) {
    if (error.code === 'FILE_ALREADY_EXISTS') {
      return {
        premutationFailure: errorTerminal(
          'FILE_ALREADY_EXISTS',
          'Create target appeared before exclusive create',
          false,
          'unchanged'
        ),
      };
    }
    throw error;
  }
  let staging = null;
  let handle = null;
  let fileSynced = false;
  let published = false;
  try {
    staging = await createFileAdapter.createStaging({
      parent_path: path.dirname(preflight.target.lexical),
      operation_id: prepared.request.operation_id,
      mode: 0o600,
    });
    if (!staging || !staging.handle) {
      throw codedError(
        'FILE_MUTATION_UNAVAILABLE',
        'Create-file adapter did not return an owned staging handle',
        { diskState: 'unchanged' }
      );
    }
    handle = staging.handle;
    await handle.writeFile(preflight.content);
    await handle.sync();
    fileSynced = true;
    await closeHandle(handle);
    handle = null;
    await recheckMissing('create_file_publish');
    await createFileAdapter.publishNoReplace(
      staging,
      preflight.target.lexical
    );
    published = true;
    await syncDirectory(io, path.dirname(preflight.target.lexical));
  } catch (error) {
    await closeHandle(handle, error);
    if (staging && !published) {
      const cleanup = await discardOwnedCreateStaging(createFileAdapter, staging);
      if (error.code === 'EEXIST' && cleanup.proven) {
        return {
          premutationFailure: errorTerminal(
            'FILE_ALREADY_EXISTS',
            'Create target appeared before atomic no-replace publication',
            false,
            'unchanged'
          ),
        };
      }
      if (cleanup.proven) {
        return {
          retryableUnchanged: errorTerminal(
            'FILE_ATOMIC_WRITE_FAILED',
            safeMessage(error, 'Staged create failed before atomic publication'),
            true,
            'unchanged'
          ),
        };
      }
      throw codedError(
        'FILE_MUTATION_STATE_UNCERTAIN',
        `Owned create staging cleanup was not proven: ${safeMessage(cleanup.error)}`,
        { cause: cleanup.error, diskState: 'unknown' }
      );
    }
    if (published) {
      return postMutationFailure(io, prepared, preflight, error, {
        file_fsync: fileSynced ? 'ok' : 'failed',
        parent_fsync: 'failed',
      });
    }
    throw error;
  }
  const post = await observeFile(io, preflight.target.lexical);
  return {
    witness: successWitness(prepared, {
      operation: 'create',
      path: prepared.request.path,
      kind: 'file',
      size: preflight.content.length,
      sha256: prepared.request.content_sha256,
    }, { target: post }, { file_fsync: 'ok', parent_fsync: 'ok' }),
  };
}

async function discardOwnedCreateStaging(createFileAdapter, staging) {
  try {
    const result = await createFileAdapter.discardOwned(staging);
    if (result?.proven !== true || result?.parent_synced !== true) {
      return {
        proven: false,
        error: codedError(
          'FILE_MUTATION_STATE_UNCERTAIN',
          'Create-file adapter could not prove owned staging cleanup'
        ),
      };
    }
    return { proven: true };
  } catch (error) {
    return { proven: false, error };
  }
}

module.exports = {
  closeHandle,
  syncDirectory,
  executeMarkdownSave,
  mutateWrite,
  mutateCreateFile,
};
