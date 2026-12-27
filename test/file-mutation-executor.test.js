const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  FileMutationExecutor,
  sanitizeFileMutationResponse,
} = require('../src/file-mutation-executor');
const {
  FileMutationStateStore,
} = require('../src/file-mutation-state-store');
const {
  DAY_MS,
  canonicalizeJCS,
} = require('../src/file-mutation-fingerprint');
const { workspaceID } = require('../src/workspace-discovery');

const AGENT_ID = 'agent_file_mutation_executor';
const SENDER_A = 'studio-client-a';
const SENDER_B = 'studio-client-b';
const CREATED_AT = 1774347609972;

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function withChecksum(value) {
  return {
    ...value,
    checksum: sha256(Buffer.from(canonicalizeJCS(value), 'utf8')),
  };
}

function operationID(seed) {
  return `019d1f5b-e774-7fe2-8588-${Number(seed).toString(16).padStart(12, '0')}`;
}

function baseRequest(environment, operation, seed = 1) {
  return {
    request_id: `request-${seed}`,
    trace_id: `trace-${seed}`,
    operation,
    operation_id: operationID(seed),
    operation_created_at: CREATED_AT,
    operation_expires_at: CREATED_AT + DAY_MS,
    agent_id: AGENT_ID,
    session_id: environment.session.id,
    workspace_id: environment.session.workspaceID,
  };
}

function writeRequest(environment, relativePath, current, next, seed = 1) {
  return {
    ...baseRequest(environment, 'write', seed),
    path: relativePath,
    encoding: 'utf8',
    total_bytes: next.length,
    content_sha256: sha256(next),
    expected_sha256: sha256(current),
    content_base64: next.toString('base64'),
  };
}

function createFileRequest(environment, relativePath, content, seed = 1) {
  return {
    ...baseRequest(environment, 'create_file', seed),
    path: relativePath,
    kind: 'file',
    overwrite: false,
    encoding: 'utf8',
    total_bytes: content.length,
    content_sha256: sha256(content),
    content_base64: content.toString('base64'),
  };
}

function directEmptyFileRequest(environment, basename, seed = 1) {
  return {
    request_id: `request-direct-${seed}`,
    trace_id: `trace-direct-${seed}`,
    mutation_v: 2,
    authorization_scope: 'paired_workspace',
    operation: 'create_file',
    operation_id: operationID(seed),
    operation_created_at: CREATED_AT,
    operation_expires_at: CREATED_AT + DAY_MS,
    agent_id: AGENT_ID,
    workspace_id: environment.session.workspaceID,
    workspace_path: environment.workspace,
    path: basename,
    kind: 'file',
    overwrite: false,
    encoding: 'utf8',
    total_bytes: 0,
    content_sha256: sha256(Buffer.alloc(0)),
    content_base64: '',
  };
}

function createDirectoryRequest(environment, relativePath, seed = 1) {
  return {
    ...baseRequest(environment, 'create_directory', seed),
    path: relativePath,
    kind: 'directory',
    overwrite: false,
  };
}

function renameRequest(environment, sourcePath, destinationPath, seed = 1) {
  return {
    ...baseRequest(environment, 'rename', seed),
    source_path: sourcePath,
    destination_path: destinationPath,
    overwrite: false,
  };
}

function directRenameRequest(environment, sourcePath, destinationPath, seed = 1) {
  const request = renameRequest(environment, sourcePath, destinationPath, seed);
  delete request.session_id;
  return {
    ...request,
    mutation_v: 2,
    authorization_scope: 'paired_workspace',
    workspace_path: environment.workspace,
  };
}

function deleteRequest(environment, relativePath, seed = 1, options = {}) {
  return {
    ...baseRequest(environment, 'delete', seed),
    path: relativePath,
    recursive: options.recursive === true,
    ...(options.expectedSHA256 ? { expected_sha256: options.expectedSHA256 } : {}),
  };
}

function contextFor(environment, sender = SENDER_A) {
  return {
    actualSender: sender,
    agentID: AGENT_ID,
    session: environment.session,
  };
}

function operationKeyFor(environment, operationIDValue, sender = SENDER_A) {
  const authorization = {
    actual_sender: sender,
    agent_id: AGENT_ID,
    session_id: environment.session.id,
    workspace_id: environment.session.workspaceID,
  };
  return `${sha256(Buffer.from(canonicalizeJCS(authorization), 'utf8'))}:${operationIDValue}`;
}

async function writeFirstUpgradeBinding(target) {
  const agentIDHash = sha256(Buffer.from(AGENT_ID, 'utf8'));
  const value = {
    version: 1,
    agent_id_hash: agentIDHash,
    status: 'first_upgrade_authorized',
    provision_authorization_id: crypto.randomUUID(),
  };
  await fs.promises.writeFile(target, canonicalizeJCS(withChecksum(value)), { mode: 0o600 });
}

async function createEnvironment(root, options = {}) {
  const workspace = path.join(root, options.workspaceName || 'workspace');
  const stateDir = path.join(root, options.stateName || 'mutation-state');
  const bindingPath = path.join(root, options.bindingName || 'mutation-binding.json');
  await fs.promises.mkdir(workspace, { recursive: true });
  const canonicalWorkspace = await fs.promises.realpath(workspace);
  await writeFirstUpgradeBinding(bindingPath);
  const stateStore = await FileMutationStateStore.provision({
    stateDir,
    agentID: AGENT_ID,
    identityBindingPath: bindingPath,
  });
  return {
    root,
    workspace: canonicalWorkspace,
    stateDir,
    bindingPath,
    stateStore,
    session: {
      id: options.sessionID || 'session-a',
      ownerClientID: options.owner || SENDER_A,
      workspaceID: workspaceID(canonicalWorkspace),
      workspacePath: canonicalWorkspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
    },
  };
}

