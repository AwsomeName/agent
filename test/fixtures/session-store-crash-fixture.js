const fs = require('fs');
const path = require('path');
const { SessionStore } = require('../../src/session-store');

const filePath = process.argv[2];
const mode = process.argv[3];

function emit(stage, extra = {}) {
  process.stdout.write(`${JSON.stringify({ stage, ...extra })}\n`);
}

async function main() {
  let fsPromises = fs.promises;
  if (mode === 'before_rename') {
    fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'rename') {
          return async () => {
            emit('before_rename');
            await new Promise(() => {});
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  } else if (mode === 'shutdown_failure' || mode === 'shutdown_directory_close_failure') {
    fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            if (mode === 'shutdown_failure' && String(targetPath).includes('.tmp-')) {
              const error = new Error('persistent shutdown EIO');
              error.code = 'EIO';
              throw error;
            }
            const handle = await target.open(targetPath, ...args);
            if (mode !== 'shutdown_directory_close_failure' || targetPath !== path.dirname(filePath)) {
              return handle;
            }
            return new Proxy(handle, {
              get(handleTarget, handleProperty) {
                if (handleProperty === 'close') {
                  return async () => {
                    await handleTarget.close();
                    const error = new Error('persistent directory close EIO');
                    error.code = 'EIO';
                    throw error;
                  };
                }
                const value = handleTarget[handleProperty];
                return typeof value === 'function' ? value.bind(handleTarget) : value;
              },
            });
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  const store = new SessionStore(filePath, { fsPromises, flushDelayMs: 60000 });
  if (mode === 'shutdown_failure' || mode === 'shutdown_directory_close_failure') {
    store.set('shutdown-failure', {
      workspacePath: '/tmp/shutdown-failure',
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    const durable = await store.flushForShutdown({ attempts: 3, retryDelayMs: 0, timeoutMs: 1000 });
    const status = store.persistenceStatus();
    emit('shutdown_complete', {
      durable,
      errorCode: status.lastError?.code || '',
      pending: status.pending,
      persistedVersion: status.persistedVersion,
    });
    process.exit(durable ? 0 : 1);
    return;
  }
  const deleted = await store.delete('crash-target');
  emit('delete_durable', { deleted });
  await new Promise(() => {});
}

main().catch(error => {
  emit('error', { message: error.message, code: error.code || '' });
  process.exitCode = 1;
});
