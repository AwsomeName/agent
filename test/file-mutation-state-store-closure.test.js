const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  FileMutationStateStore,
  FILE_MUTATION_STATE_CORRUPT,
  planFileMutationAdmission,
} = require('../src/file-mutation-state-store');
const {
  buildFileMutationFingerprint,
  canonicalizeJCS,
} = require('../src/file-mutation-fingerprint');

const AGENT_ID = 'agent_file_mutation_closure';
const AGENT_HASH = crypto.createHash('sha256').update(AGENT_ID).digest('hex');

function checksummed(value) {
  return {
    ...value,
    checksum: crypto.createHash('sha256').update(canonicalizeJCS(value)).digest('hex'),
  };
}

async function writeFirstUpgradeBinding(bindingPath, authorizationID = crypto.randomUUID()) {
  await fs.promises.writeFile(bindingPath, canonicalizeJCS(checksummed({
    version: 1,
    agent_id_hash: AGENT_HASH,
    status: 'first_upgrade_authorized',
    provision_authorization_id: authorizationID,
  })), { mode: 0o600 });
}

function operation(seed, overrides = {}) {
  const createdAt = 1774347609970 + seed;
  return {
    operation_key: `domain:${seed}`,
    authorization_domain_hash: crypto.createHash('sha256').update(`auth:${seed}`).digest('hex'),
    operation_id: `019d1f5b-e77${(seed + 2) % 10}-7fe2-8588-${String(seed).padStart(12, '0')}`,
    operation_created_at: createdAt,
    operation_expires_at: createdAt + 86400000,
    fingerprint_v: 1,
    fingerprint_sha256: crypto.createHash('sha256').update(`fingerprint:${seed}`).digest('hex'),
    fingerprint: {
      operation: 'delete',
      path: `item-${seed}`,
      recursive: false,
    },
    intent: { pre_state: { exists: true, identity: `inode-${seed}` } },
    witness_contract_v: 1,
    ...overrides,
  };
}

