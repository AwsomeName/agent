const fs = require('fs');
const crypto = require('crypto');
const {
  FileMutationStateStore,
  RECEIPT_RETENTION_MS,
} = require('../../src/file-mutation-state-store');

const [, , stateDir, action, cutStage, markerPath] = process.argv;
const agentID = 'agent_file_mutation_crash_fixture';
const identityBindingPath = `${stateDir}.credential-binding.json`;

function canonicalize(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => (
    `${JSON.stringify(key)}:${canonicalize(value[key])}`
  )).join(',')}}`;
}

function ensureFirstUpgradeBinding() {
  if (fs.existsSync(identityBindingPath)) return;
  const value = {
    version: 1,
    agent_id_hash: crypto.createHash('sha256').update(agentID).digest('hex'),
    status: 'first_upgrade_authorized',
    provision_authorization_id: crypto.randomUUID(),
  };
  const checksum = crypto.createHash('sha256').update(canonicalize(value)).digest('hex');
  fs.writeFileSync(identityBindingPath, canonicalize({ ...value, checksum }), { mode: 0o600 });
}

function operation(seed) {
  return {
    operation_key: `domain:${seed}`,
    authorization_domain_hash: crypto.createHash('sha256').update(`auth:${seed}`).digest('hex'),
    operation_id: `019d1f5b-e77${seed}-7fe2-8588-${String(seed).padStart(12, '0')}`,
    operation_created_at: 1774347609968 + seed,
    operation_expires_at: 1774434009968 + seed,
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

function premutationFailure() {
  return {
    response_type: 'file_delete_response',
    status: 'error',
    disk_state: 'unchanged',
    code: 'FILE_CONTENT_CONFLICT',
    message: 'The file changed before mutation',
    retryable: false,
  };
}

function renameOperation(seed) {
  return {
    ...operation(seed),
    fingerprint: {
      operation: 'rename',
      source_path: `source-${seed}`,
      destination_path: `destination-${seed}`,
    },
  };
}

function crossDeviceRenameFailure() {
  return {
    response_type: 'file_rename_response',
    status: 'error',
    disk_state: 'unchanged',
    code: 'FILE_CROSS_DEVICE_RENAME',
    message: 'Source and destination are on different filesystems.',
    retryable: false,
  };
}

function intentRecoveryFailure(kind) {
  if (kind === 'unchanged') {
    return {
      response_type: 'file_delete_response',
      status: 'error',
      disk_state: 'unchanged',
      code: 'FILE_OPERATION_EXPIRED',
      message: 'The expired operation is proven not to have changed the target.',
      retryable: false,
    };
  }
  return {
    response_type: 'file_delete_response',
    status: 'error',
    disk_state: 'unknown',
    code: 'FILE_MUTATION_STATE_UNCERTAIN',
    message: 'The expired operation cannot prove the target state.',
    retryable: false,
  };
}

function writeOperation(seed) {
  const op = operation(seed);
  return {
    ...op,
    fingerprint: {
      operation: 'write',
      path: `item-${seed}`,
      total_bytes: 12,
      content_sha256: crypto.createHash('sha256').update(`content:${seed}`).digest('hex'),
      expected_sha256: crypto.createHash('sha256').update(`previous:${seed}`).digest('hex'),
    },
  };
}

function writeResult(seed) {
  const op = writeOperation(seed);
  return {
    response_type: 'file_write_response',
    status: 'ok',
    disk_state: 'changed',
    result: {
      operation: 'write',
      path: op.fingerprint.path,
      size: op.fingerprint.total_bytes,
      sha256: op.fingerprint.content_sha256,
      previous_sha256: op.fingerprint.expected_sha256,
    },
  };
}

function writeWitness(seed) {
  const op = writeOperation(seed);
  return {
    witness_v: 1,
    authorization_domain_hash: op.authorization_domain_hash,
    operation_id: op.operation_id,
    fingerprint_v: op.fingerprint_v,
    fingerprint_sha256: op.fingerprint_sha256,
    operation: 'write',
    ...writeResult(seed),
    post_state: {
      target: {
        exists: true,
        kind: 'file',
        post_identity: `observed-inode-${seed}`,
        size: op.fingerprint.total_bytes,
        sha256: op.fingerprint.content_sha256,
      },
    },
    durability_evidence: {
      file_fsync: 'ok',
      parent_fsync: 'ok',
    },
  };
}

function witness(seed) {
  const op = operation(seed);
  return {
    witness_v: 1,
    authorization_domain_hash: op.authorization_domain_hash,
    operation_id: op.operation_id,
    fingerprint_v: op.fingerprint_v,
    fingerprint_sha256: op.fingerprint_sha256,
    operation: 'delete',
    ...terminalResult(seed),
    post_state: {
      target: { exists: false, kind: 'missing' },
    },
    durability_evidence: { parent_fsync: 'ok' },
  };
}

function durableCut(stage, phase) {
  if (stage !== cutStage || phase !== 'after') return;
  const fd = fs.openSync(markerPath, 'w', 0o600);
  fs.writeFileSync(fd, JSON.stringify({ action, stage }));
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  process.kill(process.pid, 'SIGKILL');
}

async function openOrProvision(options = {}) {
  ensureFirstUpgradeBinding();
  try {
    return await FileMutationStateStore.open({
      stateDir,
      agentID,
      identityBindingPath,
      ...options,
    });
  } catch (error) {
    if (error.code !== 'FILE_MUTATION_STATE_UNPROVISIONED') throw error;
    return FileMutationStateStore.provision({
      stateDir,
      agentID,
      identityBindingPath,
      ...options,
    });
  }
}

async function main() {
  let store = await openOrProvision();
  if (action === 'intent') {
    await store.close();
    store = await FileMutationStateStore.open({
      stateDir,
      agentID,
      identityBindingPath,
      faultInjector: durableCut,
    });
    await store.appendIntent(operation(1));
  } else if (action === 'applied_witness') {
    if (!store.getOperation('domain:1')) await store.appendIntent(writeOperation(1));
    await store.close();
    store = await FileMutationStateStore.open({
      stateDir,
      agentID,
      identityBindingPath,
      faultInjector: durableCut,
    });
    await store.appendAppliedWitness('domain:1', writeWitness(1));
  } else if (action === 'receipt') {
    if (!store.getOperation('domain:1')) await store.appendIntent(operation(1));
    if (store.getOperation('domain:1').state === 'intent') {
      await store.appendAppliedWitness('domain:1', witness(1));
    }
    await store.close();
    store = await FileMutationStateStore.open({
      stateDir,
      agentID,
      identityBindingPath,
      faultInjector: durableCut,
    });
    await store.appendReceipt('domain:1', terminalResult(1));
  } else if (action === 'premutation_receipt') {
    if (!store.getOperation('domain:1')) await store.appendIntent(operation(1));
    await store.close();
    store = await FileMutationStateStore.open({
      stateDir,
      agentID,
      identityBindingPath,
      faultInjector: durableCut,
    });
    await store.appendReceipt('domain:1', premutationFailure());
  } else if (action === 'cross_device_receipt') {
    if (!store.getOperation('domain:1')) await store.appendIntent(renameOperation(1));
    await store.close();
    store = await FileMutationStateStore.open({
      stateDir,
      agentID,
      identityBindingPath,
      faultInjector: durableCut,
    });
    await store.appendReceipt('domain:1', crossDeviceRenameFailure());
  } else if (action === 'checkpoint') {
    for (let seed = 1; seed <= 6; seed += 1) {
      if (store.getOperation(`domain:${seed}`)) continue;
      await store.appendIntent(operation(seed));
      if (seed <= 4) {
        await store.appendAppliedWitness(`domain:${seed}`, witness(seed));
        await store.appendReceipt(`domain:${seed}`, terminalResult(seed));
      }
    }
    await store.close();
    store = await FileMutationStateStore.open({
      stateDir,
      agentID,
      identityBindingPath,
      faultInjector: durableCut,
    });
    await store.createCheckpoint({ targetPartBytes: 1400 });
  } else if (action === 'cleanup') {
    for (let seed = 1; seed <= 2; seed += 1) {
      if (store.getOperation(`domain:${seed}`)) continue;
      await store.appendIntent(operation(seed));
      if (seed === 1) {
        await store.appendAppliedWitness(`domain:${seed}`, witness(seed));
        await store.appendReceipt(`domain:${seed}`, terminalResult(seed));
      }
    }
    await store.close();
    store = await FileMutationStateStore.open({
      stateDir,
      agentID,
      identityBindingPath,
      faultInjector: durableCut,
    });
    await store.cleanupExpiredReceipts(
      operation(1).operation_expires_at + (30 * 86400000) + 300000
    );
  } else if (action.startsWith('cleanup_recovery_')) {
    const recoveryKind = action.slice('cleanup_recovery_'.length);
    if (!['unchanged', 'uncertain'].includes(recoveryKind)) {
      throw new Error(`Unknown cleanup recovery kind: ${recoveryKind}`);
    }
    if (!store.getOperation('domain:1')) {
      await store.appendIntent(operation(1));
      await store.appendAppliedWitness('domain:1', witness(1));
      await store.appendReceipt('domain:1', terminalResult(1));
    }
    if (!store.getOperation('domain:2')) {
      await store.appendIntent(operation(2));
    }
    const recoveryRecordedAt = operation(2).operation_expires_at
      + RECEIPT_RETENTION_MS
      + 1;
    if (store.getOperation('domain:2').state === 'intent') {
      await store.appendIntentRecoveryReceipt(
        'domain:2',
        intentRecoveryFailure(recoveryKind),
        { recordedAt: recoveryRecordedAt }
      );
    }
    await store.close();
    store = await FileMutationStateStore.open({
      stateDir,
      agentID,
      identityBindingPath,
      faultInjector: durableCut,
    });
    await store.cleanupExpiredReceipts(recoveryRecordedAt);
  } else {
    throw new Error(`Unknown action: ${action}`);
  }
  await store.close();
}

main().then(
  () => process.exit(0),
  error => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exit(2);
  }
);
