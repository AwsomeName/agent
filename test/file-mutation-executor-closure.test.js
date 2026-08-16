const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  FileMutationExecutor,
  sanitizeFileMutationResponse,
} = require('../src/file-mutation-executor');
const {
  FileMutationStateStore,
  RECEIPT_RETENTION_MS,
} = require('../src/file-mutation-state-store');
const {
  DAY_MS,
  canonicalizeJCS,
} = require('../src/file-mutation-fingerprint');
const { workspaceID } = require('../src/workspace-discovery');

const AGENT_ID = 'agent_file_mutation_executor_closure';
const SENDER = 'studio-closure-owner';
const OTHER_SENDER = 'studio-closure-other';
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

function operationIDAt(timestamp, seed) {
  const prefix = Number(timestamp).toString(16).padStart(12, '0');
  return `${prefix.slice(0, 8)}-${prefix.slice(8)}-7fe2-8588-${Number(seed)
    .toString(16)
    .padStart(12, '0')}`;
}

function common(environment, operation, seed) {
  return {
    request_id: `closure-request-${seed}`,
    trace_id: `closure-trace-${seed}`,
    operation,
    operation_id: operationID(seed),
    operation_created_at: CREATED_AT,
    operation_expires_at: CREATED_AT + DAY_MS,
    agent_id: AGENT_ID,
    session_id: environment.session.id,
    workspace_id: environment.session.workspaceID,
  };
}

function writeRequest(environment, target, current, next, seed) {
  return {
    ...common(environment, 'write', seed),
    path: target,
    encoding: 'utf8',
    total_bytes: next.length,
    content_sha256: sha256(next),
    expected_sha256: sha256(current),
    content_base64: next.toString('base64'),
  };
}

function createFileRequest(environment, target, content, seed) {
  return {
    ...common(environment, 'create_file', seed),
    path: target,
    kind: 'file',
    overwrite: false,
    encoding: 'utf8',
    total_bytes: content.length,
    content_sha256: sha256(content),
    content_base64: content.toString('base64'),
  };
}

function createDirectoryRequest(environment, target, seed) {
  return {
    ...common(environment, 'create_directory', seed),
    path: target,
    kind: 'directory',
    overwrite: false,
  };
}

function renameRequest(environment, source, destination, seed) {
  return {
    ...common(environment, 'rename', seed),
    source_path: source,
    destination_path: destination,
    overwrite: false,
  };
}

function deleteRequest(environment, target, seed) {
  return {
    ...common(environment, 'delete', seed),
    path: target,
    recursive: false,
  };
}

async function createEnvironment(root, options = {}) {
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  const bindingPath = path.join(root, 'binding.json');
  await fs.promises.mkdir(workspace);
  const canonicalWorkspace = await fs.promises.realpath(workspace);
  const binding = withChecksum({
    version: 1,
    agent_id_hash: sha256(Buffer.from(AGENT_ID, 'utf8')),
    status: 'first_upgrade_authorized',
    provision_authorization_id: crypto.randomUUID(),
  });
  await fs.promises.writeFile(bindingPath, canonicalizeJCS(binding), { mode: 0o600 });
  const stateStore = await FileMutationStateStore.provision({
    stateDir,
    agentID: AGENT_ID,
    identityBindingPath: bindingPath,
    maxPendingIntents: options.maxPendingIntents,
    maxProtectedReceipts: options.maxProtectedReceipts,
  });
  return {
    workspace: canonicalWorkspace,
    stateDir,
    bindingPath,
    stateStoreOptions: {
      maxPendingIntents: options.maxPendingIntents,
      maxProtectedReceipts: options.maxProtectedReceipts,
    },
    stateStore,
    session: {
      id: 'closure-session',
      ownerClientID: SENDER,
      workspaceID: workspaceID(canonicalWorkspace),
      workspacePath: canonicalWorkspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
    },
  };
}

function context(environment, sender = SENDER) {
  return {
    actualSender: sender,
    agentID: AGENT_ID,
    session: environment.session,
  };
}

function nativeAdapter(overrides = {}) {
  return {
    available: true,
    atomicNoReplace: true,
    async renameNoReplace(source, destination) {
      await fs.promises.rename(source, destination);
    },
    ...overrides,
  };
}

function ownedCreateAdapter(fsPromises, renameAdapter, overrides = {}) {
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
    ...overrides,
  };
}

