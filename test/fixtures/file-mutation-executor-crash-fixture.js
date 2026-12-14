const crypto = require('crypto');
const fs = require('fs');

const {
  FileMutationExecutor,
} = require('../../src/file-mutation-executor');
const {
  FileMutationStateStore,
} = require('../../src/file-mutation-state-store');
const {
  DAY_MS,
} = require('../../src/file-mutation-fingerprint');
const { workspaceID } = require('../../src/workspace-discovery');

const AGENT_ID = 'agent_file_mutation_executor_crash';
const SENDER = 'studio-crash-client';
const CREATED_AT = 1774347609972;
const OPERATION_ID = '019d1f5b-e774-7fe2-8588-000000000201';

async function durableMarker(target, value) {
  const handle = await fs.promises.open(target, 'w', 0o600);
  await handle.writeFile(JSON.stringify(value));
  await handle.sync();
  await handle.close();
}

async function main() {
  const options = JSON.parse(process.argv[2]);
  const workspace = await fs.promises.realpath(options.workspace);
  const stateStore = await FileMutationStateStore.open({
    stateDir: options.stateDir,
    agentID: AGENT_ID,
    identityBindingPath: options.bindingPath,
  });
  const session = {
    id: 'crash-session',
    ownerClientID: SENDER,
    workspaceID: workspaceID(workspace),
    workspacePath: workspace,
    workspaceRestricted: true,
    projectMode: 'remote_workspace',
  };
  const executor = new FileMutationExecutor({
    stateStore,
    now: () => CREATED_AT,
    isPairedClient: sender => sender === SENDER,
    getSession: async sessionID => (sessionID === session.id ? session : null),
    authorizeSensitive: async () => true,
    faultInjector: async stage => {
      if (stage !== options.stage) return;
      await durableMarker(options.marker, { stage, pid: process.pid });
      process.kill(process.pid, 'SIGKILL');
    },
  });
  await executor.execute({
    request_id: 'crash-request',
    trace_id: 'crash-trace',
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
  process.exitCode = 2;
}

main().catch(error => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exitCode = 3;
});