function terminalResult(seed) {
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

function operationFor(kind, seed = 1, overrides = {}) {
  const base = operation(seed);
  const hash = crypto.createHash('sha256').update(`content:${seed}`).digest('hex');
  const previous = crypto.createHash('sha256').update(`previous:${seed}`).digest('hex');
  const fingerprints = {
    write: {
      operation: 'write',
      path: `item-${seed}`,
      total_bytes: 12,
      content_sha256: hash,
      expected_sha256: previous,
    },
    create_file: {
      operation: 'create_file',
      path: `item-${seed}`,
      total_bytes: 12,
      content_sha256: hash,
    },
    create_directory: {
      operation: 'create_directory',
      path: `directory-${seed}`,
    },
    rename: {
      operation: 'rename',
      source_path: `source-${seed}`,
      destination_path: `destination-${seed}`,
    },
    delete: {
      operation: 'delete',
      path: `item-${seed}`,
      recursive: false,
    },
  };
  return {
    ...base,
    fingerprint: fingerprints[kind],
    ...overrides,
  };
}

function terminalResultFor(op, options = {}) {
  const operationName = op.fingerprint.operation;
  const identity = options.postIdentity || `inode-${op.operation_key.split(':').at(-1)}`;
  const kind = options.kind || 'file';
  switch (operationName) {
    case 'write':
      return {
        response_type: 'file_write_response',
        status: 'ok',
        disk_state: options.diskState || 'changed',
        result: {
          operation: 'write',
          path: op.fingerprint.path,
          size: op.fingerprint.total_bytes,
          sha256: op.fingerprint.content_sha256,
          previous_sha256: op.fingerprint.expected_sha256,
        },
        postState: {
          target: {
            exists: true,
            kind: 'file',
            post_identity: identity,
            size: op.fingerprint.total_bytes,
            sha256: op.fingerprint.content_sha256,
          },
        },
      };
    case 'create_file':
      return {
        response_type: 'file_create_response',
        status: 'ok',
        disk_state: options.diskState || 'changed',
        result: {
          operation: 'create',
          path: op.fingerprint.path,
          kind: 'file',
          size: op.fingerprint.total_bytes,
          sha256: op.fingerprint.content_sha256,
        },
        postState: {
          target: {
            exists: true,
            kind: 'file',
            post_identity: identity,
            size: op.fingerprint.total_bytes,
            sha256: op.fingerprint.content_sha256,
          },
        },
      };
    case 'create_directory':
      return {
        response_type: 'file_create_response',
        status: 'ok',
        disk_state: options.diskState || 'changed',
        result: {
          operation: 'create',
          path: op.fingerprint.path,
          kind: 'directory',
        },
        postState: {
          target: {
            exists: true,
            kind: 'directory',
            post_identity: identity,
          },
        },
      };
    case 'rename':
      return {
        response_type: 'file_rename_response',
        status: 'ok',
        disk_state: options.diskState || 'changed',
        result: {
          operation: 'rename',
          source_path: op.fingerprint.source_path,
          destination_path: op.fingerprint.destination_path,
          kind,
        },
        postState: {
          source: { exists: false, kind: 'missing' },
          destination: kind === 'file'
            ? {
              exists: true,
              kind: 'file',
              post_identity: identity,
              size: 12,
              sha256: crypto.createHash('sha256').update(`renamed:${identity}`).digest('hex'),
            }
            : {
              exists: true,
              kind: 'directory',
              post_identity: identity,
            },
        },
      };
    case 'delete':
      return {
        ...terminalResult(Number(op.operation_key.split(':').at(-1))),
        status: 'ok',
        disk_state: options.diskState || 'changed',
        postState: {
          target: { exists: false, kind: 'missing' },
        },
      };
    default:
      throw new Error(`Unsupported test operation: ${operationName}`);
  }
}

function witnessFor(op, options = {}) {
  const terminal = terminalResultFor(op, options);
  const status = options.status || (terminal.disk_state === 'unknown' ? 'error' : 'ok');
  const operationName = op.fingerprint.operation;
  const durabilityFields = ['write', 'create_file'].includes(operationName)
    ? { file_fsync: 'ok', parent_fsync: 'ok' }
    : operationName === 'rename'
      ? { source_parent_fsync: 'ok', destination_parent_fsync: 'ok' }
      : { parent_fsync: 'ok' };
  const durability = terminal.disk_state === 'unknown'
    ? {
      ...durabilityFields,
      [Object.keys(durabilityFields)[0]]: 'failed',
      error_code: 'EIO',
      error_message: 'durability not confirmed',
    }
    : durabilityFields;
  return {
    witness_v: 1,
    authorization_domain_hash: op.authorization_domain_hash,
    operation_id: op.operation_id,
    fingerprint_v: op.fingerprint_v,
    fingerprint_sha256: op.fingerprint_sha256,
    operation: op.fingerprint.operation,
    response_type: terminal.response_type,
    status,
    disk_state: terminal.disk_state,
    post_state: terminal.postState,
    durability_evidence: durability,
    ...(status === 'ok'
      ? { result: terminal.result }
      : {
        code: options.code || 'FILE_FSYNC_FAILED',
        message: options.message || 'The mutation completed but durability was not confirmed.',
        retryable: options.retryable ?? false,
      }),
    ...(options.witnessOverrides || {}),
  };
}

function operationWithAdmissionEntrySize(seed, targetBytes, operationName = 'delete') {
  const op = operationFor(operationName, seed, {
    intent: { pre_state: { padding: '' } },
  });
  const baseSize = planFileMutationAdmission(op).max_entry_bytes;
  op.intent.pre_state.padding = 'x'.repeat(targetBytes - baseSize);
  expect(planFileMutationAdmission(op).max_entry_bytes).toBe(targetBytes);
  return op;
}

async function makeReceipt(store, seed) {
  const op = operation(seed);
  await store.appendIntent(op);
  await store.appendAppliedWitness(op.operation_key, witnessFor(op));
  await store.appendReceipt(op.operation_key, terminalResult(seed));
}

function frameRecord(record) {
  const canonical = Buffer.from(canonicalizeJCS(record), 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(canonical.length));
  const digest = crypto.createHash('sha256').update(canonical).digest();
  return {
    bytes: Buffer.concat([length, canonical, digest]),
    head: digest.toString('hex'),
  };
}

async function rewriteCheckpointLedger(stateDir, mutator) {
  const paths = FileMutationStateStore.paths(stateDir);
  const names = (await fs.promises.readdir(paths.ledgerDir)).sort();
  const ledgerPath = path.join(paths.ledgerDir, names.at(-1));
  const ledger = await fs.promises.readFile(ledgerPath);
  const header = ledger.subarray(0, 44);
  const records = [];
  let offset = 44;
  while (offset < ledger.length) {
    const length = Number(ledger.readBigUInt64BE(offset));
    records.push(JSON.parse(ledger.subarray(offset + 8, offset + 8 + length).toString('utf8')));
    offset += 8 + length + 32;
  }
  const changed = records.map(record => JSON.parse(JSON.stringify(record)));
  mutator(changed);
  let previous = changed[0].payload.included_ledger_head;
  let finalHead = previous;
  const frames = [];
  let footerHead = '';
  for (const record of changed) {
    record.previous_head_hash = previous;
    record.payload_hash = crypto.createHash('sha256')
      .update(canonicalizeJCS(record.payload))
      .digest('hex');
    const framed = frameRecord(record);
    frames.push(framed.bytes);
    previous = framed.head;
    finalHead = framed.head;
    if (record.type === 'checkpoint_footer') footerHead = framed.head;
  }
  await fs.promises.writeFile(ledgerPath, Buffer.concat([header, ...frames]));

  const marker = JSON.parse(await fs.promises.readFile(paths.identity, 'utf8'));
  const guard = canonicalizeJCS(checksummed({
    version: 1,
    agent_id_hash: marker.agent_id_hash,
    receipt_domain_id: marker.receipt_domain_id,
    generation: changed.at(-1).generation,
    head_hash: finalHead,
  }));
  await Promise.all(paths.guards.map(target => fs.promises.writeFile(target, guard)));

  const manifest = JSON.parse(await fs.promises.readFile(paths.manifest, 'utf8'));
  delete manifest.checksum;
  manifest.generation = changed.at(-1).generation;
  manifest.head_hash = finalHead;
  manifest.active_checkpoint.footer_hash = footerHead;
  await fs.promises.writeFile(paths.manifest, canonicalizeJCS(checksummed(manifest)));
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

function ledgerFailureFs(stage, code) {
  let armed = false;
  return {
    arm() {
      armed = true;
    },
    fsPromises: new Proxy(fs.promises, {
      get(target, property) {
        if (property !== 'open') {
          const value = target[property];
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return async (targetPath, ...args) => {
          const handle = await target.open(targetPath, ...args);
          if (!armed || !/ledger-\d+\.bin$/.test(String(targetPath))) return handle;
          armed = false;
          if (stage === 'fsync') {
            return wrapHandle(handle, {
              sync: async () => {
                await handle.sync();
                const error = new Error('ledger fsync failed after write');
                error.code = code;
                throw error;
              },
            });
          }
          return wrapHandle(handle, {
            close: async () => {
              await handle.close();
              const error = new Error('ledger close failed after write');
              error.code = code;
              throw error;
            },
          });
        };
      },
    }),
  };
}

describe('FileMutationStateStore closure regressions', () => {
  let root;
  let stateDir;
  let bindingPath;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chatcc-file-mutation-closure-'));
    stateDir = path.join(root, 'receipts');
    bindingPath = path.join(root, 'agent-credential-file-mutation.json');
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  test('first provision requires explicit credential authorization', async () => {
    await expect(FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    })).rejects.toMatchObject({ code: 'FILE_MUTATION_STATE_UNPROVISIONED' });

    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    expect(JSON.parse(await fs.promises.readFile(bindingPath, 'utf8'))).toEqual(
      expect.objectContaining({
        status: 'active',
        receipt_domain_id: store.snapshot().receipt_domain_id,
      })
    );
    await store.close();
  });

  test('deleted identity marker cannot reprovision a fixed active identity or lose its receipt', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    await makeReceipt(store, 1);
    const snapshot = store.snapshot();
    const ledgerHash = crypto.createHash('sha256')
      .update(await fs.promises.readFile(snapshot.ledger_paths[0]))
      .digest('hex');
    const paths = FileMutationStateStore.paths(stateDir);
    await store.close();
    await fs.promises.rm(paths.identity, { force: true });

    await expect(FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    })).rejects.toMatchObject({ code: FILE_MUTATION_STATE_CORRUPT });
    expect(crypto.createHash('sha256')
      .update(await fs.promises.readFile(snapshot.ledger_paths[0]))
      .digest('hex')).toBe(ledgerHash);
  });

  test('deleting every receipt-state file remains corrupt while credential binding is active', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const paths = FileMutationStateStore.paths(stateDir);
    await store.close();
    await fs.promises.rm(stateDir, { recursive: true, force: true });
    await fs.promises.rm(paths.identity, { force: true });
    await Promise.all(paths.guards.map(target => fs.promises.rm(target, { force: true })));

    await expect(FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    })).rejects.toMatchObject({ code: FILE_MUTATION_STATE_CORRUPT });
  });

  test('rolling an active binding back to first-upgrade authorization preserves its domain', async () => {
    const firstBinding = crypto.randomUUID();
    await writeFirstUpgradeBinding(bindingPath, firstBinding);
    const originalBinding = await fs.promises.readFile(bindingPath);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    await makeReceipt(store, 1);
    const domainID = store.snapshot().receipt_domain_id;
    await store.close();
    await fs.promises.writeFile(bindingPath, originalBinding, { mode: 0o600 });

    store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    expect(store.snapshot().receipt_domain_id).toBe(domainID);
    expect(store.getOperation('domain:1').state).toBe('receipt');
    await store.close();
  });

  test('binding rollback plus a deleted identity marker cannot erase activated state', async () => {
    const authorizationID = crypto.randomUUID();
    await writeFirstUpgradeBinding(bindingPath, authorizationID);
    const originalBinding = await fs.promises.readFile(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    await makeReceipt(store, 1);
    const paths = FileMutationStateStore.paths(stateDir);
    const ledgerHash = crypto.createHash('sha256')
      .update(await fs.promises.readFile(store.snapshot().ledger_paths[0]))
      .digest('hex');
    await store.close();
    await fs.promises.writeFile(bindingPath, originalBinding, { mode: 0o600 });
    await fs.promises.rm(paths.identity, { force: true });

    await expect(FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    })).rejects.toMatchObject({ code: FILE_MUTATION_STATE_CORRUPT });
    expect(crypto.createHash('sha256')
      .update(await fs.promises.readFile(
        (await fs.promises.readdir(paths.ledgerDir)).map(name => (
          path.join(paths.ledgerDir, name)
        )).sort().at(-1)
      ))
      .digest('hex')).toBe(ledgerHash);
  });

  test('a complete generation-zero identity fragment resumes the same provision domain', async () => {
    const authorizationID = crypto.randomUUID();
    await writeFirstUpgradeBinding(bindingPath, authorizationID);
    let injected = false;
    await expect(FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
      faultInjector(stage, phase) {
        if (!injected && stage === 'provision:identity' && phase === 'after') {
          injected = true;
          const error = new Error('crash before credential binding activation');
          error.simulatedCrash = true;
          throw error;
        }
      },
    })).rejects.toThrow('crash before credential binding activation');
    const marker = JSON.parse(await fs.promises.readFile(
      FileMutationStateStore.paths(stateDir).identity,
      'utf8'
    ));

    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    expect(store.snapshot().receipt_domain_id).toBe(marker.receipt_domain_id);
    await store.close();
  });

  test('receipt after an active checkpoint survives two consecutive restarts', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    await makeReceipt(store, 1);
    await store.createCheckpoint({ targetPartBytes: 1400 });
    await makeReceipt(store, 2);
    const expected = store.snapshot();
    await store.close();

    store = await FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    expect(store.getOperation('domain:1').state).toBe('receipt');
    expect(store.getOperation('domain:2')).toEqual(expect.objectContaining({
      state: 'receipt',
      result: terminalResult(2).result,
    }));
    expect(store.snapshot()).toEqual(expect.objectContaining({
      generation: expected.generation,
      head_hash: expected.head_hash,
    }));
    await store.close();

    store = await FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    expect(store.getOperation('domain:2').state).toBe('receipt');
    expect(store.snapshot().generation).toBe(expected.generation);
    await store.close();
  });

  test.each([
    ['fsync', 'EIO'],
    ['close', 'EACCES'],
  ])('ledger %s failure after frame write requires recovery before another generation', async (
    stage,
    code
  ) => {
    await writeFirstUpgradeBinding(bindingPath);
    const injected = ledgerFailureFs(stage, code);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
      fsPromises: injected.fsPromises,
    });
    injected.arm();
    await expect(store.appendIntent(operation(1))).rejects.toMatchObject({ code });
    expect(store.snapshot().status).toBe('recovery_required');
    await expect(store.appendIntent(operation(2))).rejects.toMatchObject({
      code: FILE_MUTATION_STATE_CORRUPT,
    });
    await store.close();

    store = await FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    expect(store.getOperation('domain:1').state).toBe('intent');
    expect(store.getOperation('domain:2')).toBeUndefined();
    expect(store.snapshot().generation).toBe(1);
    await store.close();
  });

  test('pending and protected receipt limits are enforced before another intent is persisted', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
      maxPendingIntents: 1,
      maxProtectedReceipts: 1,
    });
    const op = operation(1);
    await store.appendIntent(op);
    await expect(store.appendIntent(operation(2))).rejects.toMatchObject({
      code: 'FILE_MUTATION_FAILED',
    });
    expect(store.snapshot().generation).toBe(1);
    await store.appendAppliedWitness('domain:1', witnessFor(op));
    await store.appendReceipt('domain:1', terminalResult(1));
    await expect(store.appendIntent(operation(2))).rejects.toMatchObject({
      code: 'FILE_MUTATION_FAILED',
    });
    await store.close();
  });

  test('each pending intent reserves terminal receipt capacity before mutation can begin', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
      maxPendingIntents: 2,
      maxProtectedReceipts: 1,
    });
    const op = operation(1);
    await store.appendIntent(op);
    await expect(store.appendIntent(operation(2))).rejects.toMatchObject({
      code: 'FILE_MUTATION_FAILED',
    });
    expect(store.snapshot().generation).toBe(1);
    await store.appendAppliedWitness('domain:1', witnessFor(op));
    await store.appendReceipt('domain:1', terminalResult(1));
    expect([...store.operations.values()].filter(item => item.state === 'receipt')).toHaveLength(1);
    await store.close();
  });

  test('recovery rejects an older state that overcommitted terminal receipt capacity', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
      maxPendingIntents: 2,
      maxProtectedReceipts: 2,
    });
    await store.appendIntent(operation(1));
    await store.appendIntent(operation(2));
    await store.close();

    await expect(FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
      maxPendingIntents: 2,
      maxProtectedReceipts: 1,
    })).rejects.toMatchObject({ code: FILE_MUTATION_STATE_CORRUPT });
  });

  test('an operation that cannot fit a 32 KiB checkpoint entry is rejected before persistence', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    await expect(store.appendIntent(operation(1, {
      intent: { pre_state: { evidence: 'x'.repeat(33000) } },
    }))).rejects.toMatchObject({ code: 'FILE_INVALID_REQUEST' });
    expect(store.snapshot().generation).toBe(0);
    await store.close();
  });

  test('intent admission rejects a witness-plus-result combination that cannot be checkpointed', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operation(1, {
      intent: { pre_state: { evidence: 'p'.repeat(31000) } },
    });

    await expect(store.appendIntent(op)).rejects.toMatchObject({
      code: 'FILE_INVALID_REQUEST',
    });
    expect(store.snapshot().generation).toBe(0);
    await store.close();
  });

  test('checkpoint admission accepts 32,768 bytes and rejects 32,769 bytes before persistence', async () => {
    for (const [targetBytes, accepted] of [[32768, true], [32769, false]]) {
      const targetStateDir = path.join(root, `boundary-${targetBytes}`);
      const targetBinding = path.join(root, `boundary-${targetBytes}-binding.json`);
      await writeFirstUpgradeBinding(targetBinding);
      const store = await FileMutationStateStore.provision({
        stateDir: targetStateDir,
        agentID: AGENT_ID,
        identityBindingPath: targetBinding,
      });
      const op = operationWithAdmissionEntrySize(
        targetBytes - 32000,
        targetBytes
      );
      const admission = planFileMutationAdmission(op);
      const action = store.appendIntent(op);
      if (accepted) {
        await expect(action).resolves.toEqual(expect.objectContaining({ generation: 1 }));
        await expect(store.appendAppliedWitness(
          op.operation_key,
          admission.maximum_witness
        )).resolves.toEqual(expect.objectContaining({ generation: 2 }));
        await expect(store.appendReceipt(op.operation_key)).resolves.toEqual(
          expect.objectContaining({ generation: 3 })
        );
      } else {
        await expect(action).rejects.toMatchObject({ code: 'FILE_INVALID_REQUEST' });
        expect(store.snapshot().generation).toBe(0);
      }
      await store.close();
    }
  });

  test('admission accounts for worst-case JCS escaping in every accepted dynamic witness', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operationWithAdmissionEntrySize(1, 32768, 'write');
    const admission = planFileMutationAdmission(op);
    const escapedWitness = JSON.parse(JSON.stringify(admission.maximum_witness));
    escapedWitness.post_state.target.post_identity = '\u0000'.repeat(512);
    escapedWitness.durability_evidence.error_message = '\\'.repeat(512);
    expect(Buffer.byteLength(escapedWitness.post_state.target.post_identity, 'utf8')).toBe(512);
    expect(Buffer.byteLength(escapedWitness.durability_evidence.error_message, 'utf8')).toBe(512);

    await expect(store.appendIntent(op)).resolves.toEqual(
      expect.objectContaining({ generation: 1 })
    );
    await expect(store.appendAppliedWitness(op.operation_key, escapedWitness)).resolves.toEqual(
      expect.objectContaining({ generation: 2 })
    );
    await store.close();
  });

  test.each([
    ['backslash', '\\'.repeat(512)],
    ['quote', '"'.repeat(512)],
    ['newline', '\n'.repeat(512)],
    ['control', '\u0000'.repeat(512)],
    ['multibyte Unicode', `${'界'.repeat(170)}ab`],
  ])('JCS admission accepts a maximum-byte %s witness value after intent', async (
    label,
    dynamicValue
  ) => {
    expect(Buffer.byteLength(dynamicValue, 'utf8')).toBe(512);
    const targetStateDir = path.join(root, `jcs-${label.replaceAll(' ', '-')}`);
    const targetBinding = path.join(root, `jcs-${label.replaceAll(' ', '-')}-binding.json`);
    await writeFirstUpgradeBinding(targetBinding);
    const store = await FileMutationStateStore.provision({
      stateDir: targetStateDir,
      agentID: AGENT_ID,
      identityBindingPath: targetBinding,
    });
    const op = operationWithAdmissionEntrySize(1, 32768, 'write');
    const witness = JSON.parse(JSON.stringify(planFileMutationAdmission(op).maximum_witness));
    witness.post_state.target.post_identity = dynamicValue;
    witness.durability_evidence.error_message = dynamicValue;

    await store.appendIntent(op);
    await expect(store.appendAppliedWitness(op.operation_key, witness)).resolves.toEqual(
      expect.objectContaining({ generation: 2 })
    );
    await expect(store.appendReceipt(op.operation_key)).resolves.toEqual(
      expect.objectContaining({ generation: 3 })
    );
    await store.close();
  });

  test('deterministic pre-mutation failure persists a replayable receipt without witness', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operationFor('write', 1);
    const failure = {
      response_type: 'file_write_response',
      status: 'error',
      disk_state: 'unchanged',
      code: 'FILE_CONTENT_CONFLICT',
      message: 'The file changed before this operation was applied.',
      retryable: false,
    };
    await store.appendIntent(op);
    await expect(store.appendReceipt(op.operation_key, failure)).resolves.toEqual(
      expect.objectContaining({ generation: 2, type: 'receipt' })
    );
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'receipt',
      ...failure,
    }));
    await store.close();

    store = await FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    await expect(store.appendReceipt(op.operation_key, failure)).resolves.toEqual(
      expect.objectContaining({ generation: 2, replayed: true })
    );
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining(failure));
    await store.close();
  });

  test.each([
    ['FILE_CONTENT_CONFLICT', 'write'],
    ['FILE_ALREADY_EXISTS', 'create_file'],
    ['FILE_RENAME_UNSUPPORTED', 'rename'],
  ])('%s is a deterministic no-witness terminal receipt', async (code, operationName) => {
    const targetStateDir = path.join(root, `deterministic-${code}`);
    const targetBinding = path.join(root, `deterministic-${code}-binding.json`);
    await writeFirstUpgradeBinding(targetBinding);
    let store = await FileMutationStateStore.provision({
      stateDir: targetStateDir,
      agentID: AGENT_ID,
      identityBindingPath: targetBinding,
    });
    const op = operationFor(operationName, 1);
    const failure = {
      response_type: operationName === 'rename'
        ? 'file_rename_response'
        : operationName === 'create_file'
          ? 'file_create_response'
          : 'file_write_response',
      status: 'error',
      disk_state: 'unchanged',
      code,
      message: `Stable ${code} result`,
      retryable: false,
    };
    await store.appendIntent(op);
    await store.appendReceipt(op.operation_key, failure);
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'receipt',
      ...failure,
    }));
    expect(store.getOperation(op.operation_key)).not.toHaveProperty('result');
    await store.close();

    for (let restart = 0; restart < 2; restart += 1) {
      store = await FileMutationStateStore.open({
        stateDir: targetStateDir,
        agentID: AGENT_ID,
        identityBindingPath: targetBinding,
      });
      await expect(store.appendReceipt(op.operation_key, failure)).resolves.toEqual(
        expect.objectContaining({ replayed: true, generation: 2 })
      );
      expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining(failure));
      await store.close();
    }
  });

  test('cross-device rename persists and replays an unchanged terminal receipt', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operationFor('rename', 1);
    const failure = {
      response_type: 'file_rename_response',
      status: 'error',
      disk_state: 'unchanged',
      code: 'FILE_CROSS_DEVICE_RENAME',
      message: 'Source and destination are on different filesystems.',
      retryable: false,
    };

    await store.appendIntent(op);
    await expect(store.appendReceipt(op.operation_key, failure)).resolves.toEqual(
      expect.objectContaining({ generation: 2, type: 'receipt' })
    );
    await expect(store.appendReceipt(op.operation_key, failure)).resolves.toEqual(
      expect.objectContaining({ generation: 2, replayed: true })
    );
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'receipt',
      ...failure,
    }));
    await store.close();

    for (let restart = 0; restart < 2; restart += 1) {
      store = await FileMutationStateStore.open({
        stateDir,
        agentID: AGENT_ID,
        identityBindingPath: bindingPath,
      });
      await expect(store.appendReceipt(op.operation_key, failure)).resolves.toEqual(
        expect.objectContaining({ generation: 2, replayed: true })
      );
      expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining(failure));
      await store.close();
    }
  });

  test.each([
    ['write', 'file_write_response'],
    ['create_file', 'file_create_response'],
    ['create_directory', 'file_create_response'],
    ['delete', 'file_delete_response'],
  ])('cross-device rename receipt is rejected for %s', async (operationName, responseType) => {
    const targetStateDir = path.join(root, `cross-device-${operationName}`);
    const targetBinding = path.join(root, `cross-device-${operationName}-binding.json`);
    await writeFirstUpgradeBinding(targetBinding);
    const store = await FileMutationStateStore.provision({
      stateDir: targetStateDir,
      agentID: AGENT_ID,
      identityBindingPath: targetBinding,
    });
    const op = operationFor(operationName, 1);
    await store.appendIntent(op);
    await expect(store.appendReceipt(op.operation_key, {
      response_type: responseType,
      status: 'error',
      disk_state: 'unchanged',
      code: 'FILE_CROSS_DEVICE_RENAME',
      message: 'Cross-device rename is not valid for this operation.',
      retryable: false,
    })).rejects.toMatchObject({ code: 'FILE_INVALID_REQUEST' });
    expect(store.getOperation(op.operation_key).state).toBe('intent');
    expect(store.snapshot().generation).toBe(1);
    await store.close();
  });

  test.each([
    ['changed', 'FILE_RECEIPT_PERSIST_FAILED'],
    ['unknown', 'FILE_FSYNC_FAILED'],
  ])('%s post-mutation error receipt replays exact durable witness fields', async (
    diskState,
    code
  ) => {
    const targetStateDir = path.join(root, `post-error-${diskState}`);
    const targetBinding = path.join(root, `post-error-${diskState}-binding.json`);
    await writeFirstUpgradeBinding(targetBinding);
    let store = await FileMutationStateStore.provision({
      stateDir: targetStateDir,
      agentID: AGENT_ID,
      identityBindingPath: targetBinding,
    });
    const op = operationFor('write', 1);
    const witness = witnessFor(op, {
      status: 'error',
      diskState,
      code,
      message: `Stable ${code} terminal message`,
      retryable: false,
      postIdentity: `inode-${diskState}`,
    });
    const expected = {
      response_type: witness.response_type,
      status: 'error',
      disk_state: diskState,
      code,
      message: witness.message,
      retryable: false,
    };
    await store.appendIntent(op);
    await store.appendAppliedWitness(op.operation_key, witness);
    await store.appendReceipt(op.operation_key);
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'receipt',
      ...expected,
    }));
    expect(store.getOperation(op.operation_key)).not.toHaveProperty('result');
    await store.close();

    for (let restart = 0; restart < 2; restart += 1) {
      store = await FileMutationStateStore.open({
        stateDir: targetStateDir,
        agentID: AGENT_ID,
        identityBindingPath: targetBinding,
      });
      await expect(store.appendReceipt(op.operation_key, expected)).resolves.toEqual(
        expect.objectContaining({ replayed: true, generation: 3 })
      );
      expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining(expected));
      expect(store.getOperation(op.operation_key)).not.toHaveProperty('result');
      await store.close();
    }
  });

  test('durable terminal state rejects physical request correlation fields', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operationFor('write', 1);
    await store.appendIntent(op);
    await expect(store.appendReceipt(op.operation_key, {
      response_type: 'file_write_response',
      status: 'error',
      disk_state: 'unchanged',
      code: 'FILE_CONTENT_CONFLICT',
      message: 'Stable conflict',
      retryable: false,
      request_id: 'physical-request',
      trace_id: 'physical-trace',
    })).rejects.toMatchObject({ code: 'FILE_INVALID_REQUEST' });
    expect(store.getOperation(op.operation_key).state).toBe('intent');
    await store.close();
  });

  test.each([
    ['response_type', { response_type: 'file_write_response' }],
    ['disk_state', { disk_state: 'unchanged' }],
    ['result', { result: { path: 'different', kind: 'file', deleted_entries: 1 } }],
  ])('receipt cannot replace durable witness %s', async (_field, override) => {
    await writeFirstUpgradeBinding(bindingPath);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operation(1);
    const durableWitness = witnessFor(op);
    await store.appendIntent(op);
    await store.appendAppliedWitness(op.operation_key, durableWitness);
    await expect(store.appendReceipt(op.operation_key, {
      ...terminalResult(1),
      ...override,
    })).rejects.toMatchObject({ code: 'FILE_IDEMPOTENCY_CONFLICT' });
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'applied_witness',
      witness: durableWitness,
    }));
    await store.close();

    store = await FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'receipt',
      response_type: terminalResult(1).response_type,
      disk_state: terminalResult(1).disk_state,
      result: terminalResult(1).result,
    }));
    await store.close();

    store = await FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    expect(store.getOperation(op.operation_key).result).toEqual(terminalResult(1).result);
    await store.close();
  });

  test('admitted witness contract accepts post-mutation identity observed after intent', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operationFor('write', 1);
    await store.appendIntent(op);

    await expect(store.appendAppliedWitness(
      op.operation_key,
      witnessFor(op, { postIdentity: 'inode-987654' })
    )).resolves.toEqual(expect.objectContaining({
      generation: 2,
      type: 'applied_witness',
    }));
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'applied_witness',
      witness: expect.objectContaining({
        post_state: expect.objectContaining({
          target: expect.objectContaining({
            post_identity: 'inode-987654',
          }),
        }),
      }),
    }));
    await store.close();
  });

  test.each([
    ['write', 'changed'],
    ['write', 'unknown'],
    ['create_file', 'changed'],
    ['create_file', 'unknown'],
    ['create_directory', 'changed'],
    ['create_directory', 'unknown'],
    ['rename', 'changed'],
    ['rename', 'unknown'],
    ['delete', 'changed'],
    ['delete', 'unknown'],
  ])('%s witness with %s durability derives one receipt across two restarts', async (
    operationName,
    diskState
  ) => {
    const seed = 1 + [
      'write',
      'create_file',
      'create_directory',
      'rename',
      'delete',
    ].indexOf(operationName);
    const targetStateDir = path.join(root, `${operationName}-${diskState}`);
    const targetBinding = path.join(root, `${operationName}-${diskState}-binding.json`);
    await writeFirstUpgradeBinding(targetBinding);
    let store = await FileMutationStateStore.provision({
      stateDir: targetStateDir,
      agentID: AGENT_ID,
      identityBindingPath: targetBinding,
    });
    const op = operationFor(operationName, seed);
    const durableWitness = witnessFor(op, {
      diskState,
      postIdentity: `observed-${operationName}-inode`,
    });
    const expectedReceipt = {
      response_type: durableWitness.response_type,
      status: durableWitness.status,
      disk_state: durableWitness.disk_state,
      ...(durableWitness.status === 'ok'
        ? { result: durableWitness.result }
        : {
          code: durableWitness.code,
          message: durableWitness.message,
          retryable: durableWitness.retryable,
        }),
    };

    await store.appendIntent(op);
    await expect(store.appendAppliedWitness(op.operation_key, durableWitness))
      .resolves.toEqual(expect.objectContaining({ generation: 2 }));
    await expect(store.appendReceipt(op.operation_key, expectedReceipt))
      .resolves.toEqual(expect.objectContaining({ generation: 3 }));
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'receipt',
      ...expectedReceipt,
    }));
    await store.close();

    for (let restart = 0; restart < 2; restart += 1) {
      store = await FileMutationStateStore.open({
        stateDir: targetStateDir,
        agentID: AGENT_ID,
        identityBindingPath: targetBinding,
      });
      expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
        state: 'receipt',
        ...expectedReceipt,
      }));
      expect(store.snapshot().generation).toBe(3);
      await store.close();
    }
  });

  test.each([
    'write',
    'create_file',
    'create_directory',
    'rename',
    'delete',
  ])('%s admission reserves enough space for its largest schema-valid dynamic witness', async (
    operationName
  ) => {
    const seed = 1 + [
      'write',
      'create_file',
      'create_directory',
      'rename',
      'delete',
    ].indexOf(operationName);
    const targetStateDir = path.join(root, `${operationName}-maximum-witness`);
    const targetBinding = path.join(root, `${operationName}-maximum-witness-binding.json`);
    await writeFirstUpgradeBinding(targetBinding);
    const store = await FileMutationStateStore.provision({
      stateDir: targetStateDir,
      agentID: AGENT_ID,
      identityBindingPath: targetBinding,
    });
    const op = operationFor(operationName, seed);
    const maximumWitness = witnessFor(op, {
      diskState: 'unknown',
      postIdentity: 'i'.repeat(512),
    });
    maximumWitness.durability_evidence.error_code = 'E'.repeat(64);
    maximumWitness.durability_evidence.error_message = 'm'.repeat(512);

    await expect(store.appendIntent(op)).resolves.toEqual(
      expect.objectContaining({ generation: 1 })
    );
    await expect(store.appendAppliedWitness(op.operation_key, maximumWitness)).resolves.toEqual(
      expect.objectContaining({ generation: 2 })
    );
    await expect(store.appendReceipt(op.operation_key)).resolves.toEqual(
      expect.objectContaining({ generation: 3 })
    );
    expect(store.getOperation(op.operation_key).state).toBe('receipt');
    await store.close();
  });

  test('restart before receipt derives the dynamic write result once and remains stable', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operationFor('write', 1);
    const durableWitness = witnessFor(op, {
      postIdentity: 'inode-observed-after-write',
    });
    await store.appendIntent(op);
    await store.appendAppliedWitness(op.operation_key, durableWitness);
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'applied_witness',
      witness: expect.objectContaining({
        post_state: {
          target: expect.objectContaining({
            post_identity: 'inode-observed-after-write',
          }),
        },
      }),
    }));
    expect(store.snapshot().generation).toBe(2);
    await store.close();

    store = await FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'receipt',
      response_type: durableWitness.response_type,
      disk_state: durableWitness.disk_state,
      result: durableWitness.result,
    }));
    expect(store.snapshot().generation).toBe(3);
    await store.close();

    store = await FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'receipt',
      result: durableWitness.result,
    }));
    expect(store.snapshot().generation).toBe(3);
    await store.close();
  });

  test.each([
    ['post identity', witness => {
      const target = witness.post_state.target || witness.post_state.destination;
      target.post_identity = 'i'.repeat(513);
    }],
    ['durability error code', witness => {
      witness.durability_evidence.error_code = 'E'.repeat(65);
    }],
    ['durability error message', witness => {
      witness.durability_evidence.error_message = 'm'.repeat(513);
    }],
    ['durability error code characters', witness => {
      witness.durability_evidence.error_code = 'EIO\\INJECTED';
    }],
  ])('witness schema rejects an invalid or oversized %s without advancing past intent', async (
    _label,
    mutate
  ) => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operationFor('write', 1);
    const invalidWitness = witnessFor(op, {
      diskState: 'unknown',
      postIdentity: 'valid-identity',
    });
    mutate(invalidWitness);
    await store.appendIntent(op);
    await expect(store.appendAppliedWitness(op.operation_key, invalidWitness))
      .rejects.toMatchObject({ code: 'FILE_INVALID_REQUEST' });
    expect(store.getOperation(op.operation_key).state).toBe('intent');
    expect(store.snapshot().generation).toBe(1);
    await store.close();
  });

  test.each([
    ['authorization', witness => {
      witness.authorization_domain_hash = 'a'.repeat(64);
    }],
    ['operation', witness => {
      witness.operation = 'rename';
    }],
    ['fingerprint', witness => {
      witness.fingerprint_sha256 = 'b'.repeat(64);
    }],
    ['actual content hash', witness => {
      witness.result.sha256 = 'c'.repeat(64);
      witness.post_state.target.sha256 = 'c'.repeat(64);
    }],
  ])('witness %s mismatch cannot advance or replace the durable intent', async (_label, mutate) => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operationFor('write', 1);
    const invalidWitness = witnessFor(op);
    mutate(invalidWitness);
    await store.appendIntent(op);
    await expect(store.appendAppliedWitness(op.operation_key, invalidWitness))
      .rejects.toMatchObject({ code: 'FILE_IDEMPOTENCY_CONFLICT' });
    expect(store.getOperation(op.operation_key)).toEqual(expect.objectContaining({
      state: 'intent',
      fingerprint_sha256: op.fingerprint_sha256,
    }));
    expect(store.snapshot().generation).toBe(1);
    await store.close();
  });

  test('matching receipt replay is idempotent across two restarts', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const op = operation(1);
    await store.appendIntent(op);
    await store.appendAppliedWitness(op.operation_key, witnessFor(op));
    const committed = await store.appendReceipt(op.operation_key, terminalResult(1));
    const generation = store.snapshot().generation;
    await expect(store.appendReceipt(op.operation_key, terminalResult(1))).resolves.toEqual(
      expect.objectContaining({
        generation: committed.generation,
        replayed: true,
      })
    );
    expect(store.snapshot().generation).toBe(generation);
    await store.close();

    for (let restart = 0; restart < 2; restart += 1) {
      store = await FileMutationStateStore.open({
        stateDir,
        agentID: AGENT_ID,
        identityBindingPath: bindingPath,
      });
      await expect(store.appendReceipt(op.operation_key, terminalResult(1))).resolves.toEqual(
        expect.objectContaining({ generation, replayed: true })
      );
      expect(store.snapshot().generation).toBe(generation);
      await store.close();
    }
  });

  test('receipt capacity is released only by durable cleanup after the frozen replay window', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    let store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
      maxProtectedReceipts: 1,
    });
    await makeReceipt(store, 1);
    await expect(store.appendIntent(operation(2))).rejects.toMatchObject({
      code: 'FILE_MUTATION_FAILED',
    });
    await expect(store.cleanupExpiredReceipts(
      operation(1).operation_expires_at + (30 * 86400000) + 299999
    )).resolves.toEqual(expect.objectContaining({ removed: 0 }));
    await expect(store.appendIntent(operation(2))).rejects.toMatchObject({
      code: 'FILE_MUTATION_FAILED',
    });
    const cleanup = await store.cleanupExpiredReceipts(
      operation(1).operation_expires_at + (30 * 86400000) + 300000
    );
    expect(cleanup.removed).toBe(1);
    await expect(store.appendIntent(operation(2))).resolves.toBeDefined();
    await store.close();

    store = await FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
      maxProtectedReceipts: 1,
    });
    expect(store.getOperation('domain:1')).toBeUndefined();
    expect(store.getOperation('domain:2').state).toBe('intent');
    await store.close();
  });

  test('JCS and paths reject lone Unicode surrogates', () => {
    expect(() => canonicalizeJCS({ value: '\ud800' })).toThrow(expect.objectContaining({
      code: 'FILE_INVALID_REQUEST',
    }));
    expect(() => buildFileMutationFingerprint({
      operation: 'delete',
      operation_id: '019d1f5b-e778-7fe2-8588-54f70ea92ff4',
      operation_created_at: 1774347609976,
      operation_expires_at: 1774434009976,
      overwrite: false,
      recursive: false,
      path: 'src/\udfff.txt',
    }, {
      actual_sender: 'studio-client',
      agent_id: 'agent-im-id',
      session_id: 'session',
      workspace_id: 'workspace',
    })).toThrow(expect.objectContaining({ code: 'FILE_INVALID_REQUEST' }));
  });

  test('malformed identity marker returns the stable corruption code from provision', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    const paths = FileMutationStateStore.paths(stateDir);
    await store.close();
    await fs.promises.writeFile(paths.identity, '{bad json');

    await expect(FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    })).rejects.toMatchObject({ code: FILE_MUTATION_STATE_CORRUPT });
  });

  test.each([
    ['header part_count', records => {
      records.find(record => record.type === 'checkpoint_header').payload.part_count += 1;
    }],
    ['part previous_part_hash', records => {
      records.find(record => record.type === 'checkpoint_part').payload.previous_part_hash = 'f'.repeat(64);
    }],
    ['part entries digest', records => {
      records.find(record => record.type === 'checkpoint_part').payload.part_entries_digest = 'e'.repeat(64);
    }],
    ['footer ordered hashes', records => {
      records.find(record => record.type === 'checkpoint_footer').payload.ordered_part_hashes.reverse();
    }],
    ['footer counts and total bytes', records => {
      const footer = records.find(record => record.type === 'checkpoint_footer').payload;
      footer.protected_receipt_count += 1;
      footer.total_entry_bytes += 1;
    }],
    ['footer included generation', records => {
      records.find(record => record.type === 'checkpoint_footer')
        .payload.included_through_generation += 1;
    }],
  ])('cryptographically valid checkpoint with invalid %s fails closed', async (_label, mutate) => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    await makeReceipt(store, 1);
    await store.appendIntent(operation(2));
    await store.createCheckpoint({ targetPartBytes: 700 });
    await store.close();
    await rewriteCheckpointLedger(stateDir, mutate);

    await expect(FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    })).rejects.toMatchObject({ code: FILE_MUTATION_STATE_CORRUPT });
  });

  test('active checkpoint manifest fields are required after old segments were deleted', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    await makeReceipt(store, 1);
    await store.createCheckpoint({ targetPartBytes: 700 });
    const paths = FileMutationStateStore.paths(stateDir);
    await store.close();
    const manifest = JSON.parse(await fs.promises.readFile(paths.manifest, 'utf8'));
    delete manifest.checksum;
    delete manifest.active_checkpoint.entries_digest;
    await fs.promises.writeFile(paths.manifest, canonicalizeJCS(checksummed(manifest)));

    await expect(FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    })).rejects.toMatchObject({ code: FILE_MUTATION_STATE_CORRUPT });
  });

  test('a second checkpoint strictly links to the previous active footer hash', async () => {
    await writeFirstUpgradeBinding(bindingPath);
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    await makeReceipt(store, 1);
    await store.createCheckpoint({ targetPartBytes: 700 });
    const previousFooterHash = store.snapshot().active_checkpoint.footer_hash;
    await store.appendIntent(operation(2));
    await store.createCheckpoint({ targetPartBytes: 700 });
    await store.close();

    const paths = FileMutationStateStore.paths(stateDir);
    const ledgerName = (await fs.promises.readdir(paths.ledgerDir)).sort().at(-1);
    const bytes = await fs.promises.readFile(path.join(paths.ledgerDir, ledgerName));
    const length = Number(bytes.readBigUInt64BE(44));
    const header = JSON.parse(bytes.subarray(52, 52 + length).toString('utf8'));
    expect(header.type).toBe('checkpoint_header');
    expect(header.payload.previous_checkpoint_hash).toBe(previousFooterHash);

    await rewriteCheckpointLedger(stateDir, records => {
      records.find(record => record.type === 'checkpoint_header')
        .payload.previous_checkpoint_hash = 'd'.repeat(64);
    });
    await expect(FileMutationStateStore.open({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    })).rejects.toMatchObject({ code: FILE_MUTATION_STATE_CORRUPT });
  });
});
