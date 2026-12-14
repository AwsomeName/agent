const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

function createMockIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

async function waitForMessage(im, predicate, timeoutMs = 1000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const message = im.messages.find(predicate);
    if (message) return message;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for Agent message');
}

describe('ClaudeBridge timeout handling', () => {
  const originalFirstOutputTimeout = process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS;
  const originalIdleTimeout = process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS;
  const originalToolIdleTimeout = process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS;
  const originalBashToolIdleTimeout = process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS;
  const originalTotalTimeout = process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS;
  const originalClaudeCodeBin = process.env.CLAUDE_CODE_BIN;

  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    if (originalFirstOutputTimeout === undefined) {
      delete process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS;
    } else {
      process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = originalFirstOutputTimeout;
    }
    if (originalIdleTimeout === undefined) {
      delete process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS;
    } else {
      process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = originalIdleTimeout;
    }
    if (originalToolIdleTimeout === undefined) {
      delete process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS;
    } else {
      process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS = originalToolIdleTimeout;
    }
    if (originalBashToolIdleTimeout === undefined) {
      delete process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS;
    } else {
      process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS = originalBashToolIdleTimeout;
    }
    if (originalTotalTimeout === undefined) {
      delete process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS;
    } else {
      process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS = originalTotalTimeout;
    }
    if (originalClaudeCodeBin === undefined) {
      delete process.env.CLAUDE_CODE_BIN;
    } else {
      process.env.CLAUDE_CODE_BIN = originalClaudeCodeBin;
    }
  });

  test('spawns resolved Claude absolute path instead of bare command', async () => {
    process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '1000';
    process.env.CLAUDE_CODE_BIN = 'claude';
    process.env.PATH = '/usr/bin';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 12346;
    fakeProc.kill = jest.fn();

    const mockSpawn = jest.fn(() => fakeProc);
    const mockExecFile = jest.fn((command, args = [], _options, callback) => {
      if (command === '/usr/bin/which' && args[0] === 'claude') {
        callback(null, '/opt/homebrew/bin/claude\n');
        return;
      }
      callback(new Error('not found'), '');
    });
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
      execFile: mockExecFile,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const run = bridge._spawnClaude('msg-resolved-path', 'user1', 'hello', 'sess-resolved-path', {
      cwd: process.cwd(),
      requestId: 'req-resolved-path',
    });

    setImmediate(() => {
      fakeProc.stdout.write(`${JSON.stringify({ type: 'result', result: 'OK', is_error: false })}\n`);
      fakeProc.emit('close', 0);
    });

    await run;

    expect(mockSpawn).toHaveBeenCalledWith(
      '/opt/homebrew/bin/claude',
      expect.arrayContaining(['--output-format', 'stream-json', '--input-format', 'stream-json']),
      expect.objectContaining({ cwd: process.cwd() })
    );
    expect(mockSpawn.mock.calls[0][1]).toContain('--permission-prompt-tool');
    expect(mockSpawn.mock.calls[0][1]).not.toContain('--dangerously-skip-permissions');
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  test('auto_all permissions spawn Claude with skip-permissions instead of prompt tool', async () => {
    process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '1000';
    process.env.CLAUDE_CODE_BIN = '/custom/bin/claude';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 12347;
    fakeProc.kill = jest.fn();

    const mockSpawn = jest.fn(() => fakeProc);
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const run = bridge._spawnClaude('msg-auto-all-spawn', 'user1', 'hello', 'sess-auto-all-spawn', {
      cwd: process.cwd(),
      requestId: 'req-auto-all-spawn',
      permissions: {
        defaultMode: 'auto_all',
        fileRead: 'auto_allow',
        fileEdit: 'auto_allow',
        codeExec: 'auto_allow',
      },
    });

    setImmediate(() => {
      fakeProc.stdout.write(`${JSON.stringify({ type: 'result', result: 'OK', is_error: false })}\n`);
      fakeProc.emit('close', 0);
    });

    await run;

    const args = mockSpawn.mock.calls[0][1];
    expect(args).toContain('--input-format');
    expect(args).toContain('stream-json');
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--permission-prompt-tool');
    expect(args).not.toContain('-p');
  });

  test('warns and keeps running when Claude produces no stdout after start', async () => {
    process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '20';
    process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = '1000';
    process.env.CLAUDE_CODE_BIN = '/custom/bin/claude';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 12345;
    fakeProc.kill = jest.fn(() => {
      setImmediate(() => fakeProc.emit('close', null));
      return true;
    });

    const mockSpawn = jest.fn(() => fakeProc);
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const im = createMockIM();
    const bridge = new ClaudeBridge(im);

    const run = bridge._spawnClaude('msg-timeout', 'user1', 'hello', 'sess-1', {
      cwd: process.cwd(),
      requestId: 'req-timeout',
      traceId: 'trace-timeout',
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      '/custom/bin/claude',
      expect.arrayContaining(['--output-format', 'stream-json', '--input-format', 'stream-json']),
      expect.objectContaining({ cwd: process.cwd() })
    );
    expect(mockSpawn.mock.calls[0][1]).not.toContain('-p');
    expect(fakeProc.stdin.write).toHaveBeenCalled();
    const warning = await waitForMessage(im, msg => msg.ccType === 'agent_status');
    expect(fakeProc.kill).not.toHaveBeenCalled();
    expect(warning.payload).toMatchObject({
      request_id: 'req-timeout',
      status: 'long_running',
      code: 'CLAUDE_FIRST_OUTPUT_TIMEOUT',
    });
    fakeProc.stdout.write(`${JSON.stringify({ type: 'result', result: 'OK' })}\n`);
    fakeProc.emit('close', 0);
    await run;
  });

  test('system-only Claude events warn without terminating the process', async () => {
    process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '40';
    process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = '1000';
    process.env.CLAUDE_CODE_BIN = '/custom/bin/claude';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 12346;
    let systemTimer = null;
    fakeProc.kill = jest.fn(() => {
      if (systemTimer) clearInterval(systemTimer);
      setImmediate(() => fakeProc.emit('close', null));
      return true;
    });

    const mockSpawn = jest.fn(() => fakeProc);
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const run = bridge._spawnClaude('msg-system-only', 'user1', 'hello', 'sess-system-only', {
      cwd: process.cwd(),
      requestId: 'req-system-only',
      traceId: 'trace-system-only',
    });

    systemTimer = setInterval(() => {
      fakeProc.stdout.write(`${JSON.stringify({ type: 'system', session_id: 'claude-stuck' })}\n`);
    }, 5);

    const warning = await waitForMessage(im, msg => msg.ccType === 'agent_status');
    clearInterval(systemTimer);
    expect(fakeProc.kill).not.toHaveBeenCalled();
    expect(warning.payload).toMatchObject({
      request_id: 'req-system-only',
      status: 'long_running',
      code: 'CLAUDE_FIRST_OUTPUT_TIMEOUT',
    });
    fakeProc.stdout.write(`${JSON.stringify({ type: 'result', result: 'OK' })}\n`);
    fakeProc.emit('close', 0);
    await run;
  });

  test('startup api_retry uses provider retry timeout with provider diagnostics', async () => {
    process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '20';
    process.env.CHATCC_CLAUDE_API_RETRY_STARTUP_TIMEOUT_MS = '60';
    process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS = '1000';
    process.env.CLAUDE_CODE_BIN = '/custom/bin/claude';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 12347;
    let retryTimer = null;
    fakeProc.kill = jest.fn(() => {
      if (retryTimer) clearInterval(retryTimer);
      setImmediate(() => fakeProc.emit('close', null));
      return true;
    });

    const mockSpawn = jest.fn(() => fakeProc);
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const run = bridge._spawnClaude('msg-api-retry', 'user1', 'hello', 'sess-api-retry', {
      cwd: process.cwd(),
      requestId: 'req-api-retry',
      traceId: 'trace-api-retry',
    });

    let attempt = 0;
    retryTimer = setInterval(() => {
      attempt += 1;
      fakeProc.stdout.write(`${JSON.stringify({
        type: 'system',
        subtype: 'api_retry',
        session_id: 'claude-api-retry',
        attempt,
        max_retries: 10,
        error_status: 529,
        error: 'overloaded',
      })}\n`);
    }, 5);

    await run;

    expect(fakeProc.kill).toHaveBeenCalledWith('SIGKILL');
    const endMessages = im.messages.filter((msg) => msg.ccType === 'stream_end');
    expect(endMessages).toHaveLength(1);
    expect(endMessages[0].payload.request_id).toBe('req-api-retry');
    expect(endMessages[0].payload.code).toBe('CLAUDE_STARTUP_API_RETRY_TIMEOUT');
    expect(endMessages[0].payload.error).toContain('可重试错误 529');
    expect(endMessages[0].payload.error).toContain('overloaded');
    expect(endMessages[0].payload.last_api_retry_error_status).toBe('529');
    expect(endMessages[0].payload.last_api_retry_error).toBe('overloaded');
  });

  test('thinking-only Claude events warn without terminating the process', async () => {
    process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '40';
    process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS = '1000';
    process.env.CLAUDE_CODE_BIN = '/custom/bin/claude';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 12347;
    let thinkingTimer = null;
    fakeProc.kill = jest.fn(() => {
      if (thinkingTimer) clearInterval(thinkingTimer);
      setImmediate(() => fakeProc.emit('close', null));
      return true;
    });

    const mockSpawn = jest.fn(() => fakeProc);
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const run = bridge._spawnClaude('msg-thinking-only', 'user1', 'hello', 'sess-thinking-only', {
      cwd: process.cwd(),
      requestId: 'req-thinking-only',
      traceId: 'trace-thinking-only',
    });

    thinkingTimer = setInterval(() => {
      fakeProc.stdout.write(`${JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'still thinking' }],
        },
      })}\n`);
    }, 5);

    const warning = await waitForMessage(im, msg => msg.ccType === 'agent_status');
    clearInterval(thinkingTimer);
    expect(fakeProc.kill).not.toHaveBeenCalled();
    expect(warning.payload).toMatchObject({
      request_id: 'req-thinking-only',
      status: 'long_running',
      code: 'CLAUDE_FIRST_OUTPUT_TIMEOUT',
    });
    fakeProc.stdout.write(`${JSON.stringify({ type: 'result', result: 'OK' })}\n`);
    fakeProc.emit('close', 0);
    await run;
  });

  test('keeps final result bubble when Claude result and process close happen back-to-back', async () => {
    process.env.CLAUDE_CODE_BIN = '/custom/bin/claude';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 23456;
    fakeProc.kill = jest.fn(() => true);

    const mockSpawn = jest.fn(() => fakeProc);
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const order = [];
    const im = createMockIM();
    im.sendCustomMessage.mockImplementation(async (to, ccType, payload) => {
      order.push(`send:${ccType}:start`);
      await Promise.resolve();
      im.messages.push({ to, ccType, payload });
      order.push(`send:${ccType}:done`);
    });
    const bridge = new ClaudeBridge(im);
    const run = bridge._spawnClaude('msg-race', 'user1', 'hello', 'sess-race', {
      cwd: process.cwd(),
      requestId: 'req-race',
      traceId: 'trace-race',
      permissions: {
        defaultMode: 'auto_all',
        codeExec: 'auto_allow',
      },
    });

    const writeEvent = (event) => {
      fakeProc.stdout.write(`${JSON.stringify(event)}\n`);
    };
    writeEvent({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'tool-race-1',
          name: 'Bash',
          input: { command: 'echo ok' },
        }],
      },
    });
    writeEvent({
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'tool-race-1',
          content: 'ok',
          is_error: false,
        }],
      },
    });
    writeEvent({ type: 'result', result: '最终总结：竞态测试通过。' });
    fakeProc.stdout.end();
    fakeProc.emit('close', 0);

    await run;

    const textMsg = im.messages.find((msg) => msg.ccType === 'agent_text');
    const endMsg = im.messages.find((msg) => msg.ccType === 'stream_end');
    expect(textMsg).toBeDefined();
    expect(textMsg.payload).toMatchObject({
      msg_id: 'msg-race-seg2',
      session_id: 'sess-race',
      request_id: 'req-race',
      content: '最终总结：竞态测试通过。',
      reason: 'result_final_answer',
    });
    expect(endMsg).toBeDefined();
    expect(endMsg.payload).toMatchObject({
      msg_id: 'msg-race',
      session_id: 'sess-race',
      request_id: 'req-race',
      final_text: '最终总结：竞态测试通过。',
      segment_id: 'msg-race-seg2',
    });
    expect(order.indexOf('send:agent_text:done')).toBeLessThan(order.indexOf('send:stream_end:start'));
  });

  test('tool idle timeout reports the stuck tool and keeps it running', async () => {
    process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS = '40';
    process.env.CHATCC_CLAUDE_BASH_TOOL_IDLE_TIMEOUT_MS = '40';
    process.env.CLAUDE_CODE_BIN = '/custom/bin/claude';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 34567;
    fakeProc.kill = jest.fn(() => {
      setImmediate(() => fakeProc.emit('close', null));
      return true;
    });

    const mockSpawn = jest.fn(() => fakeProc);
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const run = bridge._spawnClaude('msg-tool-timeout', 'user1', 'hello', 'sess-tool-timeout', {
      cwd: process.cwd(),
      requestId: 'req-tool-timeout',
      traceId: 'trace-tool-timeout',
      permissions: {
        defaultMode: 'auto_all',
        codeExec: 'auto_allow',
      },
    });

    fakeProc.stdout.write(`${JSON.stringify({
      type: 'assistant',
      message: {
        content: [{
          type: 'tool_use',
          id: 'tool-stuck-1',
          name: 'Bash',
          input: { command: 'find /huge/path -name \"*.md\"' },
        }],
      },
    })}\n`);

    const warning = await waitForMessage(im, msg => msg.ccType === 'agent_status' && msg.payload.code === 'CLAUDE_TOOL_IDLE_TIMEOUT');
    expect(fakeProc.kill).not.toHaveBeenCalled();
    expect(warning.payload).toMatchObject({
      request_id: 'req-tool-timeout',
      code: 'CLAUDE_TOOL_IDLE_TIMEOUT',
      last_tool_name: 'Bash',
      last_tool_use_id: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    });
    expect(['started', 'executing']).toContain(warning.payload.last_tool_state);
    expect(warning.payload).not.toHaveProperty('last_tool_input');
    expect(warning.payload.message).not.toContain('find /huge/path');
    fakeProc.stdout.write(`${JSON.stringify({ type: 'result', result: 'done' })}\n`);
    fakeProc.emit('close', 0);
    await run;
  });

  test('visible text followed only by thinking warns and keeps running', async () => {
    process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = '40';
    process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS = '1000';
    process.env.CLAUDE_CODE_BIN = '/custom/bin/claude';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 45678;
    let thinkingTimer = null;
    fakeProc.kill = jest.fn(() => {
      if (thinkingTimer) clearInterval(thinkingTimer);
      setImmediate(() => fakeProc.emit('close', null));
      return true;
    });

    const mockSpawn = jest.fn(() => fakeProc);
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const run = bridge._spawnClaude('msg-visible-idle', 'user1', 'hello', 'sess-visible-idle', {
      cwd: process.cwd(),
      requestId: 'req-visible-idle',
      traceId: 'trace-visible-idle',
    });

    fakeProc.stdout.write(`${JSON.stringify({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: '先给一点内容' }],
      },
    })}\n`);
    thinkingTimer = setInterval(() => {
      fakeProc.stdout.write(`${JSON.stringify({
        type: 'system',
        subtype: 'thinking_tokens',
        estimated_tokens: 1,
      })}\n`);
    }, 5);

    const warning = await waitForMessage(im, msg => msg.ccType === 'agent_status' && msg.payload.code === 'CLAUDE_IDLE_TIMEOUT');
    clearInterval(thinkingTimer);
    expect(fakeProc.kill).not.toHaveBeenCalled();
    expect(warning.payload).toMatchObject({
      request_id: 'req-visible-idle',
      code: 'CLAUDE_IDLE_TIMEOUT',
    });
    fakeProc.stdout.write(`${JSON.stringify({ type: 'result', result: 'done' })}\n`);
    fakeProc.emit('close', 0);
    await run;
  });

  test('default total timeout stays disabled while visible chunks keep arriving', async () => {
    process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS = '1000';
    delete process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS;
    process.env.CLAUDE_CODE_BIN = '/custom/bin/claude';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 56788;
    let textTimer = null;
    fakeProc.kill = jest.fn(() => true);

    const mockSpawn = jest.fn(() => fakeProc);
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const run = bridge._spawnClaude('msg-no-total-timeout', 'user1', 'hello', 'sess-no-total-timeout', {
      cwd: process.cwd(),
      requestId: 'req-no-total-timeout',
      traceId: 'trace-no-total-timeout',
    });

    textTimer = setInterval(() => {
      fakeProc.stdout.write(`${JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '.' }],
        },
      })}\n`);
    }, 5);
    setTimeout(() => {
      clearInterval(textTimer);
      fakeProc.stdout.write(`${JSON.stringify({ type: 'result', result: 'done' })}\n`);
      setImmediate(() => fakeProc.emit('close', 0));
    }, 80);

    await run;

    expect(fakeProc.kill).not.toHaveBeenCalled();
    const endMsg = im.messages.find((msg) => msg.ccType === 'stream_end');
    expect(endMsg).toBeDefined();
    expect(endMsg.payload).toMatchObject({
      request_id: 'req-no-total-timeout',
      exit_code: 0,
    });
    expect(endMsg.payload.code).not.toBe('CLAUDE_TOTAL_TIMEOUT');
  });

  test('configured total timeout kills even when visible chunks keep arriving', async () => {
    process.env.CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_IDLE_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_TOOL_IDLE_TIMEOUT_MS = '1000';
    process.env.CHATCC_CLAUDE_TOTAL_TIMEOUT_MS = '45';
    process.env.CLAUDE_CODE_BIN = '/custom/bin/claude';

    const fakeProc = new EventEmitter();
    fakeProc.stdout = new PassThrough();
    fakeProc.stderr = new PassThrough();
    fakeProc.stdin = {
      writable: true,
      write: jest.fn(),
      end: jest.fn(),
    };
    fakeProc.pid = 56789;
    let textTimer = null;
    fakeProc.kill = jest.fn(() => {
      if (textTimer) clearInterval(textTimer);
      setImmediate(() => fakeProc.emit('close', null));
      return true;
    });

    const mockSpawn = jest.fn(() => fakeProc);
    jest.doMock('child_process', () => ({
      spawn: mockSpawn,
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    const run = bridge._spawnClaude('msg-total-timeout', 'user1', 'hello', 'sess-total-timeout', {
      cwd: process.cwd(),
      requestId: 'req-total-timeout',
      traceId: 'trace-total-timeout',
    });

    textTimer = setInterval(() => {
      fakeProc.stdout.write(`${JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '.' }],
        },
      })}\n`);
    }, 5);

    await run;

    expect(fakeProc.kill).toHaveBeenCalledWith('SIGKILL');
    const endMsg = im.messages.find((msg) => msg.ccType === 'stream_end');
    expect(endMsg).toBeDefined();
    expect(endMsg.payload).toMatchObject({
      request_id: 'req-total-timeout',
      code: 'CLAUDE_TOTAL_TIMEOUT',
    });
  });

  test('logs malformed Claude event lines instead of swallowing them', async () => {
    const collect = jest.fn();
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.doMock('../src/log-uploader', () => ({
      collect,
      flush: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
    }));

    let ClaudeBridge;
    jest.isolateModules(() => {
      ({ ClaudeBridge } = require('../src/claude-bridge'));
    });

    const bridge = new ClaudeBridge(createMockIM());
    const parsed = bridge._parseClaudeEventLine('{"type":"result","result":"unterminated"', {
      requestId: 'req-bad-json',
      traceId: 'trace-bad-json',
      sessionID: 'sess-bad-json',
      msgID: 'msg-bad-json',
    });

    consoleSpy.mockRestore();

    expect(parsed).toBeNull();
    expect(collect).toHaveBeenCalledWith(
      'ERROR',
      '[ChatTrace] claude_event_parse_failed',
      expect.objectContaining({
        request_id: 'req-bad-json',
        trace_id: 'trace-bad-json',
        session_id: 'sess-bad-json',
        msg_id: 'msg-bad-json',
        raw_bytes: expect.any(Number),
        raw_hash: expect.any(String),
        raw_prefix: expect.stringContaining('"type":"result"'),
        critical: true,
        flushSoon: true,
      })
    );
  });
});
