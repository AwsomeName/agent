const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  FileMutationService,
  ensureFirstUpgradeBinding,
  executorRequest,
} = require('../src/file-mutation-route');
const { routeDefinitionFor } = require('../src/agent-message-catalog');
const { requiredCapabilityForMessage } = require('../src/protocol-compat');
const {
  collectCapabilityProbe,
  collectServerMeta,
} = require('../src/server-info');
const { workspaceID } = require('../src/workspace-discovery');

const CREATED_AT = 1774347609972;
const EXPIRES_AT = CREATED_AT + 24 * 60 * 60 * 1000;

function baseRequest(overrides = {}) {
  const content = Buffer.from('new text', 'utf8');
  return {
    cc_type: 'file_write_request',
    v: 2,
    min_v: 2,
    mutation_v: 1,
    request_id: 'request-file-write',
    trace_id: 'trace-file-write',
    operation_id: '019d1f5b-e774-7fe2-8588-000000000001',
    operation_created_at: CREATED_AT,
    operation_expires_at: EXPIRES_AT,
    agent_id: 'agent-file-route',
    session_id: 'session-file-route',
    workspace_id: 'workspace-file-route',
    workspace_path: '/tmp/workspace-file-route',
    path: 'notes.txt',
    encoding: 'utf8',
    content_base64: content.toString('base64'),
    total_bytes: content.length,
    content_sha256: crypto.createHash('sha256').update(content).digest('hex'),
    expected_sha256: '0'.repeat(64),
    ...overrides,
  };
}

function directCreateRequest(workspacePath, overrides = {}) {
  const request = baseRequest({
    cc_type: 'file_create_request',
    sender: {
      kind: 'ipad',
      version: '1.0.0',
      build: '1',
      platform: 'ipad',
      protocol_version: 2,
      min_protocol_version: 2,
      capabilities: [],
    },
    mutation_v: 2,
    authorization_scope: 'paired_workspace',
    session_id: undefined,
    workspace_id: workspaceID(workspacePath),
    workspace_path: workspacePath,
    path: 'direct.txt',
    kind: 'file',
    overwrite: false,
    encoding: 'utf8',
    content_base64: '',
    total_bytes: 0,
    content_sha256: crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'),
    ...overrides,
  });
  delete request.expected_sha256;
  return request;
}

function directRenameRequest(workspacePath, overrides = {}) {
  const request = directCreateRequest(workspacePath, {
    cc_type: 'file_rename_request',
    path: undefined,
    kind: undefined,
    encoding: undefined,
    content_base64: undefined,
    total_bytes: undefined,
    content_sha256: undefined,
    source_path: 'before.txt',
    destination_path: 'after.txt',
    ...overrides,
  });
  for (const key of ['path', 'kind', 'encoding', 'content_base64', 'total_bytes', 'content_sha256']) {
    if (request[key] === undefined) delete request[key];
  }
  return request;
}

