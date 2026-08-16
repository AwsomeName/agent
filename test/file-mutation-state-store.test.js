const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  FileMutationStateStore,
  FILE_MUTATION_STATE_CORRUPT,
  planCheckpointParts,
} = require('../src/file-mutation-state-store');
const { canonicalizeJCS } = require('../src/file-mutation-fingerprint');

const AGENT_ID = 'agent_file_mutation_test';

function operation(seed = 1) {
  const suffix = String(seed).padStart(12, '0');
  return {
    operation_key: `domain:${seed}`,
    authorization_domain_hash: crypto.createHash('sha256').update(`auth:${seed}`).digest('hex'),
    operation_id: `019d1f5b-e77${seed % 10}-7fe2-8588-${suffix}`,
    operation_created_at: 1774347609970 + seed,
    operation_expires_at: 1774434009970 + seed,
    fingerprint_v: 1,
    fingerprint_sha256: crypto.createHash('sha256').update(`fingerprint:${seed}`).digest('hex'),
    fingerprint: {
      operation: 'delete',
      path: `item-${seed}`,
      recursive: false,
    },
    intent: { pre_state: { exists: true, identity: `inode-${seed}` } },
    witness_contract_v: 1,
  };
}

function result(seed = 1) {
  return {
    response_type: 'file_delete_response',
    status: 'ok',
    disk_state: 'changed',
    result: {
      operation: 'delete',
      path: `item-${seed}`,
      kind: 'file',
      recursive: false,
      deleted_entries: 1,
    },
  };
}

function witness(op, overrides = {}) {
  return {
    witness_v: 1,
    authorization_domain_hash: op.authorization_domain_hash,
    operation_id: op.operation_id,
    fingerprint_v: op.fingerprint_v,
    fingerprint_sha256: op.fingerprint_sha256,
    operation: op.fingerprint.operation,
    ...result(Number(op.operation_key.split(':').at(-1))),
    post_state: {
      target: { exists: false, kind: 'missing' },
    },
    durability_evidence: { parent_fsync: 'ok' },
    ...overrides,
  };
}

function checksummed(value) {
  const checksum = crypto.createHash('sha256')
    .update(canonicalizeJCS(value), 'utf8')
    .digest('hex');
  return { ...value, checksum };
}

function bindingPathFor(targetStateDir) {
  return `${targetStateDir}.credential-binding.json`;
}

async function authorizeFirstUpgrade(targetStateDir) {
  const target = bindingPathFor(targetStateDir);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.writeFile(target, canonicalizeJCS(checksummed({
    version: 1,
    agent_id_hash: crypto.createHash('sha256').update(AGENT_ID).digest('hex'),
    status: 'first_upgrade_authorized',
    provision_authorization_id: crypto.randomUUID(),
  })), { mode: 0o600 });
}

function storeOptions(targetStateDir, extra = {}) {
  return {
    stateDir: targetStateDir,
    agentID: AGENT_ID,
    identityBindingPath: bindingPathFor(targetStateDir),
    ...extra,
  };
}

async function injectCorruption(stateDir, type, snapshot) {
  const paths = FileMutationStateStore.paths(stateDir);
  const ledger = snapshot.ledger_paths.at(-1);
  if (type === 'complete-frame' || type === 'broken-chain') {
    const bytes = await fs.promises.readFile(ledger);
    bytes[bytes.length - 1] ^= 0xff;
    await fs.promises.writeFile(ledger, bytes);
    return;
  }
  if (type === 'deleted-ledger-segment') {
    await fs.promises.rm(ledger, { force: true });
    return;
  }
  if (type === 'deleted-receipt-frame') {
    const bytes = await fs.promises.readFile(ledger);
    let offset = 44;
    const frames = [];
    while (offset < bytes.length) {
      const length = Number(bytes.readBigUInt64BE(offset));
      const frameBytes = 8 + length + 32;
      const record = JSON.parse(bytes.subarray(offset + 8, offset + 8 + length).toString('utf8'));
      frames.push({ start: offset, end: offset + frameBytes, type: record.type });
      offset += frameBytes;
    }
    const receipt = frames.find(frame => frame.type === 'receipt');
    await fs.promises.writeFile(ledger, Buffer.concat([
      bytes.subarray(0, receipt.start),
      bytes.subarray(receipt.end),
    ]));
    return;
  }
  if (type === 'old-ledger-snapshot') {
    await fs.promises.truncate(ledger, 44);
    return;
  }

  const marker = JSON.parse(await fs.promises.readFile(paths.identity, 'utf8'));
  const guardBase = {
    version: 1,
    agent_id_hash: marker.agent_id_hash,
    receipt_domain_id: marker.receipt_domain_id,
  };
  if (type === 'guard-ahead') {
    await fs.promises.writeFile(paths.guards[0], canonicalizeJCS(checksummed({
      ...guardBase,
      generation: snapshot.generation + 1,
      head_hash: 'a'.repeat(64),
    })));
    return;
  }
  if (type === 'guard-rollback') {
    const guard = canonicalizeJCS(checksummed({
      ...guardBase,
      generation: 0,
      head_hash: '0'.repeat(64),
    }));
    await Promise.all(paths.guards.map(target => fs.promises.writeFile(target, guard)));
    return;
  }
  if (type === 'same-generation-divergent-head') {
    await fs.promises.writeFile(paths.guards[0], canonicalizeJCS(checksummed({
      ...guardBase,
      generation: snapshot.generation,
      head_hash: 'b'.repeat(64),
    })));
  }
}

