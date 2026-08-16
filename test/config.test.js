const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const {
  getHostname,
  readPairedClients,
  addPairedClient,
  removePairedClient,
  revokePairedClientFromCloud,
  syncPairedClientsFromCloud,
  sendAgentPresence,
  startClientValidationTimer,
  validatePairedClients,
} = require('../src/config');

const CHATCC_DIR = path.join(os.homedir(), '.chatcc');
const CLIENTS_FILE = path.join(CHATCC_DIR, 'paired-clients.json');
const OLD_CLIENT_FILE = path.join(CHATCC_DIR, 'paired-client.json');

// Backup both files to avoid side effects
let backupClients = null;
let backupOld = null;
beforeAll(() => {
  if (fs.existsSync(CLIENTS_FILE)) {
    backupClients = fs.readFileSync(CLIENTS_FILE, 'utf-8');
  }
  if (fs.existsSync(OLD_CLIENT_FILE)) {
    backupOld = fs.readFileSync(OLD_CLIENT_FILE, 'utf-8');
  }
});
afterAll(() => {
  if (backupClients !== null) {
    fs.writeFileSync(CLIENTS_FILE, backupClients, 'utf-8');
  } else if (fs.existsSync(CLIENTS_FILE)) {
    fs.unlinkSync(CLIENTS_FILE);
  }
  if (backupOld !== null) {
    fs.writeFileSync(OLD_CLIENT_FILE, backupOld, 'utf-8');
  } else if (fs.existsSync(OLD_CLIENT_FILE)) {
    fs.unlinkSync(OLD_CLIENT_FILE);
  }
});

describe('Config - getHostname', () => {
  test('returns a non-empty string', () => {
    expect(typeof getHostname()).toBe('string');
    expect(getHostname().length).toBeGreaterThan(0);
  });
});

describe('Config - paired clients', () => {
  const testClient = 'test_client_' + crypto.randomBytes(4).toString('hex');
  const testOwner = 'test_owner_' + crypto.randomBytes(4).toString('hex');

  beforeEach(() => {
    // Clean slate: remove both files so no migration kicks in
    if (fs.existsSync(CLIENTS_FILE)) fs.unlinkSync(CLIENTS_FILE);
    if (fs.existsSync(OLD_CLIENT_FILE)) fs.unlinkSync(OLD_CLIENT_FILE);
  });

  test('readPairedClients returns empty array when no file', () => {
    expect(readPairedClients()).toEqual([]);
  });

  test('addPairedClient adds and persists', () => {
    const result = addPairedClient(testOwner, 'owner');
    expect(result.length).toBe(1);
    expect(result[0].client_id).toBe(testOwner);
    expect(result[0].role).toBe('owner');

    const reloaded = readPairedClients();
    expect(reloaded.length).toBe(1);
    expect(reloaded[0].client_id).toBe(testOwner);
  });

  test('addPairedClient does not duplicate', () => {
    addPairedClient(testClient, 'member');
    const result = addPairedClient(testClient, 'member');
    expect(result.length).toBe(1);
    expect(result[0].role).toBe('owner');
  });

  test('addPairedClient stores display metadata and updates existing entry', () => {
    addPairedClient(testClient, 'member', {
      device_name: 'Alice iPad',
      platform: 'ios',
      os: 'iOS 18.5',
      user_id: 'ccu_alice',
    });
    let reloaded = readPairedClients();
    expect(reloaded[0].device_name).toBe('Alice iPad');
    expect(reloaded[0].platform).toBe('ios');

    addPairedClient(testClient, 'member', { device_name: 'Alice iPhone' });
    reloaded = readPairedClients();
    expect(reloaded.length).toBe(1);
    expect(reloaded[0].device_name).toBe('Alice iPhone');
    expect(reloaded[0].platform).toBe('ios');
  });

  test('removePairedClient removes any paired client', () => {
    addPairedClient(testOwner, 'owner');
    addPairedClient(testClient, 'member');
    const result = removePairedClient(testClient, { removeE2EEClient: jest.fn() });
    expect(result.find(c => c.client_id === testClient)).toBeUndefined();
    expect(result.find(c => c.client_id === testOwner)).toBeDefined();
  });

  test('removePairedClient can remove the first paired client', () => {
    addPairedClient(testOwner, 'owner');
    const result = removePairedClient(testOwner, { removeE2EEClient: jest.fn() });
    expect(result.find(c => c.client_id === testOwner)).toBeUndefined();
  });

  test('canonical revocation succeeds even when E2EE cleanup fails', () => {
    addPairedClient(testClient, 'owner');
    const removeE2EEClient = jest.fn(() => {
      throw Object.assign(new Error('disk busy'), { code: 'EBUSY' });
    });

    expect(() => removePairedClient(testClient, { removeE2EEClient })).not.toThrow();
    expect(readPairedClients()).not.toContainEqual(expect.objectContaining({ client_id: testClient }));
    expect(removeE2EEClient).toHaveBeenCalledWith(testClient);
  });

  test('an active E2EE state lock cannot delay canonical pairing persistence', async () => {
    const lockModule = path.resolve(__dirname, '../src/state-file-lock.js');
    const child = spawn(process.execPath, ['-e', `
      const { withStateFileLock } = require(process.env.CHATCC_TEST_LOCK_MODULE);
      const wait = new Int32Array(new SharedArrayBuffer(4));
      withStateFileLock(process.env.CHATCC_TEST_LOCK_DIR, () => {
        process.stdout.write('locked\\n');
        Atomics.wait(wait, 0, 0, 1200);
      });
    `], {
      env: {
        ...process.env,
        CHATCC_TEST_LOCK_MODULE: lockModule,
        CHATCC_TEST_LOCK_DIR: CHATCC_DIR,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await new Promise((resolve, reject) => {
        let output = '';
        child.stdout.on('data', chunk => {
          output += chunk;
          if (output.includes('locked')) resolve();
        });
        child.on('error', reject);
        child.on('exit', code => {
          if (!output.includes('locked')) reject(new Error(`lock fixture exited early: ${code}`));
        });
      });
      const startedAt = Date.now();
      addPairedClient(testClient, 'owner');
      expect(Date.now() - startedAt).toBeLessThan(800);
      expect(readPairedClients()).toContainEqual(expect.objectContaining({ client_id: testClient }));
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('exit', resolve));
      }
    }
  });

  test('handles corrupted paired-clients.json', () => {
    fs.writeFileSync(CLIENTS_FILE, 'not json');
    expect(readPairedClients()).toEqual([]);
  });
});

