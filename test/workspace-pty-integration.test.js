const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { workspaceID } = require('../src/workspace-discovery');
const { WorkspacePtyManager } = require('../src/workspace-pty-manager');

const bundled = require('../src/bundled-node-pty').loadBundledNodePty();
const TEST_NODE_PTY_MODULE = bundled.available
  ? bundled.packagePath
  : path.resolve(__dirname, '../node_modules/node-pty');
const testNodePty = fs.existsSync(path.join(TEST_NODE_PTY_MODULE, 'package.json'))
  ? require(TEST_NODE_PTY_MODULE)
  : null;
const realPtyTest = testNodePty ? test : test.skip;

function waitFor(predicate, timeoutMs = 8000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() - started >= timeoutMs) return reject(new Error('Timed out waiting for PTY output'));
      setTimeout(check, 20);
    };
    check();
  });
}

describe('WorkspacePtyManager real node-pty integration', () => {
  jest.setTimeout(30_000);

  realPtyTest('preserves cwd/env across input, resizes, interrupts and closes without a live PTY', async () => {
    const workspace = fs.mkdtempSync(path.join(os.homedir(), '.chatcc-real-pty-'));
    const childDir = path.join(workspace, 'child');
    fs.mkdirSync(childDir);
    const canonical = fs.realpathSync(workspace);
    const sent = [];
    const manager = new WorkspacePtyManager({
      imClient: {
        userID: 'agent-real-pty',
        async sendCustomMessage(to, ccType, payload) {
          sent.push({ to, cc_type: ccType, payload });
        },
      },
      pairedClientIDs: new Set(['studio-real']),
      sessions: new Map(),
      agentID: 'agent-real-pty',
      workspaceDiscoveryOptions: {
        homeDir: os.homedir(),
        configuredWorkspaces: [canonical],
      },
      ptyModule: testNodePty,
    });

    expect((await manager.ready()).terminal_workspace_pty).toBe(true);
    await manager.handle('studio-real', {
      cc_type: 'terminal_pty_open',
      v: 2,
      min_v: 2,
      request_id: 'real-open',
      trace_id: 'real-trace',
      agent_id: 'agent-real-pty',
      terminal_id: 'real-terminal',
      workspace_id: workspaceID(canonical),
      workspace_path: canonical,
      cols: 100,
      rows: 30,
      pty_protocol_version: 1,
    });
    const sendInput = async (inputSeq, data) => manager.handle('studio-real', {
      cc_type: 'terminal_pty_input',
      trace_id: `real-input-${inputSeq}`,
      terminal_id: 'real-terminal',
      input_seq: inputSeq,
      data,
    });
    const outputText = () => sent
      .filter(item => item.cc_type === 'terminal_pty_output')
      .map(item => item.payload.data)
      .join('');

    await sendInput(1, 'pwd\r');
    await waitFor(() => outputText().includes(canonical));
    await sendInput(2, 'cd child\r');
    await sendInput(3, 'pwd\r');
    await waitFor(() => outputText().includes(childDir));
    await sendInput(4, 'export CHATCC_PTY_VALUE=preserved\r');
    await sendInput(5, 'echo ENV:$CHATCC_PTY_VALUE\r');
    await waitFor(() => outputText().includes('ENV:preserved'));

    await manager.handle('studio-real', {
      cc_type: 'terminal_pty_resize',
      request_id: 'real-resize',
      trace_id: 'real-resize-trace',
      terminal_id: 'real-terminal',
      cols: 140,
      rows: 42,
    });
    await sendInput(6, 'sleep 10\r');
    await new Promise(resolve => setTimeout(resolve, 100));
    await manager.handle('studio-real', {
      cc_type: 'terminal_pty_interrupt',
      request_id: 'real-interrupt',
      trace_id: 'real-interrupt-trace',
      terminal_id: 'real-terminal',
    });
    await sendInput(7, 'echo SHELL_STILL_ALIVE\r');
    await waitFor(() => outputText().includes('SHELL_STILL_ALIVE'));

    await manager.handle('studio-real', {
      cc_type: 'terminal_pty_close',
      request_id: 'real-close',
      trace_id: 'real-close-trace',
      terminal_id: 'real-terminal',
    });
    await waitFor(() => (
      sent.some(item => item.cc_type === 'terminal_pty_exit')
      && manager.resourceStatus().closing_terminals === 0
    ));
    expect(sent).toEqual(expect.arrayContaining([
      expect.objectContaining({
        cc_type: 'terminal_pty_resize_response',
        payload: expect.objectContaining({ request_id: 'real-resize', status: 'ok' }),
      }),
      expect.objectContaining({
        cc_type: 'terminal_pty_interrupt_response',
        payload: expect.objectContaining({ request_id: 'real-interrupt', status: 'ok' }),
      }),
      expect.objectContaining({
        cc_type: 'terminal_pty_exit',
        payload: expect.objectContaining({ reason: 'client_close' }),
      }),
    ]));
    await manager.shutdown();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  realPtyTest('a SIGKILLed Agent process does not leave its PTY Shell running', async () => {
    const workspace = fs.mkdtempSync(path.join(os.homedir(), '.chatcc-crash-pty-'));
    const pidFile = path.join(workspace, 'shell.pid');
    const fixture = path.resolve(__dirname, 'fixtures/workspace-pty-crash-fixture.js');
    const child = spawn(process.execPath, [fixture, workspace, pidFile], {
      cwd: path.resolve(__dirname, '..'),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CHATCC_TEST_NODE_PTY_MODULE: TEST_NODE_PTY_MODULE },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    await waitFor(() => stdout.includes('\n'), 8000);
    const ready = JSON.parse(stdout.trim().split(/\r?\n/)[0]);
    expect(ready).toEqual({ type: 'ready', shell_pid: expect.any(Number) });

    child.kill('SIGKILL');
    await new Promise(resolve => child.once('exit', resolve));
    let shellAlive = true;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        process.kill(ready.shell_pid, 0);
      } catch {
        shellAlive = false;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (shellAlive) {
      try { process.kill(ready.shell_pid, 'SIGKILL'); } catch {}
    }

    expect({ shellAlive, stderr }).toEqual({ shellAlive: false, stderr: '' });
    fs.rmSync(workspace, { recursive: true, force: true });
  });
});
