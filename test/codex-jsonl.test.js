const {
  CodexJsonlParser,
  NO_FINAL_TEXT_MESSAGE,
  parsePossiblyJsonError,
} = require('../src/codex-jsonl');

function feed(parser, lines) {
  return lines.flatMap(line => parser.consumeLine(typeof line === 'string' ? line : JSON.stringify(line)));
}

describe('CodexJsonlParser', () => {
  test('maps text-only success to agent_text and stream_end final_text', () => {
    const parser = new CodexJsonlParser({ model: 'gpt-5.5', runtimeVersion: 'codex-cli 0.140.0-alpha.2' });
    const actions = feed(parser, [
      { type: 'thread.started', thread_id: 'thread-1' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'OK' } },
      { type: 'turn.completed', usage: { output_tokens: 5 } },
    ]);

    expect(actions.map(a => a.type)).toEqual([
      'runtime_session',
      'stream_start',
      'agent_text',
      'stream_end',
    ]);
    expect(actions[2]).toMatchObject({ text: 'OK' });
    expect(actions[3].payload).toMatchObject({
      exit_code: 0,
      final_state: 'final_text',
      final_text: 'OK',
      runtime_session_id: 'thread-1',
      model: 'gpt-5.5',
    });
  });

  test('preserves command failure and multiple agent messages', () => {
    const parser = new CodexJsonlParser();
    const actions = feed(parser, [
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: '我先运行命令。' } },
      { type: 'item.started', item: { id: 'item_1', type: 'command_execution', command: '/bin/zsh -lc false', status: 'in_progress', exit_code: null, aggregated_output: '' } },
      { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: '/bin/zsh -lc false', status: 'failed', exit_code: 7, aggregated_output: 'ERR\n' } },
      { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: '退出码是 7。' } },
      { type: 'turn.completed' },
    ]);

    expect(actions.find(a => a.type === 'command_failed').item).toMatchObject({
      id: 'item_1',
      exit_code: 7,
      output: 'ERR\n',
    });
    expect(actions.find(a => a.type === 'stream_end').payload.final_text).toBe('我先运行命令。\n退出码是 7。');
  });

  test('empty agent_message produces visible no-final diagnostic instead of blank final text', () => {
    const parser = new CodexJsonlParser();
    const actions = feed(parser, [
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: '' } },
      { type: 'turn.completed' },
    ]);

    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'diagnostic', code: 'CODEX_EMPTY_AGENT_MESSAGE' }),
      expect.objectContaining({ type: 'agent_text', diagnostic: true, text: NO_FINAL_TEXT_MESSAGE }),
      expect.objectContaining({ type: 'stream_end', payload: expect.objectContaining({ final_state: 'no_final_text', final_text: '' }) }),
    ]));
  });

  test('file_change events are preserved with absolute paths', () => {
    const parser = new CodexJsonlParser();
    const actions = feed(parser, [
      { type: 'item.started', item: { id: 'item_1', type: 'file_change', status: 'in_progress', changes: [{ path: '/tmp/repo/a.txt', kind: 'add' }] } },
      { type: 'item.completed', item: { id: 'item_1', type: 'file_change', status: 'completed', changes: [{ path: '/tmp/repo/a.txt', kind: 'add' }] } },
    ]);

    expect(actions).toEqual([
      expect.objectContaining({ type: 'file_change_started', item: expect.objectContaining({ changes: [{ path: '/tmp/repo/a.txt', kind: 'add' }] }) }),
      expect.objectContaining({ type: 'file_change_completed', item: expect.objectContaining({ status: 'completed' }) }),
    ]);
  });

  test('malformed JSONL produces parse error and synthesized stream_end', () => {
    const parser = new CodexJsonlParser();
    const actions = parser.consumeLine('{bad json');
    const finalActions = parser.finish({ exitCode: 0 });

    expect(actions[0]).toMatchObject({ type: 'parse_error' });
    expect(finalActions).toEqual([
      expect.objectContaining({ type: 'runtime_error', code: 'CODEX_JSONL_PARSE_ERROR' }),
      expect.objectContaining({ type: 'stream_end', payload: expect.objectContaining({ exit_code: 1, final_state: 'parse_error' }) }),
    ]);
  });

  test('non-zero process exit without JSONL error uses stderr tail', () => {
    const parser = new CodexJsonlParser();
    feed(parser, [{ type: 'thread.started', thread_id: 'thread-err' }]);
    const finalActions = parser.finish({ exitCode: 1, stderrTail: 'model unavailable' });

    expect(finalActions.find(a => a.type === 'stream_end').payload).toMatchObject({
      exit_code: 1,
      final_state: 'process_error',
      error: 'model unavailable',
      stderr_tail: 'model unavailable',
    });
  });

  test('turn.failed parses nested OpenAI-style error messages', () => {
    const parser = new CodexJsonlParser();
    const actions = feed(parser, [
      { type: 'error', message: '{"type":"error","status":400,"error":{"message":"model unsupported"}}' },
      { type: 'turn.failed', error: { message: '{"type":"error","status":400,"error":{"message":"model unsupported"}}' } },
    ]);

    expect(parsePossiblyJsonError('{"error":{"message":"x"}}')).toBe('x');
    expect(actions.find(a => a.type === 'runtime_error').error).toBe('model unsupported');
    expect(actions.find(a => a.type === 'stream_end').payload).toMatchObject({
      exit_code: 1,
      final_state: 'runtime_error',
      error: 'model unsupported',
    });
  });
});