function createExecutor(environment, options = {}) {
  const io = options.fsPromises || fs.promises;
  const renameAdapter = options.renameAdapter || nativeAdapter();
  return new FileMutationExecutor({
    stateStore: environment.stateStore,
    fsPromises: io,
    renameAdapter,
    createFileAdapter: options.createFileAdapter || ownedCreateAdapter(io, renameAdapter),
    now: options.now || (() => CREATED_AT),
    isPairedClient: sender => sender === SENDER || sender === OTHER_SENDER,
    getSession: options.getSession || (async sessionID => (
      sessionID === environment.session.id ? environment.session : null
    )),
    authorizeSensitive: options.authorizeSensitive || (async () => true),
    faultInjector: options.faultInjector,
  });
}

function operationKeyFor(environment, operationIDValue, sender = SENDER) {
  return `${sha256(Buffer.from(canonicalizeJCS({
    actual_sender: sender,
    agent_id: AGENT_ID,
    session_id: environment.session.id,
    workspace_id: environment.session.workspaceID,
  }), 'utf8'))}:${operationIDValue}`;
}

async function reopen(environment) {
  await environment.stateStore.close();
  environment.stateStore = await FileMutationStateStore.open({
    stateDir: environment.stateDir,
    agentID: AGENT_ID,
    identityBindingPath: environment.bindingPath,
    ...environment.stateStoreOptions,
  });
}

function createCleanupFaultFS(stage) {
  let injected = false;
  const eio = message => Object.assign(new Error(message), { code: 'EIO' });
  return new Proxy(fs.promises, {
    get(target, property) {
      if (property === 'unlink') {
        return async (...args) => {
          if (stage === 'unlink' && !injected) {
            injected = true;
            throw eio('injected cleanup unlink failure');
          }
          return target.unlink(...args);
        };
      }
      if (property === 'open') {
        return async (targetPath, flags, mode) => {
          const isCreateTarget = flags === 'wx' && !String(targetPath).includes('.chatcc-mutation-');
          const isDirectory = flags === 'r';
          if (stage === 'parent_open' && isDirectory && !injected) {
            injected = true;
            throw eio('injected cleanup parent open failure');
          }
          const handle = await target.open(targetPath, flags, mode);
          return {
            writeFile: async (...args) => {
              const result = await handle.writeFile(...args);
              if (stage === 'write' && isCreateTarget && !injected) {
                injected = true;
                throw eio('injected create write failure');
              }
              return result;
            },
            sync: async () => {
              const result = await handle.sync();
              const targetStage = isDirectory ? 'parent_fsync' : 'fsync';
              if (stage === targetStage && !injected) {
                injected = true;
                throw eio(`injected ${targetStage} failure`);
              }
              return result;
            },
            close: async () => {
              const result = await handle.close();
              const targetStage = isDirectory ? 'parent_close' : 'close';
              if (stage === targetStage && !injected) {
                injected = true;
                throw eio(`injected ${targetStage} failure`);
              }
              return result;
            },
          };
        };
      }
      return Reflect.get(target, property).bind(target);
    },
  });
}