function operationIDFor(timestamp, suffix = 1) {
  const time = Number(timestamp).toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${Number(suffix)
    .toString(16)
    .padStart(12, '0')}`;
}

function readyService({ executor, sendCustomMessage } = {}) {
  const service = new FileMutationService({
    agentID: 'agent-file-route',
    pairedClientIDs: new Set(['paired-studio-client']),
    imClient: {
      sendCustomMessage: sendCustomMessage || jest.fn(async () => {}),
    },
    executor: executor || {
      execute: jest.fn(async request => ({
        response_type: 'file_write_response',
        request_id: request.request_id,
        trace_id: request.trace_id,
        operation_id: request.operation_id,
        operation_created_at: request.operation_created_at,
        operation_expires_at: request.operation_expires_at,
        agent_id: request.agent_id,
        session_id: request.session_id,
        workspace_id: request.workspace_id,
        status: 'ok',
        replayed: false,
        disk_state: 'changed',
        operation: 'write',
        path: request.path,
        size: request.total_bytes,
        sha256: request.content_sha256,
        previous_sha256: request.expected_sha256,
      })),
      shutdown: jest.fn(async () => {}),
    },
  });
  service._status = {
    ...service._status,
    file_write: true,
    file_create: true,
    file_create_direct: true,
    file_rename: true,
    file_rename_direct: true,
    file_delete: true,
    file_mutation_status: 'available',
    file_mutation_reason: '',
  };
  return service;
}

describe('paired-channel file mutation routing', () => {
  test('valid inline write is delegated once and returns one fully correlated response', async () => {
    const sendCustomMessage = jest.fn(async () => {});
    const executor = {
      execute: jest.fn(async request => ({
        response_type: 'file_write_response',
        request_id: request.request_id,
        trace_id: request.trace_id,
        operation_id: request.operation_id,
        operation_created_at: request.operation_created_at,
        operation_expires_at: request.operation_expires_at,
        agent_id: request.agent_id,
        session_id: request.session_id,
        workspace_id: request.workspace_id,
        status: 'ok',
        replayed: false,
        disk_state: 'changed',
        operation: 'write',
        path: request.path,
        size: request.total_bytes,
        sha256: request.content_sha256,
        previous_sha256: request.expected_sha256,
      })),
      shutdown: jest.fn(async () => {}),
    };
    const service = readyService({ executor, sendCustomMessage });
    const request = baseRequest();

    await service.handle('paired-studio-client', request);

    expect(executor.execute).toHaveBeenCalledTimes(1);
    expect(executor.execute).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'write', request_id: request.request_id }),
      { actualSender: 'paired-studio-client', agentID: 'agent-file-route' }
    );
    expect(sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(sendCustomMessage).toHaveBeenCalledWith(
      'paired-studio-client',
      'file_write_response',
      expect.objectContaining({
        request_id: request.request_id,
        trace_id: request.trace_id,
        operation_id: request.operation_id,
        agent_id: request.agent_id,
        session_id: request.session_id,
        workspace_id: request.workspace_id,
        status: 'ok',
        disk_state: 'changed',
      })
    );
  });

  test('invalid envelope returns a minimal error without invoking the executor', async () => {
    const sendCustomMessage = jest.fn(async () => {});
    const service = readyService({ sendCustomMessage });
    const request = baseRequest({ unexpected_field: true });

    await service.handle('paired-studio-client', request);

    expect(service.executor.execute).not.toHaveBeenCalled();
    expect(sendCustomMessage).toHaveBeenCalledWith(
      'paired-studio-client',
      'file_write_response',
      {
        v: 2,
        min_v: 2,
        mutation_v: 1,
        request_id: request.request_id,
        trace_id: request.trace_id,
        status: 'error',
        code: 'FILE_INVALID_REQUEST',
        message: 'Unexpected file mutation field: unexpected_field',
        retryable: false,
        disk_state: 'unchanged',
        replayed: false,
      }
    );
  });

  test('direct empty-file request is accepted without session_id and returns mutation_v2', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.homedir(), '.chatcc-direct-route-'));
    const sendCustomMessage = jest.fn(async () => {});
    const executor = {
      execute: jest.fn(async request => ({
        response_type: 'file_create_response',
        mutation_v: 2,
        request_id: request.request_id,
        trace_id: request.trace_id,
        operation_id: request.operation_id,
        operation_created_at: request.operation_created_at,
        operation_expires_at: request.operation_expires_at,
        agent_id: request.agent_id,
        workspace_id: request.workspace_id,
        status: 'ok',
        replayed: false,
        disk_state: 'changed',
        operation: 'create',
        path: request.path,
        kind: 'file',
        size: 0,
        sha256: request.content_sha256,
      })),
      shutdown: jest.fn(async () => {}),
    };
    try {
      const service = readyService({ executor, sendCustomMessage });
      const request = directCreateRequest(await fs.promises.realpath(root));
      await service.handle('paired-studio-client', request);

      expect(executor.execute).toHaveBeenCalledWith(
        expect.objectContaining({ mutation_v: 2, operation: 'create_file' }),
        { actualSender: 'paired-studio-client', agentID: 'agent-file-route' }
      );
      expect(sendCustomMessage).toHaveBeenCalledWith(
        'paired-studio-client',
        'file_create_response',
        expect.objectContaining({
          mutation_v: 2,
          workspace_id: request.workspace_id,
          status: 'ok',
        })
      );
      expect(sendCustomMessage.mock.calls[0][2]).not.toHaveProperty('session_id');
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  test('direct create rejects a malformed standard sender envelope', async () => {
    const request = directCreateRequest('/tmp/workspace-file-route', { sender: 'ipad' });
    expect(() => executorRequest(request)).toThrow('File mutation sender envelope is invalid');
  });

  test('direct create rejects any supplied Session before executor dispatch', async () => {
    const sendCustomMessage = jest.fn(async () => {});
    const service = readyService({ sendCustomMessage });
    const request = directCreateRequest(os.homedir(), { session_id: 'must-not-be-used' });

    await service.handle('paired-studio-client', request);

    expect(service.executor.execute).not.toHaveBeenCalled();
    expect(sendCustomMessage.mock.calls[0][2]).toEqual(expect.objectContaining({
      mutation_v: 2,
      code: 'FILE_INVALID_REQUEST',
    }));
  });

  test('direct same-directory rename is accepted without session_id', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.homedir(), '.chatcc-direct-rename-'));
    const sendCustomMessage = jest.fn(async () => {});
    const executor = {
      execute: jest.fn(async request => ({
        response_type: 'file_rename_response',
        mutation_v: 2,
        request_id: request.request_id,
        trace_id: request.trace_id,
        operation_id: request.operation_id,
        operation_created_at: request.operation_created_at,
        operation_expires_at: request.operation_expires_at,
        agent_id: request.agent_id,
        workspace_id: request.workspace_id,
        status: 'ok',
        replayed: false,
        disk_state: 'changed',
        operation: 'rename',
        source_path: request.source_path,
        destination_path: request.destination_path,
        kind: 'file',
      })),
      shutdown: jest.fn(async () => {}),
    };
    try {
      const service = readyService({ executor, sendCustomMessage });
      const request = directRenameRequest(await fs.promises.realpath(root));
      await service.handle('paired-studio-client', request);

      expect(executor.execute).toHaveBeenCalledWith(
        expect.objectContaining({ mutation_v: 2, operation: 'rename' }),
        { actualSender: 'paired-studio-client', agentID: 'agent-file-route' }
      );
      expect(sendCustomMessage).toHaveBeenCalledWith(
        'paired-studio-client',
        'file_rename_response',
        expect.objectContaining({ mutation_v: 2, status: 'ok' })
      );
      expect(sendCustomMessage.mock.calls[0][2]).not.toHaveProperty('session_id');
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    ['nested source', { source_path: 'sub/before.txt' }],
    ['nested destination', { destination_path: 'sub/after.txt' }],
    ['same basename', { destination_path: 'before.txt' }],
    ['control character', { destination_path: 'after\n.txt' }],
    ['Session supplied', { session_id: 'must-not-be-used' }],
  ])('direct rename rejects %s before executor dispatch', async (_label, overrides) => {
    const sendCustomMessage = jest.fn(async () => {});
    const service = readyService({ sendCustomMessage });
    const request = directRenameRequest(os.homedir(), overrides);

    await service.handle('paired-studio-client', request);

    expect(service.executor.execute).not.toHaveBeenCalled();
    expect(sendCustomMessage.mock.calls[0][2]).toEqual(expect.objectContaining({
      mutation_v: 2,
      code: 'FILE_INVALID_REQUEST',
    }));
  });

  test('inline content over 2KiB fails before executor or disk work', async () => {
    const sendCustomMessage = jest.fn(async () => {});
    const service = readyService({ sendCustomMessage });
    const request = baseRequest({ total_bytes: 2049 });

    await service.handle('paired-studio-client', request);

    expect(service.executor.execute).not.toHaveBeenCalled();
    expect(sendCustomMessage.mock.calls[0][2]).toEqual(expect.objectContaining({
      code: 'FILE_SIZE_LIMIT',
      disk_state: 'unchanged',
    }));
  });

  test('valid request against an unavailable service returns a normal correlated response', async () => {
    const sendCustomMessage = jest.fn(async () => {});
    const service = new FileMutationService({
      agentID: 'agent-file-route',
      pairedClientIDs: new Set(['paired-studio-client']),
      imClient: { sendCustomMessage },
    });
    const request = baseRequest();

    await service.handle('paired-studio-client', request);

    expect(sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(sendCustomMessage.mock.calls[0][2]).toEqual(expect.objectContaining({
      request_id: request.request_id,
      trace_id: request.trace_id,
      operation_id: request.operation_id,
      operation_created_at: request.operation_created_at,
      operation_expires_at: request.operation_expires_at,
      agent_id: request.agent_id,
      session_id: request.session_id,
      workspace_id: request.workspace_id,
      code: 'FILE_MUTATION_UNAVAILABLE',
    }));
  });

  test('IM send rejection is contained and never triggers a second response attempt', async () => {
    const sendCustomMessage = jest.fn(async () => {
      throw new Error('IM rejected');
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const service = readyService({ sendCustomMessage });

    await expect(service.handle('paired-studio-client', baseRequest())).resolves.toBe(true);

    expect(sendCustomMessage).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('request=request-file-write'));
    errorSpy.mockRestore();
  });

  test('unknown sender is dropped before validation, executor, or response creation', async () => {
    const sendCustomMessage = jest.fn(async () => {});
    const service = readyService({ sendCustomMessage });

    await service.handle('unknown-client', {
      cc_type: 'file_write_request',
      request_id: 'attacker-request',
      unexpected_field: 'attack',
    });

    expect(service.executor.execute).not.toHaveBeenCalled();
    expect(sendCustomMessage).not.toHaveBeenCalled();
  });

  test('unavailable transfer service never reflects oversized correlation identifiers', async () => {
    const sendCustomMessage = jest.fn(async () => {});
    const service = new FileMutationService({
      agentID: 'agent-file-route',
      pairedClientIDs: new Set(['paired-studio-client']),
      imClient: { sendCustomMessage },
    });

    await service.handle('paired-studio-client', {
      cc_type: 'file_mutation_status_request',
      request_id: 'r'.repeat(1024),
      trace_id: 't'.repeat(1024),
      transfer_id: 'x'.repeat(1024),
    });

    expect(sendCustomMessage).toHaveBeenCalledWith(
      'paired-studio-client',
      'file_mutation_status_response',
      expect.objectContaining({
        request_id: '',
        trace_id: '',
        transfer_id: '',
        status: 'error',
      })
    );
  });

  test('first-upgrade authorization is atomically created once with private permissions', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chatcc-mutation-binding-'));
    const bindingPath = path.join(root, 'state', 'binding.json');
    try {
      await Promise.all([
        ensureFirstUpgradeBinding({
          io: fs.promises,
          bindingPath,
          agentID: 'agent-file-route',
        }),
        ensureFirstUpgradeBinding({
          io: fs.promises,
          bindingPath,
          agentID: 'agent-file-route',
        }),
      ]);
      const first = await fs.promises.readFile(bindingPath, 'utf8');
      await ensureFirstUpgradeBinding({
        io: fs.promises,
        bindingPath,
        agentID: 'agent-file-route',
      });
      expect(await fs.promises.readFile(bindingPath, 'utf8')).toBe(first);
      expect((await fs.promises.stat(bindingPath)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(first)).toEqual(expect.objectContaining({
        version: 1,
        status: 'first_upgrade_authorized',
        checksum: expect.stringMatching(/^[a-f0-9]{64}$/),
      }));
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  test('operation status and reason stay independent when platform adapters are unavailable', async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'chatcc-mutation-status-'));
    try {
      const service = new FileMutationService({
        agentID: 'agent-file-route',
        pairedClientIDs: new Set(['paired-studio-client']),
        imClient: { sendCustomMessage: jest.fn(async () => {}) },
        stateDir: path.join(root, 'receipts'),
        identityBindingPath: path.join(root, 'binding.json'),
        stateStore: {},
        executor: {},
        transferManager: { initialize: jest.fn(async () => {}) },
        platformAdapters: {
          createFileAdapter: {
            available: false,
            reason: 'ownership_safe_create_not_verified_for_linux',
          },
          renameAdapter: {
            available: false,
            reason: 'native_no_replace_not_verified_for_linux',
          },
        },
      });

      await service.initialize();

      expect(service.capability()).toEqual(expect.objectContaining({
        file_mutation_status: 'available',
        file_create: false,
        file_create_status: 'unavailable',
        file_create_reason: 'ownership_safe_create_not_verified_for_linux',
        file_rename: false,
        file_rename_direct: false,
        file_rename_status: 'unavailable',
        file_rename_reason: 'native_no_replace_not_verified_for_linux',
      }));
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  });

  (process.platform === 'darwin' ? test : test.skip)(
    'real macOS service performs one durable write and replays it without a second mutation',
    async () => {
      const root = await fs.promises.mkdtemp(
        path.join(os.homedir(), '.chatcc-file-mutation-route-')
      );
      const workspace = path.join(root, 'workspace');
      const stateDir = path.join(root, 'receipts');
      const bindingPath = path.join(root, 'binding.json');
      const target = path.join(workspace, 'notes.txt');
      const before = Buffer.from('before', 'utf8');
      const after = Buffer.from('after', 'utf8');
      const sender = 'paired-studio-client';
      const agentID = 'agent-file-route-real';
      let service = null;
      try {
        await fs.promises.mkdir(workspace, { recursive: true });
        await fs.promises.writeFile(target, before);
        const canonicalWorkspace = await fs.promises.realpath(workspace);
        const session = {
          clientID: sender,
          workspaceID: workspaceID(canonicalWorkspace),
          workspacePath: canonicalWorkspace,
          workspaceRestricted: true,
          projectMode: 'remote_workspace',
        };
        const sessions = {
          get: id => (id === 'session-file-route-real' ? session : null),
        };
        const responses = [];
        service = await FileMutationService.create({
          agentID,
          pairedClientIDs: new Set([sender]),
          sessions,
          fileService: {
            checkPermission: jest.fn(async () => true),
          },
          imClient: {
            sendCustomMessage: jest.fn(async (to, ccType, payload) => {
              responses.push({ to, ccType, payload });
            }),
          },
          stateDir,
          identityBindingPath: bindingPath,
        });
        expect(service.capability()).toEqual(expect.objectContaining({
          file_write: true,
          file_create: true,
          file_rename: true,
          file_delete: true,
        }));

        const now = Date.now();
        const request = baseRequest({
          request_id: 'request-real-write',
          trace_id: 'trace-real-write',
          operation_id: operationIDFor(now),
          operation_created_at: now,
          operation_expires_at: now + 24 * 60 * 60 * 1000,
          agent_id: agentID,
          session_id: 'session-file-route-real',
          workspace_id: session.workspaceID,
          workspace_path: canonicalWorkspace,
          content_base64: after.toString('base64'),
          total_bytes: after.length,
          content_sha256: crypto.createHash('sha256').update(after).digest('hex'),
          expected_sha256: crypto.createHash('sha256').update(before).digest('hex'),
        });

        await service.handle(sender, request);
        expect(await fs.promises.readFile(target, 'utf8')).toBe('after');
        expect(responses).toHaveLength(1);
        expect(responses[0]).toEqual(expect.objectContaining({
          to: sender,
          ccType: 'file_write_response',
          payload: expect.objectContaining({ status: 'ok', replayed: false }),
        }));

        await service.handle(sender, request);
        expect(await fs.promises.readFile(target, 'utf8')).toBe('after');
        expect(responses).toHaveLength(2);
        expect(responses[1].payload).toEqual(expect.objectContaining({
          status: 'ok',
          replayed: true,
          operation_id: request.operation_id,
        }));
      } finally {
        await service?.shutdown();
        await fs.promises.rm(root, { recursive: true, force: true });
      }
    },
    30000
  );

  test('catalog, capability mapping and server metadata describe the same four routes', () => {
    const capability = {
      file_write: true,
      file_create: true,
      file_create_direct: true,
      file_rename: false,
      file_delete: true,
      file_mutation_chunked: false,
      file_mutation_status: 'available',
      file_mutation_reason: '',
      file_mutation_protocol_version: 2,
      file_mutation_fingerprint_version: 2,
      file_create_status: 'available',
      file_create_reason: '',
      file_rename_status: 'unavailable',
      file_rename_reason: 'platform_unsupported',
    };
    const runtimeMeta = {
      id: 'claude_code',
      label: 'Claude Code',
      capabilities: {},
    };
    const probe = collectCapabilityProbe({
      runtimeMeta,
      runtimeDiagnostics: [],
      fileMutationCapability: capability,
    });
    const meta = collectServerMeta({
      runtimeMeta,
      runtimeMetas: [],
      runtimeDiagnostics: [],
      fileMutationCapability: capability,
    });

    for (const [type, feature, response] of [
      ['file_write_request', 'file_write', 'file_write_response'],
      ['file_create_request', 'file_create', 'file_create_response'],
      ['file_rename_request', 'file_rename', 'file_rename_response'],
      ['file_delete_request', 'file_delete', 'file_delete_response'],
    ]) {
      expect(routeDefinitionFor(type)).toEqual(expect.objectContaining({ response }));
      expect(requiredCapabilityForMessage({ cc_type: type })).toBe(feature);
    }
    expect(probe.capabilities.file).toEqual(expect.objectContaining({
      write: true,
      create: true,
      create_direct: true,
      rename: false,
      delete: true,
      mutation_chunked: false,
    }));
    expect(meta.capabilities).toEqual(expect.objectContaining({
      file_write: true,
      file_create: true,
      file_create_direct: true,
      file_rename: false,
      file_delete: true,
    }));
    expect(meta.capability_list).toEqual(expect.arrayContaining([
      'file_write',
      'file_create',
      'file_create_direct',
      'file_delete',
    ]));
    expect(meta.capability_list).not.toContain('file_rename');
    for (const payload of [probe, meta]) {
      expect(payload).toEqual(expect.objectContaining({
        file_create_status: 'available',
        file_create_reason: '',
        file_rename_status: 'unavailable',
        file_rename_reason: 'platform_unsupported',
      }));
      expect(payload).toEqual(expect.objectContaining({
        file_mutation_protocol_version: 2,
        file_mutation_fingerprint_version: 2,
      }));
    }
  });

  test('production bypasses generic request-id dedupe for durable operation receipts', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '..', '..', 'agent', 'src', 'index.js'),
      'utf8'
    );
    expect(source).toContain(
      'const guard = mutationRequest ? { drop: false } : messageGuard.check(data);'
    );
    expect(source).toContain('if (mutationRequest) return;');
    expect(executorRequest(baseRequest()).operation).toBe('write');
  });
});
