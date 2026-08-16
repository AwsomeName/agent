// Bug #16: sessionsWithTitles Set should be cleaned up when sessions are deleted
// The fix is in src/index.js where sessions.delete(id) now also calls
// sessionsWithTitles.delete(id). We test the SessionStore behavior that
// triggers this cleanup.

const { SessionStore } = require('../src/session-store');
const fs = require('fs');
const path = require('path');
const os = require('os');

let tmpFile;

beforeEach(() => {
  tmpFile = path.join(os.tmpdir(), `sessions-test-${Date.now()}.json`);
});

afterEach(() => {
  try { fs.unlinkSync(tmpFile); } catch {}
});

describe('SessionStore', () => {
  test('delete removes a session by id', async () => {
    const store = new SessionStore(tmpFile);
    store.set('s1', { workspacePath: '/tmp/a', clientID: 'c1' });
    store.set('s2', { workspacePath: '/tmp/b', clientID: 'c2' });

    await store.delete('s1');

    expect(store.get('s1')).toBeUndefined();
    expect(store.get('s2')).toBeDefined();
  });

  test('delete is persisted to disk', async () => {
    const store = new SessionStore(tmpFile);
    store.set('s1', { workspacePath: '/tmp/a', clientID: 'c1' });
    await store.delete('s1');

    // Reload from disk
    const store2 = new SessionStore(tmpFile);
    expect(store2.get('s1')).toBeUndefined();
  });

  test('delete non-existent id is a no-op', async () => {
    const store = new SessionStore(tmpFile);
    await expect(store.delete('nope')).resolves.toBe(false);
  });
});
