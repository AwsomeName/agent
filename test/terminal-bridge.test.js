const fs = require('fs');
const os = require('os');
const path = require('path');
const { TerminalBridge } = require('../src/terminal-bridge');

function createIM() {
  return {
    messages: [],
    sendCustomMessage: jest.fn(async function(to, ccType, payload) {
      this.messages.push({ to, ccType, payload });
    }),
  };
}

describe('TerminalBridge', () => {
  let tmpDir;
  let bridge;
  let im;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-terminal-'));
    fs.writeFileSync(path.join(tmpDir, 'alpha.txt'), 'hello');
    im = createIM();
    bridge = new TerminalBridge(im);
  });

  afterEach(async () => {
    if (bridge) await bridge.killAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('runs ls and sends terminal_output with command result', async () => {
    await bridge.handleCommand('client-1', 'ls', 'sess-1', {
      cwd: tmpDir,
      requestId: 'term-1',
    });

    expect(im.sendCustomMessage).toHaveBeenCalledTimes(3);
    expect(im.messages[0].ccType).toBe('terminal_state');
    expect(im.messages[0].payload.state).toBe('running');
    expect(im.messages[2].ccType).toBe('terminal_state');
    expect(im.messages[2].payload.state).toBe('idle');
    const msg = im.messages.find(item => item.ccType === 'terminal_output');
    expect(msg.to).toBe('client-1');
    expect(msg.ccType).toBe('terminal_output');
    expect(msg.payload.request_id).toBe('term-1');
    expect(msg.payload.session_id).toBe('sess-1');
    expect(msg.payload.exit_code).toBe(0);
    expect(msg.payload.content).toContain('alpha.txt');
  });

  test('rejects disallowed commands with terminal_output', async () => {
    await bridge.handleCommand('client-1', 'rm alpha.txt', 'sess-1', {
      cwd: tmpDir,
      requestId: 'term-2',
    });

    const msg = im.messages[0];
    expect(msg.ccType).toBe('terminal_output');
    expect(msg.payload.request_id).toBe('term-2');
    expect(msg.payload.exit_code).toBe(-1);
    expect(msg.payload.content).toContain('命令被拒绝');
  });

  test('rejects sensitive read commands', async () => {
    await bridge.handleCommand('client-1', 'cat ~/.ssh/id_rsa', 'sess-1', {
      cwd: tmpDir,
      requestId: 'term-3',
    });

    const msg = im.messages[0];
    expect(msg.ccType).toBe('terminal_output');
    expect(msg.payload.exit_code).toBe(-1);
    expect(msg.payload.content).toContain('命令被拒绝');
  });

  test('rejects paths outside cwd workspace', async () => {
    await bridge.handleCommand('client-1', 'ls /etc', 'sess-1', {
      cwd: tmpDir,
      requestId: 'term-4',
    });

    const msg = im.messages[0];
    expect(msg.ccType).toBe('terminal_output');
    expect(msg.payload.exit_code).toBe(-1);
    expect(msg.payload.content).toContain('工作区');
  });

  test('rejects interactive input from a different client', async () => {
    const write = jest.fn();
    bridge._active.set('sess-1', {
      from: 'client-owner',
      mode: 'advanced',
      proc: { write },
      requestID: 'term-owner',
    });

    await bridge.handleInput('client-other', 'whoami', 'sess-1', {
      requestId: 'term-input-other',
    });

    expect(write).not.toHaveBeenCalled();
    const msg = im.messages.find(item => item.ccType === 'terminal_output');
    expect(msg.to).toBe('client-other');
    expect(msg.payload.exit_code).toBe(-1);
    expect(msg.payload.content).toContain('无权');
    bridge._active.delete('sess-1');
  });

  test('rejects cancel from a different client without killing process', async () => {
    const kill = jest.fn();
    bridge._active.set('sess-1', {
      from: 'client-owner',
      mode: 'advanced',
      proc: { kill },
      requestID: 'term-owner',
    });

    await bridge.handleCancel('client-other', 'sess-1', {
      requestId: 'term-cancel-other',
    });

    expect(kill).not.toHaveBeenCalled();
    expect(bridge._active.has('sess-1')).toBe(true);
    const msg = im.messages.find(item => item.ccType === 'terminal_output');
    expect(msg.to).toBe('client-other');
    expect(msg.payload.exit_code).toBe(-1);
    expect(msg.payload.content).toContain('无权');
    bridge._active.delete('sess-1');
  });
});
