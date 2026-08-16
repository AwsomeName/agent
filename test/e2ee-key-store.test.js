const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { E2EEKeyStore } = require('../src/e2ee-key-store');
const { withStateFileLock } = require('../src/state-file-lock');

const testSleeper = new Int32Array(new SharedArrayBuffer(4));

function withLegacyFixedLock(stateDir, callback, timeoutMs = 100) {
  const token = `legacy-${process.pid}-${Date.now()}-${Math.random()}`;
  const ownerFile = `.e2ee-state.owner.${process.pid}.${token}`;
  const ownerPath = path.join(stateDir, ownerFile);
  const lockPath = path.join(stateDir, 'e2ee-state.lock');
  fs.writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, token, owner_file: ownerFile }));
  const startedAt = Date.now();
  let acquired = false;
  try {
    while (!acquired) {
      try {
        fs.linkSync(ownerPath, lockPath);
        acquired = true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (Date.now() - startedAt >= timeoutMs) {
          const timeout = new Error('legacy lock timeout');
          timeout.code = 'LEGACY_LOCK_TIMEOUT';
          throw timeout;
        }
        Atomics.wait(testSleeper, 0, 0, 5);
      }
    }
    return callback();
  } finally {
    if (acquired) {
      try { fs.unlinkSync(lockPath); } catch {}
    }
    try { fs.unlinkSync(ownerPath); } catch {}
  }
}

