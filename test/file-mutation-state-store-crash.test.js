const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const {
  FileMutationStateStore,
  RECEIPT_RETENTION_MS,
} = require('../src/file-mutation-state-store');

const fixture = path.join(__dirname, '..', 'fixtures', 'file-mutation-state-store-crash-fixture.js');
const agentID = 'agent_file_mutation_crash_fixture';

function storeOptions(stateDir) {
  return {
    stateDir,
    agentID,
    identityBindingPath: `${stateDir}.credential-binding.json`,
  };
}

function runCrash(stateDir, action, stage) {
  const marker = path.join(path.dirname(stateDir), `cut-${action}-${stage.replaceAll(':', '-')}.json`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fixture, stateDir, action, stage, marker], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      resolve({
        code,
        signal,
        marker: fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, 'utf8')) : null,
        stderr,
      });
    });
  });
}

describe('FileMutationStateStore process-crash recovery', () => {
  jest.setTimeout(120000);
  let root;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chatcc-file-mutation-crash-'));
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  const metadataStages = ['ledger', 'index', 'manifest', 'guard-main', 'guard-backup', 'guard-third'];
  test.each([
    ...['intent', 'applied_witness', 'receipt'].flatMap(action => (
      metadataStages.map(stage => [action, `${action}:${stage}`])
    )),
    ...metadataStages.map(stage => ['premutation_receipt', `receipt:${stage}`]),
    ...metadataStages.map(stage => ['cross_device_receipt', `receipt:${stage}`]),
  ])('recovers after real SIGKILL at %s / %s', async (action, stage) => {
    const stateDir = path.join(root, `${action}-${stage.replaceAll(':', '-')}`);
    const crashed = await runCrash(stateDir, action, stage);
    expect(crashed).toEqual(expect.objectContaining({
      code: null,
      signal: 'SIGKILL',
      marker: { action, stage },
      stderr: '',
    }));

    const recovered = await FileMutationStateStore.open(storeOptions(stateDir));
    const expectedState = action === 'intent' ? 'intent' : 'receipt';
    expect(recovered.getOperation('domain:1').state).toBe(expectedState);
    if (action === 'applied_witness') {
      expect(recovered.getOperation('domain:1')).toEqual(expect.objectContaining({
        response_type: 'file_write_response',
        status: 'ok',
        result: expect.objectContaining({
          operation: 'write',
          sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        }),
      }));
    } else if (action === 'premutation_receipt') {
      expect(recovered.getOperation('domain:1')).toEqual(expect.objectContaining({
        response_type: 'file_delete_response',
        status: 'error',
        disk_state: 'unchanged',
        code: 'FILE_CONTENT_CONFLICT',
        message: 'The file changed before mutation',
        retryable: false,
      }));
      expect(recovered.getOperation('domain:1')).not.toHaveProperty('result');
    } else if (action === 'cross_device_receipt') {
      expect(recovered.getOperation('domain:1')).toEqual(expect.objectContaining({
        response_type: 'file_rename_response',
        status: 'error',
        disk_state: 'unchanged',
        code: 'FILE_CROSS_DEVICE_RENAME',
        message: 'Source and destination are on different filesystems.',
        retryable: false,
      }));
      expect(recovered.getOperation('domain:1')).not.toHaveProperty('result');
    }
    expect(recovered.snapshot().guards).toEqual([
      recovered.snapshot().generation,
      recovered.snapshot().generation,
      recovered.snapshot().generation,
    ]);
    const firstSnapshot = recovered.snapshot();
    await recovered.close();

    const secondRestart = await FileMutationStateStore.open(storeOptions(stateDir));
    expect(secondRestart.snapshot()).toEqual(expect.objectContaining({
      generation: firstSnapshot.generation,
      head_hash: firstSnapshot.head_hash,
    }));
    expect(secondRestart.getOperation('domain:1').state).toBe(expectedState);
    if (action === 'premutation_receipt') {
      expect(secondRestart.getOperation('domain:1')).toEqual(expect.objectContaining({
        response_type: 'file_delete_response',
        status: 'error',
        disk_state: 'unchanged',
        code: 'FILE_CONTENT_CONFLICT',
        message: 'The file changed before mutation',
        retryable: false,
      }));
      expect(secondRestart.getOperation('domain:1')).not.toHaveProperty('result');
    } else if (action === 'cross_device_receipt') {
      expect(secondRestart.getOperation('domain:1')).toEqual(expect.objectContaining({
        response_type: 'file_rename_response',
        status: 'error',
        disk_state: 'unchanged',
        code: 'FILE_CROSS_DEVICE_RENAME',
        message: 'Source and destination are on different filesystems.',
        retryable: false,
      }));
      expect(secondRestart.getOperation('domain:1')).not.toHaveProperty('result');
    }
    await secondRestart.close();
  });

  test.each([
    ...metadataStages.map(stage => [`checkpoint_header:${stage}`]),
    ...metadataStages.map(stage => [`checkpoint_part:${stage}`]),
    ...metadataStages.map(stage => [`checkpoint_footer:${stage}`]),
    ['checkpoint:activation'],
    ['checkpoint:delete-segment'],
  ])('checkpoint resumes after real SIGKILL at %s', async stage => {
    const stateDir = path.join(root, `checkpoint-${stage.replaceAll(':', '-')}`);
    const crashed = await runCrash(stateDir, 'checkpoint', stage);
    expect(crashed).toEqual(expect.objectContaining({
      code: null,
      signal: 'SIGKILL',
      marker: { action: 'checkpoint', stage },
      stderr: '',
    }));

    const recovered = await FileMutationStateStore.open(storeOptions(stateDir));
    expect(recovered.snapshot().active_checkpoint).toEqual(expect.objectContaining({
      checkpoint_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    }));
    expect(recovered.getOperation('domain:1')).toEqual(expect.objectContaining({
      state: 'receipt',
      result: {
        operation: 'delete',
        path: 'item-1',
        kind: 'file',
        recursive: false,
        deleted_entries: 1,
      },
    }));
    expect(recovered.getOperation('domain:6')).toEqual(expect.objectContaining({
      state: 'intent',
    }));
    const snapshot = recovered.snapshot();
    await recovered.close();

    const secondRestart = await FileMutationStateStore.open(storeOptions(stateDir));
    expect(secondRestart.snapshot().active_checkpoint.checkpoint_id)
      .toBe(snapshot.active_checkpoint.checkpoint_id);
    expect(secondRestart.snapshot().head_hash).toBe(snapshot.head_hash);
    await secondRestart.close();
  });

  test.each([
    ...metadataStages.map(stage => [`checkpoint_header:${stage}`]),
    ...metadataStages.map(stage => [`checkpoint_part:${stage}`]),
    ...metadataStages.map(stage => [`checkpoint_footer:${stage}`]),
    ['checkpoint:activation'],
    ['checkpoint:delete-segment'],
  ])('receipt cleanup resumes after real SIGKILL at %s', async stage => {
    const stateDir = path.join(root, `cleanup-${stage.replaceAll(':', '-')}`);
    const crashed = await runCrash(stateDir, 'cleanup', stage);
    expect(crashed).toEqual(expect.objectContaining({
      code: null,
      signal: 'SIGKILL',
      marker: { action: 'cleanup', stage },
      stderr: '',
    }));

    const recovered = await FileMutationStateStore.open(storeOptions(stateDir));
    expect(recovered.getOperation('domain:1')).toBeUndefined();
    expect(recovered.getOperation('domain:2')).toEqual(expect.objectContaining({
      state: 'intent',
    }));
    const snapshot = recovered.snapshot();
    await recovered.close();

    const secondRestart = await FileMutationStateStore.open(storeOptions(stateDir));
    expect(secondRestart.getOperation('domain:1')).toBeUndefined();
    expect(secondRestart.getOperation('domain:2').state).toBe('intent');
    expect(secondRestart.snapshot()).toEqual(expect.objectContaining({
      generation: snapshot.generation,
      head_hash: snapshot.head_hash,
    }));
    await secondRestart.close();
  });

  test.each([
    ...['unchanged', 'uncertain'].flatMap(recoveryKind => [
      ...metadataStages.map(stage => [
        recoveryKind,
        `checkpoint_header:${stage}`,
      ]),
      ...metadataStages.map(stage => [
        recoveryKind,
        `checkpoint_part:${stage}`,
      ]),
      ...metadataStages.map(stage => [
        recoveryKind,
        `checkpoint_footer:${stage}`,
      ]),
      [recoveryKind, 'checkpoint:activation'],
      [recoveryKind, 'checkpoint:delete-segment'],
    ]),
  ])(
    'late %s recovery receipt survives cleanup SIGKILL at %s',
    async (recoveryKind, stage) => {
      const action = `cleanup_recovery_${recoveryKind}`;
      const stateDir = path.join(root, `${action}-${stage.replaceAll(':', '-')}`);
      const crashed = await runCrash(stateDir, action, stage);
      expect(crashed).toEqual(expect.objectContaining({
        code: null,
        signal: 'SIGKILL',
        marker: { action, stage },
        stderr: '',
      }));

      const expected = recoveryKind === 'unchanged'
        ? {
            disk_state: 'unchanged',
            code: 'FILE_OPERATION_EXPIRED',
            message: 'The expired operation is proven not to have changed the target.',
          }
        : {
            disk_state: 'unknown',
            code: 'FILE_MUTATION_STATE_UNCERTAIN',
            message: 'The expired operation cannot prove the target state.',
          };
      const recoveryRecordedAt = 1774434009968 + 2 + RECEIPT_RETENTION_MS + 1;
      const assertRecoveredReceipt = store => {
        expect(store.getOperation('domain:1')).toBeUndefined();
        expect(store.getOperation('domain:2')).toEqual(expect.objectContaining({
          state: 'receipt',
          response_type: 'file_delete_response',
          status: 'error',
          retryable: false,
          recovery_recorded_at: recoveryRecordedAt,
          ...expected,
        }));
        expect(store.getOperation('domain:2')).not.toHaveProperty('result');
      };

      const recovered = await FileMutationStateStore.open(storeOptions(stateDir));
      assertRecoveredReceipt(recovered);
      const snapshot = recovered.snapshot();
      await recovered.close();

      const secondRestart = await FileMutationStateStore.open(storeOptions(stateDir));
      assertRecoveredReceipt(secondRestart);
      expect(secondRestart.snapshot()).toEqual(expect.objectContaining({
        generation: snapshot.generation,
        head_hash: snapshot.head_hash,
      }));
      await secondRestart.close();
    }
  );
});
