const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { ClaudeBridge } = require('../src/claude-bridge');
const logUploader = require('../src/log-uploader');

jest.mock('../src/runtimes/claude-code', () => ({
  resolveClaudeCommand: () => ({ command: require.resolve('./fixtures/claude-stdio-fixture.js') }),
}));

describe('Claude CLI stream contracts', () => {
  let collect;
  beforeEach(() => {
    collect = jest.spyOn(logUploader, 'collect').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('a malformed line records the trimmed UTF-8 byte count, digest without raw input', () => {
    const bridge = new ClaudeBridge({});
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const raw = '界'.repeat(501);
    const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
    expect(bridge._parseClaudeEventLine(`  ${raw}\r\n`, {
      requestId: 'req', traceId: 'trace', sessionID: 'session', msgID: 'msg',
    })).toBeNull();
    expect(log).toHaveBeenCalledWith('[Bridge] Failed to parse Claude event JSON:',
      expect.any(String), 'bytes=1503', `hash=${hash}`);
    expect(collect).toHaveBeenCalledWith('ERROR', '[ChatTrace] claude_event_parse_failed', {
      tag: 'ChatTrace', request_id: 'req', trace_id: 'trace', session_id: 'session', msg_id: 'msg',
      error: log.mock.calls[0][1], raw_bytes: 1503, raw_hash: hash, raw_prefix: '',
      critical: true, flushSoon: true,
    });
    expect(bridge._parseClaudeEventLine('{"type":"result","result":"ok"}'))
      .toEqual({ type: 'result', result: 'ok' });
    expect(collect).toHaveBeenCalledTimes(1);
  });

  test.each([
    [{ behavior: 'allow', updatedInput: null }, '{"behavior":"allow","updatedInput":null}'],
    [{ behavior: 'deny', message: '' }, '{"behavior":"deny","message":""}'],
  ])('both control paths preserve explicit values in %j', async (response, json) => {
    const bridge = new ClaudeBridge({});
    const lines = [];
    const proc = { stdin: { writable: true, write(line) { lines.push(line); } } };
    const wire = `{"type":"control_response","response":{"subtype":"success","request_id":"id","response":${json}}}\n`;
    expect(bridge._sendControlResponse(proc, 'id', response)).toBe(true);
    await expect(bridge._sendControlResponseCommitted(proc, 'id', response))
      .resolves.toEqual({ ok: true, delivered: true, retryable: false, code: 'CONTROL_ACCEPTED' });
    expect(lines).toEqual([wire, wire]);
  });

  test('a callback write error cancels the acknowledgement timer and remains retryable', async () => {
    jest.useFakeTimers();
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const bridge = new ClaudeBridge({});
    const error = new Error('broken pipe');
    const stdin = { writable: true, write(line, ack) { ack(error); } };
    await expect(bridge._sendControlResponseCommitted({ stdin }, 'id', { behavior: 'deny' }))
      .resolves.toEqual({
        ok: false, delivered: false, retryable: true,
        code: 'CONTROL_RESPONSE_WRITE_FAILED', message: 'broken pipe',
      });
    expect(log).toHaveBeenCalledWith('[Bridge] control_response write failed:', error.message);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('quiet turns warn once and a terminal event during transport grace prevents failure', async () => {
    jest.useFakeTimers();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      CHATCC_CLAUDE_FIRST_OUTPUT_TIMEOUT_MS: '45000',
      CHATCC_CLAUDE_TOTAL_TIMEOUT_MS: '0',
      CHATCC_CLAUDE_TRANSPORT_EXIT_GRACE_MS: '150',
      CHATCC_CLAUDE_PROCESS_EXIT_GRACE_MS: '2000',
    });
    const proc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: jest.fn(),
    });
    const sendCustomMessage = jest.fn(async () => {});
    const bridge = new ClaudeBridge({ sendCustomMessage }, { spawn: () => proc });
    const run = bridge._spawnClaude('msg', 'owner', 'hello', 'session', { requestId: 'req' });
    try {
      proc.stdout.write('{"type":"system","subtype":"init"}\n');
      jest.advanceTimersByTime(180000);
      expect(sendCustomMessage).toHaveBeenCalledTimes(1);
      expect(sendCustomMessage).toHaveBeenCalledWith('owner', 'agent_status', expect.objectContaining({
        msg_id: 'msg', session_id: 'session', request_id: 'req', status: 'long_running',
        code: 'CLAUDE_FIRST_OUTPUT_TIMEOUT', timeout_ms: 45000, last_event_type: 'system',
      }));
      proc.stdout.emit('close');
      proc.stdout.write('{"type":"result","result":"done"}\n');
      jest.advanceTimersByTime(151);
      proc.emit('exit', 0);
      jest.advanceTimersByTime(180000);
      expect(proc.kill).not.toHaveBeenCalled();
      expect(sendCustomMessage).toHaveBeenCalledTimes(1);
    } finally {
      proc.emit('close', 0);
      jest.useRealTimers();
      await run;
    }
    expect(sendCustomMessage.mock.calls.filter(([, type]) => type === 'stream_end'))
      .toEqual([['owner', 'stream_end', expect.objectContaining({ exit_code: 0, final_text: 'done' }), expect.anything()]]);
  });
});

test('malformed input, credentials in routes and diagnostic fields stay private', () => {
  const { diagnosticFields, claudeRouteDiagnostics } = require('../src/claude-diagnostics');
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  const collect = jest.spyOn(logUploader, 'collect').mockImplementation(() => {});
  try {
    const secret = 'private-marker';
    new ClaudeBridge({})._parseClaudeEventLine('{"type":"result","result":"' + secret);
    const route = claudeRouteDiagnostics({ env: { ANTHROPIC_BASE_URL: 'https://user:private-marker@example.test/?key=private-marker' } });
    const fields = diagnosticFields({ lastTask: { description: 'Authorization: Bearer private-marker' },
      lastAuthStatus: { output: 'eyJabc.private-marker.signature' },
      lastToolUseSummary: { summary: 'x-api-key: private-marker' } });
    expect(JSON.stringify([log.mock.calls, collect.mock.calls, fields, route])).not.toContain(secret);
  } finally {
    jest.restoreAllMocks();
  }
});