describe('Agent E2EE key store', () => {
  let dir;
  let file;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-e2ee-store-'));
    file = path.join(dir, 'e2ee-keys.json');
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('stages independent client keys and persists with owner-only permissions', () => {
    const store = new E2EEKeyStore(file);
    const first = store.stagePairing('client-a', 'CC-CLIENT-A');
    const second = store.stagePairing('client-b', 'CC-CLIENT-B');
    expect(first.keyID).not.toBe(second.keyID);
    expect(store.get('client-a')).toMatchObject({ state: 'pending', key_id: first.keyID });
    expect(store.get('client-b')).toMatchObject({ state: 'pending', key_id: second.keyID });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('CC-CLIENT-A');
  });

  test('verifies the exact handshake and never restores verified to legacy', () => {
    const store = new E2EEKeyStore(file, {
      randomUUID: () => 'handshake-1',
      randomBytes: () => Buffer.alloc(32, 7),
    });
    store.stagePairing('client-a', 'CC-CLIENT-A');
    const started = store.beginHandshake('client-a');
    expect(started.mode).toBe('offer');
    expect(store.stateFor('client-a')).toBe('negotiating');
    expect(() => store.verifyAck('client-a', {
      handshake_id: 'wrong',
      challenge_agent: started.record.handshake.challenge_agent,
      challenge_app: Buffer.alloc(32, 8).toString('base64'),
    })).toThrow(expect.objectContaining({ code: 'E2EE_HANDSHAKE_MISMATCH' }));

    store.verifyAck('client-a', {
      handshake_id: 'handshake-1',
      challenge_agent: started.record.handshake.challenge_agent,
      challenge_app: Buffer.alloc(32, 8).toString('base64'),
    });
    expect(store.get('client-a')).toMatchObject({ state: 'verified', ever_verified: true });
    store.stagePairing('client-a', 'CC-CLIENT-A-ROTATED');
    const replacement = store.beginHandshake('client-a');
    expect(store.fallbackUnverifiedNegotiation(
      'client-a', replacement.record.handshake.handshake_id
    )).toBe(true);
    expect(store.stateFor('client-a')).toBe('unavailable');
    expect(store.get('client-a').ever_verified).toBe(true);
  });

  test('treats a corrupt existing store as repair required', () => {
    fs.writeFileSync(file, '{broken');
    const store = new E2EEKeyStore(file);
    expect(store.stateFor('legacy-client')).toBe('unavailable');
    expect(() => store.get('legacy-client')).toThrow(expect.objectContaining({
      code: 'E2EE_KEY_STORE_CORRUPT',
    }));
  });

  test('ignores retired authorization policy files and uses only its own key state', () => {
    const store = new E2EEKeyStore(file);
    store.stagePairing('client-a', 'CC-CLIENT-A');
    const securityFile = path.join(dir, 'e2ee-security.json');
    fs.writeFileSync(securityFile, '{broken');
    const pairedFile = path.join(dir, 'paired-clients.json');
    fs.writeFileSync(pairedFile, JSON.stringify({
      version: 1,
      clients: [{ client_id: 'client-a', e2ee_policy: 'required' }],
    }));
    expect(store.stateFor('client-a')).toBe('pending');
  });

  test('unknown E2EE record state is unavailable without affecting authorization', () => {
    const store = new E2EEKeyStore(file);
    store.stagePairing('client-a', 'CC-CLIENT-A');
    const keyState = JSON.parse(fs.readFileSync(file, 'utf8'));
    keyState.clients['client-a'].state = 'future_or_corrupt_state';
    fs.writeFileSync(file, JSON.stringify(keyState));
    expect(store.stateFor('client-a')).toBe('unavailable');
  });

  test('allows an explicitly staged replacement key to negotiate after prior verification', () => {
    const store = new E2EEKeyStore(file, {
      randomUUID: () => 'replacement-handshake',
      randomBytes: () => Buffer.alloc(32, 9),
    });
    store.stagePairing('client-a', 'CC-OLD-KEY');
    let started = store.beginHandshake('client-a');
    store.verifyAck('client-a', {
      handshake_id: started.record.handshake.handshake_id,
      challenge_agent: started.record.handshake.challenge_agent,
      challenge_app: Buffer.alloc(32, 8).toString('base64'),
    });

    const replacement = store.stagePairing('client-a', 'CC-NEW-KEY');
    started = store.beginHandshake('client-a');
    expect(started.mode).toBe('offer');
    expect(store.get('client-a')).toMatchObject({
      state: 'negotiating',
      ever_verified: true,
      key_id: replacement.keyID,
    });
  });

  test('old whole-envelope records cannot encrypt text until the new capability is re-verified', () => {
    const store = new E2EEKeyStore(file, {
      randomUUID: () => 'text-field-migration',
      randomBytes: () => Buffer.alloc(32, 4),
    });
    store.stagePairing('client-a', 'CC-OLD-PROTOCOL-KEY');
    let started = store.beginHandshake('client-a');
    store.verifyAck('client-a', {
      handshake_id: started.record.handshake.handshake_id,
      challenge_agent: started.record.handshake.challenge_agent,
      challenge_app: Buffer.alloc(32, 8).toString('base64'),
    });

    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete state.clients['client-a'].capability;
    fs.writeFileSync(file, JSON.stringify(state));

    expect(store.stateFor('client-a')).toBe('unavailable');
    started = store.beginHandshake('client-a');
    expect(started.mode).toBe('offer');
    expect(started.record.capability).toBe('e2ee_text_fields_v2');
    expect(started.record.legacy_envelope_compat).toBeUndefined();
    expect(store.stateFor('client-a')).toBe('negotiating');

    store.verifyAck('client-a', {
      handshake_id: started.record.handshake.handshake_id,
      challenge_agent: started.record.handshake.challenge_agent,
      challenge_app: Buffer.alloc(32, 9).toString('base64'),
    });
    expect(store.get('client-a').legacy_envelope_compat).toBeUndefined();
  });

  test('marks only E2EE unavailable when an unverified handshake times out', () => {
    const store = new E2EEKeyStore(file);
    store.stagePairing('old-app', 'CC-OLD-APP');
    const started = store.beginHandshake('old-app');
    expect(store.fallbackUnverifiedNegotiation(
      'old-app', started.record.handshake.handshake_id
    )).toBe(true);
    expect(store.stateFor('old-app')).toBe('unavailable');
  });

  test('missing key file or client record means standard text connection', () => {
    const store = new E2EEKeyStore(file);
    store.stagePairing('client-a', 'CC-CLIENT-A');
    const started = store.beginHandshake('client-a');
    store.verifyAck('client-a', {
      handshake_id: started.record.handshake.handshake_id,
      challenge_agent: started.record.handshake.challenge_agent,
      challenge_app: Buffer.alloc(32, 4).toString('base64'),
    });

    fs.unlinkSync(file);
    expect(store.stateFor('client-a')).toBe('legacy');

    store.stagePairing('client-a', 'CC-CLIENT-A-REPAIR');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete state.clients['client-a'];
    fs.writeFileSync(file, JSON.stringify(state));
    expect(store.stateFor('client-a')).toBe('legacy');
  });

  test('key commit failure leaves E2EE unavailable without creating another policy state', () => {
    const store = new E2EEKeyStore(file);
    jest.spyOn(store, '_write').mockImplementation(() => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    expect(() => store.stagePairing('client-a', 'CC-CLIENT-A')).toThrow('disk full');
    expect(store.stateFor('client-a')).toBe('legacy');
    expect(fs.existsSync(path.join(dir, 'e2ee-security.json'))).toBe(false);
  });

  test('replacement key commit failure does not mutate the previously committed key', () => {
    const store = new E2EEKeyStore(file);
    store.stagePairing('client-a', 'CC-OLD-KEY');
    const started = store.beginHandshake('client-a');
    store.verifyAck('client-a', {
      handshake_id: started.record.handshake.handshake_id,
      challenge_agent: started.record.handshake.challenge_agent,
      challenge_app: Buffer.alloc(32, 8).toString('base64'),
    });
    const oldKeyID = store.get('client-a').key_id;
    jest.spyOn(store, '_write').mockImplementation(() => {
      throw Object.assign(new Error('replacement disk full'), { code: 'ENOSPC' });
    });

    expect(() => store.stagePairing('client-a', 'CC-NEW-KEY')).toThrow('replacement disk full');
    expect(store.get('client-a').key_id).toBe(oldKeyID);
    expect(store.stateFor('client-a')).toBe('verified');
    expect(store.beginHandshake('client-a').mode).toBe('ready');
  });

  test('reuses an in-flight offer and repair state cannot accept an old ack', () => {
    const store = new E2EEKeyStore(file, {
      randomUUID: () => 'stable-handshake',
      randomBytes: () => Buffer.alloc(32, 5),
    });
    store.stagePairing('client-a', 'CC-CLIENT-A');
    const first = store.beginHandshake('client-a');
    const duplicate = store.beginHandshake('client-a');
    expect(duplicate.record.handshake).toEqual(first.record.handshake);
    store.markUnavailable('client-a', 'forced');
    expect(() => store.verifyAck('client-a', {
      handshake_id: first.record.handshake.handshake_id,
      challenge_agent: first.record.handshake.challenge_agent,
      challenge_app: Buffer.alloc(32, 6).toString('base64'),
    })).toThrow(expect.objectContaining({ code: 'E2EE_HANDSHAKE_MISMATCH' }));
    expect(store.stateFor('client-a')).toBe('unavailable');
  });

  test('key deletion failure stays inside E2EE and can be retried explicitly', () => {
    const store = new E2EEKeyStore(file);
    store.stagePairing('client-a', 'CC-CLIENT-A');
    const realWrite = store._write.bind(store);
    jest.spyOn(store, '_write').mockImplementationOnce(() => {
      throw Object.assign(new Error('disk busy'), { code: 'EBUSY' });
    });

    expect(() => store.removeClient('client-a')).toThrow('disk busy');
    expect(store.get('client-a')).not.toBeNull();
    expect(fs.existsSync(path.join(dir, 'e2ee-security.json'))).toBe(false);

    store._write.mockImplementation(realWrite);
    expect(store.retryPendingCleanup()).toEqual([]);
    expect(store.removeClient('client-a')).toBe(true);
    expect(store.get('client-a')).toBeNull();
    expect(store.stateFor('client-a')).toBe('legacy');
  });

  test('ignores a stale malformed lock from the retired fixed-path format', () => {
    const lockPath = path.join(dir, 'e2ee-state.lock');
    fs.writeFileSync(lockPath, '');
    const old = new Date(Date.now() - 20000);
    fs.utimesSync(lockPath, old, old);

    expect(withStateFileLock(dir, () => 'recovered', {
      malformedStaleMs: 25,
      timeoutMs: 150,
    })).toBe('recovered');
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({
      released: true,
      ticket: 0,
    });
  });

  test('does not treat an unvalidated released flag as an unlocked fixed path', () => {
    const lockPath = path.join(dir, 'e2ee-state.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ released: true }));
    expect(() => withStateFileLock(dir, () => 'bypassed', {
      timeoutMs: 100,
      malformedStaleMs: 1000,
    })).toThrow(expect.objectContaining({ code: 'E2EE_STATE_LOCK_TIMEOUT' }));
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  test('atomically publishes a contender and never steals a lock held by a live process', async () => {
    const modulePath = path.resolve(__dirname, '../src/state-file-lock.js');
    const source = `
      const { withStateFileLock } = require(process.env.CHATCC_TEST_LOCK_MODULE);
      const wait = new Int32Array(new SharedArrayBuffer(4));
      withStateFileLock(process.env.CHATCC_TEST_LOCK_DIR, () => {
        process.stdout.write('acquired\\n');
        Atomics.wait(wait, 0, 0, 500);
      }, { timeoutMs: 1000 });
    `;
    const child = spawn(process.execPath, ['-e', source], {
      env: {
        ...process.env,
        CHATCC_TEST_LOCK_MODULE: modulePath,
        CHATCC_TEST_LOCK_DIR: dir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      let output = '';
      child.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes('acquired')) resolve();
      });
      child.on('error', reject);
      child.on('exit', code => {
        if (!output.includes('acquired')) reject(new Error(`lock child exited early: ${code}`));
      });
    });

    const contenderName = fs.readdirSync(dir)
      .find(name => name.startsWith(`.e2ee-state.lock.${child.pid}.`));
    const owner = JSON.parse(fs.readFileSync(path.join(dir, contenderName), 'utf8'));
    expect(owner).toMatchObject({ pid: child.pid, token: expect.any(String) });
    expect(owner).toMatchObject({ choosing: false, ticket: expect.any(Number) });
    expect(owner.token.length).toBeGreaterThanOrEqual(16);
    const legacyOwner = JSON.parse(fs.readFileSync(path.join(dir, 'e2ee-state.lock'), 'utf8'));
    expect(legacyOwner).toMatchObject({ pid: child.pid, token: owner.token });
    expect(() => withLegacyFixedLock(dir, () => 'legacy-stole-new-lock', 100))
      .toThrow(expect.objectContaining({ code: 'LEGACY_LOCK_TIMEOUT' }));
    expect(() => withStateFileLock(dir, () => 'stolen', { timeoutMs: 100 }))
      .toThrow(expect.objectContaining({ code: 'E2EE_STATE_LOCK_TIMEOUT' }));

    await new Promise((resolve, reject) => {
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(`lock child exited ${code}`)));
    });
    expect(withStateFileLock(dir, () => 'next-owner')).toBe('next-owner');
  });

  test('new protocol waits for a live legacy fixed-path owner', async () => {
    const lockPath = path.join(dir, 'e2ee-state.lock');
    const ownerPath = path.join(dir, '.e2ee-state.owner.legacy-child');
    const childSource = `
      const fs = require('fs');
      const path = require('path');
      const wait = new Int32Array(new SharedArrayBuffer(4));
      const ownerPath = process.env.CHATCC_TEST_OWNER;
      const lockPath = process.env.CHATCC_TEST_LOCK;
      const ownerFile = path.basename(ownerPath);
      fs.writeFileSync(ownerPath, JSON.stringify({
        pid: process.pid,
        token: 'legacy-child-owner-token',
        owner_file: ownerFile,
      }));
      fs.linkSync(ownerPath, lockPath);
      process.stdout.write('legacy-acquired\\n');
      Atomics.wait(wait, 0, 0, 500);
      fs.unlinkSync(lockPath);
      fs.unlinkSync(ownerPath);
    `;
    const child = spawn(process.execPath, ['-e', childSource], {
      env: {
        ...process.env,
        CHATCC_TEST_OWNER: ownerPath,
        CHATCC_TEST_LOCK: lockPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      let output = '';
      child.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes('legacy-acquired')) resolve();
      });
      child.on('error', reject);
      child.on('exit', code => {
        if (!output.includes('legacy-acquired')) reject(new Error(`legacy child exited early: ${code}`));
      });
    });

    expect(() => withStateFileLock(dir, () => 'new-stole-legacy-lock', { timeoutMs: 100 }))
      .toThrow(expect.objectContaining({ code: 'E2EE_STATE_LOCK_TIMEOUT' }));
    await new Promise((resolve, reject) => {
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(`legacy child exited ${code}`)));
    });
    expect(withStateFileLock(dir, () => 'new-after-legacy')).toBe('new-after-legacy');
  });

  test('a contender unlink failure leaves a released record and does not self-lock', async () => {
    let injectReleaseFailure = false;
    let injected = false;
    const warnings = [];
    const faultFS = new Proxy(fs, {
      get(target, key) {
        if (key !== 'unlinkSync') {
          const value = target[key];
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return filePath => {
          const name = path.basename(filePath);
          if (injectReleaseFailure && !injected
              && name.startsWith('.e2ee-state.lock.')
              && !name.startsWith('.e2ee-state.lock-private.')) {
            injected = true;
            const error = new Error('injected release failure');
            error.code = 'EIO';
            throw error;
          }
          return fs.unlinkSync(filePath);
        };
      },
    });

    withStateFileLock(dir, () => {
      injectReleaseFailure = true;
    }, { fs: faultFS, logger: { warn: message => warnings.push(message) } });

    const orphanName = fs.readdirSync(dir)
      .find(name => name.startsWith(`.e2ee-state.lock.${process.pid}.`));
    const orphan = JSON.parse(fs.readFileSync(path.join(dir, orphanName), 'utf8'));
    expect(orphan).toMatchObject({ released: true, choosing: false, ticket: 0 });
    expect(warnings).toEqual([expect.stringContaining('code=EIO')]);
    expect(withStateFileLock(dir, () => 'same-process-recovered')).toBe('same-process-recovered');

    const modulePath = path.resolve(__dirname, '../src/state-file-lock.js');
    const child = spawn(process.execPath, ['-e', `
      const { withStateFileLock } = require(process.env.CHATCC_TEST_LOCK_MODULE);
      withStateFileLock(process.env.CHATCC_TEST_LOCK_DIR, () => process.stdout.write('child-recovered\\n'));
    `], {
      env: {
        ...process.env,
        CHATCC_TEST_LOCK_MODULE: modulePath,
        CHATCC_TEST_LOCK_DIR: dir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', code => code === 0
        ? resolve(stdout)
        : reject(new Error(`release recovery child exited ${code}: ${stderr}`)));
    });
    expect(output).toContain('child-recovered');
  });

  test('release only removes its own unique contender path', () => {
    const unrelatedPath = path.join(dir, '.e2ee-state.lock.999999.unrelated-owner-token');
    withStateFileLock(dir, () => {
      fs.writeFileSync(unrelatedPath, JSON.stringify({ malformed: true }));
    });
    expect(fs.existsSync(unrelatedPath)).toBe(true);
  });

  test('release never deletes another live process replacing the fixed compatibility lock', async () => {
    const lockPath = path.join(dir, 'e2ee-state.lock');
    const gatePath = path.join(dir, 'replacement-gate');
    const readyPath = path.join(dir, 'replacement-ready');
    const replacementPath = path.join(dir, '.e2ee-state.owner.replacement-child');
    const child = spawn(process.execPath, ['-e', `
      const fs = require('fs');
      const path = require('path');
      const wait = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(process.env.CHATCC_TEST_GATE)) Atomics.wait(wait, 0, 0, 5);
      fs.writeFileSync(process.env.CHATCC_TEST_OWNER, JSON.stringify({
        pid: process.pid,
        token: 'replacement-live-owner-token',
        owner_file: path.basename(process.env.CHATCC_TEST_OWNER),
      }));
      fs.linkSync(process.env.CHATCC_TEST_OWNER, process.env.CHATCC_TEST_LOCK);
      fs.writeFileSync(process.env.CHATCC_TEST_READY, 'ready');
      Atomics.wait(wait, 0, 0, 500);
      try {
        const owner = JSON.parse(fs.readFileSync(process.env.CHATCC_TEST_LOCK, 'utf8'));
        if (owner.token === 'replacement-live-owner-token') fs.unlinkSync(process.env.CHATCC_TEST_LOCK);
      } catch {}
      try { fs.unlinkSync(process.env.CHATCC_TEST_OWNER); } catch {}
    `], {
      env: {
        ...process.env,
        CHATCC_TEST_GATE: gatePath,
        CHATCC_TEST_READY: readyPath,
        CHATCC_TEST_OWNER: replacementPath,
        CHATCC_TEST_LOCK: lockPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let childStderr = '';
    child.stderr.on('data', chunk => { childStderr += chunk; });

    expect(() => withStateFileLock(dir, () => {
      fs.unlinkSync(lockPath);
      fs.writeFileSync(gatePath, 'replace');
      const wait = new Int32Array(new SharedArrayBuffer(4));
      const deadline = Date.now() + 1000;
      while (!fs.existsSync(readyPath) && Date.now() < deadline) Atomics.wait(wait, 0, 0, 5);
      expect(fs.existsSync(readyPath)).toBe(true);
    })).toThrow(expect.objectContaining({ code: 'E2EE_STATE_LOCK_RELEASE_FAILED' }));

    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toMatchObject({
      pid: child.pid,
      token: 'replacement-live-owner-token',
    });
    expect(() => withStateFileLock(dir, () => 'third-entered', { timeoutMs: 100 }))
      .toThrow(expect.objectContaining({ code: 'E2EE_STATE_LOCK_TIMEOUT' }));
    await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', code => code === 0
        ? resolve()
        : reject(new Error(`replacement child exited ${code}: ${childStderr}`)));
    });
  });

  test('opportunistically collects released and old dead contender files', () => {
    const releasedName = '.e2ee-state.lock.999991.released-token-123456';
    const deadName = '.e2ee-state.lock.999992.dead-token-123456789';
    const recentDeadName = '.e2ee-state.lock.999993.recent-dead-token';
    fs.writeFileSync(path.join(dir, releasedName), JSON.stringify({
      pid: process.pid,
      token: 'released-token-123456',
      contender_file: releasedName,
      choosing: false,
      ticket: 0,
      released: true,
    }));
    fs.writeFileSync(path.join(dir, deadName), JSON.stringify({
      pid: 999992,
      token: 'dead-token-123456789',
      contender_file: deadName,
      choosing: false,
      ticket: 1,
    }));
    fs.writeFileSync(path.join(dir, recentDeadName), JSON.stringify({
      pid: 999993,
      token: 'recent-dead-token',
      contender_file: recentDeadName,
      choosing: false,
      ticket: 1,
    }));
    const oldDead = new Date(Date.now() - 20000);
    fs.utimesSync(path.join(dir, deadName), oldDead, oldDead);

    expect(withStateFileLock(dir, () => 'collected', {
      timeoutMs: 100,
      malformedStaleMs: 100,
      gcStaleMs: 10000,
    })).toBe('collected');
    expect(fs.existsSync(path.join(dir, releasedName))).toBe(false);
    expect(fs.existsSync(path.join(dir, deadName))).toBe(false);
    expect(fs.existsSync(path.join(dir, recentDeadName))).toBe(true);
  });

  test('collects contender files left by repeated critical-section crashes', async () => {
    const modulePath = path.resolve(__dirname, '../src/state-file-lock.js');
    const crashSource = `
      const { withStateFileLock } = require(process.env.CHATCC_TEST_LOCK_MODULE);
      withStateFileLock(process.env.CHATCC_TEST_LOCK_DIR, () => process.exit(91), {
        timeoutMs: 1000,
        malformedStaleMs: 100,
      });
    `;
    const runCrash = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', crashSource], {
        env: {
          ...process.env,
          CHATCC_TEST_LOCK_MODULE: modulePath,
          CHATCC_TEST_LOCK_DIR: dir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.on('error', reject);
      child.on('exit', code => code === 91
        ? resolve()
        : reject(new Error(`crash fixture exited ${code}`)));
    });
    await runCrash();
    await runCrash();
    await runCrash();

    const crashed = fs.readdirSync(dir)
      .filter(name => /^\.e2ee-state\.lock\.\d+\./.test(name));
    expect(crashed).toHaveLength(3);
    const old = new Date(Date.now() - 20000);
    for (const name of crashed) fs.utimesSync(path.join(dir, name), old, old);

    expect(withStateFileLock(dir, () => 'after-crashes', {
      timeoutMs: 100,
      malformedStaleMs: 100,
      gcStaleMs: 10000,
    })).toBe('after-crashes');
    expect(fs.readdirSync(dir).filter(name => crashed.includes(name))).toEqual([]);
  });

  test('two processes recovering the same dead legacy lock never overlap', async () => {
    const modulePath = path.resolve(__dirname, '../src/state-file-lock.js');
    const lockPath = path.join(dir, 'e2ee-state.lock');
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: 999999,
      token: 'dead-legacy-owner-token',
      owner_file: '.e2ee-state.owner.dead',
    }));
    const old = new Date(Date.now() - 1000);
    fs.utimesSync(lockPath, old, old);

    const gatePath = path.join(dir, 'recovery-gate');
    const criticalPath = path.join(dir, 'recovery-critical');
    const workerSource = `
      const fs = require('fs');
      const { withStateFileLock } = require(process.env.CHATCC_TEST_LOCK_MODULE);
      const wait = new Int32Array(new SharedArrayBuffer(4));
      process.stdout.write('ready\\n');
      while (!fs.existsSync(process.env.CHATCC_TEST_GATE)) Atomics.wait(wait, 0, 0, 5);
      withStateFileLock(process.env.CHATCC_TEST_LOCK_DIR, () => {
        const started_at = Date.now();
        const fd = fs.openSync(process.env.CHATCC_TEST_CRITICAL, 'wx');
        try {
          Atomics.wait(wait, 0, 0, 250);
          fs.writeFileSync(process.env.CHATCC_TEST_RESULT, JSON.stringify({
            pid: process.pid,
            started_at,
            ended_at: Date.now(),
          }));
        } finally {
          fs.closeSync(fd);
          fs.unlinkSync(process.env.CHATCC_TEST_CRITICAL);
        }
      }, { timeoutMs: 3000, malformedStaleMs: 100 });
    `;
    const startWorker = resultName => {
      const resultPath = path.join(dir, resultName);
      const child = spawn(process.execPath, ['-e', workerSource], {
        env: {
          ...process.env,
          CHATCC_TEST_LOCK_MODULE: modulePath,
          CHATCC_TEST_LOCK_DIR: dir,
          CHATCC_TEST_GATE: gatePath,
          CHATCC_TEST_CRITICAL: criticalPath,
          CHATCC_TEST_RESULT: resultPath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const ready = new Promise((resolve, reject) => {
        let output = '';
        child.stdout.on('data', chunk => {
          output += chunk;
          if (output.includes('ready')) resolve();
        });
        child.on('error', reject);
        child.on('exit', code => {
          if (!output.includes('ready')) reject(new Error(`recovery worker exited early: ${code}`));
        });
      });
      const exited = new Promise((resolve, reject) => {
        let stderr = '';
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('exit', code => code === 0
          ? resolve()
          : reject(new Error(`recovery worker exited ${code}: ${stderr}`)));
      });
      return { ready, exited, resultPath };
    };

    const first = startWorker('recovery-first.json');
    const second = startWorker('recovery-second.json');
    await Promise.all([first.ready, second.ready]);
    fs.writeFileSync(gatePath, 'go');
    await Promise.all([first.exited, second.exited]);

    const intervals = [first, second]
      .map(worker => JSON.parse(fs.readFileSync(worker.resultPath, 'utf8')))
      .sort((a, b) => a.started_at - b.started_at);
    expect(intervals[1].started_at).toBeGreaterThanOrEqual(intervals[0].ended_at);
  });
});