function ioError(code, message = code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function wrapHandle(handle, overrides = {}) {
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

function faultingProvisionFs(stateDir, stage, code) {
  let failures = 0;
  const shouldFail = () => {
    failures += 1;
    return failures === 1;
  };
  return {
    fsPromises: new Proxy(fs.promises, {
      get(target, property) {
        if (property === 'open') {
          return async (targetPath, ...args) => {
            const pathText = String(targetPath);
            const isTemporary = pathText.includes('.tmp-');
            const isDirectory = !isTemporary && (
              pathText === path.dirname(stateDir)
              || pathText === stateDir
              || pathText === path.join(stateDir, 'ledger')
              || pathText === path.join(stateDir, 'checkpoints')
            );
            if (stage === 'parent-open' && isDirectory && shouldFail()) {
              throw ioError(code, `${stage} injected`);
            }
            const handle = await target.open(targetPath, ...args);
            if (stage === 'write' && isTemporary) {
              return wrapHandle(handle, {
                writeFile: async (...writeArgs) => {
                  if (shouldFail()) throw ioError(code, `${stage} injected`);
                  return handle.writeFile(...writeArgs);
                },
              });
            }
            if (stage === 'file-fsync' && isTemporary) {
              return wrapHandle(handle, {
                sync: async () => {
                  if (shouldFail()) throw ioError(code, `${stage} injected`);
                  return handle.sync();
                },
              });
            }
            if (stage === 'parent-fsync' && isDirectory) {
              return wrapHandle(handle, {
                sync: async () => {
                  if (shouldFail()) throw ioError(code, `${stage} injected`);
                  return handle.sync();
                },
              });
            }
            return handle;
          };
        }
        if (property === 'rename' && stage === 'rename') {
          return async (...args) => {
            if (shouldFail()) throw ioError(code, `${stage} injected`);
            return target.rename(...args);
          };
        }
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    failures: () => failures,
  };
}

describe('FileMutationStateStore persistence and recovery', () => {
  let root;
  let stateDir;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chatcc-file-mutation-'));
    stateDir = path.join(root, 'receipts');
    await authorizeFirstUpgrade(stateDir);
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  test('requires explicit provisioning and refuses silent reprovision for the same identity', async () => {
    await expect(FileMutationStateStore.open(storeOptions(stateDir)))
      .rejects.toMatchObject({ code: 'FILE_MUTATION_STATE_UNPROVISIONED' });

    const provisioned = await FileMutationStateStore.provision(storeOptions(stateDir));
    expect(provisioned.snapshot()).toEqual(expect.objectContaining({
      generation: 0,
      status: 'ready',
      receipt_domain_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    }));
    await provisioned.close();

    const reopened = await FileMutationStateStore.provision(storeOptions(stateDir));
    expect(reopened.snapshot().receipt_domain_id).toBe(provisioned.snapshot().receipt_domain_id);
    await reopened.close();

    const paths = FileMutationStateStore.paths(stateDir);
    await fs.promises.rm(stateDir, { recursive: true, force: true });
    await expect(FileMutationStateStore.provision(storeOptions(stateDir)))
      .rejects.toMatchObject({ code: FILE_MUTATION_STATE_CORRUPT });
    expect(fs.existsSync(paths.identity)).toBe(true);
  });

  test.each([
    'authorization',
    'ledger',
    'index',
    'manifest',
    'guard-main',
    'guard-backup',
    'guard-third',
    'identity',
    'identity-commit',
    'binding',
  ])('provisioning is restart-safe after the %s durable stage', async stage => {
    let injected = false;
    await expect(FileMutationStateStore.provision(storeOptions(stateDir, {
      faultInjector(current, phase) {
        if (!injected && current === `provision:${stage}` && phase === 'after') {
          injected = true;
          const error = new Error(`crash after ${stage}`);
          error.simulatedCrash = true;
          throw error;
        }
      },
    }))).rejects.toThrow(`crash after ${stage}`);

    try {
      const recovered = await FileMutationStateStore.open(storeOptions(stateDir));
      expect(recovered.snapshot().generation).toBe(0);
      await recovered.close();
    } catch (error) {
      expect(error.code).toBe('FILE_MUTATION_STATE_UNPROVISIONED');
      const reprovisioned = await FileMutationStateStore.provision(storeOptions(stateDir));
      expect(reprovisioned.snapshot().generation).toBe(0);
      await reprovisioned.close();
    }
  });

  test.each([
    ['temporary write', 'write', 'EIO'],
    ['file fsync', 'file-fsync', 'EACCES'],
    ['atomic rename', 'rename', 'EIO'],
    ['parent directory open', 'parent-open', 'EACCES'],
    ['parent directory fsync', 'parent-fsync', 'EIO'],
  ])('provision retries a transient %s failure and leaves no temp files', async (
    _label,
    stage,
    code
  ) => {
    const injected = faultingProvisionFs(stateDir, stage, code);
    const store = await FileMutationStateStore.provision(storeOptions(stateDir, {
      fsPromises: injected.fsPromises,
      writeAttempts: 3,
    }));
    expect(injected.failures()).toBeGreaterThanOrEqual(1);
    expect(store.snapshot().status).toBe('ready');
    await store.close();
    const leftovers = (await fs.promises.readdir(root, { recursive: true }))
      .filter(item => String(item).includes('.tmp-'));
    expect(leftovers).toEqual([]);
  });

  test.each(['intent', 'applied_witness', 'receipt'])(
    '%s transition survives every metadata sub-commit cut',
    async type => {
      const stages = ['ledger', 'index', 'manifest', 'guard-main', 'guard-backup', 'guard-third'];
      for (const stage of stages) {
        const isolated = path.join(root, `${type}-${stage}`);
        await authorizeFirstUpgrade(isolated);
        let store = await FileMutationStateStore.provision(storeOptions(isolated));
        await store.close();
        let injected = false;
        store = await FileMutationStateStore.open(storeOptions(isolated, {
          faultInjector(current, phase) {
            if (!injected && current === `${type}:${stage}` && phase === 'after') {
              injected = true;
              const error = new Error(`SIGKILL:${type}:${stage}`);
              error.simulatedCrash = true;
              throw error;
            }
          },
        }));
        const op = operation(1);
        if (type !== 'intent') await store.appendIntent(op);
        if (type === 'receipt') {
          await store.appendAppliedWitness(op.operation_key, witness(op));
        }
        const action = type === 'intent'
          ? store.appendIntent(op)
          : type === 'applied_witness'
            ? store.appendAppliedWitness(op.operation_key, witness(op))
            : store.appendReceipt(op.operation_key, result(1));
        await expect(action).rejects.toThrow(`SIGKILL:${type}:${stage}`);
        await store.close({ discardPending: true });

        const recovered = await FileMutationStateStore.open(storeOptions(isolated));
        const recoveredOperation = recovered.getOperation(op.operation_key);
        expect(recoveredOperation.state).toBe(type === 'intent' ? 'intent' : 'receipt');
        expect(recovered.snapshot().guards).toEqual([
          recovered.snapshot().generation,
          recovered.snapshot().generation,
          recovered.snapshot().generation,
        ]);
        await recovered.close();
      }
    }
  );

  test('truncates only a partial EOF frame', async () => {
    const store = await FileMutationStateStore.provision(storeOptions(stateDir));
    await store.appendIntent(operation(1));
    const ledger = store.snapshot().ledger_paths.at(-1);
    await store.close();
    await fs.promises.appendFile(ledger, Buffer.from([0, 0, 0, 0, 0]));

    const recovered = await FileMutationStateStore.open(storeOptions(stateDir));
    expect(recovered.getOperation('domain:1').state).toBe('intent');
    expect(recovered.snapshot().partial_tail_truncated).toBe(true);
    await recovered.close();
  });

  test.each([
    'complete-frame',
    'broken-chain',
    'deleted-receipt-frame',
    'guard-ahead',
    'guard-rollback',
    'same-generation-divergent-head',
    'old-ledger-snapshot',
    'deleted-ledger-segment',
  ])('fails closed for %s corruption', async corruption => {
    const store = await FileMutationStateStore.provision(storeOptions(stateDir));
    const op = operation(1);
    await store.appendIntent(op);
    if (['deleted-receipt-frame', 'guard-rollback'].includes(corruption)) {
      await store.appendAppliedWitness('domain:1', witness(op));
      await store.appendReceipt('domain:1', result(1));
    }
    const before = store.snapshot();
    await store.close();
    await injectCorruption(stateDir, corruption, before);
    await expect(FileMutationStateStore.open(storeOptions(stateDir)))
      .rejects.toMatchObject({ code: FILE_MUTATION_STATE_CORRUPT });
  });

  test('rebuilds missing or damaged derived index and manifest from ledger and guards', async () => {
    let store = await FileMutationStateStore.provision(storeOptions(stateDir));
    await store.appendIntent(operation(1));
    const paths = FileMutationStateStore.paths(stateDir);
    await store.close();
    await fs.promises.rm(paths.index, { force: true });
    await fs.promises.writeFile(paths.manifest, '{damaged');

    store = await FileMutationStateStore.open(storeOptions(stateDir));
    expect(store.getOperation('domain:1').state).toBe('intent');
    expect(store.snapshot().generation).toBe(1);
    await store.close();
  });

  test('serializes concurrent generations and an old operation cannot overwrite a newer state', async () => {
    const store = await FileMutationStateStore.provision(storeOptions(stateDir));
    const operations = Array.from({ length: 20 }, (_, index) => operation(index + 1));
    await Promise.all(operations.map(item => store.appendIntent(item)));
    expect(store.snapshot().generation).toBe(20);
    expect(store.snapshot().record_count).toBe(20);
    await store.close();

    const recovered = await FileMutationStateStore.open(storeOptions(stateDir));
    expect(operations.every(item => recovered.getOperation(item.operation_key)?.state === 'intent'))
      .toBe(true);
    await recovered.close();
  });

  test('witness recovery appends an exact receipt without reapplying a project mutation', async () => {
    let store = await FileMutationStateStore.provision(storeOptions(stateDir));
    const op = operation(1);
    await store.appendIntent(op);
    await store.appendAppliedWitness(op.operation_key, witness(op));
    await store.close();

    store = await FileMutationStateStore.open(storeOptions(stateDir));
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'receipt',
      result: result(1).result,
    }));
    expect(store.snapshot().generation).toBe(3);
    await store.close();
  });

  test('checkpoint capacity planner proves the frozen worst case fits 734 parts', () => {
    const worstCase = Array.from({ length: 11000 }, () => 32768);
    const plan = planCheckpointParts(worstCase);
    expect(plan.total_entry_bytes).toBe(360448000);
    expect(plan.part_count).toBe(734);
    expect(plan.part_count).toBeLessThanOrEqual(768);
    expect(plan.parts.every(bytes => bytes <= 491520)).toBe(true);
  });

  test('segmented checkpoint preserves exact receipts and pending intents after old segment deletion', async () => {
    let store = await FileMutationStateStore.provision(storeOptions(stateDir));
    for (let index = 1; index <= 6; index += 1) {
      const op = operation(index);
      await store.appendIntent(op);
      if (index <= 4) {
        await store.appendAppliedWitness(op.operation_key, witness(op));
        await store.appendReceipt(op.operation_key, result(index));
      }
    }
    const checkpoint = await store.createCheckpoint({ targetPartBytes: 1400 });
    expect(checkpoint.part_count).toBeGreaterThan(1);
    expect(checkpoint.old_segments_deleted).toBe(true);
    await store.close();

    store = await FileMutationStateStore.open(storeOptions(stateDir));
    expect(store.getOperation('domain:1')).toEqual(expect.objectContaining({
      state: 'receipt',
      result: result(1).result,
    }));
    expect(store.getOperation('domain:6')).toEqual(expect.objectContaining({
      state: 'intent',
      intent: operation(6).intent,
    }));
    expect(store.snapshot().active_checkpoint.checkpoint_id).toBe(checkpoint.checkpoint_id);
    await store.close();
  });

  test('transient writes retry without unhandled promises, timers, or temporary files', async () => {
    let failures = 0;
    const unhandled = [];
    const listener = error => unhandled.push(error);
    process.on('unhandledRejection', listener);
    try {
      const store = await FileMutationStateStore.provision(storeOptions(stateDir, {
        writeAttempts: 3,
        faultInjector(stage, phase) {
          if (stage === 'intent:index' && phase === 'before' && failures < 2) {
            failures += 1;
            const error = new Error('transient EIO');
            error.code = 'EIO';
            throw error;
          }
        },
      }));
      await expect(store.appendIntent(operation(1))).resolves.toBeDefined();
      await store.close();
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(FileMutationStateStore.debugActiveRetryTimers()).toBe(0);
      const leftovers = (await fs.promises.readdir(root, { recursive: true }))
        .filter(item => String(item).includes('.tmp-'));
      expect(leftovers).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});
