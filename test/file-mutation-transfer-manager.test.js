const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { FileMutationService } = require('../src/file-mutation-route');
const {
  validateTransferEnvelope,
} = require('../src/file-mutation-transfer-manager');
const { workspaceID } = require('../src/workspace-discovery');

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function operationIDFor(timestamp, suffix = 1) {
  const time = Number(timestamp).toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-${Number(suffix)
    .toString(16)
    .padStart(12, '0')}`;
}

function common(environment, ccType, requestID) {
  return {
    cc_type: ccType,
    v: 2,
    min_v: 2,
    sender: {
      kind: 'ipad',
      version: '1.0.0',
      build: '1',
      platform: 'ipad',
      protocol_version: 2,
      min_protocol_version: 2,
      capabilities: [],
    },
    mutation_v: 1,
    request_id: requestID,
    trace_id: 'trace-transfer',
    operation_id: environment.operationID,
    operation_created_at: environment.now,
    operation_expires_at: environment.now + 24 * 60 * 60 * 1000,
    transfer_id: environment.transferID,
    agent_id: environment.agentID,
    session_id: environment.sessionID,
    workspace_id: environment.workspaceID,
  };
}

async function createEnvironment() {
  const root = await fs.promises.mkdtemp(
    path.join(os.homedir(), '.chatcc-file-transfer-')
  );
  const workspace = path.join(root, 'workspace');
  await fs.promises.mkdir(workspace, { recursive: true });
  const canonicalWorkspace = await fs.promises.realpath(workspace);
  const now = Date.now();
  const environment = {
    root,
    workspace: canonicalWorkspace,
    stateDir: path.join(root, 'receipts'),
    transferStateDir: path.join(root, 'transfers'),
    bindingPath: path.join(root, 'binding.json'),
    sender: 'paired-transfer-client',
    agentID: 'agent-transfer-test',
    sessionID: 'session-transfer-test',
    workspaceID: workspaceID(canonicalWorkspace),
    now,
    operationID: operationIDFor(now),
    transferID: 'a9a9e8a0-a2d1-42f9-8c2c-35f41dcf7847',
    responses: [],
  };
  environment.session = {
    clientID: environment.sender,
    workspaceID: environment.workspaceID,
    workspacePath: environment.workspace,
    workspaceRestricted: true,
    projectMode: 'remote_workspace',
  };
  environment.sessions = {
    get: id => (id === environment.sessionID ? environment.session : null),
  };
  environment.service = await FileMutationService.create({
    agentID: environment.agentID,
    pairedClientIDs: new Set([environment.sender]),
    sessions: environment.sessions,
    fileService: { checkPermission: jest.fn(async () => true) },
    imClient: {
      sendCustomMessage: jest.fn(async (to, ccType, payload) => {
        environment.responses.push({ to, ccType, payload });
      }),
    },
    stateDir: environment.stateDir,
    transferStateDir: environment.transferStateDir,
    identityBindingPath: environment.bindingPath,
  });
  return environment;
}

async function destroyEnvironment(environment) {
  await environment.service?.shutdown();
  await fs.promises.rm(environment.root, { recursive: true, force: true });
}

describe('durable chunked file mutation', () => {
  test('strict transfer schema rejects unknown fields and non-v4 transfer IDs', () => {
    const base = {
      cc_type: 'file_mutation_status_request',
      v: 2,
      min_v: 2,
      mutation_v: 1,
      request_id: 'request-status',
      trace_id: 'trace-status',
      operation_id: '019d1f5b-e774-7fe2-8588-000000000001',
      operation_created_at: 1774347609972,
      operation_expires_at: 1774434009972,
      transfer_id: 'a9a9e8a0-a2d1-42f9-8c2c-35f41dcf7847',
      operation_fingerprint: '0'.repeat(64),
      agent_id: 'agent',
      session_id: 'session',
      workspace_id: 'workspace',
    };
    expect(() => validateTransferEnvelope(base)).not.toThrow();
    expect(() => validateTransferEnvelope({ ...base, transfer_id: base.operation_id }))
      .toThrow(/UUID v4/);
    expect(() => validateTransferEnvelope({ ...base, path: 'forbidden.txt' }))
      .toThrow(/Unexpected file transfer field/);
  });

  (process.platform === 'darwin' ? test : test.skip)(
    'out-of-order chunks survive status, commit once, and replay after restart',
    async () => {
      const environment = await createEnvironment();
      const before = Buffer.from('before', 'utf8');
      const content = Buffer.alloc(5000, 0x61);
      const target = path.join(environment.workspace, 'large.txt');
      await fs.promises.writeFile(target, before);
      try {
        const begin = {
          ...common(environment, 'file_mutation_begin_request', 'request-begin'),
          workspace_path: environment.workspace,
          operation: 'write',
          path: 'large.txt',
          encoding: 'binary',
          total_bytes: content.length,
          content_sha256: sha256(content),
          expected_sha256: sha256(before),
          chunk_size: 4096,
          chunk_count: 2,
        };
        await environment.service.handle(environment.sender, begin);
        const beginResponse = environment.responses.at(-1);
        expect(beginResponse.ccType).toBe('file_mutation_begin_response');
        expect(beginResponse.payload).toEqual(expect.objectContaining({
          status: 'ok',
          state: 'receiving',
          chunk_count: 2,
        }));
        const fingerprint = JSON.parse(
          await fs.promises.readFile(
            path.join(environment.transferStateDir, environment.transferID, 'manifest.json'),
            'utf8'
          )
        ).operation_fingerprint;

        for (const index of [1, 0]) {
          const chunk = content.subarray(index * 4096, Math.min(content.length, (index + 1) * 4096));
          await environment.service.handle(environment.sender, {
            ...common(environment, 'file_mutation_chunk_request', `request-chunk-${index}`),
            operation_fingerprint: fingerprint,
            chunk_index: index,
            chunk_count: 2,
            decoded_bytes: chunk.length,
            chunk_sha256: sha256(chunk),
            content_base64: chunk.toString('base64'),
          });
          expect(environment.responses.at(-1).payload.status).toBe('ok');
        }
        const firstChunk = content.subarray(0, 4096);
        await environment.service.handle(environment.sender, {
          ...common(environment, 'file_mutation_chunk_request', 'request-chunk-duplicate'),
          operation_fingerprint: fingerprint,
          chunk_index: 0,
          chunk_count: 2,
          decoded_bytes: firstChunk.length,
          chunk_sha256: sha256(firstChunk),
          content_base64: firstChunk.toString('base64'),
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          accepted: false,
          duplicate: true,
          state: 'ready',
        }));

        await environment.service.handle(environment.sender, {
          ...common(environment, 'file_mutation_status_request', 'request-status'),
          operation_fingerprint: fingerprint,
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          state: 'ready',
          received_ranges: [[0, 1]],
          missing_ranges: [],
        }));

        await environment.service.handle(environment.sender, {
          ...common(environment, 'file_mutation_commit_request', 'request-commit'),
          operation_fingerprint: fingerprint,
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'ok',
          state: 'committed',
          replayed: false,
          disk_state: 'changed',
          result: expect.objectContaining({
            operation: 'write',
            path: 'large.txt',
            size: content.length,
            sha256: sha256(content),
          }),
        }));
        expect(await fs.promises.readFile(target)).toEqual(content);

        await environment.service.shutdown();
        environment.service = await FileMutationService.create({
          agentID: environment.agentID,
          pairedClientIDs: new Set([environment.sender]),
          sessions: environment.sessions,
          fileService: { checkPermission: jest.fn(async () => true) },
          imClient: {
            sendCustomMessage: jest.fn(async (to, ccType, payload) => {
              environment.responses.push({ to, ccType, payload });
            }),
          },
          stateDir: environment.stateDir,
          transferStateDir: environment.transferStateDir,
          identityBindingPath: environment.bindingPath,
        });
        await environment.service.handle(environment.sender, {
          ...common(environment, 'file_mutation_commit_request', 'request-commit-replay'),
          operation_fingerprint: fingerprint,
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'ok',
          state: 'committed',
          replayed: true,
          result: expect.objectContaining({ sha256: sha256(content) }),
        }));
        expect(await fs.promises.readFile(target)).toEqual(content);
      } finally {
        await destroyEnvironment(environment);
      }
    },
    30000
  );

  (process.platform === 'darwin' ? test : test.skip)(
    'missing chunks do not mutate the workspace and abort is durable',
    async () => {
      const environment = await createEnvironment();
      const content = Buffer.alloc(5000, 0x62);
      try {
        const begin = {
          ...common(environment, 'file_mutation_begin_request', 'request-begin-create'),
          operation: 'create_file',
          path: 'created.bin',
          encoding: 'binary',
          total_bytes: content.length,
          content_sha256: sha256(content),
          overwrite: false,
          chunk_size: 4096,
          chunk_count: 2,
        };
        await environment.service.handle(environment.sender, begin);
        const manifest = JSON.parse(await fs.promises.readFile(
          path.join(environment.transferStateDir, environment.transferID, 'manifest.json'),
          'utf8'
        ));
        const fingerprint = manifest.operation_fingerprint;
        const first = content.subarray(0, 4096);
        await environment.service.handle(environment.sender, {
          ...common(environment, 'file_mutation_chunk_request', 'request-first-only'),
          operation_fingerprint: fingerprint,
          chunk_index: 0,
          chunk_count: 2,
          decoded_bytes: first.length,
          chunk_sha256: sha256(first),
          content_base64: first.toString('base64'),
        });
        await environment.service.handle(environment.sender, {
          ...common(environment, 'file_mutation_commit_request', 'request-missing'),
          operation_fingerprint: fingerprint,
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'error',
          code: 'FILE_CHUNKS_MISSING',
          missing_ranges: [[1, 1]],
          disk_state: 'unchanged',
        }));
        await expect(fs.promises.stat(path.join(environment.workspace, 'created.bin')))
          .rejects.toMatchObject({ code: 'ENOENT' });

        await environment.service.handle(environment.sender, {
          ...common(environment, 'file_mutation_abort_request', 'request-abort'),
          operation_fingerprint: fingerprint,
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'ok',
          state: 'aborted',
          replayed: false,
        }));
        await environment.service.handle(environment.sender, {
          ...common(environment, 'file_mutation_status_request', 'request-status-aborted'),
          operation_fingerprint: fingerprint,
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'ok',
          state: 'aborted',
          replayed: true,
        }));
      } finally {
        await destroyEnvironment(environment);
      }
    },
    30000
  );
});
