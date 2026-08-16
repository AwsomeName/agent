const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { SessionStore } = require('../src/session-store');

const fixture = path.join(__dirname, '..', 'fixtures', 'session-store-crash-fixture.js');

function waitForStage(child, expected, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${expected}: ${buffered}`)), timeoutMs);
    const onData = chunk => {
      buffered += chunk.toString('utf8');
      const lines = buffered.split('\n');
      buffered = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.stage === 'error') {
          clearTimeout(timer);
          reject(new Error(event.message));
          return;
        }
        if (event.stage === expected) {
          clearTimeout(timer);
          child.stdout.off('data', onData);
          resolve(event);
          return;
        }
      }
    };
    child.stdout.on('data', onData);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Child exited before ${expected}: code=${code} signal=${signal}`));
    });
  });
}

async function killAndWait(child) {
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
}

function waitForExit(child) {
  return new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
}

describe('SessionStore process crash durability', () => {
  let testDir;
  let storePath;

  beforeEach(async () => {
    testDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chatcc-session-crash-'));
    storePath = path.join(testDir, 'sessions.json');
    const store = new SessionStore(storePath, { flushDelayMs: 60000 });
    store.set('crash-target', {
      workspacePath: '/tmp/crash-target',
      clientID: 'crash-client',
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    await expect(store.flush()).resolves.toBe(true);
  });

  afterEach(async () => {
    await fs.promises.rm(testDir, { recursive: true, force: true });
  });

  test('kill before atomic rename keeps the last durable snapshot readable', async () => {
    const child = spawn(process.execPath, [fixture, storePath, 'before_rename'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForStage(child, 'before_rename');
    await killAndWait(child);

    const reloaded = new SessionStore(storePath, { flushDelayMs: 60000 });
    expect(reloaded.get('crash-target')).toBeDefined();
  });

  test('kill after delete resolves never restores the deleted session', async () => {
    const child = spawn(process.execPath, [fixture, storePath, 'durable'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const event = await waitForStage(child, 'delete_durable');
    expect(event.deleted).toBe(true);
    await killAndWait(child);

    const reloaded = new SessionStore(storePath, { flushDelayMs: 60000 });
    expect(reloaded.get('crash-target')).toBeUndefined();
  });

  test('child exits nonzero when shutdown persistence retries are exhausted', async () => {
    const child = spawn(process.execPath, [fixture, storePath, 'shutdown_failure'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = waitForExit(child);
    const event = await waitForStage(child, 'shutdown_complete');
    const result = await exited;

    expect(event).toEqual(expect.objectContaining({
      durable: false,
      errorCode: 'EIO',
      pending: true,
    }));
    expect(result).toEqual({ code: 1, signal: null });
  });

  test('child exits nonzero when parent directory close persistently fails', async () => {
    const child = spawn(process.execPath, [fixture, storePath, 'shutdown_directory_close_failure'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = waitForExit(child);
    const event = await waitForStage(child, 'shutdown_complete');
    const result = await exited;

    expect(event).toEqual(expect.objectContaining({
      durable: false,
      errorCode: 'EIO',
      pending: true,
      persistedVersion: 0,
    }));
    expect(result).toEqual({ code: 1, signal: null });
  });
});
