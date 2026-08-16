const { CodexBridge, codexExecArgs } = require('../src/codex-bridge');
const { DEFAULT_CODEX_MODEL } = require('../src/runtimes/codex');

function createMockIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

function line(event) {
  return JSON.stringify(event);
}

function createRunner(lines, result = { exitCode: 0, stderrTail: '' }) {
  return jest.fn(async ({ emitLine }) => {
    for (const item of lines) {
      await emitLine(typeof item === 'string' ? item : line(item));
    }
    return result;
  });
}

async function runFixture(lines, options = {}) {
  const im = createMockIM();
  const codexRunner = createRunner(lines, options.result);
  const bridge = new CodexBridge(im, { codexRunner, maxConcurrency: 1 });
  await bridge.handleUserText('user1', 'fixture prompt', 'sess-codex', {
    cwd: '/tmp/project',
    requestId: 'req-codex',
    traceId: 'trace-codex',
    model: 'gpt-5.5',
    ...options.bridgeOptions,
  });
  return { im, bridge, codexRunner };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for condition');
}

describe('CodexBridge App-facing fixture replay', () => {
  test('final text fixture emits stream_start, agent_text, and stream_end', async () => {
    const { im } = await runFixture([
      { type: 'thread.started', thread_id: 'codex-thread-1' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'OK' } },
      { type: 'turn.completed', usage: { output_tokens: 5 } },
    ]);

    expect(im.messages.map(m => m.ccType)).toEqual([
      'stream_start',
      'agent_text',
      'stream_end',
    ]);
    expect(im.messages.find(m => m.ccType === 'agent_text').payload).toMatchObject({
      msg_id: 'req-codex',
      session_id: 'sess-codex',
      request_id: 'req-codex',
      runtime: 'codex',
      content: 'OK',
    });
    expect(im.messages.find(m => m.ccType === 'stream_end').payload).toMatchObject({
      exit_code: 0,
      final_state: 'final_text',
      final_text: 'OK',
      runtime: 'codex',
      runtime_session_id: 'codex-thread-1',
    });
  });

  test('command and file_change fixtures become agent_tool cards', async () => {
    const { im } = await runFixture([
      { type: 'turn.started' },
      { type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: '/bin/zsh -lc pwd', status: 'in_progress', exit_code: null, aggregated_output: '' } },
      { type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution', command: '/bin/zsh -lc pwd', status: 'completed', exit_code: 0, aggregated_output: '/tmp/project\n' } },
      { type: 'item.started', item: { id: 'file-1', type: 'file_change', status: 'in_progress', changes: [{ path: '/tmp/project/a.txt', kind: 'add' }] } },
      { type: 'item.completed', item: { id: 'file-1', type: 'file_change', status: 'completed', changes: [{ path: '/tmp/project/a.txt', kind: 'add' }] } },
      { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'done' } },
      { type: 'turn.completed' },
    ]);

    const tools = im.messages.filter(m => m.ccType === 'agent_tool').map(m => m.payload);
    expect(tools).toEqual([
      expect.objectContaining({
        tool: 'command_execution',
        tool_use_id: 'cmd-1',
        state: 'executing',
        input: { command: '/bin/zsh -lc pwd' },
      }),
      expect.objectContaining({
        tool: 'command_execution',
        tool_use_id: 'cmd-1',
        state: 'completed',
        output: '/tmp/project\n',
        exit_code: 0,
      }),
      expect.objectContaining({
        tool: 'file_change',
        tool_use_id: 'file-1',
        state: 'executing',
      }),
      expect.objectContaining({
        tool: 'file_change',
        tool_use_id: 'file-1',
        state: 'completed',
        input: { changes: [{ path: '/tmp/project/a.txt', kind: 'add' }] },
      }),
    ]);
  });

  test('empty final text emits visible diagnostic and no blank final_text', async () => {
    const { im } = await runFixture([
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'empty', type: 'agent_message', text: '' } },
      { type: 'turn.completed' },
    ]);

    const textMsg = im.messages.find(m => m.ccType === 'agent_text');
    expect(textMsg.payload.content).toContain('Codex 本次运行已结束');
    expect(im.messages.find(m => m.ccType === 'stream_end').payload).toMatchObject({
      exit_code: 0,
      final_state: 'no_final_text',
      final_text: '',
    });
  });

  test('runtime error fixture emits visible error text and failing stream_end', async () => {
    const { im } = await runFixture([
      { type: 'thread.started', thread_id: 'codex-thread-error' },
      { type: 'turn.started' },
      { type: 'error', message: '{"error":{"message":"model unsupported"}}' },
      { type: 'turn.failed', error: { message: '{"error":{"message":"model unsupported"}}' } },
    ], { result: { exitCode: 1, stderrTail: 'model unsupported' } });

    expect(im.messages.find(m => m.ccType === 'agent_text').payload.content).toBe('model unsupported');
    expect(im.messages.find(m => m.ccType === 'stream_end').payload).toMatchObject({
      exit_code: 1,
      final_state: 'runtime_error',
      error: 'model unsupported',
      runtime_session_id: 'codex-thread-error',
    });
  });

  test('process exit without JSONL terminal synthesizes stream_end with stderr', async () => {
    const { im } = await runFixture([
      { type: 'thread.started', thread_id: 'codex-thread-nonzero' },
      { type: 'turn.started' },
    ], { result: { exitCode: 1, stderrTail: 'sandbox denied' } });

    const end = im.messages.find(m => m.ccType === 'stream_end').payload;
    expect(end).toMatchObject({
      exit_code: 1,
      final_state: 'process_error',
      error: 'sandbox denied',
      stderr_tail: 'sandbox denied',
    });
    expect(im.messages.find(m => m.ccType === 'agent_text').payload.content).toBe('sandbox denied');
  });

  test('timeout emits visible error text and stream_end', async () => {
    const { im } = await runFixture([
      { type: 'thread.started', thread_id: 'codex-thread-timeout' },
      { type: 'turn.started' },
    ], { result: { exitCode: 1, stderrTail: 'still running', timedOut: true } });

    expect(im.messages.find(m => m.ccType === 'agent_text').payload.content).toContain('Codex 运行超时');
    expect(im.messages.find(m => m.ccType === 'stream_end').payload).toMatchObject({
      exit_code: 1,
      final_state: 'timeout',
      code: 'CODEX_TIMEOUT',
      error: 'Codex 运行超时，已中止本次回复。',
      runtime_session_id: 'codex-thread-timeout',
    });
  });

  test('does not set a hard timeout by default', async () => {
    const im = createMockIM();
    let seenTimeoutMs;
    const codexRunner = jest.fn(async ({ emitLine, timeoutMs }) => {
      seenTimeoutMs = timeoutMs;
      await emitLine(line({ type: 'item.completed', item: { id: 'ok', type: 'agent_message', text: 'OK' } }));
      await emitLine(line({ type: 'turn.completed' }));
      return { exitCode: 0, stderrTail: '' };
    });
    const bridge = new CodexBridge(im, { codexRunner, maxConcurrency: 1 });

    await bridge.handleUserText('user1', 'fixture prompt', 'sess-codex', {
      cwd: '/tmp/project',
      requestId: 'req-codex-no-timeout',
      model: 'gpt-5.5',
    });

    expect(seenTimeoutMs).toBe(0);
  });

  test('uses explicit timeout when Codex diagnostics request one', async () => {
    const im = createMockIM();
    let seenTimeoutMs;
    const codexRunner = jest.fn(async ({ emitLine, timeoutMs }) => {
      seenTimeoutMs = timeoutMs;
      await emitLine(line({ type: 'item.completed', item: { id: 'ok', type: 'agent_message', text: 'OK' } }));
      await emitLine(line({ type: 'turn.completed' }));
      return { exitCode: 0, stderrTail: '' };
    });
    const bridge = new CodexBridge(im, { codexRunner, maxConcurrency: 1 });

    await bridge.handleUserText('user1', 'fixture prompt', 'sess-codex', {
      cwd: '/tmp/project',
      requestId: 'req-codex-explicit-timeout',
      model: 'gpt-5.5',
      timeoutMs: 1234,
    });

    expect(seenTimeoutMs).toBe(1234);
  });

  test('codex args force read-only when unsafe sandbox is requested without explicit override', () => {
    expect(codexExecArgs({
      prompt: 'hello',
      cwd: '/tmp/project',
      model: 'gpt-5.5',
      sandbox: 'danger-full-access',
    })).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
  });

  test('codex args allow direct sandbox only when runtime explicitly permits it', () => {
    expect(codexExecArgs({
      prompt: 'hello',
      cwd: '/tmp/project',
      model: 'gpt-5.5',
      sandbox: 'danger-full-access',
      allowUnsafeSandbox: true,
    })).toEqual(expect.arrayContaining(['--sandbox', 'danger-full-access']));
  });

  test('cancelGeneration emits cancelled stream_end exactly once', async () => {
    const im = createMockIM();
    let entryRef = null;
    const codexRunner = jest.fn(async ({ emitLine, entry }) => {
      entryRef = entry;
      await emitLine(line({ type: 'thread.started', thread_id: 'codex-thread-cancel' }));
      await emitLine(line({ type: 'turn.started' }));
      while (!entry.cancelled) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      return { exitCode: 1, stderrTail: 'cancelled' };
    });
    const bridge = new CodexBridge(im, { codexRunner, maxConcurrency: 1 });
    const pending = bridge.handleUserText('user1', 'sleep', 'sess-cancel', {
      cwd: '/tmp/project',
      requestId: 'req-cancel',
      model: 'gpt-5.5',
    });

    await waitFor(() => entryRef && im.messages.some(m => m.ccType === 'stream_start'));
    expect(bridge.cancelGeneration('sess-cancel', 'user1')).toBe(true);
    await pending;

    const endMessages = im.messages.filter(m => m.ccType === 'stream_end');
    expect(endMessages).toHaveLength(1);
    expect(endMessages[0].payload).toMatchObject({
      exit_code: 1,
      code: 'CODEX_CANCELLED',
      final_state: 'cancelled',
      runtime_session_id: 'codex-thread-cancel',
    });
  });

  test('queued cancellation emits cancelled instead of queue_error', async () => {
    const im = createMockIM();
    const bridge = new CodexBridge(im, { codexRunner: createRunner([]) });
    const error = Object.assign(new Error('Cancelled by user'), {
      code: 'QUEUE_CANCELLED',
    });
    bridge._queue.enqueue = jest.fn(async () => { throw error; });

    await bridge.handleUserText('user1', 'queued', 'sess-queued-cancel', {
      cwd: '/tmp/project',
      requestId: 'req-queued-cancel',
    });

    expect(bridge._queue.enqueue).toHaveBeenCalledWith(
      'sess-queued-cancel',
      expect.any(Function),
      { requestID: 'req-queued-cancel' }
    );
    expect(im.messages.find(message => message.ccType === 'stream_end').payload).toMatchObject({
      request_id: 'req-queued-cancel',
      code: 'CODEX_CANCELLED',
      final_state: 'cancelled',
      error: 'Codex 本次回复已取消。',
    });
  });

  test('targeted cancellation leaves a different active request running', () => {
    const im = createMockIM();
    const bridge = new CodexBridge(im, { codexRunner: createRunner([]) });
    const proc = { kill: jest.fn() };
    const abort = jest.fn();
    bridge._activeProcesses.set('msg-new', {
      sessionID: 'sess-targeted',
      replyTo: 'user1',
      proc,
      abort,
      requestId: 'request-new',
    });
    bridge._queue.cancelRequest = jest.fn(() => 1);
    bridge._queue.cancelSession = jest.fn(() => 0);

    expect(bridge.cancelGeneration('sess-targeted', 'user1', {
      targetRequestID: 'request-old',
    })).toBe(true);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(bridge._queue.cancelRequest).toHaveBeenCalledWith(
      'sess-targeted',
      'request-old',
      'Cancelled by user'
    );
    expect(bridge._queue.cancelSession).not.toHaveBeenCalled();
  });

  test('cancelGeneration without sender cannot cancel owner-bound active process', () => {
    const im = createMockIM();
    const bridge = new CodexBridge(im, { codexRunner: createRunner([]), maxConcurrency: 1 });
    const proc = { kill: jest.fn() };
    const abort = jest.fn();
    bridge._activeProcesses.set('msg-owner-bound', {
      sessionID: 'sess-owner-bound',
      replyTo: 'owner',
      proc,
      abort,
    });

    expect(bridge.cancelGeneration('sess-owner-bound')).toBe(false);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(abort).not.toHaveBeenCalled();
    expect(bridge._activeProcesses.has('msg-owner-bound')).toBe(true);
  });

  test('builds resume args without ephemeral for runtime session', () => {
    expect(codexExecArgs({
      prompt: 'hello',
      cwd: '/tmp/project',
      model: 'gpt-5.5',
      sandbox: 'read-only',
      runtimeSessionId: 'thread-1',
      ephemeral: true,
      images: ['/tmp/a.png'],
    })).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--model',
      'gpt-5.5',
      '-C',
      '/tmp/project',
      'resume',
      'thread-1',
      'hello',
      '--image',
      '/tmp/a.png',
    ]);
  });

  test('can build args with native git repo check for strict reproduction', () => {
    expect(codexExecArgs({
      prompt: 'hello',
      cwd: '/tmp/project',
      model: 'gpt-5.5',
      sandbox: 'read-only',
      skipGitRepoCheck: false,
    })).not.toContain('--skip-git-repo-check');
  });

  test('uses Agent default model instead of Codex local config when model is omitted', () => {
    const args = codexExecArgs({
      prompt: 'hello',
      cwd: '/tmp/project',
      sandbox: 'read-only',
    });
    expect(args).toEqual(expect.arrayContaining(['--model', DEFAULT_CODEX_MODEL]));
    expect(args).not.toContain('--ephemeral');
  });

  test('compact is explicitly unsupported instead of throwing', async () => {
    const im = createMockIM();
    const bridge = new CodexBridge(im);

    await bridge.handleCompact('user1', 'sess-codex', { requestId: 'compact-codex-1' });

    expect(im.messages).toEqual([
      expect.objectContaining({
        to: 'user1',
        ccType: 'compact_response',
        payload: expect.objectContaining({
          request_id: 'compact-codex-1',
          success: false,
          runtime: 'codex',
          code: 'CODEX_COMPACT_UNSUPPORTED',
        }),
      }),
    ]);
  });
});
