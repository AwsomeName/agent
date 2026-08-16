const fs = require('fs');
const os = require('os');
const { WorkspacePtyManager } = require('../../src/workspace-pty-manager');
const { workspaceID } = require('../../src/workspace-discovery');

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

async function waitForFile(filePath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = fs.readFileSync(filePath, 'utf8').trim();
      if (value) return value;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for PTY shell pid');
}

async function main() {
  const workspace = fs.realpathSync(process.argv[2]);
  const pidFile = process.argv[3];
  const testPtyModulePath = String(process.env.CHATCC_TEST_NODE_PTY_MODULE || '').trim();
  if (!testPtyModulePath) throw new Error('CHATCC_TEST_NODE_PTY_MODULE is required');
  const testPtyModule = require(testPtyModulePath);
  const manager = new WorkspacePtyManager({
    imClient: {
      userID: 'crash-agent',
      async sendCustomMessage() {},
    },
    sessions: new Map(),
    pairedClientIDs: new Set(['crash-client']),
    agentID: 'crash-agent',
    workspaceDiscoveryOptions: {
      homeDir: os.homedir(),
      configuredWorkspaces: [workspace],
    },
    ptyModule: testPtyModule,
  });
  await manager.handle('crash-client', {
    cc_type: 'terminal_pty_open',
    v: 2,
    min_v: 2,
    request_id: 'crash-open',
    trace_id: 'crash-trace',
    agent_id: 'crash-agent',
    terminal_id: 'crash-terminal',
    workspace_id: workspaceID(workspace),
    workspace_path: workspace,
    cols: 80,
    rows: 24,
    pty_protocol_version: 1,
  });
  await manager.handle('crash-client', {
    cc_type: 'terminal_pty_input',
    trace_id: 'crash-input',
    terminal_id: 'crash-terminal',
    input_seq: 1,
    data: `printf '%s' "$$" > ${shellQuote(pidFile)}; sleep 300\r`,
  });
  const shellPID = await waitForFile(pidFile);
  process.stdout.write(`${JSON.stringify({ type: 'ready', shell_pid: Number(shellPID) })}\n`);
  setInterval(() => {}, 60_000);
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