describe('Config - canonical client validation', () => {
  test('awaits cleanup for only cloud-confirmed revoked clients', async () => {
    const paired = new Set(['revoked-client', 'active-client']);
    const events = [];
    const onClientRemoved = jest.fn(async (invalid) => {
      await Promise.resolve();
      events.push(`cleanup:${invalid.join(',')}`);
    });
    const removeLocal = jest.fn(clientID => events.push(`cache:${clientID}`));

    const result = await validatePairedClients(
      paired,
      'env-test',
      onClientRemoved,
      'agent-test',
      {
        readCachedCredentials: () => ({ renew_token: 'renew-test' }),
        callCloudFunction: jest.fn(async () => ({
          code: 'OK',
          data: { invalid: ['revoked-client'] },
        })),
        removePairedClient: removeLocal,
      }
    );

    expect(result).toEqual({ ok: true, invalid: ['revoked-client'] });
    expect([...paired]).toEqual(['active-client']);
    expect(onClientRemoved).toHaveBeenCalledWith(['revoked-client']);
    expect(events).toEqual(['cache:revoked-client', 'cleanup:revoked-client']);
  });

  test('does not remove clients when canonical validation fails', async () => {
    const paired = new Set(['still-local']);
    const onClientRemoved = jest.fn();

    const result = await validatePairedClients(
      paired,
      'env-test',
      onClientRemoved,
      'agent-test',
      {
        readCachedCredentials: () => ({ renew_token: 'renew-test' }),
        callCloudFunction: jest.fn(async () => ({ code: 'TEMPORARY_ERROR' })),
        removePairedClient: jest.fn(),
      }
    );

    expect(result).toEqual(expect.objectContaining({ ok: false, invalid: [] }));
    expect([...paired]).toEqual(['still-local']);
    expect(onClientRemoved).not.toHaveBeenCalled();
  });

  test('reports the canonical revoked ids when local process cleanup is still pending', async () => {
    const paired = new Set(['revoked-client']);

    const result = await validatePairedClients(
      paired,
      'env-test',
      async () => {
        const error = new Error('runtime close failed');
        error.code = 'REVOKED_CLIENT_CLEANUP_PENDING';
        throw error;
      },
      'agent-test',
      {
        readCachedCredentials: () => ({ renew_token: 'renew-test' }),
        callCloudFunction: jest.fn(async () => ({
          code: 'OK',
          data: { invalid: ['revoked-client'] },
        })),
        removePairedClient: jest.fn(),
      }
    );

    expect(result).toEqual(expect.objectContaining({
      ok: false,
      invalid: ['revoked-client'],
      code: 'REVOKED_CLIENT_CLEANUP_PENDING',
    }));
    expect([...paired]).toEqual([]);
  });
});

