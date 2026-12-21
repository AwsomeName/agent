const fs = require('fs');
const path = require('path');
const os = require('os');
const { SessionStore } = require('../src/session-store');

const tmpDir = path.join(os.tmpdir(), 'chatcc-test-sessions-' + Date.now());
const storePath = path.join(tmpDir, 'sessions.json');
const activeStores = [];

function createStore(filePath = storePath, options = {}) {
  const store = new SessionStore(filePath, { flushDelayMs: 60000, ...options });
  activeStores.push(store);
  return store;
}

beforeAll(() => {
  fs.mkdirSync(tmpDir, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

afterEach(async () => {
  for (const store of activeStores.splice(0)) {
    await store.flushForShutdown({ attempts: 1, retryDelayMs: 0, timeoutMs: 1000 });
  }
});

describe('SessionStore', () => {
  test('creates new store with empty data', () => {
    const store = createStore();
    expect(store.getAll()).toEqual({});
    expect(store.get('nonexistent')).toBeUndefined();
  });

  test('set and get a session', () => {
    const store = createStore();
    const sess = { workspacePath: '/tmp/project', clientID: 'user1', createdAt: Date.now() };
    store.set('sess-1', sess);
    expect(store.get('sess-1')).toEqual(expect.objectContaining(sess));
    expect(store.get('sess-1')).toEqual(expect.objectContaining({
      runtime: 'claude_code',
      runtimeSessionId: null,
      claudeSessionId: null,
    }));
  });

  test('delete a session', async () => {
    const store = createStore();
    store.set('sess-2', { workspacePath: '/tmp/project2' });
    await expect(store.delete('sess-2')).resolves.toBe(true);
    expect(store.get('sess-2')).toBeUndefined();
    await expect(store.delete('sess-2')).resolves.toBe(false);
  });

  test('delete is durable without waiting for debounced flush', async () => {
    const filePath = path.join(tmpDir, 'delete-durable-test.json');
    const store = createStore(filePath);
    store.set('sess-delete', { workspacePath: '/tmp/deleted' });
    await store.flush();

    await expect(store.delete('sess-delete')).resolves.toBe(true);

    const reloaded = createStore(filePath);
    expect(reloaded.get('sess-delete')).toBeUndefined();
  });

  test('persists to disk and reloads', async () => {
    const store = createStore();
    store.set('sess-3', { workspacePath: '/tmp/project3', clientID: 'c1', createdAt: Date.now(), lastActiveAt: Date.now() });
    await store.flush();

    const store2 = createStore();
    expect(store2.get('sess-3').workspacePath).toBe('/tmp/project3');
  });

  test('fsyncs the parent directory after atomic rename', async () => {
    const filePath = path.join(tmpDir, 'parent-sync-test.json');
    const opened = [];
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (...args) => {
            opened.push(args[0]);
            return target.open(...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = createStore(filePath, { fsPromises });
    store.set('durable-parent', { workspacePath: '/tmp/durable-parent' });

    await expect(store.flush()).resolves.toBe(true);
    expect(opened).toContain(path.dirname(filePath));
  });

  test('cleans invalid and whitespace-padded sessions on load', () => {
    const filePath = path.join(tmpDir, 'sanitize-test.json');
    fs.writeFileSync(filePath, JSON.stringify({
      ' sess-trim ': {
        workspacePath: ' /tmp/project-trim ',
        clientID: 'c1',
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
      },
      'sess-empty-workspace': {
        workspacePath: '   ',
        clientID: 'c1',
        createdAt: Date.now(),
      },
      '   ': {
        workspacePath: '/tmp/project-empty-id',
        clientID: 'c1',
        createdAt: Date.now(),
      },
    }));

    const store = createStore(filePath);
    expect(Object.keys(store.getAll())).toEqual(['sess-trim']);
    expect(store.get('sess-trim')).toEqual(expect.objectContaining({
      workspacePath: '/tmp/project-trim',
      clientID: 'c1',
    }));
    expect(store.get('sess-empty-workspace')).toBeUndefined();
  });

  test('evicts oldest session when exceeding maxSessions', () => {
    const store = createStore(path.join(tmpDir, 'evict-test.json'), { maxSessions: 3 });
    for (let i = 0; i < 5; i++) {
      store.set(`sess-${i}`, {
        workspacePath: `/tmp/p${i}`,
        createdAt: i * 1000,
        lastActiveAt: i * 1000,
      });
    }
    const all = store.getAll();
    const keys = Object.keys(all);
    expect(keys.length).toBeLessThanOrEqual(3);
  });

  test('cleans up expired sessions on load', async () => {
    const filePath = path.join(tmpDir, 'ttl-test.json');
    const store = createStore(filePath, { ttlDays: 1 });
    const oldTimestamp = Date.now() - 2 * 86400000; // 2 days ago
    store.set('old-sess', { workspacePath: '/tmp/old', createdAt: oldTimestamp, lastActiveAt: oldTimestamp });
    store.set('new-sess', { workspacePath: '/tmp/new', createdAt: Date.now(), lastActiveAt: Date.now() });
    await store.flush();

    const store2 = createStore(filePath, { ttlDays: 1 });
    expect(store2.get('old-sess')).toBeUndefined();
    expect(store2.get('new-sess')).toBeDefined();
  });

  test('getAll returns a copy', () => {
    const store = createStore(path.join(tmpDir, 'copy-test.json'));
    store.set('sess-x', { workspacePath: '/tmp/x' });
    const all = store.getAll();
    all.sessx = 'mutated';
    expect(store.get('sess-x').workspacePath).toBe('/tmp/x');
  });

  test('handles corrupted file gracefully', () => {
    const filePath = path.join(tmpDir, 'corrupt-test.json');
    fs.writeFileSync(filePath, 'not valid json{{{');
    const store = createStore(filePath);
    expect(store.getAll()).toEqual({});
    expect(fs.existsSync(filePath + '.broken')).toBe(true);
  });

  test('serializes concurrent flushes and preserves the newest snapshot', async () => {
    const filePath = path.join(tmpDir, 'single-writer-test.json');
    let releaseFirstRename;
    let markFirstRename;
    const firstRenameGate = new Promise(resolve => { releaseFirstRename = resolve; });
    const firstRenameStarted = new Promise(resolve => { markFirstRename = resolve; });
    let renameCount = 0;
    let activeRenames = 0;
    let maxActiveRenames = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'rename') {
          return async (...args) => {
            renameCount += 1;
            activeRenames += 1;
            maxActiveRenames = Math.max(maxActiveRenames, activeRenames);
            try {
              if (renameCount === 1) {
                markFirstRename();
                await firstRenameGate;
              }
              return await target.rename(...args);
            } finally {
              activeRenames -= 1;
            }
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = createStore(filePath, { fsPromises });
    const createdAt = Date.now();
    store.set('first', { workspacePath: '/tmp/first', createdAt });
    const firstFlush = store.flush();
    await firstRenameStarted;

    store.set('second', { workspacePath: '/tmp/second', createdAt });
    const secondFlush = store.flush();
    await new Promise(resolve => setImmediate(resolve));
    expect(maxActiveRenames).toBe(1);

    releaseFirstRename();
    await expect(Promise.all([firstFlush, secondFlush])).resolves.toEqual([true, true]);
    expect(maxActiveRenames).toBe(1);

    const reloaded = createStore(filePath);
    expect(Object.keys(reloaded.getAll()).sort()).toEqual(['first', 'second']);
  });

  test('reports write failure and can retry the same in-memory state', async () => {
    const filePath = path.join(tmpDir, 'write-retry-test.json');
    let failOpen = true;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (...args) => {
            if (failOpen) {
              const error = new Error('simulated slow disk failure');
              error.code = 'EIO';
              throw error;
            }
            return target.open(...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = createStore(filePath, { fsPromises });
      store.set('retry', { workspacePath: '/tmp/retry', createdAt: Date.now() });
      await expect(store.flush()).resolves.toBe(false);
      expect(store.persistenceStatus()).toEqual(expect.objectContaining({
        pending: true,
        lastError: expect.objectContaining({ code: 'EIO' }),
      }));

      failOpen = false;
      await expect(store.flush()).resolves.toBe(true);
      expect(store.persistenceStatus()).toEqual(expect.objectContaining({
        pending: false,
        lastError: null,
      }));
      expect(createStore(filePath).get('retry')).toBeDefined();
    } finally {
      warn.mockRestore();
    }
  });

  test('shutdown flush retries a transient write failure and persists the latest version', async () => {
    const filePath = path.join(tmpDir, 'shutdown-retry-success.json');
    let tmpOpenAttempts = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            if (String(targetPath).includes('.tmp-') && ++tmpOpenAttempts === 1) {
              const error = new Error('transient EIO');
              error.code = 'EIO';
              throw error;
            }
            return target.open(targetPath, ...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = createStore(filePath, { fsPromises });
      store.set('shutdown-retry', { workspacePath: '/tmp/shutdown-retry', createdAt: Date.now() });
      await expect(store.flushForShutdown({ attempts: 3, retryDelayMs: 0, timeoutMs: 1000 }))
        .resolves.toBe(true);
      expect(tmpOpenAttempts).toBe(2);
      expect(store.persistenceStatus().pending).toBe(false);
      expect(createStore(filePath).get('shutdown-retry')).toBeDefined();
    } finally {
      warn.mockRestore();
    }
  });

  test('shutdown flush reports failure after bounded retries', async () => {
    const filePath = path.join(tmpDir, 'shutdown-retry-failed.json');
    let attempts = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            if (String(targetPath).includes('.tmp-')) {
              attempts += 1;
              const error = new Error('persistent EACCES');
              error.code = 'EACCES';
              throw error;
            }
            return target.open(targetPath, ...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = createStore(filePath, { fsPromises });
      store.set('shutdown-fail', { workspacePath: '/tmp/shutdown-fail' });
      await expect(store.flushForShutdown({ attempts: 3, retryDelayMs: 0, timeoutMs: 1000 }))
        .resolves.toBe(false);
      expect(attempts).toBe(3);
      expect(store.persistenceStatus()).toEqual(expect.objectContaining({
        pending: true,
        lastError: expect.objectContaining({ code: 'EACCES' }),
      }));
    } finally {
      warn.mockRestore();
    }
  });

  test('shutdown waits for an existing write and then persists concurrent newer state', async () => {
    const filePath = path.join(tmpDir, 'shutdown-waits-tail.json');
    let releaseRename;
    let renameStarted;
    const gate = new Promise(resolve => { releaseRename = resolve; });
    const started = new Promise(resolve => { renameStarted = resolve; });
    let renameCount = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'rename') {
          return async (...args) => {
            renameCount += 1;
            if (renameCount === 1) {
              renameStarted();
              await gate;
            }
            return target.rename(...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = createStore(filePath, { fsPromises });
    const createdAt = Date.now();
    store.set('first', { workspacePath: '/tmp/first', createdAt });
    const firstFlush = store.flush();
    await started;
    store.set('second', { workspacePath: '/tmp/second', createdAt });
    const deleteFlush = store.delete('first');
    const shutdownFlush = store.flushForShutdown({ attempts: 3, retryDelayMs: 0, timeoutMs: 2000 });
    releaseRename();

    await firstFlush;
    await deleteFlush;
    await expect(shutdownFlush).resolves.toBe(true);
    const reloaded = createStore(filePath);
    expect(reloaded.get('first')).toBeUndefined();
    expect(reloaded.get('second')).toBeDefined();
  });

  test('delete returns false when its durable flush fails', async () => {
    const filePath = path.join(tmpDir, 'delete-flush-fails.json');
    let failWrites = false;
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            if (failWrites && String(targetPath).includes('.tmp-')) {
              const error = new Error('delete write failed');
              error.code = 'EIO';
              throw error;
            }
            return target.open(targetPath, ...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = createStore(filePath, { fsPromises });
      store.set('delete-me', { workspacePath: '/tmp/delete-me' });
      await store.flush();
      failWrites = true;
      await expect(store.delete('delete-me')).resolves.toBe(false);
      expect(store.persistenceStatus().pending).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test('parent directory fsync EACCES is a real persistence failure', async () => {
    const filePath = path.join(tmpDir, 'parent-sync-eacces.json');
    const fsPromises = new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            const handle = await target.open(targetPath, ...args);
            if (targetPath === path.dirname(filePath)) {
              handle.sync = async () => {
                const error = new Error('directory sync denied');
                error.code = 'EACCES';
                throw error;
              };
            }
            return handle;
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const store = createStore(filePath, { fsPromises });
      store.set('parent-sync', { workspacePath: '/tmp/parent-sync' });
      await expect(store.flush()).resolves.toBe(false);
      expect(store.persistenceStatus().lastError.code).toBe('EACCES');
    } finally {
      warn.mockRestore();
    }
  });
});
