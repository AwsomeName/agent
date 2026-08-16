const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const util = require('util');
const { execFileSync, spawn } = require('child_process');
const {
  compileFileAtomicHelper,
} = require('../src/native/build-file-atomic');
const {
  createFileMutationPlatformAdapters,
  createOwnershipSafeCreateFileAdapter,
  resetFileMutationPlatformAdapterProbeForTests,
  getFileMutationPlatformAdapters,
} = require('../src/file-mutation-platform-adapter');
const {
  FileMutationExecutor,
} = require('../src/file-mutation-executor');
const {
  FileMutationStateStore,
} = require('../src/file-mutation-state-store');
const {
  canonicalizeJCS,
} = require('../src/file-mutation-fingerprint');
const {
  workspaceID,
} = require('../src/workspace-discovery');

const fixture = path.join(
  __dirname,
  '..',
  'fixtures',
  'file-mutation-platform-adapter-crash-fixture.js'
);
const AGENT_ID = 'agent_native_adapter';
const SENDER = 'client_native_adapter';
const CREATED_AT = 1774347609972;

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function writeBinding(bindingPath) {
  const value = {
    version: 1,
    agent_id_hash: sha256(AGENT_ID),
    status: 'first_upgrade_authorized',
    provision_authorization_id: crypto.randomUUID(),
  };
  const checksum = sha256(Buffer.from(canonicalizeJCS(value), 'utf8'));
  await fs.promises.writeFile(
    bindingPath,
    canonicalizeJCS({ ...value, checksum }),
    { mode: 0o600 }
  );
}

function createFileRequest(environment, relativePath, bytes, seed) {
  return {
    operation: 'create_file',
    request_id: `request-native-${seed}`,
    trace_id: `trace-native-${seed}`,
    operation_id: `019d1f5b-e774-7fe2-8588-${Number(seed)
      .toString(16)
      .padStart(12, '0')}`,
    operation_created_at: CREATED_AT,
    operation_expires_at: CREATED_AT + 86400000,
    agent_id: AGENT_ID,
    session_id: environment.session.id,
    workspace_id: environment.session.workspaceID,
    workspace_path: environment.workspace,
    path: relativePath,
    kind: 'file',
    overwrite: false,
    encoding: 'utf8',
    total_bytes: bytes.length,
    content_sha256: sha256(bytes),
    content_base64: bytes.toString('base64'),
  };
}

async function createExecutorEnvironment(root) {
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  const bindingPath = path.join(root, 'binding.json');
  await fs.promises.mkdir(workspace);
  await writeBinding(bindingPath);
  const canonicalWorkspace = await fs.promises.realpath(workspace);
  const stateStore = await FileMutationStateStore.provision({
    stateDir,
    agentID: AGENT_ID,
    identityBindingPath: bindingPath,
  });
  return {
    workspace: canonicalWorkspace,
    stateStore,
    session: {
      id: 'session-native-adapter',
      ownerClientID: SENDER,
      workspaceID: workspaceID(canonicalWorkspace),
      workspacePath: canonicalWorkspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
    },
  };
}

async function closeStaging(staging, bytes = Buffer.from('staged-content')) {
  await staging.handle.writeFile(bytes);
  await staging.handle.sync();
  await staging.handle.close();
}

function runCrash(helperPath, root, cutStage) {
  const marker = path.join(root, `marker-${cutStage}.json`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      fixture,
      helperPath,
      root,
      cutStage,
      marker,
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      const metadata = fs.existsSync(marker)
        ? JSON.parse(fs.readFileSync(marker, 'utf8'))
        : null;
      resolve({ code, signal, stderr, metadata });
    });
  });
}