describe('Config - client validation timer', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    delete process.env.CHATCC_CLIENT_VALIDATION_INTERVAL_MS;
  });

  test('syncs allowlist from cloud daily after startup validation', () => {
    const setIntervalSpy = jest.spyOn(global, 'setInterval');

    startClientValidationTimer(new Set(['client_a']), 'env1', jest.fn(), 'agent_a');

    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 24 * 60 * 60 * 1000);
  });
});

describe('Config - cloud pairing sync', () => {
  beforeEach(() => {
    if (fs.existsSync(CLIENTS_FILE)) fs.unlinkSync(CLIENTS_FILE);
    if (fs.existsSync(OLD_CLIENT_FILE)) fs.unlinkSync(OLD_CLIENT_FILE);
  });

  test('replaces local paired client allowlist from cloud agentPairings', async () => {
    const saved = [];
    const e2eeKeyStore = { requireE2EE: jest.fn(), removeClient: jest.fn() };
    const clients = await syncPairedClientsFromCloud(
      'agent_cloud',
      { renew_token: 'tok_cloud', tcb_env: 'env1' },
      {
        callCloudFunction: jest.fn().mockResolvedValue({
          code: 'OK',
          data: {
            clients: [
              {
                client_id: 'ccu_cloud_dev_ipad',
                user_id: 'ccu_cloud',
                device_id: 'ipad-hw',
                device_name: 'Cloud iPad',
                platform: 'ios',
                os: 'iPadOS 26',
                role: 'owner',
              },
            ],
          },
        }),
        savePairedClients: value => saved.push(value),
        readPairedClients: () => [{ client_id: 'stale_client', role: 'owner' }],
        e2eeKeyStore,
      },
    );

    expect(clients).toEqual([
      expect.objectContaining({
        client_id: 'ccu_cloud_dev_ipad',
        user_id: 'ccu_cloud',
        device_name: 'Cloud iPad',
        role: 'owner',
      }),
    ]);
    expect(saved).toEqual([clients]);
    expect(e2eeKeyStore.requireE2EE).not.toHaveBeenCalled();
    expect(clients[0].e2ee_policy).toBeUndefined();
    expect(e2eeKeyStore.removeClient).toHaveBeenCalledWith('stale_client');
  });

  test('preserves explicit historical legacy provenance during cloud sync', async () => {
    const e2eeKeyStore = {
      requireE2EE: jest.fn(),
      removeClient: jest.fn(),
      retryPendingCleanup: jest.fn(() => []),
    };
    const clients = await syncPairedClientsFromCloud(
      'agent_cloud',
      { renew_token: 'tok_cloud', tcb_env: 'env1' },
      {
        callCloudFunction: jest.fn().mockResolvedValue({
          code: 'OK',
          data: { clients: [{ client_id: 'historical-local', role: 'owner' }] },
        }),
        savePairedClients: jest.fn(),
        readPairedClients: () => [{ client_id: 'historical-local', role: 'owner' }],
        e2eeKeyStore,
      }
    );

    expect(clients[0].e2ee_policy).toBeUndefined();
    expect(e2eeKeyStore.requireE2EE).not.toHaveBeenCalled();
    expect(e2eeKeyStore.removeClient).not.toHaveBeenCalled();
  });

  test('treats cloud paired clients as authoritative during hot sync', async () => {
    const saved = [];
    const clients = await syncPairedClientsFromCloud(
      'agent_cloud',
      { renew_token: 'tok_cloud', tcb_env: 'env1' },
      {
        callCloudFunction: jest.fn().mockResolvedValue({
          code: 'OK',
          data: {
            clients: [
              {
                client_id: 'ccu_cloud_dev_honor',
                user_id: 'ccu_cloud',
                device_id: 'honor-hw',
                device_name: 'Honor',
                platform: 'android',
                role: 'owner',
              },
            ],
          },
        }),
        savePairedClients: value => saved.push(value),
        readPairedClients: () => [{ client_id: 'ccu_cloud_dev_samsung', role: 'owner' }],
        e2eeKeyStore: { requireE2EE: jest.fn(), removeClient: jest.fn() },
      },
    );

    expect(clients.map(c => c.client_id)).toEqual(['ccu_cloud_dev_honor']);
    expect(saved).toEqual([clients]);
  });

  test('fails closed instead of authorizing local paired clients when cloud sync fails', async () => {
    const local = [{ client_id: 'local_client', role: 'owner' }];

    const clients = await syncPairedClientsFromCloud(
      'agent_cloud',
      { renew_token: 'tok_cloud', tcb_env: 'env1' },
      {
        callCloudFunction: jest.fn().mockRejectedValue(new Error('network down')),
        savePairedClients: jest.fn(),
        readPairedClients: () => local,
        e2eeKeyStore: { requireE2EE: jest.fn(), removeClient: jest.fn() },
      },
    );

    expect(clients).toEqual([]);
  });

  test('canonical cloud result stays authoritative when stale local cache cannot be overwritten', async () => {
    const saveError = Object.assign(new Error('read-only paired-clients.json'), { code: 'EACCES' });
    const clients = await syncPairedClientsFromCloud(
      'agent_cloud',
      { renew_token: 'tok_cloud', tcb_env: 'env1' },
      {
        callCloudFunction: jest.fn().mockResolvedValue({
          code: 'OK',
          data: { clients: [{ client_id: 'still-authorized', role: 'owner' }] },
        }),
        savePairedClients: jest.fn(() => { throw saveError; }),
        readPairedClients: () => [
          { client_id: 'still-authorized', role: 'owner' },
          { client_id: 'revoked-but-stale-on-disk', role: 'owner' },
        ],
        e2eeKeyStore: { requireE2EE: jest.fn(), removeClient: jest.fn() },
      }
    );

    expect(clients.map(client => client.client_id)).toEqual(['still-authorized']);
  });

  test('missing canonical credentials never promotes a stale local cache', async () => {
    await expect(syncPairedClientsFromCloud('', null, {
      readPairedClients: () => [{ client_id: 'stale-local' }],
    })).resolves.toEqual([]);
  });

  test('revokes one paired client from cloud using agent credentials', async () => {
    const callCloudFunction = jest.fn().mockResolvedValue({
      code: 'OK',
      data: { removed_clients: ['ccu_dead_dev_ipad'] },
    });

    const revoked = await revokePairedClientFromCloud('ccu_dead_dev_ipad', {
      callCloudFunction,
      readCachedCredentials: () => ({
        agent_im_user_id: 'agent_cloud',
        renew_token: 'tok_cloud',
        tcb_env: 'env1',
      }),
    });

    expect(revoked).toBe(true);
    expect(callCloudFunction).toHaveBeenCalledWith('agentUnpairClient', {
      agent_im_user_id: 'agent_cloud',
      renew_token: 'tok_cloud',
      target_client_id: 'ccu_dead_dev_ipad',
      all_clients: false,
    }, 'env1');
  });

  test('treats already-missing cloud paired client as revoked', async () => {
    const revoked = await revokePairedClientFromCloud('ccu_missing_dev_ipad', {
      callCloudFunction: jest.fn().mockResolvedValue({ code: 'CLIENT_NOT_FOUND' }),
      readCachedCredentials: () => ({
        agent_im_user_id: 'agent_cloud',
        renew_token: 'tok_cloud',
        tcb_env: 'env1',
      }),
    });

    expect(revoked).toBe(true);
  });

  test('reports Agent presence with renew token and runtime payload', async () => {
    const callCloudFunction = jest.fn().mockResolvedValue({ code: 'OK' });

    const ok = await sendAgentPresence('agent_presence', 'online', {
      callCloudFunction,
      readCachedCredentials: () => ({
        renew_token: 'presence_token',
        tcb_env: 'env1',
      }),
    });

    expect(ok).toBe(true);
    expect(callCloudFunction).toHaveBeenCalledWith(
      'agentPresence',
      expect.objectContaining({
        agent_im_user_id: 'agent_presence',
        renew_token: 'presence_token',
        status: 'online',
        agent_version: expect.any(String),
      }),
      'env1',
    );
  });
});