function noReplaceAdapter(fsPromises = fs.promises) {
  return {
    available: true,
    atomicNoReplace: true,
    async renameNoReplace(source, destination) {
      try {
        await fsPromises.lstat(destination);
        const error = new Error('destination exists');
        error.code = 'EEXIST';
        throw error;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await fsPromises.rename(source, destination);
    },
  };
}

function ownedCreateAdapter(fsPromises, renameAdapter) {
  let sequence = 0;
  return {
    available: true,
    atomicNoReplace: true,
    ownershipSafeDiscard: true,
    async createStaging({ parent_path: parentPath, operation_id: operationIDValue, mode }) {
      const stagingPath = path.join(
        parentPath,
        `.chatcc-create-${operationIDValue}-${process.pid}-${sequence += 1}`
      );
      return {
        path: stagingPath,
        handle: await fsPromises.open(stagingPath, 'wx', mode),
      };
    },
    async publishNoReplace(staging, target) {
      await renameAdapter.renameNoReplace(staging.path, target);
    },
    async discardOwned(staging) {
      await fsPromises.unlink(staging.path);
      const parent = await fsPromises.open(path.dirname(staging.path), 'r');
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
      return { proven: true, parent_synced: true };
    },
  };
}

function createExecutor(environment, options = {}) {
  const io = options.fsPromises || fs.promises;
  const renameAdapter = options.renameAdapter || noReplaceAdapter(io);
  return new FileMutationExecutor({
    stateStore: environment.stateStore,
    fsPromises: io,
    renameAdapter,
    createFileAdapter: options.createFileAdapter || ownedCreateAdapter(io, renameAdapter),
    now: () => CREATED_AT,
    isPairedClient: sender => sender === SENDER_A || sender === SENDER_B,
    getSession: options.getSession || (async sessionID => (
      sessionID === environment.session.id ? environment.session : null
    )),
    authorizeWorkspace: options.authorizeWorkspace || (async ({ workspacePath }) => workspacePath),
    authorizeSensitive: options.authorizeSensitive || (async () => true),
    maxEntries: options.maxEntries,
    faultInjector: options.faultInjector,
  });
}

function faultingWriteFS(stage) {
  let injected = false;
  function eio(message) {
    const error = new Error(message);
    error.code = 'EIO';
    return error;
  }
  return new Proxy(fs.promises, {
    get(targetFS, property) {
      if (property === 'rename') {
        return async (...args) => {
          if (stage === 'rename' && !injected) {
            injected = true;
            throw eio('injected rename failure');
          }
          return targetFS.rename(...args);
        };
      }
      if (property === 'open') {
        return async (target, flags, mode) => {
          const isDirectory = flags === 'r';
          if (stage === 'parent_open' && isDirectory && !injected) {
            injected = true;
            throw eio('injected parent open failure');
          }
          const handle = await targetFS.open(target, flags, mode);
          const isTemporary = String(target).includes('.chatcc-mutation-');
          return {
            writeFile: async (...args) => {
              const result = await handle.writeFile(...args);
              if (stage === 'temp_write' && isTemporary && !injected) {
                injected = true;
                throw eio('injected temporary write failure');
              }
              return result;
            },
            chmod: (...args) => handle.chmod(...args),
            sync: async () => {
              const result = await handle.sync();
              const targetStage = isDirectory ? 'parent_fsync' : 'temp_fsync';
              if (stage === targetStage && !injected) {
                injected = true;
                throw eio(`injected ${targetStage} failure`);
              }
              return result;
            },
            close: async () => {
              const result = await handle.close();
              const targetStage = isDirectory ? 'parent_close' : 'temp_close';
              if (stage === targetStage && !injected) {
                injected = true;
                throw eio(`injected ${targetStage} failure`);
              }
              return result;
            },
          };
        };
      }
      return Reflect.get(targetFS, property).bind(targetFS);
    },
  });
}

describe('file mutation wire response', () => {
  const common = {
    request_id: 'req', trace_id: 'trace', operation_id: 'op', agent_id: 'agent',
    operation_created_at: 10, operation_expires_at: 20, workspace_id: 'workspace',
    replayed: true, disk_state: 'changed',
  };
  const internal = {
    ...common, response_type: 'file_write_response', mutation_v: 2,
    authorization: { actual_sender: 'private' }, post_state: {}, durability_evidence: {},
    operation: 'write', path: 'note.txt', size: 12, sha256: 'new', previous_sha256: 'old',
  };

  test('successful writes expose only the versioned envelope and write fields', () => {
    expect(sanitizeFileMutationResponse({ ...internal, status: 'ok', code: 'unused' })).toStrictEqual({
      cc_type: 'file_write_response', v: 2, min_v: 2, mutation_v: 2, ...common, status: 'ok',
      operation: 'write', path: 'note.txt', size: 12, sha256: 'new', previous_sha256: 'old',
    });
  });

  test('error responses omit write fields and preserve the existing v3 fallback', () => {
    expect(sanitizeFileMutationResponse({
      ...internal, mutation_v: 3, status: 'error', disk_state: 'unknown',
      code: 'FILE_FSYNC_FAILED', message: 'failed', retryable: true,
    })).toStrictEqual({
      cc_type: 'file_write_response', v: 2, min_v: 2, mutation_v: 1, ...common,
      status: 'error', disk_state: 'unknown', code: 'FILE_FSYNC_FAILED', message: 'failed', retryable: true,
    });
  });
});

describe('FileMutationExecutor', () => {
  jest.setTimeout(120000);
  let root;
  let environment;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(process.cwd(), '.file-mutation-executor-'));
    environment = await createEnvironment(root);
  });

  afterEach(async () => {
    if (environment?.stateStore) await environment.stateStore.close().catch(() => {});
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  test.each([
    ['EEXIST', true, 'FILE_ALREADY_EXISTS', 'unchanged', false, 'receipt'],
    ['EIO', true, 'FILE_ATOMIC_WRITE_FAILED', 'unchanged', true, 'intent'],
    ['EEXIST', false, 'FILE_MUTATION_STATE_UNCERTAIN', 'unknown', false, 'intent'],
  ])('create publication failure %s with parent_synced=%s preserves cleanup evidence',
    async (failure, parentSynced, code, diskState, retryable, state) => {
      const request = createFileRequest(environment, 'race.txt', Buffer.from('ours'));
      const adapter = ownedCreateAdapter(fs.promises, noReplaceAdapter());
      const discard = adapter.discardOwned;
      let fdAtPublication;
      adapter.publishNoReplace = jest.fn(async (staging, target) => {
        fdAtPublication = staging.handle.fd;
        if (failure === 'EEXIST') await fs.promises.writeFile(target, 'theirs');
        throw Object.assign(new Error('publication failed'), { code: failure });
      });
      adapter.discardOwned = jest.fn(async staging => ({
        ...await discard(staging), parent_synced: parentSynced,
      }));
      const executor = createExecutor(environment, { createFileAdapter: adapter });
      const response = await executor.execute(request, contextFor(environment));
      expect(response).toMatchObject({
        status: 'error', code, disk_state: diskState, retryable, replayed: false,
      });
      expect(fdAtPublication).toBe(-1);
      expect(adapter.discardOwned).toHaveBeenCalledTimes(1);
      expect(adapter.discardOwned.mock.calls[0][0]).toBe(adapter.publishNoReplace.mock.calls[0][0]);
      expect(await fs.promises.readdir(environment.workspace)).toEqual(failure === 'EEXIST' ? ['race.txt'] : []);
      if (failure === 'EEXIST') {
        expect(await fs.promises.readFile(path.join(environment.workspace, 'race.txt'), 'utf8')).toBe('theirs');
      }
      expect(environment.stateStore.getOperation(operationKeyFor(environment, request.operation_id)).state).toBe(state);
    });

  test('published create with failed directory sync records the observed bytes and replays the error', async () => {
    const io = faultingWriteFS('parent_fsync');
    const adapter = ownedCreateAdapter(io, noReplaceAdapter(io));
    const discard = jest.spyOn(adapter, 'discardOwned');
    const append = jest.spyOn(environment.stateStore, 'appendAppliedWitness');
    const executor = createExecutor(environment, { fsPromises: io, createFileAdapter: adapter });
    const content = Buffer.from('published');
    const request = createFileRequest(environment, 'published.txt', content);
    const first = await executor.execute(request, contextFor(environment));
    expect(first).toMatchObject({
      status: 'error', code: 'FILE_FSYNC_FAILED', message: 'injected parent_fsync failure',
      disk_state: 'unknown', retryable: true, replayed: false,
    });
    expect(append).toHaveBeenCalledWith(operationKeyFor(environment, request.operation_id), expect.objectContaining({
      operation: 'create_file', response_type: 'file_create_response', disk_state: 'unknown',
      post_state: { target: {
        exists: true, kind: 'file', size: content.length, sha256: sha256(content), post_identity: expect.any(String),
      } },
      durability_evidence: {
        file_fsync: 'ok', parent_fsync: 'failed', error_code: 'EIO', error_message: first.message,
      },
    }));
    expect(await executor.execute(request, contextFor(environment))).toEqual({ ...first, replayed: true });
    expect(append).toHaveBeenCalledTimes(1);
    expect(discard).not.toHaveBeenCalled();
    expect(await fs.promises.readFile(path.join(environment.workspace, request.path))).toEqual(content);
  });

  test('write verifies expected hash, preserves mode, and replays without touching project files', async () => {
    const target = path.join(environment.workspace, 'existing.txt');
    const original = Buffer.from('original');
    const replacement = Buffer.from('replacement');
    await fs.promises.writeFile(target, original, { mode: 0o640 });
    const executor = createExecutor(environment);
    const request = writeRequest(environment, 'existing.txt', original, replacement, 1);

    const first = await executor.execute(request, contextFor(environment));
    expect(first).toEqual(expect.objectContaining({
      status: 'ok',
      operation: 'write',
      path: 'existing.txt',
      sha256: sha256(replacement),
      previous_sha256: sha256(original),
      disk_state: 'changed',
      replayed: false,
    }));
    expect(await fs.promises.readFile(target)).toEqual(replacement);
    expect((await fs.promises.stat(target)).mode & 0o777).toBe(0o640);

    const denyProjectReads = new Proxy(fs.promises, {
      get(targetFS, property) {
        if (['lstat', 'readFile', 'open'].includes(property)) {
          return async () => { throw new Error(`project access during replay: ${property}`); };
        }
        return Reflect.get(targetFS, property).bind(targetFS);
      },
    });
    const replayExecutor = createExecutor(environment, { fsPromises: denyProjectReads });
    const replay = await replayExecutor.execute({
      ...request,
      request_id: 'request-replay',
      trace_id: 'trace-replay',
    }, contextFor(environment));
    expect(replay).toEqual(expect.objectContaining({
      status: 'ok',
      replayed: true,
      request_id: 'request-replay',
      trace_id: 'trace-replay',
    }));
  });

  test('write content conflict becomes a durable unchanged receipt', async () => {
    const target = path.join(environment.workspace, 'conflict.txt');
    await fs.promises.writeFile(target, 'current');
    const executor = createExecutor(environment);
    const response = await executor.execute(
      writeRequest(environment, 'conflict.txt', Buffer.from('stale'), Buffer.from('next'), 2),
      contextFor(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_CONTENT_CONFLICT',
      retryable: false,
      disk_state: 'unchanged',
    }));
    expect(await fs.promises.readFile(target, 'utf8')).toBe('current');
    expect(environment.stateStore.getOperation(
      operationKeyFor(environment, response.operation_id)
    )).toEqual(
      expect.objectContaining({ state: 'receipt', code: 'FILE_CONTENT_CONFLICT' })
    );
  });

  test('create_file and create_directory use exclusive no-overwrite semantics', async () => {
    const executor = createExecutor(environment);
    const file = await executor.execute(
      createFileRequest(environment, 'created.txt', Buffer.from('created'), 3),
      contextFor(environment)
    );
    const directory = await executor.execute(
      createDirectoryRequest(environment, 'created-dir', 4),
      contextFor(environment)
    );
    expect(file).toEqual(expect.objectContaining({ status: 'ok', kind: 'file' }));
    expect(directory).toEqual(expect.objectContaining({ status: 'ok', kind: 'directory' }));
    expect((await fs.promises.stat(path.join(environment.workspace, 'created.txt'))).mode & 0o777)
      .toBe(0o600);
    expect((await fs.promises.stat(path.join(environment.workspace, 'created-dir'))).mode & 0o777)
      .toBe(0o700);

    const exists = await executor.execute(
      createFileRequest(environment, 'created.txt', Buffer.from('different'), 5),
      contextFor(environment)
    );
    expect(exists).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_ALREADY_EXISTS',
      disk_state: 'unchanged',
    }));
    expect(await fs.promises.readFile(path.join(environment.workspace, 'created.txt'), 'utf8'))
      .toBe('created');
  });

  test('direct empty-file create uses paired workspace identity without a Session', async () => {
    const executor = createExecutor(environment);
    const request = directEmptyFileRequest(environment, 'direct.txt', 31);

    const first = await executor.execute(request, contextFor(environment));
    expect(first).toEqual(expect.objectContaining({
      status: 'ok',
      mutation_v: 2,
      session_id: undefined,
      workspace_id: environment.session.workspaceID,
      path: 'direct.txt',
      size: 0,
    }));
    expect(await fs.promises.readFile(path.join(environment.workspace, 'direct.txt')))
      .toEqual(Buffer.alloc(0));

    const replay = await executor.execute({
      ...request,
      request_id: 'request-direct-replay',
      trace_id: 'trace-direct-replay',
    }, contextFor(environment));
    expect(replay).toEqual(expect.objectContaining({ status: 'ok', replayed: true }));
  });

  test('direct create rejects workspace mismatch and nested paths before mutation', async () => {
    const executor = createExecutor(environment);
    const wrongWorkspace = await executor.execute({
      ...directEmptyFileRequest(environment, 'wrong.txt', 32),
      workspace_id: 'wrong-workspace',
    }, contextFor(environment));
    expect(wrongWorkspace).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_WORKSPACE_DENIED',
      disk_state: 'unchanged',
    }));

    const nested = await executor.execute(
      directEmptyFileRequest(environment, 'nested/file.txt', 33),
      contextFor(environment)
    );
    expect(nested).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_INVALID_REQUEST',
      disk_state: 'unchanged',
    }));
    await expect(fs.promises.access(path.join(environment.workspace, 'wrong.txt')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('direct rename handles files and directories without a Session or overwrite', async () => {
    const executor = createExecutor(environment);
    await fs.promises.writeFile(path.join(environment.workspace, 'before.txt'), 'before');
    await fs.promises.mkdir(path.join(environment.workspace, 'before-dir'));

    const file = await executor.execute(
      directRenameRequest(environment, 'before.txt', 'after.txt', 34),
      contextFor(environment)
    );
    const directory = await executor.execute(
      directRenameRequest(environment, 'before-dir', 'after-dir', 35),
      contextFor(environment)
    );

    expect(file).toEqual(expect.objectContaining({
      status: 'ok',
      mutation_v: 2,
      session_id: undefined,
      kind: 'file',
      source_path: 'before.txt',
      destination_path: 'after.txt',
    }));
    expect(directory).toEqual(expect.objectContaining({ status: 'ok', kind: 'directory' }));
    expect(await fs.promises.readFile(path.join(environment.workspace, 'after.txt'), 'utf8'))
      .toBe('before');
    expect((await fs.promises.stat(path.join(environment.workspace, 'after-dir'))).isDirectory())
      .toBe(true);

    await fs.promises.writeFile(path.join(environment.workspace, 'conflict-source.txt'), 'source');
    await fs.promises.writeFile(path.join(environment.workspace, 'conflict-target.txt'), 'target');
    const conflict = await executor.execute(
      directRenameRequest(environment, 'conflict-source.txt', 'conflict-target.txt', 36),
      contextFor(environment)
    );
    expect(conflict).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_ALREADY_EXISTS',
      disk_state: 'unchanged',
    }));
    expect(await fs.promises.readFile(
      path.join(environment.workspace, 'conflict-source.txt'),
      'utf8'
    )).toBe('source');
    expect(await fs.promises.readFile(
      path.join(environment.workspace, 'conflict-target.txt'),
      'utf8'
    )).toBe('target');
  });

  test('rename uses only the injected no-replace adapter and handles EEXIST, EXDEV, and unsupported', async () => {
    const source = path.join(environment.workspace, 'source.txt');
    await fs.promises.writeFile(source, 'source');
    let adapterCalls = 0;
    const adapter = noReplaceAdapter();
    const executor = createExecutor(environment, {
      renameAdapter: {
        available: true,
        atomicNoReplace: true,
        async renameNoReplace(...args) {
          adapterCalls += 1;
          return adapter.renameNoReplace(...args);
        },
      },
    });
    const success = await executor.execute(
      renameRequest(environment, 'source.txt', 'destination.txt', 6),
      contextFor(environment)
    );
    expect(success).toEqual(expect.objectContaining({ status: 'ok', operation: 'rename' }));
    expect(adapterCalls).toBe(1);
    await expect(fs.promises.access(source)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.promises.readFile(
      path.join(environment.workspace, 'destination.txt'),
      'utf8'
    )).toBe('source');

    await fs.promises.writeFile(path.join(environment.workspace, 'race-source.txt'), 'source');
    await fs.promises.writeFile(path.join(environment.workspace, 'race-destination.txt'), 'winner');
    const conflict = await executor.execute(
      renameRequest(environment, 'race-source.txt', 'race-destination.txt', 7),
      contextFor(environment)
    );
    expect(conflict).toEqual(expect.objectContaining({ code: 'FILE_ALREADY_EXISTS' }));
    expect(await fs.promises.readFile(
      path.join(environment.workspace, 'race-destination.txt'),
      'utf8'
    )).toBe('winner');

    await fs.promises.writeFile(path.join(environment.workspace, 'cross-source.txt'), 'source');
    const crossDevice = createExecutor(environment, {
      renameAdapter: {
        available: true,
        atomicNoReplace: true,
        async renameNoReplace() {
          const error = new Error('cross device');
          error.code = 'EXDEV';
          throw error;
        },
      },
    });
    const cross = await crossDevice.execute(
      renameRequest(environment, 'cross-source.txt', 'cross-destination.txt', 8),
      contextFor(environment)
    );
    expect(cross).toEqual(expect.objectContaining({
      code: 'FILE_CROSS_DEVICE_RENAME',
      disk_state: 'unchanged',
      retryable: false,
    }));
    expect(await fs.promises.readFile(
      path.join(environment.workspace, 'cross-source.txt'),
      'utf8'
    )).toBe('source');

    await fs.promises.writeFile(path.join(environment.workspace, 'unsupported-source.txt'), 'source');
    const generationBeforeUnavailable = environment.stateStore.snapshot().generation;
    const unsupported = createExecutor(environment, {
      renameAdapter: { available: false, reason: 'native adapter missing' },
    });
    const unavailable = await unsupported.execute(
      renameRequest(environment, 'unsupported-source.txt', 'unsupported-destination.txt', 9),
      contextFor(environment)
    );
    expect(unavailable).toEqual(expect.objectContaining({
      code: 'FILE_MUTATION_UNAVAILABLE',
      disk_state: 'unchanged',
    }));
    expect(environment.stateStore.snapshot().generation).toBe(generationBeforeUnavailable);
  });

  test('delete separates file and recursive directory behavior', async () => {
    const file = path.join(environment.workspace, 'delete.txt');
    const directory = path.join(environment.workspace, 'delete-dir');
    await fs.promises.writeFile(file, 'delete');
    await fs.promises.mkdir(directory);
    await fs.promises.writeFile(path.join(directory, '.hidden'), 'hidden');
    const executor = createExecutor(environment);

    const deletedFile = await executor.execute(
      deleteRequest(environment, 'delete.txt', 10, {
        expectedSHA256: sha256(Buffer.from('delete')),
      }),
      contextFor(environment)
    );
    expect(deletedFile).toEqual(expect.objectContaining({
      status: 'ok',
      kind: 'file',
      deleted_entries: 1,
    }));

    const requiresRecursive = await executor.execute(
      deleteRequest(environment, 'delete-dir', 11),
      contextFor(environment)
    );
    expect(requiresRecursive).toEqual(expect.objectContaining({
      code: 'FILE_RECURSIVE_REQUIRED',
      disk_state: 'unchanged',
    }));
    expect(await fs.promises.stat(directory)).toBeTruthy();

    const deletedDirectory = await executor.execute(
      deleteRequest(environment, 'delete-dir', 12, { recursive: true }),
      contextFor(environment)
    );
    expect(deletedDirectory).toEqual(expect.objectContaining({
      status: 'ok',
      kind: 'directory',
      recursive: true,
      deleted_entries: 2,
    }));
  });

  test.each(['final', 'dangling', 'parent'])('%s symlink mutation is denied', async variant => {
    const outside = path.join(root, 'outside');
    await fs.promises.mkdir(outside);
    await fs.promises.writeFile(path.join(outside, 'target.txt'), 'outside');
    let requestPath;
    if (variant === 'final') {
      await fs.promises.symlink(path.join(outside, 'target.txt'), path.join(environment.workspace, 'link'));
      requestPath = 'link';
    } else if (variant === 'dangling') {
      await fs.promises.symlink(path.join(outside, 'missing'), path.join(environment.workspace, 'link'));
      requestPath = 'link';
    } else {
      await fs.promises.symlink(outside, path.join(environment.workspace, 'linked-parent'));
      requestPath = 'linked-parent/new.txt';
    }
    const executor = createExecutor(environment);
    const response = await executor.execute(
      createFileRequest(environment, requestPath, Buffer.from('new'), 20 + ['final', 'dangling', 'parent'].indexOf(variant)),
      contextFor(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_SYMLINK_DENIED',
      disk_state: 'unchanged',
    }));
    expect(environment.stateStore.getOperation(
      operationKeyFor(environment, response.operation_id)
    )).toEqual(
      expect.objectContaining({ state: 'receipt', code: 'FILE_SYMLINK_DENIED' })
    );
    expect(await fs.promises.readFile(path.join(outside, 'target.txt'), 'utf8')).toBe('outside');
  });

  test.each(['write', 'delete', 'rename_source', 'rename_destination'])(
    '%s refuses a final symlink without changing link or target',
    async operation => {
      const target = path.join(root, `${operation}-target.txt`);
      const link = path.join(environment.workspace, `${operation}-link`);
      await fs.promises.writeFile(target, 'outside');
      if (operation === 'rename_destination') {
        await fs.promises.rm(target);
      }
      await fs.promises.symlink(target, link);
      if (operation === 'rename_destination') {
        await fs.promises.writeFile(path.join(environment.workspace, 'rename-source.txt'), 'source');
      }
      const request = operation === 'write'
        ? writeRequest(
          environment,
          `${operation}-link`,
          Buffer.from('outside'),
          Buffer.from('replacement'),
          25
        )
        : operation === 'delete'
          ? deleteRequest(environment, `${operation}-link`, 26)
          : operation === 'rename_source'
            ? renameRequest(environment, `${operation}-link`, 'rename-target.txt', 27)
            : renameRequest(
              environment,
              'rename-source.txt',
              `${operation}-link`,
              28
            );
      const response = await createExecutor(environment).execute(
        request,
        contextFor(environment)
      );
      expect(response).toEqual(expect.objectContaining({
        status: 'error',
        code: 'FILE_SYMLINK_DENIED',
        disk_state: 'unchanged',
      }));
      expect((await fs.promises.lstat(link)).isSymbolicLink()).toBe(true);
      if (operation !== 'rename_destination') {
        expect(await fs.promises.readFile(target, 'utf8')).toBe('outside');
      }
      if (operation === 'rename_destination') {
        expect(await fs.promises.readFile(
          path.join(environment.workspace, 'rename-source.txt'),
          'utf8'
        )).toBe('source');
      }
    }
  );

  test('workspace and immutable authorization context cannot be bypassed', async () => {
    const executor = createExecutor(environment);
    const outside = await executor.execute(
      createFileRequest(environment, '../outside.txt', Buffer.from('outside'), 30),
      contextFor(environment)
    );
    expect(outside).toEqual(expect.objectContaining({ code: 'FILE_WORKSPACE_DENIED' }));
    await expect(fs.promises.access(path.join(root, 'outside.txt')))
      .rejects.toMatchObject({ code: 'ENOENT' });

    const wrongSender = await executor.execute(
      createFileRequest(environment, 'wrong-sender.txt', Buffer.from('x'), 31),
      contextFor(environment, SENDER_B)
    );
    expect(wrongSender).toEqual(expect.objectContaining({ code: 'FILE_WORKSPACE_DENIED' }));

    const wrongAgent = await executor.execute(
      { ...createFileRequest(environment, 'wrong-agent.txt', Buffer.from('x'), 32), agent_id: 'other' },
      contextFor(environment)
    );
    expect(wrongAgent).toEqual(expect.objectContaining({ code: 'FILE_WORKSPACE_DENIED' }));
  });

  test('sensitive confirmation is scoped to the actual sender and descendants', async () => {
    await fs.promises.mkdir(path.join(environment.workspace, '.ssh'));
    const approvedSenders = [];
    let liveSession = environment.session;
    const executor = createExecutor(environment, {
      getSession: async sessionID => (sessionID === liveSession.id ? liveSession : null),
      authorizeSensitive: async ({ sender }) => {
        approvedSenders.push(sender);
        return sender === SENDER_A;
      },
    });
    const approved = await executor.execute(
      createFileRequest(environment, '.ssh/allowed.txt', Buffer.from('safe-test'), 40),
      contextFor(environment, SENDER_A)
    );
    expect(approved.status).toBe('ok');

    const otherSessionEnvironment = {
      ...environment,
      session: { ...environment.session, ownerClientID: SENDER_B },
    };
    liveSession = otherSessionEnvironment.session;
    const denied = await executor.execute(
      createFileRequest(otherSessionEnvironment, '.ssh/denied.txt', Buffer.from('safe-test'), 41),
      contextFor(otherSessionEnvironment, SENDER_B)
    );
    expect(denied).toEqual(expect.objectContaining({
      code: 'FILE_SENSITIVE_CONFIRMATION_REQUIRED',
      disk_state: 'unchanged',
    }));
    expect(approvedSenders).toEqual([SENDER_A, SENDER_B]);
  });

  test('recursive delete scans hidden sensitive descendants before changing disk', async () => {
    const directory = path.join(environment.workspace, 'project');
    await fs.promises.mkdir(path.join(directory, '.ssh'), { recursive: true });
    await fs.promises.writeFile(path.join(directory, '.ssh', 'id_test'), 'not-a-real-key');
    await fs.promises.writeFile(path.join(directory, '.hidden'), 'hidden');
    const executor = createExecutor(environment, {
      authorizeSensitive: async () => false,
    });
    const response = await executor.execute(
      deleteRequest(environment, 'project', 50, { recursive: true }),
      contextFor(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      code: 'FILE_SENSITIVE_CONFIRMATION_REQUIRED',
      disk_state: 'unchanged',
    }));
    expect(await fs.promises.readFile(path.join(directory, '.ssh', 'id_test'), 'utf8'))
      .toBe('not-a-real-key');
    expect(await fs.promises.readFile(path.join(directory, '.hidden'), 'utf8')).toBe('hidden');
  });

  test('recursive delete rejects 10,001 entries before mutation', async () => {
    const directory = path.join(environment.workspace, 'large-tree');
    await fs.promises.mkdir(directory);
    const batch = [];
    for (let index = 0; index < 10000; index += 1) {
      batch.push(fs.promises.writeFile(path.join(directory, `entry-${index}`), ''));
      if (batch.length === 250) {
        await Promise.all(batch.splice(0));
      }
    }
    await Promise.all(batch);
    const executor = createExecutor(environment);
    const response = await executor.execute(
      deleteRequest(environment, 'large-tree', 51, { recursive: true }),
      contextFor(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      code: 'FILE_ENTRY_LIMIT',
      disk_state: 'unchanged',
    }));
    expect((await fs.promises.readdir(directory)).length).toBe(10000);
  });

  test('same operation invoked 100 times is singleflight and mutates once', async () => {
    const target = path.join(environment.workspace, 'singleflight.txt');
    const original = Buffer.from('original');
    const replacement = Buffer.from('replacement');
    await fs.promises.writeFile(target, original);
    let renameCalls = 0;
    const fsPromises = new Proxy(fs.promises, {
      get(targetFS, property) {
        if (property === 'rename') {
          return async (...args) => {
            renameCalls += 1;
            return targetFS.rename(...args);
          };
        }
        return Reflect.get(targetFS, property).bind(targetFS);
      },
    });
    const executor = createExecutor(environment, { fsPromises });
    const request = writeRequest(environment, 'singleflight.txt', original, replacement, 60);
    const responses = await Promise.all(Array.from({ length: 100 }, (_, index) => (
      executor.execute({
        ...request,
        request_id: `singleflight-${index}`,
        trace_id: `singleflight-trace-${index}`,
      }, contextFor(environment))
    )));
    expect(renameCalls).toBe(1);
    expect(responses.every(response => response.status === 'ok')).toBe(true);
    expect(new Set(responses.map(response => response.request_id)).size).toBe(100);
  });

  test('same workspace serializes mutations while different workspaces can proceed in parallel', async () => {
    const secondWorkspace = path.join(root, 'workspace-two');
    await fs.promises.mkdir(secondWorkspace);
    const canonicalSecondWorkspace = await fs.promises.realpath(secondWorkspace);
    const second = {
      ...environment,
      workspace: canonicalSecondWorkspace,
      session: {
        ...environment.session,
        id: 'session-two',
        workspaceID: workspaceID(canonicalSecondWorkspace),
        workspacePath: canonicalSecondWorkspace,
      },
    };
    const events = [];
    let releaseFirst;
    let markFirstBlocked;
    const firstGate = new Promise(resolve => { releaseFirst = resolve; });
    const firstBlocked = new Promise(resolve => { markFirstBlocked = resolve; });
    const executor = createExecutor(environment, {
      getSession: async sessionID => {
        if (sessionID === environment.session.id) return environment.session;
        if (sessionID === second.session.id) return second.session;
        return null;
      },
      faultInjector: async (stage, details) => {
        const prepared = details?.prepared;
        if (stage === 'after_intent' && prepared?.request?.path === 'one') {
          events.push('first-blocked');
          markFirstBlocked();
          await firstGate;
        } else if (stage === 'after_intent' && prepared?.request?.path === 'parallel') {
          events.push('second-progress');
        }
      },
    });
    const first = executor.execute(
      createDirectoryRequest(environment, 'one', 70),
      contextFor(environment)
    );
    await firstBlocked;
    const queuedSameWorkspace = executor.execute(
      createDirectoryRequest(environment, 'two', 71),
      contextFor(environment)
    );
    const parallelWorkspace = executor.execute(
      createDirectoryRequest(second, 'parallel', 72),
      contextFor(second)
    );
    await parallelWorkspace;
    expect(events).toContain('second-progress');
    expect(events.filter(event => event === 'first-blocked')).toHaveLength(1);
    releaseFirst();
    await Promise.all([first, queuedSameWorkspace]);
  });

  test.each([
    ['after_intent', 'FILE_MUTATION_STATE_UNCERTAIN'],
    ['after_mutation', 'FILE_MUTATION_STATE_UNCERTAIN'],
    ['before_witness', 'FILE_MUTATION_STATE_UNCERTAIN'],
    ['before_receipt', 'FILE_RECEIPT_PERSIST_FAILED'],
  ])('fault at %s never reports clean success', async (stage, expectedCode) => {
    const executor = createExecutor(environment, {
      faultInjector: async current => {
        if (current === stage) {
          const error = new Error(`fault at ${stage}`);
          error.code = 'EIO';
          throw error;
        }
      },
    });
    const response = await executor.execute(
      createDirectoryRequest(environment, `fault-${stage}`, 80 + [
        'after_intent',
        'after_mutation',
        'before_witness',
        'before_receipt',
      ].indexOf(stage)),
      contextFor(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      code: expectedCode,
    }));
    expect(response.disk_state).not.toBe('unchanged');
  });

  test('shutdown waits for an admitted mutation and leaves no temporary file', async () => {
    const target = path.join(environment.workspace, 'shutdown.txt');
    const original = Buffer.from('original');
    const replacement = Buffer.from('replacement');
    await fs.promises.writeFile(target, original);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const executor = createExecutor(environment, {
      faultInjector: async stage => {
        if (stage === 'after_intent') await gate;
      },
    });
    const running = executor.execute(
      writeRequest(environment, 'shutdown.txt', original, replacement, 90),
      contextFor(environment)
    );
    await new Promise(resolve => setImmediate(resolve));
    let shutdownSettled = false;
    const shutdown = executor.shutdown().then(() => { shutdownSettled = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(shutdownSettled).toBe(false);
    release();
    await Promise.all([running, shutdown]);
    const leftovers = (await fs.promises.readdir(environment.workspace))
      .filter(name => name.includes('.chatcc-mutation-'));
    expect(leftovers).toEqual([]);
  });

  test.each(['file', 'directory'])(
    'create_%s persists an unchanged conflict when the target appears after intent',
    async kind => {
      const targetName = `raced-${kind}`;
      let injected = false;
      const executor = createExecutor(environment, {
        faultInjector: async stage => {
          if (stage !== 'after_intent' || injected) return;
          injected = true;
          const target = path.join(environment.workspace, targetName);
          if (kind === 'file') await fs.promises.writeFile(target, 'racer');
          else await fs.promises.mkdir(target);
        },
      });
      const request = kind === 'file'
        ? createFileRequest(environment, targetName, Buffer.from('ours'), 100)
        : createDirectoryRequest(environment, targetName, 101);
      const response = await executor.execute(request, contextFor(environment));
      expect(response).toEqual(expect.objectContaining({
        status: 'error',
        code: 'FILE_ALREADY_EXISTS',
        disk_state: 'unchanged',
      }));
      expect(environment.stateStore.getOperation(
        operationKeyFor(environment, response.operation_id)
      )).toEqual(
        expect.objectContaining({ state: 'receipt', code: 'FILE_ALREADY_EXISTS' })
      );
    }
  );

  test.each([
    ['temp_write', 'FILE_MUTATION_STATE_UNCERTAIN'],
    ['temp_fsync', 'FILE_MUTATION_STATE_UNCERTAIN'],
    ['temp_close', 'FILE_MUTATION_STATE_UNCERTAIN'],
    ['rename', 'FILE_MUTATION_STATE_UNCERTAIN'],
    ['parent_open', 'FILE_FSYNC_FAILED'],
    ['parent_fsync', 'FILE_FSYNC_FAILED'],
    ['parent_close', 'FILE_FSYNC_FAILED'],
  ])('write %s fault is observable and leaves no temporary file', async (stage, code) => {
    const target = path.join(environment.workspace, `io-${stage}.txt`);
    const original = Buffer.from('original');
    const replacement = Buffer.from('replacement');
    await fs.promises.writeFile(target, original);
    const executor = createExecutor(environment, {
      fsPromises: faultingWriteFS(stage),
    });
    const response = await executor.execute(
      writeRequest(environment, `io-${stage}.txt`, original, replacement, 110 + [
        'temp_write',
        'temp_fsync',
        'temp_close',
        'rename',
        'parent_open',
        'parent_fsync',
        'parent_close',
      ].indexOf(stage)),
      contextFor(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      code,
    }));
    const leftovers = (await fs.promises.readdir(environment.workspace))
      .filter(name => name.includes('.chatcc-mutation-'));
    expect(leftovers).toEqual([]);
    if (stage.startsWith('parent_')) {
      expect(await fs.promises.readFile(target)).toEqual(replacement);
      expect(environment.stateStore.getOperation(
        operationKeyFor(environment, response.operation_id)
      )).toEqual(
        expect.objectContaining({
          state: 'receipt',
          code: 'FILE_FSYNC_FAILED',
          disk_state: 'unknown',
        })
      );
    } else {
      expect(await fs.promises.readFile(target)).toEqual(original);
      expect(environment.stateStore.getOperation(
        operationKeyFor(environment, response.operation_id)
      )).toEqual(
        expect.objectContaining({ state: 'intent' })
      );
    }
  });

  test.each([
    ['appendIntent', 'before_mutation', 'FILE_MUTATION_FAILED'],
    ['appendAppliedWitness', 'after_mutation', 'FILE_MUTATION_STATE_UNCERTAIN'],
    ['appendReceipt', 'after_witness', 'FILE_RECEIPT_PERSIST_FAILED'],
  ])(
    '%s persistence failure reports the correct mutation boundary',
    async (method, boundary, expectedCode) => {
      const original = environment.stateStore[method].bind(environment.stateStore);
      let calls = 0;
      environment.stateStore[method] = async (...args) => {
        calls += 1;
        if (calls === 1) {
          const error = new Error(`injected ${method} EIO`);
          error.code = 'EIO';
          throw error;
        }
        return original(...args);
      };
      const targetName = `state-${method}`;
      const response = await createExecutor(environment).execute(
        createDirectoryRequest(environment, targetName, 125 + [
          'appendIntent',
          'appendAppliedWitness',
          'appendReceipt',
        ].indexOf(method)),
        contextFor(environment)
      );
      expect(response).toEqual(expect.objectContaining({
        status: 'error',
        code: expectedCode,
      }));
      const exists = await fs.promises.lstat(path.join(environment.workspace, targetName))
        .then(() => true, () => false);
      expect(exists).toBe(boundary !== 'before_mutation');
      const operation = environment.stateStore.getOperation(
        operationKeyFor(environment, response.operation_id)
      );
      if (method === 'appendIntent') expect(operation).toBeUndefined();
      if (method === 'appendAppliedWitness') {
        expect(operation).toEqual(expect.objectContaining({ state: 'intent' }));
      }
      if (method === 'appendReceipt') {
        expect(operation).toEqual(expect.objectContaining({ state: 'applied_witness' }));
      }
    }
  );

  test('partial recursive delete is reported unknown and never as unchanged', async () => {
    const directory = path.join(environment.workspace, 'partial-delete');
    await fs.promises.mkdir(directory);
    await fs.promises.writeFile(path.join(directory, 'first.txt'), 'first');
    await fs.promises.writeFile(path.join(directory, 'second.txt'), 'second');
    const io = new Proxy(fs.promises, {
      get(targetFS, property) {
        if (property === 'rm') {
          return async target => {
            await targetFS.unlink(path.join(target, 'first.txt'));
            const error = new Error('injected partial recursive delete');
            error.code = 'EIO';
            throw error;
          };
        }
        return Reflect.get(targetFS, property).bind(targetFS);
      },
    });
    const response = await createExecutor(environment, { fsPromises: io }).execute(
      deleteRequest(environment, 'partial-delete', 129, { recursive: true }),
      contextFor(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_MUTATION_STATE_UNCERTAIN',
      disk_state: 'unknown',
    }));
    await expect(fs.promises.lstat(path.join(directory, 'first.txt')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.promises.readFile(path.join(directory, 'second.txt'), 'utf8')).toBe('second');
  });

  test('concurrent reuse of operation_id with different fingerprint fails closed', async () => {
    const target = path.join(environment.workspace, 'fingerprint-race.txt');
    const original = Buffer.from('original');
    await fs.promises.writeFile(target, original);
    const executor = createExecutor(environment);
    const first = writeRequest(
      environment,
      'fingerprint-race.txt',
      original,
      Buffer.from('first'),
      130
    );
    const second = {
      ...writeRequest(
        environment,
        'fingerprint-race.txt',
        original,
        Buffer.from('second'),
        131
      ),
      operation_id: first.operation_id,
      operation_created_at: first.operation_created_at,
      operation_expires_at: first.operation_expires_at,
    };
    const responses = await Promise.all([
      executor.execute(first, contextFor(environment)),
      executor.execute(second, contextFor(environment)),
    ]);
    expect(responses.filter(response => response.status === 'ok')).toHaveLength(1);
    expect(responses.filter(response => response.code === 'FILE_IDEMPOTENCY_CONFLICT'))
      .toHaveLength(1);
  });

  test('durable receipt replays after store restart without project file access', async () => {
    const target = path.join(environment.workspace, 'restart-replay.txt');
    const original = Buffer.from('original');
    const replacement = Buffer.from('replacement');
    await fs.promises.writeFile(target, original);
    const request = writeRequest(
      environment,
      'restart-replay.txt',
      original,
      replacement,
      140
    );
    const first = await createExecutor(environment).execute(request, contextFor(environment));
    expect(first.status).toBe('ok');
    await environment.stateStore.close();
    environment.stateStore = await FileMutationStateStore.open({
      stateDir: environment.stateDir,
      agentID: AGENT_ID,
      identityBindingPath: environment.bindingPath,
    });
    const denyProjectAccess = new Proxy(fs.promises, {
      get(targetFS, property) {
        if (['realpath', 'stat', 'lstat', 'readFile', 'open'].includes(property)) {
          return async () => {
            throw new Error(`project access during durable replay: ${property}`);
          };
        }
        return Reflect.get(targetFS, property).bind(targetFS);
      },
    });
    const replay = await createExecutor(environment, {
      fsPromises: denyProjectAccess,
    }).execute({
      ...request,
      request_id: 'restart-replay-request',
      trace_id: 'restart-replay-trace',
    }, contextFor(environment));
    expect(replay).toEqual(expect.objectContaining({
      status: 'ok',
      replayed: true,
      request_id: 'restart-replay-request',
      trace_id: 'restart-replay-trace',
    }));
  });
});

test('failed exclusive open never removes an unowned staging path', async () => {
  const { executeMarkdownSave, mutateWrite } = require('../src/file-mutation-atomic');
  const io = {
    open: jest.fn().mockRejectedValue(Object.assign(new Error('occupied'), { code: 'EEXIST' })),
    unlink: jest.fn(), readFile: async () => Buffer.from(''),
  };
  const target = { lexical: '/example', canonical: '/example' };
  const prepared = { revalidate: async () => target, authorization: {} };
  await expect(executeMarkdownSave(prepared, { io })).resolves.toMatchObject({ status: 'error' });
  const currentHash = require('crypto').createHash('sha256').update('').digest('hex');
  await expect(mutateWrite(prepared, { target, currentHash }, { io, recheck: async () => ({}) }))
    .rejects.toMatchObject({ code: 'EEXIST' });
  expect(io.open).toHaveBeenCalledTimes(2);
  expect(io.unlink).not.toHaveBeenCalled();
});
