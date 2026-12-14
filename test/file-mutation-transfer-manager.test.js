const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { FileMutationService } = require('../src/file-mutation-route');
const {
  validateTransferEnvelope,
} = require('../src/file-mutation-transfer-manager');
const { identityToken } = require('../src/markdown-file-service');
const {
  buildFileMutationFingerprint,
  canonicalizeJCS,
} = require('../src/file-mutation-fingerprint');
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

function markdownCommon(environment, ccType, requestID) {
  return {
    ...common(environment, ccType, requestID),
    mutation_v: 3,
    authorization_scope: 'paired_workspace_markdown',
    workspace_path: environment.workspace,
    path: 'README.md',
    session_id: undefined,
  };
}

async function markdownBeginRequest(environment, content, options = {}) {
  const relativePath = options.path || 'README.md';
  const target = path.join(environment.workspace, relativePath);
  const before = await fs.promises.readFile(target);
  const stat = await fs.promises.lstat(target);
  const scoped = {
    ...environment,
    operationID: options.operationID || environment.operationID,
    transferID: options.transferID || environment.transferID,
  };
  const request = {
    ...markdownCommon(scoped, 'file_mutation_begin_request', options.requestID || 'md-begin'),
    path: relativePath,
    operation: 'write',
    encoding: 'utf8',
    total_bytes: content.length,
    content_sha256: sha256(content),
    expected_sha256: sha256(before),
    expected_file_identity: identityToken(
      environment.workspaceID,
      relativePath,
      stat,
      sha256(before)
    ),
    chunk_size: 4096,
    chunk_count: content.length === 0 ? 0 : Math.ceil(content.length / 4096),
  };
  request.operation_fingerprint = buildFileMutationFingerprint({
    operation: 'write',
    operation_id: request.operation_id,
    operation_created_at: request.operation_created_at,
    operation_expires_at: request.operation_expires_at,
    overwrite: false,
    recursive: false,
    path: request.path,
    encoding: request.encoding,
    total_bytes: request.total_bytes,
    content_sha256: request.content_sha256,
    expected_sha256: request.expected_sha256,
    expected_file_identity: request.expected_file_identity,
    transfer_id: request.transfer_id,
    chunk_size: request.chunk_size,
    chunk_count: request.chunk_count,
  }, {
    actual_sender: environment.sender,
    agent_id: environment.agentID,
    scope: 'paired_workspace_markdown',
    workspace_id: environment.workspaceID,
    workspace_path: environment.workspace,
  }, { now: environment.now }).sha256;
  return request;
}