describe('production file mutation platform adapters', () => {
  jest.setTimeout(120000);
  let root;
  let helperPath;
  let adapters;

  beforeAll(async () => {
    if (!['darwin', 'linux'].includes(process.platform)) return;
    root = await fs.promises.mkdtemp(path.join(os.homedir(), 'chatcc-native-adapter-'));
    helperPath = path.join(root, 'chatcc-file-atomic');
    await compileFileAtomicHelper({ outputPath: helperPath, required: true });
    adapters = await createFileMutationPlatformAdapters({
      platform: process.platform,
      helperPath,
      probeDirectory: root,
    });
  });

  afterAll(async () => {
    resetFileMutationPlatformAdapterProbeForTests();
    if (root) await fs.promises.rm(root, { recursive: true, force: true });
  });

  test('unsupported Windows adapter fails closed without probing', async () => {
    const runHelper = jest.fn();
    const result = await createFileMutationPlatformAdapters({ platform: 'win32', runHelper });
    expect(result.renameAdapter).toEqual(expect.objectContaining({
      available: false,
      atomicNoReplace: false,
      reason: 'native_no_replace_not_verified_for_win32',
    }));
    expect(result.createFileAdapter).toEqual(expect.objectContaining({
      available: false,
      atomicNoReplace: false,
      ownershipSafeDiscard: false,
      reason: 'ownership_safe_create_not_verified_for_win32',
    }));
    expect(runHelper).not.toHaveBeenCalled();
  });

  test('Linux helper absence fails closed without affecting other Agent capabilities', async () => {
    const result = await createFileMutationPlatformAdapters({
      platform: 'linux',
      helperPath: path.join(os.tmpdir(), `chatcc-helper-missing-${crypto.randomUUID()}`),
    });
    expect(result.renameAdapter.available).toBe(false);
    expect(result.createFileAdapter).toEqual(expect.objectContaining({
      available: false,
      atomicNoReplace: false,
      ownershipSafeDiscard: false,
      reason: 'linux_native_atomic_probe_failed:ENOENT',
    }));
  });

  test('Linux helper build uses only an existing compiler and degrades when absent', async () => {
    const outputPath = path.join(os.tmpdir(), `chatcc-helper-output-${crypto.randomUUID()}`);
    await expect(compileFileAtomicHelper({
      platform: 'linux',
      compiler: path.join(os.tmpdir(), `chatcc-cc-missing-${crypto.randomUUID()}`),
      outputPath,
    })).resolves.toEqual({ built: false, reason: 'enoent' });
    await expect(fs.promises.access(outputPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  (['darwin', 'linux'].includes(process.platform) ? test : test.skip)(
    'startup probe is singleflight and reports real native create capability',
    async () => {
      resetFileMutationPlatformAdapterProbeForTests();
      const runHelper = jest.fn();
      const options = {
        platform: process.platform,
        helperPath,
        probeDirectory: root,
        runHelper: async (binary, args) => {
          runHelper(binary, args);
          try {
            execFileSync(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
          } catch (error) {
            const match = /^ERRNO\s+(\d+)$/m.exec(String(error.stderr || ''));
            if (match) {
              error.code = util.getSystemErrorName(-Number(match[1]));
            }
            throw error;
          }
          return { stdout: '', stderr: '' };
        },
      };
      const [left, right] = await Promise.all([
        getFileMutationPlatformAdapters(options),
        getFileMutationPlatformAdapters(options),
      ]);
      expect(left).toBe(right);
      expect(runHelper.mock.calls.filter(([, args]) => args[0] === 'probe')).toHaveLength(1);
      expect(left.createFileAdapter).toEqual(expect.objectContaining({
        available: true,
        atomicNoReplace: true,
        ownershipSafeDiscard: true,
      }));
      expect(left.createFileAdapter.primitive).toBe(
        process.platform === 'linux'
          ? 'renameat2(RENAME_NOREPLACE)'
          : 'renameatx_np(RENAME_EXCL)'
      );
      expect(left.renameAdapter).toEqual(expect.objectContaining({
        available: true,
        atomicNoReplace: true,
        primitive: process.platform === 'linux'
          ? 'renameat2(RENAME_NOREPLACE)'
          : 'renameatx_np(RENAME_EXCL)',
      }));
    }
  );

  (['darwin', 'linux'].includes(process.platform) ? test : test.skip)(
    'native rename never overwrites a concurrently created destination',
    async () => {
      for (let index = 0; index < 40; index += 1) {
        const directory = await fs.promises.mkdtemp(path.join(root, 'rename-race-'));
        const source = path.join(directory, 'source');
        const destination = path.join(directory, 'destination');
        await fs.promises.writeFile(source, `source-${index}`);
        const competitor = fs.promises.writeFile(destination, `competitor-${index}`, {
          flag: 'wx',
        }).catch(error => error);
        const rename = adapters.renameAdapter.renameNoReplace(source, destination)
          .catch(error => error);
        const [competitorResult, renameResult] = await Promise.all([competitor, rename]);
        const destinationBytes = await fs.promises.readFile(destination, 'utf8');
        if (renameResult instanceof Error) {
          expect(renameResult.code).toBe('EEXIST');
          expect(destinationBytes).toBe(`competitor-${index}`);
          expect(await fs.promises.readFile(source, 'utf8')).toBe(`source-${index}`);
        } else {
          expect(competitorResult).toEqual(expect.objectContaining({ code: 'EEXIST' }));
          expect(destinationBytes).toBe(`source-${index}`);
          await expect(fs.promises.access(source)).rejects.toMatchObject({ code: 'ENOENT' });
        }
        await fs.promises.rm(directory, { recursive: true, force: true });
      }
    }
  );

  (['darwin', 'linux'].includes(process.platform) ? test : test.skip)(
    'replaced staging is neither published nor deleted',
    async () => {
      const directory = await fs.promises.mkdtemp(path.join(root, 'replace-staging-'));
      const target = path.join(directory, 'target');
      const displaced = path.join(directory, 'displaced-agent-staging');
      const staging = await adapters.createFileAdapter.createStaging({
        parent_path: directory,
        operation_id: crypto.randomUUID(),
        mode: 0o600,
      });
      await closeStaging(staging, Buffer.from('agent-partial'));
      await fs.promises.rename(staging.path, displaced);
      await fs.promises.writeFile(staging.path, 'competitor-staging', { flag: 'wx' });

      await expect(
        adapters.createFileAdapter.publishNoReplace(staging, target)
      ).rejects.toMatchObject({ code: 'ESTALE' });
      await expect(
        adapters.createFileAdapter.discardOwned(staging)
      ).resolves.toEqual(expect.objectContaining({ proven: false }));
      await expect(fs.promises.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.promises.readFile(displaced, 'utf8')).resolves.toBe('agent-partial');
      await expect(fs.promises.readFile(staging.path, 'utf8'))
        .resolves.toBe('competitor-staging');
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  );

  (['darwin', 'linux'].includes(process.platform) ? test : test.skip)(
    'moved or deleted staging fails closed without touching another path',
    async () => {
      for (const action of ['move', 'delete']) {
        const directory = await fs.promises.mkdtemp(path.join(root, `${action}-staging-`));
        const target = path.join(directory, 'target');
        const moved = path.join(directory, 'moved');
        const staging = await adapters.createFileAdapter.createStaging({
          parent_path: directory,
          operation_id: crypto.randomUUID(),
          mode: 0o600,
        });
        await closeStaging(staging);
        if (action === 'move') await fs.promises.rename(staging.path, moved);
        else await fs.promises.unlink(staging.path);

        await expect(
          adapters.createFileAdapter.publishNoReplace(staging, target)
        ).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(
          adapters.createFileAdapter.discardOwned(staging)
        ).resolves.toEqual(expect.objectContaining({ proven: false }));
        await expect(fs.promises.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
        if (action === 'move') {
          await expect(fs.promises.readFile(moved, 'utf8')).resolves.toBe('staged-content');
        }
        await fs.promises.rm(directory, { recursive: true, force: true });
      }
    }
  );

  (['darwin', 'linux'].includes(process.platform) ? test : test.skip)(
    'different operations keep staging ownership isolated',
    async () => {
      const directory = await fs.promises.mkdtemp(path.join(root, 'isolated-staging-'));
      const first = await adapters.createFileAdapter.createStaging({
        parent_path: directory,
        operation_id: crypto.randomUUID(),
        mode: 0o600,
      });
      const second = await adapters.createFileAdapter.createStaging({
        parent_path: directory,
        operation_id: crypto.randomUUID(),
        mode: 0o600,
      });
      await closeStaging(first, Buffer.from('first'));
      await closeStaging(second, Buffer.from('second'));
      await expect(adapters.createFileAdapter.discardOwned(first))
        .resolves.toEqual({ proven: true, parent_synced: true });
      await expect(fs.promises.readFile(second.path, 'utf8')).resolves.toBe('second');
      await expect(adapters.createFileAdapter.discardOwned(second))
        .resolves.toEqual({ proven: true, parent_synced: true });
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  );

  (['darwin', 'linux'].includes(process.platform) ? test : test.skip)(
    'production adapter and Executor preserve a competing create target',
    async () => {
      const environmentRoot = await fs.promises.mkdtemp(path.join(root, 'executor-native-'));
      const environment = await createExecutorEnvironment(environmentRoot);
      const content = Buffer.from('agent-content');
      const success = createFileRequest(environment, 'success.txt', content, 1);
      const executor = new FileMutationExecutor({
        stateStore: environment.stateStore,
        renameAdapter: adapters.renameAdapter,
        createFileAdapter: adapters.createFileAdapter,
        now: () => CREATED_AT,
        isPairedClient: sender => sender === SENDER,
        getSession: async id => (id === environment.session.id ? environment.session : null),
        authorizeSensitive: async () => true,
      });
      await expect(executor.execute(success, {
        actualSender: SENDER,
        agentID: AGENT_ID,
      })).resolves.toEqual(expect.objectContaining({ status: 'ok' }));
      await expect(fs.promises.readFile(
        path.join(environment.workspace, 'success.txt'),
        'utf8'
      )).resolves.toBe('agent-content');

      const race = createFileRequest(environment, 'race.txt', content, 2);
      const realPublish = adapters.createFileAdapter.publishNoReplace.bind(
        adapters.createFileAdapter
      );
      const createFileAdapter = {
        ...adapters.createFileAdapter,
        async publishNoReplace(staging, target) {
          await fs.promises.writeFile(target, 'competitor', { flag: 'wx' });
          return realPublish(staging, target);
        },
      };
      const racingExecutor = new FileMutationExecutor({
        stateStore: environment.stateStore,
        renameAdapter: adapters.renameAdapter,
        createFileAdapter,
        now: () => CREATED_AT,
        isPairedClient: sender => sender === SENDER,
        getSession: async id => (id === environment.session.id ? environment.session : null),
        authorizeSensitive: async () => true,
      });
      await expect(racingExecutor.execute(race, {
        actualSender: SENDER,
        agentID: AGENT_ID,
      })).resolves.toEqual(expect.objectContaining({
        status: 'error',
        code: 'FILE_ALREADY_EXISTS',
        disk_state: 'unchanged',
      }));
      await expect(fs.promises.readFile(
        path.join(environment.workspace, 'race.txt'),
        'utf8'
      )).resolves.toBe('competitor');
      expect((await fs.promises.readdir(environment.workspace))
        .filter(name => name.startsWith('.chatcc-create-'))).toEqual([]);
      await executor.shutdown();
      await racingExecutor.shutdown();
      await environment.stateStore.close();
      await fs.promises.rm(environmentRoot, { recursive: true, force: true });
    }
  );

  (['darwin', 'linux'].includes(process.platform) ? test : test.skip)(
    'publish boundaries survive real SIGKILL without overwriting a target',
    async () => {
      const beforeRoot = await fs.promises.mkdtemp(path.join(root, 'before-publish-'));
      const before = await runCrash(helperPath, beforeRoot, 'before_publish');
      expect(before).toEqual(expect.objectContaining({
        code: null,
        signal: 'SIGKILL',
        stderr: '',
      }));
      expect(before.metadata).toEqual(expect.objectContaining({
        staging_path: expect.any(String),
        target_path: expect.any(String),
        device: expect.any(String),
        inode: expect.any(String),
      }));
      await expect(fs.promises.access(before.metadata.target_path))
        .rejects.toMatchObject({ code: 'ENOENT' });
      const recoveryAdapter = createOwnershipSafeCreateFileAdapter({
        helperPath,
      });
      await expect(recoveryAdapter.discardOwned({
        path: before.metadata.staging_path,
        parent_path: before.metadata.parent_path,
        owner: {
          device: before.metadata.device,
          inode: before.metadata.inode,
        },
        operation_id: before.metadata.operation_id,
      })).resolves.toEqual({ proven: true, parent_synced: true });

      const afterRoot = await fs.promises.mkdtemp(path.join(root, 'after-publish-'));
      const after = await runCrash(helperPath, afterRoot, 'after_publish');
      expect(after).toEqual(expect.objectContaining({
        code: null,
        signal: 'SIGKILL',
        stderr: '',
      }));
      await expect(fs.promises.readFile(after.metadata.target_path, 'utf8'))
        .resolves.toBe('crash-content');
      await expect(fs.promises.access(after.metadata.staging_path))
        .rejects.toMatchObject({ code: 'ENOENT' });
    }
  );
});
