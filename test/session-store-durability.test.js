const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionStore: BaseSessionStore } = require('../src/session-store');

// Track every store so cleanup can stop pending retry timers; otherwise a
// retry scheduled by an injected failure fires after the test file finishes.
const liveStores = [];
class SessionStore extends BaseSessionStore {
  constructor(...args) {
    super(...args);
    liveStores.push(this);
  }
}

function ioError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function wrapFileHandle(handle, overrides = {}) {
  return new Proxy(handle, {
    get(target, property) {
      if (Object.prototype.hasOwnProperty.call(overrides, property)) {
        return overrides[property];
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function fsWithInjectedFailure(filePath, stage, code, failuresBeforeSuccess = 1) {
  const dir = path.dirname(filePath);
  let failures = 0;
  let attempts = 0;
  const shouldFail = () => {
    failures += 1;
    return failures <= failuresBeforeSuccess;
  };
  const fsPromises = new Proxy(fs.promises, {
    get(target, property) {
      if (property === 'open') {
        return async (targetPath, ...args) => {
          const isTemp = String(targetPath).includes('.tmp-');
          const isDirectory = targetPath === dir;
          if (stage === 'parent-open' && isDirectory) {
            attempts += 1;
            if (shouldFail()) throw ioError(code, `${stage} injected failure`);
          }
          const handle = await target.open(targetPath, ...args);
          if (!isTemp && !isDirectory) return handle;
          if (stage === 'write' && isTemp) {
            attempts += 1;
            return wrapFileHandle(handle, {
              writeFile: async (...writeArgs) => {
                if (shouldFail()) throw ioError(code, `${stage} injected failure`);
                return handle.writeFile(...writeArgs);
              },
            });
          }
          if (stage === 'file-fsync' && isTemp) {
            attempts += 1;
            return wrapFileHandle(handle, {
              sync: async () => {
                if (shouldFail()) throw ioError(code, `${stage} injected failure`);
                return handle.sync();
              },
            });
          }
          if (stage === 'parent-fsync' && isDirectory) {
            attempts += 1;
            return wrapFileHandle(handle, {
              sync: async () => {
                if (shouldFail()) throw ioError(code, `${stage} injected failure`);
                return handle.sync();
              },
            });
          }
          if (stage === 'parent-close' && isDirectory) {
            attempts += 1;
            return wrapFileHandle(handle, {
              close: async () => {
                await handle.close();
                if (shouldFail()) throw ioError(code, `${stage} injected failure`);
              },
            });
          }
          return handle;
        };
      }
      if (property === 'rename' && stage === 'rename') {
        return async (...args) => {
          attempts += 1;
          if (shouldFail()) throw ioError(code, `${stage} injected failure`);
          return target.rename(...args);
        };
      }
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { fsPromises, attempts: () => attempts };
}

describe('SessionStore durability barriers', () => {
  let testDir;
  let warn;

  beforeEach(async () => {
    testDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chatcc-session-durability-'));
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    for (const store of liveStores.splice(0)) {
      await store.flushForShutdown({ attempts: 1, retryDelayMs: 0, timeoutMs: 1000 });
    }
    warn.mockRestore();
    await fs.promises.rm(testDir, { recursive: true, force: true });
  });

  test.each([
    ['temporary file write', 'write', 'EIO'],
    ['temporary file fsync', 'file-fsync', 'EIO'],
    ['atomic rename', 'rename', 'EACCES'],
    ['parent directory open', 'parent-open', 'EIO'],
    ['parent directory fsync', 'parent-fsync', 'EACCES'],
    ['parent directory close', 'parent-close', 'EIO'],
  ])('flush retries a transient %s failure before reporting success', async (_label, stage, code) => {
    const filePath = path.join(testDir, `${stage}.json`);
    const injected = fsWithInjectedFailure(filePath, stage, code);
    const store = new SessionStore(filePath, {
      fsPromises: injected.fsPromises,
      flushDelayMs: 60000,
      writeAttempts: 3,
      retryDelayMs: 0,
    });
    const now = Date.now();
    store.set('latest', { workspacePath: '/tmp/latest', createdAt: now, lastActiveAt: now });

    await expect(store.flush()).resolves.toBe(true);
    expect(injected.attempts()).toBe(2);
    expect(store.persistenceStatus()).toEqual(expect.objectContaining({
      pending: false,
      lastError: null,
    }));
    expect(new SessionStore(filePath, { flushDelayMs: 60000 }).get('latest')).toBeDefined();
  });

  test('flush succeeds when the first two persistence attempts fail', async () => {
    const filePath = path.join(testDir, 'two-transient-failures.json');
    const injected = fsWithInjectedFailure(filePath, 'write', 'EIO', 2);
    const store = new SessionStore(filePath, {
      fsPromises: injected.fsPromises,
      flushDelayMs: 60000,
      writeAttempts: 3,
      retryDelayMs: 0,
    });
    const now = Date.now();
    store.set('eventual', { workspacePath: '/tmp/eventual', createdAt: now, lastActiveAt: now });

    await expect(store.flush()).resolves.toBe(true);
    expect(injected.attempts()).toBe(3);
    expect(new SessionStore(filePath, { flushDelayMs: 60000 }).get('eventual')).toBeDefined();
  });

  test.each([
    ['temporary file write', 'write', 'EIO'],
    ['temporary file fsync', 'file-fsync', 'EACCES'],
    ['atomic rename', 'rename', 'EIO'],
    ['parent directory open', 'parent-open', 'EACCES'],
    ['parent directory fsync', 'parent-fsync', 'EIO'],
    ['parent directory close', 'parent-close', 'EACCES'],
  ])('flush exposes persistent %s failure after bounded retries', async (_label, stage, code) => {
    const filePath = path.join(testDir, `persistent-${stage}.json`);
    const injected = fsWithInjectedFailure(filePath, stage, code, Number.POSITIVE_INFINITY);
    const store = new SessionStore(filePath, {
      fsPromises: injected.fsPromises,
      flushDelayMs: 60000,
      writeAttempts: 3,
      retryDelayMs: 0,
    });
    const now = Date.now();
    store.set('pending', { workspacePath: '/tmp/pending', createdAt: now, lastActiveAt: now });

    await expect(store.flush({ scheduleRetry: false })).resolves.toBe(false);
    expect(injected.attempts()).toBe(3);
    expect(store.persistenceStatus()).toEqual(expect.objectContaining({
      pending: true,
      lastError: expect.objectContaining({ code }),
    }));
  });

  test('delete does not resolve success when durable retries are exhausted', async () => {
    const filePath = path.join(testDir, 'delete-exhausted.json');
    let failWrites = false;
    let writes = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            if (failWrites && String(targetPath).includes('.tmp-')) {
              writes += 1;
              throw ioError('EIO', 'persistent delete failure');
            }
            return target.open(targetPath, ...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = new SessionStore(filePath, {
      fsPromises,
      flushDelayMs: 60000,
      writeAttempts: 3,
      retryDelayMs: 0,
    });
    const now = Date.now();
    store.set('delete-me', { workspacePath: '/tmp/delete-me', createdAt: now, lastActiveAt: now });
    await expect(store.flush()).resolves.toBe(true);
    failWrites = true;

    await expect(store.delete('delete-me')).resolves.toBe(false);
    expect(writes).toBe(3);
    expect(new SessionStore(filePath, { flushDelayMs: 60000 }).get('delete-me')).toBeDefined();
  });

  test('delete reports failure when parent directory close cannot be durably completed', async () => {
    const filePath = path.join(testDir, 'delete-parent-close.json');
    let failDirectoryClose = false;
    let directoryCloseFailures = 0;
    const dir = path.dirname(filePath);
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            const handle = await target.open(targetPath, ...args);
            if (targetPath !== dir) return handle;
            return wrapFileHandle(handle, {
              close: async () => {
                await handle.close();
                if (failDirectoryClose) {
                  directoryCloseFailures += 1;
                  throw ioError('EPERM', 'directory close denied');
                }
              },
            });
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = new SessionStore(filePath, {
      fsPromises,
      flushDelayMs: 60000,
      writeAttempts: 3,
      retryDelayMs: 0,
    });
    const now = Date.now();
    store.set('delete-me', { workspacePath: '/tmp/delete-me', createdAt: now, lastActiveAt: now });
    await expect(store.flush()).resolves.toBe(true);
    failDirectoryClose = true;

    await expect(store.delete('delete-me')).resolves.toBe(false);
    expect(directoryCloseFailures).toBe(3);
    expect(store.persistenceStatus()).toEqual(expect.objectContaining({
      persistedVersion: 1,
      pending: true,
      lastError: expect.objectContaining({ code: 'EPERM' }),
    }));
  });

  test('sync error remains primary when directory close also fails', async () => {
    const filePath = path.join(testDir, 'sync-and-close-fail.json');
    const dir = path.dirname(filePath);
    let realCloseCalls = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            const handle = await target.open(targetPath, ...args);
            if (targetPath !== dir) return handle;
            return wrapFileHandle(handle, {
              sync: async () => { throw ioError('EIO', 'directory sync failed'); },
              close: async () => {
                await handle.close();
                realCloseCalls += 1;
                throw ioError('EACCES', 'directory close also failed');
              },
            });
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = new SessionStore(filePath, { fsPromises, flushDelayMs: 60000 });

    let failure;
    try {
      await store._syncParentDirectory(dir);
    } catch (error) {
      failure = error;
    }
    expect(failure).toEqual(expect.objectContaining({
      code: 'EIO',
      directoryCloseError: expect.objectContaining({ code: 'EACCES' }),
    }));
    expect(realCloseCalls).toBe(1);
  });

  test('shutdown waits for a slow persistence operation instead of abandoning it at timeout', async () => {
    const filePath = path.join(testDir, 'shutdown-slow-write.json');
    const entered = deferred();
    const release = deferred();
    let blocked = false;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'rename') {
          return async (...args) => {
            if (!blocked) {
              blocked = true;
              entered.resolve();
              await release.promise;
            }
            return target.rename(...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = new SessionStore(filePath, { fsPromises, flushDelayMs: 60000 });
    store.set('slow', { workspacePath: '/tmp/slow' });
    const shutdown = store.flushForShutdown({ attempts: 2, retryDelayMs: 0, timeoutMs: 10 });
    await entered.promise;
    const outcome = await Promise.race([
      shutdown.then(value => ({ settled: true, value })),
      new Promise(resolve => setTimeout(() => resolve({ settled: false }), 30)),
    ]);

    expect(outcome).toEqual({ settled: false });
    release.resolve();
    await expect(shutdown).resolves.toBe(true);
    expect(store.persistenceStatus().pending).toBe(false);
  });

  test('shutdown consumes an in-flight failure without leaving a retry timer or later disk write', async () => {
    const filePath = path.join(testDir, 'shutdown-no-background-retry.json');
    const entered = deferred();
    const release = deferred();
    let tempOpens = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            if (String(targetPath).includes('.tmp-')) {
              tempOpens += 1;
              if (tempOpens === 1) {
                entered.resolve();
                await release.promise;
                throw ioError('EIO', 'in-flight write failed');
              }
            }
            return target.open(targetPath, ...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = new SessionStore(filePath, {
      fsPromises,
      flushDelayMs: 25,
      writeAttempts: 1,
      retryDelayMs: 0,
    });
    store.set('latest', { workspacePath: '/tmp/latest' });
    const initialFlush = store.flush();
    await entered.promise;
    const shutdown = store.flushForShutdown({ attempts: 2, retryDelayMs: 0, timeoutMs: 1000 });
    release.resolve();

    await expect(initialFlush).resolves.toBe(false);
    await expect(shutdown).resolves.toBe(true);
    expect(store._flushTimer).toBeNull();
    expect(tempOpens).toBe(2);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(tempOpens).toBe(2);
  });

  test('shutdown retry exhaustion leaves no retry timer background write or unhandled rejection', async () => {
    const filePath = path.join(testDir, 'shutdown-exhausted-cleanly.json');
    let tempOpens = 0;
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            if (String(targetPath).includes('.tmp-')) {
              tempOpens += 1;
              throw ioError('EACCES', 'shutdown retries exhausted');
            }
            return target.open(targetPath, ...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    try {
      const store = new SessionStore(filePath, {
        fsPromises,
        flushDelayMs: 10,
        writeAttempts: 3,
        retryDelayMs: 1,
      });
      store.set('pending', { workspacePath: '/tmp/pending' });

      await expect(store.flushForShutdown({ attempts: 3, retryDelayMs: 1, timeoutMs: 1000 }))
        .resolves.toBe(false);
      expect(tempOpens).toBe(3);
      expect(store._flushTimer).toBeNull();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(tempOpens).toBe(3);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('shutdown waits for a retry already in progress before draining its final snapshot', async () => {
    const filePath = path.join(testDir, 'shutdown-during-retry.json');
    const firstFailure = deferred();
    let tempOpens = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            if (String(targetPath).includes('.tmp-')) {
              tempOpens += 1;
              if (tempOpens === 1) {
                firstFailure.resolve();
                throw ioError('EIO', 'retry me');
              }
            }
            return target.open(targetPath, ...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = new SessionStore(filePath, {
      fsPromises,
      flushDelayMs: 60000,
      writeAttempts: 3,
      retryDelayMs: 25,
    });
    const now = Date.now();
    store.set('retrying', { workspacePath: '/tmp/retrying', createdAt: now, lastActiveAt: now });
    const normalFlush = store.flush();
    await firstFailure.promise;
    const shutdown = store.flushForShutdown({ attempts: 3, retryDelayMs: 0, timeoutMs: 1000 });

    await expect(normalFlush).resolves.toBe(true);
    await expect(shutdown).resolves.toBe(true);
    expect(tempOpens).toBe(3);
    expect(store._flushTimer).toBeNull();
    expect(new SessionStore(filePath, { flushDelayMs: 60000 }).get('retrying')).toBeDefined();
  });

  test('concurrent set delete and flush persist only the newest snapshot', async () => {
    const filePath = path.join(testDir, 'concurrent-final-state.json');
    const entered = deferred();
    const release = deferred();
    let firstRename = true;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'rename') {
          return async (...args) => {
            if (firstRename) {
              firstRename = false;
              entered.resolve();
              await release.promise;
            }
            return target.rename(...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = new SessionStore(filePath, { fsPromises, flushDelayMs: 60000 });
    const now = Date.now();
    store.set('removed', { workspacePath: '/tmp/removed', createdAt: now, lastActiveAt: now });
    const staleFlush = store.flush();
    await entered.promise;
    store.set('kept', { workspacePath: '/tmp/kept', createdAt: now, lastActiveAt: now });
    const durableDelete = store.delete('removed');
    const newestFlush = store.flush();
    release.resolve();

    await expect(Promise.all([staleFlush, durableDelete, newestFlush])).resolves.toEqual([true, true, true]);
    const reloaded = new SessionStore(filePath, { flushDelayMs: 60000 });
    expect(reloaded.get('removed')).toBeUndefined();
    expect(reloaded.get('kept')).toBeDefined();
  });

  test('separate instances never share a temporary file path', () => {
    const filePath = path.join(testDir, 'shared.json');
    const first = new SessionStore(filePath, { flushDelayMs: 60000 });
    const second = new SessionStore(filePath, { flushDelayMs: 60000 });
    expect(first._tmpPath).not.toBe(second._tmpPath);
  });
});
