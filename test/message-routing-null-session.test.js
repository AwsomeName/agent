/**
 * Tests for the low-level user_text bridge path.
 * Entry-point routing must resolve a real workspace before calling the bridge.
 */
const { ClaudeBridge } = require('../src/claude-bridge');

function createMockIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

describe('user_text bridge workspace guard', () => {
  test('handleUserText rejects missing cwd before enqueueing', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    bridge._spawnClaude = jest.fn(async () => {});
    bridge._queue.enqueue = jest.fn();

    await bridge.handleUserText('user1', 'hello', 'sess-nonexistent', {
      requestId: 'req-missing-cwd',
    });

    expect(bridge._queue.enqueue).not.toHaveBeenCalled();
    expect(bridge._spawnClaude).not.toHaveBeenCalled();
    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg).toBeDefined();
    expect(endMsg.payload).toMatchObject({
      request_id: 'req-missing-cwd',
      session_id: 'sess-nonexistent',
      exit_code: 1,
      code: 'WORKSPACE_PATH_MISSING',
      final_state: 'final_error',
      adapter_profile: 'claude-code-unknown',
    });
  });

  test('handleUserText with explicit cwd queues and starts stream', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    bridge._spawnClaude = jest.fn(async () => {});
    let capturedTaskFn = null;
    bridge._queue.enqueue = jest.fn(async (sessionID, taskFn) => {
      capturedTaskFn = taskFn;
    });

    await bridge.handleUserText('user1', 'test', 'sess-1', {
      cwd: process.cwd(),
    });

    expect(bridge._queue.enqueue).toHaveBeenCalled();
    await capturedTaskFn();

    const startMsg = im.messages.find(m => m.ccType === 'stream_start');
    expect(startMsg).toBeDefined();
  });

  test('handleUserText with permissions=null still spawns Claude', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    bridge._spawnClaude = jest.fn(async () => {});
    let capturedTaskFn = null;
    bridge._queue.enqueue = jest.fn(async (sessionID, taskFn) => {
      capturedTaskFn = taskFn;
    });

    await bridge.handleUserText('user1', 'hello', 'sess-1', {
      cwd: '/tmp',
      permissions: null,
    });

    expect(bridge._queue.enqueue).toHaveBeenCalled();
    await capturedTaskFn();

    const startMsg = im.messages.find(m => m.ccType === 'stream_start');
    expect(startMsg).toBeDefined();
    expect(bridge._spawnClaude).toHaveBeenCalled();
  });

  test('handleUserText sends stream_end when queue rejects', async () => {
    const im = createMockIM();
    const bridge = new ClaudeBridge(im);
    bridge._queue.enqueue = jest.fn(async () => { throw new Error('Queue error'); });

    await bridge.handleUserText('user1', 'test', 'sess-1', {
      cwd: '/tmp',
      permissions: null,
    });

    const endMsg = im.messages.find(m => m.ccType === 'stream_end');
    expect(endMsg).toBeDefined();
    expect(endMsg.payload.exit_code).toBe(1);
    expect(endMsg.payload.final_state).toBe('final_error');
    expect(endMsg.payload.adapter_profile).toBe('claude-code-unknown');
    expect(endMsg.payload.error).toBe('Queue error');
  });
});
