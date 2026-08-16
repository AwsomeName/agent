const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const {
  FileMutationExecutor,
} = require('../src/file-mutation-executor');
const {
  FileMutationStateStore,
} = require('../src/file-mutation-state-store');
const {
  DAY_MS,
  canonicalizeJCS,
} = require('../src/file-mutation-fingerprint');
const { workspaceID } = require('../src/workspace-discovery');

const AGENT_ID = 'agent_file_mutation_executor_crash';
const SENDER = 'studio-crash-client';
const CREATED_AT = 1774347609972;
const OPERATION_ID = '019d1f5b-e774-7fe2-8588-000000000201';
const FIXTURE = path.join(
  __dirname,
  '..',
  'fixtures',
  'file-mutation-executor-crash-fixture.js'
);

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function withChecksum(value) {
  return {
    ...value,
    checksum: sha256(Buffer.from(canonicalizeJCS(value), 'utf8')),
  };
}

async function runFixture(options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FIXTURE, JSON.stringify(options)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stderr }));
  });
}

describe('FileMutationExecutor crash boundaries', () => {
  jest.setTimeout(60000);
  let root;
  let workspace;
  let stateDir;
  let bindingPath;
  let session;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(process.cwd(), '.file-mutation-crash-'));
    workspace = path.join(root, 'workspace');
    stateDir = path.join(root, 'state');
    bindingPath = path.join(root, 'binding.json');
    await fs.promises.mkdir(workspace);
    workspace = await fs.promises.realpath(workspace);
    const binding = withChecksum({
      version: 1,
      agent_id_hash: sha256(Buffer.from(AGENT_ID, 'utf8')),
      status: 'first_upgrade_authorized',
      provision_authorization_id: crypto.randomUUID(),
    });
    await fs.promises.writeFile(bindingPath, canonicalizeJCS(binding), { mode: 0o600 });
    const store = await FileMutationStateStore.provision({
      stateDir,
      agentID: AGENT_ID,
      identityBindingPath: bindingPath,
    });
    await store.close();
    session = {
      id: 'crash-session',
      ownerClientID: SENDER,
      workspaceID: workspaceID(workspace),
      workspacePath: workspace,
      workspaceRestricted: true,
      projectMode: 'remote_workspace',
    };
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  test.each([
    ['after_intent', false, 'FILE_MUTATION_FAILED', 'unchanged'],
    ['after_mutation', true, 'FILE_MUTATION_STATE_UNCERTAIN', 'unknown'],
    ['after_witness', true, null, null],
    ['after_receipt', true, null, null],
  ])(
    'SIGKILL at %s never reapplies the project mutation',
    async (stage, directoryExists, expectedError, expectedDiskState) => {
      const marker = path.join(root, `${stage}.json`);
      const child = await runFixture({ workspace, stateDir, bindingPath, stage, marker });
      expect(child.signal).toBe('SIGKILL');
      expect(JSON.parse(await fs.promises.readFile(marker, 'utf8')).stage).toBe(stage);
      const target = path.join(workspace, 'crash-directory');
      await expect(fs.promises.lstat(target)).resolves.toBeTruthy()
        .catch(error => {
          if (directoryExists) throw error;
        });
      if (!directoryExists) {
        await expect(fs.promises.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
      }

      const store = await FileMutationStateStore.open({
        stateDir,
        agentID: AGENT_ID,
        identityBindingPath: bindingPath,
      });
      let mkdirCalls = 0;
      const io = new Proxy(fs.promises, {
        get(targetFS, property) {
          if (property === 'mkdir') {
            return async (...args) => {
              mkdirCalls += 1;
              return targetFS.mkdir(...args);
            };
          }
          return Reflect.get(targetFS, property).bind(targetFS);
        },
      });
      const executor = new FileMutationExecutor({
        stateStore: store,
        fsPromises: io,
        now: () => CREATED_AT,
        isPairedClient: sender => sender === SENDER,
        getSession: async sessionID => (sessionID === session.id ? session : null),
        authorizeSensitive: async () => true,
      });
      const response = await executor.execute({
        request_id: `retry-${stage}`,
        trace_id: `retry-trace-${stage}`,
        operation: 'create_directory',
        operation_id: OPERATION_ID,
        operation_created_at: CREATED_AT,
        operation_expires_at: CREATED_AT + DAY_MS,
        overwrite: false,
        agent_id: AGENT_ID,
        session_id: session.id,
        workspace_id: session.workspaceID,
        path: 'crash-directory',
        kind: 'directory',
      }, {
        actualSender: SENDER,
        agentID: AGENT_ID,
        session,
      });
      if (expectedError) {
        expect(response).toEqual(expect.objectContaining({
          status: 'error',
          code: expectedError,
          disk_state: expectedDiskState,
        }));
      } else {
        expect(response).toEqual(expect.objectContaining({
          status: 'ok',
          replayed: true,
        }));
      }
      expect(mkdirCalls).toBe(0);
      await store.close();
    }
  );
});