describe('FileMutationExecutor closure invariants', () => {
  jest.setTimeout(60000);
  let root;
  let environment;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(process.cwd(), '.file-mutation-closure-'));
    environment = await createEnvironment(root);
  });

  afterEach(async () => {
    await environment?.stateStore?.close().catch(() => {});
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  test.each([
    ['deleted', () => null],
    ['owner', session => ({ ...session, ownerClientID: OTHER_SENDER })],
    ['workspace', session => ({ ...session, workspaceID: 'ws_replaced' })],
    ['projectMode', session => ({ ...session, projectMode: 'legacy' })],
  ])('live Session %s after intent prevents mutation', async (_name, mutateSession) => {
    let liveSession = environment.session;
    let resolverCalls = 0;
    const executor = createExecutor(environment, {
      getSession: async () => {
        resolverCalls += 1;
        return liveSession;
      },
      faultInjector: async stage => {
        if (stage === 'after_intent') liveSession = mutateSession(environment.session);
      },
    });
    const target = path.join(environment.workspace, `revoked-${_name}`);
    const response = await executor.execute(
      createDirectoryRequest(environment, `revoked-${_name}`, 300 + resolverCalls),
      context(environment)
    );
    expect(resolverCalls).toBeGreaterThanOrEqual(3);
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      disk_state: 'unchanged',
    }));
    await expect(fs.promises.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('Session revoked after preflight is rejected before durable intent admission', async () => {
    let resolverCalls = 0;
    const executor = createExecutor(environment, {
      getSession: async () => {
        resolverCalls += 1;
        return resolverCalls === 1 ? environment.session : null;
      },
    });
    const response = await executor.execute(
      createDirectoryRequest(environment, 'revoked-before-intent', 305),
      context(environment)
    );
    expect(resolverCalls).toBe(2);
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_WORKSPACE_DENIED',
      retryable: false,
      disk_state: 'unchanged',
    }));
    expect(environment.stateStore.snapshot().generation).toBe(0);
    await expect(fs.promises.lstat(
      path.join(environment.workspace, 'revoked-before-intent')
    )).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('directory rename rescans sensitive descendants after durable intent', async () => {
    const source = path.join(environment.workspace, 'rename-source');
    await fs.promises.mkdir(path.join(source, 'nested'), { recursive: true });
    await fs.promises.writeFile(path.join(source, 'nested', 'ordinary.txt'), 'ordinary');
    let adapterCalls = 0;
    const executor = createExecutor(environment, {
      authorizeSensitive: async () => false,
      renameAdapter: nativeAdapter({
        async renameNoReplace(sourcePath, destinationPath) {
          adapterCalls += 1;
          await fs.promises.rename(sourcePath, destinationPath);
        },
      }),
      faultInjector: async stage => {
        if (stage !== 'after_intent') return;
        await fs.promises.mkdir(path.join(source, 'nested', '.ssh'));
        await fs.promises.writeFile(
          path.join(source, 'nested', '.ssh', 'credentials'),
          'test-only-secret'
        );
      },
    });
    const response = await executor.execute(
      renameRequest(environment, 'rename-source', 'rename-destination', 310),
      context(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_SENSITIVE_CONFIRMATION_REQUIRED',
      disk_state: 'unchanged',
    }));
    expect(adapterCalls).toBe(0);
    expect(await fs.promises.lstat(source)).toBeTruthy();
    await expect(fs.promises.lstat(path.join(environment.workspace, 'rename-destination')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('shutdown lets an already admitted mutation finish durably', async () => {
    let release;
    let admitted;
    const gate = new Promise(resolve => { release = resolve; });
    const admittedPromise = new Promise(resolve => { admitted = resolve; });
    const executor = createExecutor(environment, {
      faultInjector: async stage => {
        if (stage !== 'after_intent') return;
        admitted();
        await gate;
      },
    });
    const running = executor.execute(
      createDirectoryRequest(environment, 'shutdown-safe', 320),
      context(environment)
    );
    await admittedPromise;
    const shutdown = executor.shutdown();
    release();
    const response = await running;
    await shutdown;
    expect(response).toEqual(expect.objectContaining({ status: 'ok', disk_state: 'changed' }));
    expect(await fs.promises.lstat(path.join(environment.workspace, 'shutdown-safe')))
      .toBeTruthy();
    expect(executor.inflight.size).toBe(0);
    const after = await executor.execute(
      createDirectoryRequest(environment, 'shutdown-rejected', 321),
      context(environment)
    );
    expect(after).toEqual(expect.objectContaining({ code: 'FILE_MUTATION_UNAVAILABLE' }));
    await expect(fs.promises.lstat(path.join(environment.workspace, 'shutdown-rejected')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  test.each([
    ['write', 0],
    ['create_file', 1],
    ['create_directory', 2],
    ['rename', 3],
    ['delete', 4],
  ])(
    'unchanged %s intent remains retryable across two restarts without reapplying',
    async (operation, index) => {
      const current = Buffer.from('current');
      let request;
      if (operation === 'write') {
        await fs.promises.writeFile(path.join(environment.workspace, 'recover-write.txt'), current);
        request = writeRequest(
          environment,
          'recover-write.txt',
          current,
          Buffer.from('replacement'),
          330 + index
        );
      } else if (operation === 'create_file') {
        request = createFileRequest(
          environment,
          'recover-create-file.txt',
          Buffer.from('created'),
          330 + index
        );
      } else if (operation === 'create_directory') {
        request = createDirectoryRequest(environment, 'recover-create-directory', 330 + index);
      } else if (operation === 'rename') {
        await fs.promises.writeFile(path.join(environment.workspace, 'recover-source.txt'), current);
        request = renameRequest(
          environment,
          'recover-source.txt',
          'recover-destination.txt',
          330 + index
        );
      } else {
        await fs.promises.writeFile(path.join(environment.workspace, 'recover-delete.txt'), current);
        request = deleteRequest(environment, 'recover-delete.txt', 330 + index);
      }
      const first = createExecutor(environment, {
        faultInjector: async stage => {
          if (stage === 'after_intent') {
            const error = new Error('stop after durable intent');
            error.code = 'EIO';
            throw error;
          }
        },
      });
      await first.execute(request, context(environment));
      for (let restart = 0; restart < 2; restart += 1) {
        await reopen(environment);
        const response = await createExecutor(environment).execute(
          {
            ...request,
            request_id: `recovery-${operation}-${restart}`,
            trace_id: `recovery-trace-${operation}-${restart}`,
          },
          context(environment)
        );
        expect(response).toEqual(expect.objectContaining({
          status: 'error',
          code: 'FILE_MUTATION_FAILED',
          retryable: true,
          disk_state: 'unchanged',
        }));
      }
      if (operation === 'write' || operation === 'delete') {
        expect(await fs.promises.readFile(
          path.join(
            environment.workspace,
            operation === 'write' ? 'recover-write.txt' : 'recover-delete.txt'
          )
        )).toEqual(current);
      }
      if (operation === 'rename') {
        expect(await fs.promises.readFile(
          path.join(environment.workspace, 'recover-source.txt')
        )).toEqual(current);
      }
    }
  );

  test('partial create never unlinks a competitor that replaced the target entry', async () => {
    const target = path.join(environment.workspace, 'create-race.txt');
    const displaced = path.join(environment.workspace, 'displaced-partial.txt');
    const renameAdapter = nativeAdapter();
    const createFileAdapter = ownedCreateAdapter(fs.promises, renameAdapter, {
      async createStaging({ parent_path: parentPath, operation_id: operationIDValue, mode }) {
        const stagingPath = path.join(parentPath, `.chatcc-create-race-${operationIDValue}`);
        const handle = await fs.promises.open(stagingPath, 'wx', mode);
        return {
          path: stagingPath,
          handle: {
            writeFile: async data => {
              await handle.writeFile(data);
              await handle.close();
              await fs.promises.rename(stagingPath, displaced);
              await fs.promises.writeFile(target, 'competitor-owned');
              const error = new Error('injected create write failure after replacement');
              error.code = 'EIO';
              throw error;
            },
            sync: (...args) => handle.sync(...args),
            close: async () => {},
          },
        };
      },
      async discardOwned() {
        return { proven: false, parent_synced: false };
      },
    });
    const response = await createExecutor(environment, { createFileAdapter }).execute(
      createFileRequest(environment, 'create-race.txt', Buffer.from('agent-partial'), 376),
      context(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_MUTATION_STATE_UNCERTAIN',
      disk_state: 'unknown',
    }));
    expect(await fs.promises.readFile(target, 'utf8')).toBe('competitor-owned');
    expect(await fs.promises.readFile(displaced, 'utf8')).toBe('agent-partial');
  });

  test('create_file fails before project preflight without an ownership-safe adapter', async () => {
    const target = path.join(environment.workspace, 'adapter-unavailable.txt');
    let targetInspections = 0;
    const io = new Proxy(fs.promises, {
      get(targetFS, property) {
        if (!['lstat', 'readFile', 'readdir'].includes(property)) {
          return Reflect.get(targetFS, property).bind(targetFS);
        }
        return async (targetPath, ...args) => {
          if (String(targetPath).includes('adapter-unavailable')) targetInspections += 1;
          return targetFS[property](targetPath, ...args);
        };
      },
    });
    const request = createFileRequest(
      environment,
      'adapter-unavailable.txt',
      Buffer.from('not-written'),
      382
    );
    const response = await createExecutor(environment, {
      fsPromises: io,
      createFileAdapter: {
        available: false,
        reason: 'native owned-staging adapter unavailable',
      },
    }).execute(request, context(environment));
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_MUTATION_UNAVAILABLE',
      retryable: false,
      disk_state: 'unchanged',
    }));
    expect(targetInspections).toBe(0);
    await expect(fs.promises.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(environment.stateStore.getOperation(
      operationKeyFor(environment, request.operation_id)
    )).toBeUndefined();
  });

  test('expired unchanged intent becomes a durable operation-expired receipt', async () => {
    const request = createDirectoryRequest(environment, 'expired-unchanged', 377);
    await createExecutor(environment, {
      faultInjector: async stage => {
        if (stage === 'after_intent') throw Object.assign(new Error('stop'), { code: 'EIO' });
      },
    }).execute(request, context(environment));
    await reopen(environment);
    const afterDeadline = request.operation_expires_at + RECEIPT_RETENTION_MS + 1;
    const response = await createExecutor(environment, {
      now: () => afterDeadline,
    }).execute(request, context(environment));
    expect(response).toEqual(expect.objectContaining({
      code: 'FILE_OPERATION_EXPIRED',
      retryable: false,
      disk_state: 'unchanged',
    }));
    expect(environment.stateStore.getOperation(
      operationKeyFor(environment, request.operation_id)
    )).toEqual(expect.objectContaining({
      state: 'receipt',
      code: 'FILE_OPERATION_EXPIRED',
    }));
    await reopen(environment);
    await reopen(environment);
    await expect(createExecutor(environment, {
      now: () => afterDeadline,
    }).execute(request, context(environment))).resolves.toEqual(expect.objectContaining({
      code: 'FILE_OPERATION_EXPIRED',
      replayed: true,
      disk_state: 'unchanged',
    }));
  });

  test('expired ambiguous intent becomes a durable uncertain receipt', async () => {
    const request = createFileRequest(
      environment,
      'expired-ambiguous.txt',
      Buffer.from('ours'),
      378
    );
    await createExecutor(environment, {
      faultInjector: async stage => {
        if (stage === 'after_intent') throw Object.assign(new Error('stop'), { code: 'EIO' });
      },
    }).execute(request, context(environment));
    await fs.promises.writeFile(
      path.join(environment.workspace, 'expired-ambiguous.txt'),
      'external'
    );
    await reopen(environment);
    const afterDeadline = request.operation_expires_at + RECEIPT_RETENTION_MS + 1;
    const response = await createExecutor(environment, {
      now: () => afterDeadline,
    }).execute(request, context(environment));
    expect(response).toEqual(expect.objectContaining({
      code: 'FILE_MUTATION_STATE_UNCERTAIN',
      retryable: false,
      disk_state: 'unknown',
    }));
    expect(environment.stateStore.getOperation(
      operationKeyFor(environment, request.operation_id)
    )).toEqual(expect.objectContaining({
      state: 'receipt',
      code: 'FILE_MUTATION_STATE_UNCERTAIN',
    }));
    await reopen(environment);
    await reopen(environment);
    await expect(createExecutor(environment, {
      now: () => afterDeadline,
    }).execute(request, context(environment))).resolves.toEqual(expect.objectContaining({
      code: 'FILE_MUTATION_STATE_UNCERTAIN',
      replayed: true,
      disk_state: 'unknown',
    }));
  });

  test('expired applied witness still completes and replays its original result', async () => {
    const request = createDirectoryRequest(environment, 'expired-witness', 379);
    const appendReceipt = environment.stateStore.appendReceipt.bind(environment.stateStore);
    let rejected = false;
    environment.stateStore.appendReceipt = async (...args) => {
      if (!rejected) {
        rejected = true;
        throw Object.assign(new Error('receipt unavailable'), { code: 'EIO' });
      }
      return appendReceipt(...args);
    };
    const first = await createExecutor(environment).execute(request, context(environment));
    expect(first.code).toBe('FILE_RECEIPT_PERSIST_FAILED');
    expect(environment.stateStore.getOperation(
      operationKeyFor(environment, request.operation_id)
    )?.state).toBe('applied_witness');
    environment.stateStore.appendReceipt = appendReceipt;
    await reopen(environment);
    const afterDeadline = CREATED_AT + DAY_MS + (5 * 60 * 1000) + 1;
    const recovered = await createExecutor(environment, {
      now: () => afterDeadline,
    }).execute(request, context(environment));
    expect(recovered).toEqual(expect.objectContaining({
      status: 'ok',
      replayed: true,
      disk_state: 'changed',
    }));
  });

  test('expired intent terminalization and retention cleanup release reserved capacity', async () => {
    await environment.stateStore.close();
    await fs.promises.rm(environment.stateDir, { recursive: true, force: true });
    const paths = FileMutationStateStore.paths(environment.stateDir);
    for (const target of [...paths.guards, paths.identity]) {
      await fs.promises.rm(target, { force: true });
    }
    const binding = withChecksum({
      version: 1,
      agent_id_hash: sha256(Buffer.from(AGENT_ID, 'utf8')),
      status: 'first_upgrade_authorized',
      provision_authorization_id: crypto.randomUUID(),
    });
    await fs.promises.writeFile(
      environment.bindingPath,
      canonicalizeJCS(binding),
      { mode: 0o600 }
    );
    environment.stateStoreOptions = {
      maxPendingIntents: 1,
      maxProtectedReceipts: 1,
    };
    environment.stateStore = await FileMutationStateStore.provision({
      stateDir: environment.stateDir,
      agentID: AGENT_ID,
      identityBindingPath: environment.bindingPath,
      ...environment.stateStoreOptions,
    });

    const expired = createDirectoryRequest(environment, 'expired-capacity', 380);
    await createExecutor(environment, {
      faultInjector: async stage => {
        if (stage === 'after_intent') {
          throw Object.assign(new Error('stop after intent'), { code: 'EIO' });
        }
      },
    }).execute(expired, context(environment));
    await reopen(environment);

    const terminalizedAt = expired.operation_expires_at + (5 * 60 * 1000) + 1;
    const terminalized = await createExecutor(environment, {
      now: () => terminalizedAt,
    }).execute(expired, context(environment));
    expect(terminalized).toEqual(expect.objectContaining({
      code: 'FILE_OPERATION_EXPIRED',
      disk_state: 'unchanged',
    }));
    await reopen(environment);

    const now = Math.max(
      expired.operation_expires_at + RECEIPT_RETENTION_MS,
      terminalizedAt + (30 * 24 * 60 * 60 * 1000)
    ) + 1;
    const fresh = createDirectoryRequest(environment, 'fresh-after-cleanup', 381);
    fresh.operation_created_at = now;
    fresh.operation_expires_at = now + DAY_MS;
    fresh.operation_id = operationIDAt(now, 381);
    const response = await createExecutor(environment, { now: () => now }).execute(
      fresh,
      context(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      status: 'ok',
      path: 'fresh-after-cleanup',
    }));
    expect(environment.stateStore.getOperation(
      operationKeyFor(environment, expired.operation_id)
    )).toBeUndefined();

    await reopen(environment);
    await reopen(environment);
    const replay = await createExecutor(environment, { now: () => now }).execute(
      fresh,
      context(environment)
    );
    expect(replay).toEqual(expect.objectContaining({ status: 'ok', replayed: true }));
    const stale = await createExecutor(environment, { now: () => now }).execute(
      expired,
      context(environment)
    );
    expect(stale).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_OPERATION_EXPIRED',
      disk_state: 'unchanged',
    }));
  });

  test.each([
    ['unchanged', 'FILE_OPERATION_EXPIRED', 'unchanged'],
    ['ambiguous', 'FILE_MUTATION_STATE_UNCERTAIN', 'unknown'],
  ])(
    'cleanup checkpoint preserves a newly recorded %s recovery receipt',
    async (recoveryKind, expectedCode, expectedDiskState) => {
      const ordinary = createDirectoryRequest(environment, `ordinary-${recoveryKind}`, 390);
      await expect(createExecutor(environment).execute(
        ordinary,
        context(environment)
      )).resolves.toEqual(expect.objectContaining({ status: 'ok' }));

      const recovery = recoveryKind === 'unchanged'
        ? createDirectoryRequest(environment, 'late-unchanged', 391)
        : createFileRequest(
          environment,
          'late-ambiguous.txt',
          Buffer.from('ours'),
          392
        );
      await createExecutor(environment, {
        faultInjector: async stage => {
          if (stage === 'after_intent') {
            throw Object.assign(new Error('stop after intent'), { code: 'EIO' });
          }
        },
      }).execute(recovery, context(environment));
      if (recoveryKind === 'ambiguous') {
        await fs.promises.writeFile(
          path.join(environment.workspace, 'late-ambiguous.txt'),
          'external'
        );
      }
      await reopen(environment);

      const recordedAt = recovery.operation_expires_at + RECEIPT_RETENTION_MS + 1;
      const response = await createExecutor(environment, {
        now: () => recordedAt,
      }).execute(recovery, context(environment));
      expect(response).toEqual(expect.objectContaining({
        status: 'error',
        code: expectedCode,
        disk_state: expectedDiskState,
        retryable: false,
      }));
      expect(environment.stateStore.getOperation(
        operationKeyFor(environment, ordinary.operation_id)
      )).toBeUndefined();
      expect(environment.stateStore.getOperation(
        operationKeyFor(environment, recovery.operation_id)
      )).toEqual(expect.objectContaining({
        state: 'receipt',
        code: expectedCode,
        disk_state: expectedDiskState,
        recovery_recorded_at: recordedAt,
      }));

      for (let restart = 0; restart < 2; restart += 1) {
        await reopen(environment);
        await expect(createExecutor(environment, {
          now: () => recordedAt,
        }).execute(recovery, context(environment))).resolves.toEqual(
          expect.objectContaining({
            code: expectedCode,
            disk_state: expectedDiskState,
            replayed: true,
          })
        );
      }

      const cleanupAt = recordedAt + (30 * 24 * 60 * 60 * 1000);
      await expect(environment.stateStore.cleanupExpiredReceipts(cleanupAt - 1))
        .resolves.toEqual({ removed: 0 });
      expect(environment.stateStore.getOperation(
        operationKeyFor(environment, recovery.operation_id)
      )?.state).toBe('receipt');
      await expect(environment.stateStore.cleanupExpiredReceipts(cleanupAt))
        .resolves.toEqual({ removed: 1 });
      expect(environment.stateStore.getOperation(
        operationKeyFor(environment, recovery.operation_id)
      )).toBeUndefined();
    }
  );

  test.each([
    ['write', 0],
    ['create_file', 1],
    ['create_directory', 2],
    ['rename', 3],
    ['delete', 4],
  ])(
    'changed %s pre-state recovers as uncertain',
    async (operation, index) => {
      const current = Buffer.from('current');
      let request;
      let alter;
      if (operation === 'write') {
        const target = path.join(environment.workspace, 'changed-write.txt');
        await fs.promises.writeFile(target, current);
        request = writeRequest(environment, 'changed-write.txt', current, Buffer.from('next'), 340 + index);
        alter = () => fs.promises.writeFile(target, 'external-change');
      } else if (operation === 'create_file') {
        const target = path.join(environment.workspace, 'changed-create-file.txt');
        request = createFileRequest(environment, 'changed-create-file.txt', Buffer.from('next'), 340 + index);
        alter = () => fs.promises.writeFile(target, 'external-create');
      } else if (operation === 'create_directory') {
        const target = path.join(environment.workspace, 'changed-create-directory');
        request = createDirectoryRequest(environment, 'changed-create-directory', 340 + index);
        alter = () => fs.promises.mkdir(target);
      } else if (operation === 'rename') {
        const source = path.join(environment.workspace, 'changed-source.txt');
        await fs.promises.writeFile(source, current);
        request = renameRequest(
          environment,
          'changed-source.txt',
          'changed-destination.txt',
          340 + index
        );
        alter = () => fs.promises.writeFile(source, 'external-change');
      } else {
        const target = path.join(environment.workspace, 'changed-delete.txt');
        await fs.promises.writeFile(target, current);
        request = deleteRequest(environment, 'changed-delete.txt', 340 + index);
        alter = () => fs.promises.writeFile(target, 'external-change');
      }
      await createExecutor(environment, {
        faultInjector: async stage => {
          if (stage === 'after_intent') {
            const error = new Error('stop after durable intent');
            error.code = 'EIO';
            throw error;
          }
        },
      }).execute(request, context(environment));
      await alter();
      await reopen(environment);
      const response = await createExecutor(environment).execute(request, context(environment));
      expect(response).toEqual(expect.objectContaining({
        status: 'error',
        code: 'FILE_MUTATION_STATE_UNCERTAIN',
        disk_state: 'unknown',
      }));
    }
  );

  test.each([
    ['write', 0],
    ['fsync', 1],
    ['close', 2],
  ])(
    'staged create %s failure removes only owned staging and leaves target absent',
    async (stage, index) => {
      const target = path.join(environment.workspace, `partial-${stage}.txt`);
      const response = await createExecutor(environment, {
        fsPromises: createCleanupFaultFS(stage),
      }).execute(
        createFileRequest(environment, `partial-${stage}.txt`, Buffer.from('partial'), 360 + index),
        context(environment)
      );
      expect(response).toEqual(expect.objectContaining({
        status: 'error',
        code: 'FILE_ATOMIC_WRITE_FAILED',
        retryable: true,
        disk_state: 'unchanged',
      }));
      await expect(fs.promises.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  );

  test.each([
    ['unlink', 0],
    ['parent_open', 1],
    ['parent_fsync', 2],
    ['parent_close', 3],
  ])(
    'owned staging cleanup %s failure is unknown and recoverable',
    async (stage, index) => {
      const target = path.join(environment.workspace, `cleanup-${stage}.txt`);
      const io = createCleanupFaultFS(stage);
      let createWriteInjected = false;
      const wrapped = new Proxy(io, {
        get(targetFS, property) {
          if (property !== 'open') return Reflect.get(targetFS, property);
          return async (targetPath, flags, mode) => {
            const handle = await targetFS.open(targetPath, flags, mode);
            if (flags !== 'wx' || createWriteInjected) return handle;
            return {
              ...handle,
              writeFile: async (...args) => {
                await handle.writeFile(...args);
                createWriteInjected = true;
                const error = new Error('force cleanup after create write');
                error.code = 'EIO';
                throw error;
              },
              sync: (...args) => handle.sync(...args),
              close: (...args) => handle.close(...args),
            };
          };
        },
      });
      const response = await createExecutor(environment, { fsPromises: wrapped }).execute(
        createFileRequest(environment, `cleanup-${stage}.txt`, Buffer.from('partial'), 370 + index),
        context(environment)
      );
      expect(response).toEqual(expect.objectContaining({
        status: 'error',
        code: 'FILE_MUTATION_STATE_UNCERTAIN',
        disk_state: 'unknown',
      }));
      expect(environment.stateStore.snapshot().status).toBe('ready');
      expect(environment.stateStore.getOperation(
        `${sha256(Buffer.from(canonicalizeJCS({
          actual_sender: SENDER,
          agent_id: AGENT_ID,
          session_id: environment.session.id,
          workspace_id: environment.session.workspaceID,
        }), 'utf8'))}:${response.operation_id}`
      )).toEqual(expect.objectContaining({ state: 'intent' }));
      if (stage !== 'unlink') {
        await expect(fs.promises.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    }
  );

  test('Agent-level rename unavailability performs no project preflight', async () => {
    await fs.promises.writeFile(path.join(environment.workspace, 'unavailable-source.txt'), 'source');
    const calls = { lstat: 0, readFile: 0, readdir: 0, sensitive: 0 };
    const io = new Proxy(fs.promises, {
      get(target, property) {
        if (Object.prototype.hasOwnProperty.call(calls, property)) {
          return async (...args) => {
            calls[property] += 1;
            return target[property](...args);
          };
        }
        return Reflect.get(target, property).bind(target);
      },
    });
    const response = await createExecutor(environment, {
      fsPromises: io,
      renameAdapter: { available: false, reason: 'node-ffi unavailable' },
      authorizeSensitive: async () => {
        calls.sensitive += 1;
        return true;
      },
    }).execute(
      renameRequest(environment, 'unavailable-source.txt', 'destination.txt', 380),
      context(environment)
    );
    expect(response).toEqual(expect.objectContaining({
      status: 'error',
      code: 'FILE_MUTATION_UNAVAILABLE',
      disk_state: 'unchanged',
    }));
    expect(calls).toEqual({ lstat: 0, readFile: 0, readdir: 0, sensitive: 0 });
    expect(environment.stateStore.snapshot().generation).toBe(0);
  });

  test('wire sanitizer emits only the frozen direct-response fields', async () => {
    const internal = await createExecutor(environment).execute(
      createDirectoryRequest(environment, 'schema-directory', 390),
      context(environment)
    );
    expect(internal).not.toHaveProperty('operation_key');
    expect(internal).not.toHaveProperty('traceId');
    expect(typeof sanitizeFileMutationResponse).toBe('function');
    const wire = sanitizeFileMutationResponse(internal);
    expect(wire).toEqual({
      cc_type: 'file_create_response',
      v: 2,
      min_v: 2,
      mutation_v: 1,
      request_id: 'closure-request-390',
      trace_id: 'closure-trace-390',
      operation_id: operationID(390),
      operation_created_at: CREATED_AT,
      operation_expires_at: CREATED_AT + DAY_MS,
      agent_id: AGENT_ID,
      session_id: environment.session.id,
      workspace_id: environment.session.workspaceID,
      status: 'ok',
      replayed: false,
      disk_state: 'changed',
      operation: 'create',
      path: 'schema-directory',
      kind: 'directory',
    });
  });

  test('wire sanitizer strips internal fields from an exact error response', async () => {
    const internal = await createExecutor(environment, {
      renameAdapter: { available: false, reason: 'test adapter unavailable' },
    }).execute(
      renameRequest(environment, 'never-read', 'never-written', 391),
      context(environment)
    );
    const wire = sanitizeFileMutationResponse({
      ...internal,
      operation_key: 'internal-operation-key',
      traceId: internal.trace_id,
      internal_debug: 'must-not-leak',
    });
    expect(wire).toEqual({
      cc_type: 'file_rename_response',
      v: 2,
      min_v: 2,
      mutation_v: 1,
      request_id: 'closure-request-391',
      trace_id: 'closure-trace-391',
      operation_id: operationID(391),
      operation_created_at: CREATED_AT,
      operation_expires_at: CREATED_AT + DAY_MS,
      agent_id: AGENT_ID,
      session_id: environment.session.id,
      workspace_id: environment.session.workspaceID,
      status: 'error',
      replayed: false,
      disk_state: 'unchanged',
      code: 'FILE_MUTATION_UNAVAILABLE',
      message: 'test adapter unavailable',
      retryable: false,
    });
  });
});