async function rewriteManifest(manifestPath, update) {
  const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
  delete manifest.checksum;
  update(manifest);
  manifest.checksum = sha256(Buffer.from(canonicalizeJCS(manifest), 'utf8'));
  await fs.promises.writeFile(manifestPath, canonicalizeJCS(manifest));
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
    homeDir: environment.root,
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
    'Markdown v3 binds workspace identity and commits out-of-order chunks durably',
    async () => {
      const environment = await createEnvironment();
      const target = path.join(environment.workspace, 'README.md');
      const before = Buffer.from('# before\n', 'utf8');
      const content = Buffer.alloc(5000, 0x61);
      await fs.promises.writeFile(target, before);
      try {
        const stat = await fs.promises.lstat(target);
        const expectedHash = sha256(before);
        const expectedIdentity = identityToken(
          environment.workspaceID,
          'README.md',
          stat,
          expectedHash
        );
        const beginRequest = {
          ...markdownCommon(environment, 'file_mutation_begin_request', 'md-begin'),
          operation: 'write',
          encoding: 'utf8',
          total_bytes: content.length,
          content_sha256: sha256(content),
          expected_sha256: expectedHash,
          expected_file_identity: expectedIdentity,
          chunk_size: 4096,
          chunk_count: 2,
        };
        beginRequest.operation_fingerprint = buildFileMutationFingerprint({
          operation: 'write',
          operation_id: beginRequest.operation_id,
          operation_created_at: beginRequest.operation_created_at,
          operation_expires_at: beginRequest.operation_expires_at,
          overwrite: false,
          recursive: false,
          path: beginRequest.path,
          encoding: 'utf8',
          total_bytes: beginRequest.total_bytes,
          content_sha256: beginRequest.content_sha256,
          expected_sha256: beginRequest.expected_sha256,
          expected_file_identity: beginRequest.expected_file_identity,
          transfer_id: beginRequest.transfer_id,
          chunk_size: beginRequest.chunk_size,
          chunk_count: beginRequest.chunk_count,
        }, {
          actual_sender: environment.sender,
          agent_id: environment.agentID,
          scope: 'paired_workspace_markdown',
          workspace_id: environment.workspaceID,
          workspace_path: environment.workspace,
        }, { now: environment.now }).sha256;
        await environment.service.handle(environment.sender, beginRequest);
        const begin = environment.responses.at(-1).payload;
        expect(begin).toEqual(expect.objectContaining({
          mutation_v: 3,
          authorization_scope: 'paired_workspace_markdown',
          state: 'receiving',
          path: 'README.md',
        }));
        expect(begin.operation_fingerprint).toMatch(/^[0-9a-f]{64}$/);

        for (const index of [1, 0]) {
          const chunk = content.subarray(index * 4096, Math.min(content.length, (index + 1) * 4096));
          await environment.service.handle(environment.sender, {
            ...markdownCommon(environment, 'file_mutation_chunk_request', `md-chunk-${index}`),
            operation_fingerprint: begin.operation_fingerprint,
            chunk_index: index,
            chunk_count: 2,
            decoded_bytes: chunk.length,
            chunk_sha256: sha256(chunk),
            content_base64: chunk.toString('base64'),
          });
          expect(environment.responses.at(-1).payload.status).toBe('ok');
        }

        await environment.service.handle(environment.sender, {
          ...markdownCommon(environment, 'file_mutation_commit_request', 'md-commit'),
          operation_fingerprint: begin.operation_fingerprint,
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'ok',
          state: 'committed',
          mutation_v: 3,
          operation_fingerprint: begin.operation_fingerprint,
        }));
        expect(await fs.promises.readFile(target)).toEqual(content);
      } finally {
        await destroyEnvironment(environment);
      }
    }
  );

  (process.platform === 'darwin' ? test : test.skip)(
    'Markdown v3 saves an empty file with zero chunks',
    async () => {
      const environment = await createEnvironment();
      const target = path.join(environment.workspace, 'README.md');
      const before = Buffer.from('not empty', 'utf8');
      await fs.promises.writeFile(target, before);
      try {
        const stat = await fs.promises.lstat(target);
        const expectedHash = sha256(before);
        const beginRequest = {
          ...markdownCommon(environment, 'file_mutation_begin_request', 'empty-begin'),
          operation: 'write',
          encoding: 'utf8',
          total_bytes: 0,
          content_sha256: sha256(Buffer.alloc(0)),
          expected_sha256: expectedHash,
          expected_file_identity: identityToken(
            environment.workspaceID,
            'README.md',
            stat,
            expectedHash
          ),
          chunk_size: 4096,
          chunk_count: 0,
        };
        beginRequest.operation_fingerprint = buildFileMutationFingerprint({
          operation: 'write',
          operation_id: beginRequest.operation_id,
          operation_created_at: beginRequest.operation_created_at,
          operation_expires_at: beginRequest.operation_expires_at,
          overwrite: false,
          recursive: false,
          path: beginRequest.path,
          encoding: 'utf8',
          total_bytes: beginRequest.total_bytes,
          content_sha256: beginRequest.content_sha256,
          expected_sha256: beginRequest.expected_sha256,
          expected_file_identity: beginRequest.expected_file_identity,
          transfer_id: beginRequest.transfer_id,
          chunk_size: beginRequest.chunk_size,
          chunk_count: beginRequest.chunk_count,
        }, {
          actual_sender: environment.sender,
          agent_id: environment.agentID,
          scope: 'paired_workspace_markdown',
          workspace_id: environment.workspaceID,
          workspace_path: environment.workspace,
        }, { now: environment.now }).sha256;
        await environment.service.handle(environment.sender, beginRequest);
        const begin = environment.responses.at(-1).payload;
        expect(begin).toEqual(expect.objectContaining({ state: 'ready', chunk_count: 0 }));
        await environment.service.handle(environment.sender, {
          ...markdownCommon(environment, 'file_mutation_commit_request', 'empty-commit'),
          operation_fingerprint: begin.operation_fingerprint,
        });
        expect(environment.responses.at(-1).payload.state).toBe('committed');
        expect(await fs.promises.readFile(target)).toEqual(Buffer.alloc(0));
      } finally {
        await destroyEnvironment(environment);
      }
    }
  );

  (process.platform === 'darwin' ? test : test.skip)(
    'Markdown v3 startup recovery never writes a committing manifest without durable intent',
    async () => {
      const environment = await createEnvironment();
      const target = path.join(environment.workspace, 'README.md');
      const before = Buffer.from('# before recovery\n', 'utf8');
      const content = Buffer.alloc(5000, 0x72);
      await fs.promises.writeFile(target, before);
      try {
        const stat = await fs.promises.lstat(target);
        const expectedHash = sha256(before);
        const beginRequest = {
          ...markdownCommon(environment, 'file_mutation_begin_request', 'recover-begin'),
          operation: 'write',
          encoding: 'utf8',
          total_bytes: content.length,
          content_sha256: sha256(content),
          expected_sha256: expectedHash,
          expected_file_identity: identityToken(
            environment.workspaceID,
            'README.md',
            stat,
            expectedHash
          ),
          chunk_size: 4096,
          chunk_count: 2,
        };
        beginRequest.operation_fingerprint = buildFileMutationFingerprint({
          operation: 'write',
          operation_id: beginRequest.operation_id,
          operation_created_at: beginRequest.operation_created_at,
          operation_expires_at: beginRequest.operation_expires_at,
          overwrite: false,
          recursive: false,
          path: beginRequest.path,
          encoding: 'utf8',
          total_bytes: beginRequest.total_bytes,
          content_sha256: beginRequest.content_sha256,
          expected_sha256: beginRequest.expected_sha256,
          expected_file_identity: beginRequest.expected_file_identity,
          transfer_id: beginRequest.transfer_id,
          chunk_size: beginRequest.chunk_size,
          chunk_count: beginRequest.chunk_count,
        }, {
          actual_sender: environment.sender,
          agent_id: environment.agentID,
          scope: 'paired_workspace_markdown',
          workspace_id: environment.workspaceID,
          workspace_path: environment.workspace,
        }, { now: environment.now }).sha256;
        await environment.service.handle(environment.sender, beginRequest);
        for (const index of [0, 1]) {
          const chunk = content.subarray(index * 4096, Math.min(content.length, (index + 1) * 4096));
          await environment.service.handle(environment.sender, {
            ...markdownCommon(environment, 'file_mutation_chunk_request', `recover-chunk-${index}`),
            operation_fingerprint: beginRequest.operation_fingerprint,
            chunk_index: index,
            chunk_count: 2,
            decoded_bytes: chunk.length,
            chunk_sha256: sha256(chunk),
            content_base64: chunk.toString('base64'),
          });
        }

        await environment.service.shutdown();
        environment.service = null;
        const manifestPath = path.join(
          environment.transferStateDir,
          environment.transferID,
          'manifest.json'
        );
        const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
        delete manifest.checksum;
        manifest.state = 'committing';
        manifest.checksum = sha256(Buffer.from(canonicalizeJCS(manifest), 'utf8'));
        await fs.promises.writeFile(manifestPath, canonicalizeJCS(manifest));

        environment.service = await FileMutationService.create({
          agentID: environment.agentID,
          pairedClientIDs: new Set(),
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
          homeDir: environment.root,
        });
        expect(await fs.promises.readFile(target)).toEqual(before);
        const recovered = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
        expect(recovered).toEqual(expect.objectContaining({
          state: 'not_applied',
          operation_fingerprint: beginRequest.operation_fingerprint,
          last_error: expect.objectContaining({
            code: 'FILE_MUTATION_NOT_APPLIED',
            disk_state: 'unchanged',
          }),
        }));
        await expect(fs.promises.access(path.join(
          environment.transferStateDir,
          environment.transferID,
          '000.chunk'
        ))).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await destroyEnvironment(environment);
      }
    },
    30000
  );

  (process.platform === 'darwin' ? test : test.skip)(
    'Markdown v3 durable intent with unchanged file terminalizes as not_applied',
    async () => {
      const environment = await createEnvironment();
      const target = path.join(environment.workspace, 'README.md');
      const before = Buffer.from('# before intent recovery\n', 'utf8');
      const content = Buffer.alloc(5000, 0x69);
      await fs.promises.writeFile(target, before);
      try {
        const begin = await markdownBeginRequest(environment, content, {
          requestID: 'intent-recover-begin',
        });
        await environment.service.handle(environment.sender, begin);
        for (let index = 0; index < begin.chunk_count; index += 1) {
          const chunk = content.subarray(index * 4096, Math.min(content.length, (index + 1) * 4096));
          await environment.service.handle(environment.sender, {
            ...markdownCommon(environment, 'file_mutation_chunk_request', `intent-chunk-${index}`),
            operation_fingerprint: begin.operation_fingerprint,
            chunk_index: index,
            chunk_count: begin.chunk_count,
            decoded_bytes: chunk.length,
            chunk_sha256: sha256(chunk),
            content_base64: chunk.toString('base64'),
          });
        }
        environment.service.executor.faultInjector = async stage => {
          if (stage === 'after_intent') throw new Error('stop after durable intent');
        };
        const manifestPath = path.join(
          environment.transferStateDir,
          environment.transferID,
          'manifest.json'
        );
        const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
        const direct = await environment.service.executor.execute({
          ...manifest.logical_request,
          request_id: 'persist-intent',
          trace_id: 'persist-intent-trace',
          content_base64: content.toString('base64'),
        }, {
          actualSender: environment.sender,
          agentID: environment.agentID,
        });
        expect(direct).toEqual(expect.objectContaining({
          status: 'error',
          code: 'FILE_MUTATION_STATE_UNCERTAIN',
        }));
        environment.service.executor.faultInjector = async () => {};
        await rewriteManifest(manifestPath, value => { value.state = 'committing'; });

        await environment.service.handle(environment.sender, {
          ...markdownCommon(environment, 'file_mutation_status_request', 'intent-recover-status'),
          operation_fingerprint: begin.operation_fingerprint,
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'error',
          state: 'not_applied',
          code: 'FILE_MUTATION_NOT_APPLIED',
          disk_state: 'unchanged',
        }));
        expect(await fs.promises.readFile(target)).toEqual(before);
        await expect(fs.promises.access(
          path.join(environment.transferStateDir, environment.transferID, '000.chunk')
        )).rejects.toMatchObject({ code: 'ENOENT' });
        await environment.service.handle(environment.sender, {
          ...markdownCommon(environment, 'file_mutation_status_request', 'intent-recover-replay'),
          operation_fingerprint: begin.operation_fingerprint,
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'error',
          state: 'not_applied',
          code: 'FILE_MUTATION_NOT_APPLIED',
          replayed: true,
        }));
      } finally {
        await destroyEnvironment(environment);
      }
    },
    30000
  );

  (process.platform === 'darwin' ? test : test.skip)(
    'Markdown v3 capacity collection expires abandoned active transfers before counting',
    async () => {
      const environment = await createEnvironment();
      const target = path.join(environment.workspace, 'README.md');
      const content = Buffer.from('replacement', 'utf8');
      await fs.promises.writeFile(target, 'before');
      try {
        for (let suffix = 1; suffix <= 2; suffix += 1) {
          const transferID = crypto.randomUUID();
          const begin = await markdownBeginRequest(environment, content, {
            requestID: `expired-begin-${suffix}`,
            operationID: operationIDFor(environment.now, 20 + suffix),
            transferID,
          });
          await environment.service.handle(environment.sender, begin);
          if (suffix === 1) {
            await environment.service.handle(environment.sender, {
              ...markdownCommon({ ...environment, transferID }, 'file_mutation_chunk_request',
                `expired-chunk-${suffix}`),
              operation_id: begin.operation_id,
              operation_fingerprint: begin.operation_fingerprint,
              chunk_index: 0,
              chunk_count: 1,
              decoded_bytes: content.length,
              chunk_sha256: sha256(content),
              content_base64: content.toString('base64'),
            });
          }
          const manifestPath = path.join(environment.transferStateDir, transferID, 'manifest.json');
          await rewriteManifest(manifestPath, manifest => { manifest.expires_at = 0; });
        }
        const third = await markdownBeginRequest(environment, content, {
          requestID: 'after-expiry-begin',
          operationID: operationIDFor(environment.now, 23),
          transferID: crypto.randomUUID(),
        });
        await environment.service.handle(environment.sender, third);
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'ok',
          state: 'receiving',
        }));
      } finally {
        await destroyEnvironment(environment);
      }
    },
    30000
  );

  (process.platform === 'darwin' ? test : test.skip)(
    'capacity collection never expires Markdown v3 or generic v1 committing manifests',
    async () => {
      const environment = await createEnvironment();
      const markdownContent = Buffer.from('markdown replacement', 'utf8');
      const legacyContent = Buffer.from('legacy replacement', 'utf8');
      await fs.promises.writeFile(path.join(environment.workspace, 'README.md'), 'markdown before');
      await fs.promises.writeFile(path.join(environment.workspace, 'legacy.txt'), 'legacy before');
      try {
        const markdownTransferID = crypto.randomUUID();
        const markdownBegin = await markdownBeginRequest(environment, markdownContent, {
          requestID: 'committing-markdown-begin',
          operationID: operationIDFor(environment.now, 24),
          transferID: markdownTransferID,
        });
        await environment.service.handle(environment.sender, markdownBegin);
        await environment.service.handle(environment.sender, {
          ...markdownCommon({ ...environment, transferID: markdownTransferID },
            'file_mutation_chunk_request', 'committing-markdown-chunk'),
          operation_id: markdownBegin.operation_id,
          operation_fingerprint: markdownBegin.operation_fingerprint,
          chunk_index: 0,
          chunk_count: 1,
          decoded_bytes: markdownContent.length,
          chunk_sha256: sha256(markdownContent),
          content_base64: markdownContent.toString('base64'),
        });
        const markdownManifestPath = path.join(
          environment.transferStateDir,
          markdownTransferID,
          'manifest.json'
        );
        await rewriteManifest(markdownManifestPath, manifest => {
          manifest.state = 'committing';
          manifest.expires_at = 0;
        });

        const legacyTransferID = crypto.randomUUID();
        const legacyOperationID = operationIDFor(environment.now, 25);
        const legacyEnvironment = {
          ...environment,
          transferID: legacyTransferID,
          operationID: legacyOperationID,
        };
        const legacyBefore = Buffer.from('legacy before', 'utf8');
        const legacyBegin = {
          ...common(legacyEnvironment, 'file_mutation_begin_request', 'committing-legacy-begin'),
          workspace_path: environment.workspace,
          operation: 'write',
          path: 'legacy.txt',
          encoding: 'binary',
          total_bytes: legacyContent.length,
          content_sha256: sha256(legacyContent),
          expected_sha256: sha256(legacyBefore),
          chunk_size: 4096,
          chunk_count: 1,
        };
        await environment.service.handle(environment.sender, legacyBegin);
        const legacyFingerprint = environment.responses.at(-1).payload.operation_fingerprint;
        await environment.service.handle(environment.sender, {
          ...common(legacyEnvironment, 'file_mutation_chunk_request', 'committing-legacy-chunk'),
          operation_fingerprint: legacyFingerprint,
          chunk_index: 0,
          chunk_count: 1,
          decoded_bytes: legacyContent.length,
          chunk_sha256: sha256(legacyContent),
          content_base64: legacyContent.toString('base64'),
        });
        const legacyManifestPath = path.join(
          environment.transferStateDir,
          legacyTransferID,
          'manifest.json'
        );
        await rewriteManifest(legacyManifestPath, manifest => {
          manifest.state = 'committing';
          manifest.expires_at = 0;
        });

        const third = await markdownBeginRequest(environment, markdownContent, {
          requestID: 'capacity-blocked-by-committing',
          operationID: operationIDFor(environment.now, 26),
          transferID: crypto.randomUUID(),
        });
        await environment.service.handle(environment.sender, third);
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'error',
          code: 'FILE_TRANSFER_LIMIT',
        }));
        expect(JSON.parse(await fs.promises.readFile(markdownManifestPath, 'utf8')).state)
          .toBe('committing');
        expect(JSON.parse(await fs.promises.readFile(legacyManifestPath, 'utf8')).state)
          .toBe('committing');
        await expect(fs.promises.access(path.join(
          environment.transferStateDir,
          markdownTransferID,
          '000.chunk'
        ))).resolves.toBeUndefined();
        await expect(fs.promises.access(path.join(
          environment.transferStateDir,
          legacyTransferID,
          '000.chunk'
        ))).resolves.toBeUndefined();
      } finally {
        await destroyEnvironment(environment);
      }
    },
    30000
  );

  (process.platform === 'darwin' ? test : test.skip)(
    'capacity cleanup serializes a stale ready candidate with a concurrent commit',
    async () => {
      const environment = await createEnvironment();
      const target = path.join(environment.workspace, 'README.md');
      const content = Buffer.from('concurrent commit replacement', 'utf8');
      await fs.promises.writeFile(target, 'before concurrent commit');
      try {
        const firstTransferID = crypto.randomUUID();
        const firstBegin = await markdownBeginRequest(environment, content, {
          requestID: 'race-first-begin',
          operationID: operationIDFor(environment.now, 27),
          transferID: firstTransferID,
        });
        await environment.service.handle(environment.sender, firstBegin);
        await environment.service.handle(environment.sender, {
          ...markdownCommon({
            ...environment,
            operationID: firstBegin.operation_id,
            transferID: firstTransferID,
          }, 'file_mutation_chunk_request', 'race-first-chunk'),
          operation_fingerprint: firstBegin.operation_fingerprint,
          chunk_index: 0,
          chunk_count: 1,
          decoded_bytes: content.length,
          chunk_sha256: sha256(content),
          content_base64: content.toString('base64'),
        });

        const manager = environment.service.transferManager;
        const originalLoad = manager._load.bind(manager);
        let releaseCandidate;
        let candidateRead;
        const candidateReadPromise = new Promise(resolve => { candidateRead = resolve; });
        const releaseCandidatePromise = new Promise(resolve => { releaseCandidate = resolve; });
        let interceptCandidate = true;
        manager._load = async (transferID, options) => {
          const manifest = await originalLoad(transferID, options);
          if (interceptCandidate
            && transferID === firstTransferID
            && manifest?.state === 'ready') {
            interceptCandidate = false;
            candidateRead();
            await releaseCandidatePromise;
            return { ...manifest, expires_at: 0 };
          }
          return manifest;
        };

        const secondBegin = await markdownBeginRequest(environment, content, {
          requestID: 'race-second-begin',
          operationID: operationIDFor(environment.now, 28),
          transferID: crypto.randomUUID(),
        });
        let secondSettled = false;
        const secondPromise = environment.service.handle(environment.sender, secondBegin)
          .finally(() => { secondSettled = true; });
        await candidateReadPromise;

        const originalExecute = manager.executor.execute.bind(manager.executor);
        let releaseExecute;
        let executeEntered;
        const executeEnteredPromise = new Promise(resolve => { executeEntered = resolve; });
        const releaseExecutePromise = new Promise(resolve => { releaseExecute = resolve; });
        manager.executor.execute = async (...args) => {
          executeEntered();
          await releaseExecutePromise;
          return originalExecute(...args);
        };
        const commitPromise = environment.service.handle(environment.sender, {
          ...markdownCommon({
            ...environment,
            operationID: firstBegin.operation_id,
            transferID: firstTransferID,
          }, 'file_mutation_commit_request', 'race-first-commit'),
          operation_fingerprint: firstBegin.operation_fingerprint,
        });
        await executeEnteredPromise;
        releaseCandidate();
        await new Promise(resolve => setImmediate(resolve));
        expect(secondSettled).toBe(false);

        releaseExecute();
        await Promise.all([commitPromise, secondPromise]);
        const firstManifest = JSON.parse(await fs.promises.readFile(path.join(
          environment.transferStateDir,
          firstTransferID,
          'manifest.json'
        ), 'utf8'));
        expect(firstManifest.state).toBe('committed');
        expect(await fs.promises.readFile(target)).toEqual(content);
        expect(environment.responses.find(response => (
          response.payload.request_id === secondBegin.request_id
        ))?.payload).toEqual(expect.objectContaining({
          status: 'ok',
          state: 'receiving',
        }));
      } finally {
        await destroyEnvironment(environment);
      }
    },
    30000
  );

  (process.platform === 'darwin' ? test : test.skip)(
    'Markdown v3 write rejects HOME itself with the shared Markdown path policy',
    async () => {
      const environment = await createEnvironment();
      const homeTarget = path.join(environment.root, 'HOME.md');
      await fs.promises.writeFile(homeTarget, 'before');
      try {
        const homeEnvironment = {
          ...environment,
          workspace: environment.root,
          workspaceID: workspaceID(environment.root),
          operationID: operationIDFor(environment.now, 30),
          transferID: crypto.randomUUID(),
        };
        const begin = await markdownBeginRequest(homeEnvironment, Buffer.from('after'), {
          path: 'HOME.md',
          requestID: 'home-workspace-begin',
        });
        await environment.service.handle(environment.sender, begin);
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'error',
          code: 'FILE_WORKSPACE_DENIED',
        }));
        expect(await fs.promises.readFile(homeTarget, 'utf8')).toBe('before');
      } finally {
        await destroyEnvironment(environment);
      }
    }
  );

  (process.platform === 'darwin' ? test : test.skip)(
    'startup recovery leaves generic mutation v1 committing behavior unchanged',
    async () => {
      const environment = await createEnvironment();
      const target = path.join(environment.workspace, 'legacy-large.txt');
      const before = Buffer.from('legacy-before', 'utf8');
      const content = Buffer.alloc(5000, 0x6c);
      await fs.promises.writeFile(target, before);
      try {
        const begin = {
          ...common(environment, 'file_mutation_begin_request', 'legacy-recovery-begin'),
          workspace_path: environment.workspace,
          operation: 'write',
          path: 'legacy-large.txt',
          encoding: 'binary',
          total_bytes: content.length,
          content_sha256: sha256(content),
          expected_sha256: sha256(before),
          chunk_size: 4096,
          chunk_count: 2,
        };
        await environment.service.handle(environment.sender, begin);
        const fingerprint = environment.responses.at(-1).payload.operation_fingerprint;
        for (let index = 0; index < 2; index += 1) {
          const chunk = content.subarray(index * 4096, Math.min(content.length, (index + 1) * 4096));
          await environment.service.handle(environment.sender, {
            ...common(environment, 'file_mutation_chunk_request', `legacy-recovery-chunk-${index}`),
            operation_fingerprint: fingerprint,
            chunk_index: index,
            chunk_count: 2,
            decoded_bytes: chunk.length,
            chunk_sha256: sha256(chunk),
            content_base64: chunk.toString('base64'),
          });
        }
        const manifestPath = path.join(
          environment.transferStateDir,
          environment.transferID,
          'manifest.json'
        );
        await rewriteManifest(manifestPath, manifest => { manifest.state = 'committing'; });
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
          homeDir: environment.root,
        });
        expect(await fs.promises.readFile(target)).toEqual(before);
        await environment.service.handle(environment.sender, {
          ...common(environment, 'file_mutation_status_request', 'legacy-recovery-status'),
          operation_fingerprint: fingerprint,
        });
        expect(environment.responses.at(-1).payload).toEqual(expect.objectContaining({
          status: 'ok',
          state: 'committed',
          mutation_v: 1,
        }));
        expect(await fs.promises.readFile(target)).toEqual(content);
      } finally {
        await destroyEnvironment(environment);
      }
    },
    30000
  );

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
          homeDir: environment.root,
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
