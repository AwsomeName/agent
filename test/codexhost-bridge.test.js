const http = require('http');
const { setTimeout: delay } = require('timers/promises');
const { RuntimeBridge } = require('../src/runtime-bridge');
const { createRuntime } = require('../src/runtimes');
const { jsonBytes } = require('../src/im-payload-budget');

const threadId = 'thread-A';
const turnId = 'turn-A';
const epoch = 'f770a236-7880-458d-9293-2354f00d021a';
const secret = 'private-fixture-token';
const route = { runtimeID: 'codexhost', sessionID: 'session', from: 'owner', targetRequestID: 'req' };
const calls = [];
const messages = [];
let server, stream, bridge, url, snapshot, external, rejectStart, interruptFailures, completion;
const sent = type => messages.filter(m => m.cc_type === type);
const requests = suffix => calls.filter(c => c.url.endsWith(suffix)).map(c => c.data);
const interrupts = () => requests('/rpc').filter(c => c.method === 'turn/interrupt');
const text = () => sent('agent_text').map(m => m.content).join('');
const changed = method => event({ type: 'changed', method });
const event = fields => stream.write(JSON.stringify({ threadId, extra: 'unknown-private', ...fields }) + '\n');
const delta = fields => event({ type: 'item-delta', turnId, kind: 'text', itemId: 'a', offset: 0, ...fields });
const current = (status = 'inProgress', value = '', interactions = []) => ({
  cursor: { epoch }, thread: { id: threadId, turns: [], preview: 'private-history' },
  turnsPage: { data: [
    { id: turnId, status, items: [
      { id: 'a', type: 'agentMessage', text: value },
      { id: 'hidden', type: 'commandExecution', output: 'private-command' },
    ] },
    { id: 'old', status: 'completed', items: [{ id: 'old', type: 'agentMessage', text: 'private-history' }] },
  ] },
  interactions,
});

async function waitFor(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  throw new Error('Missing event. Received ' + messages.map(m => m.cc_type).join(', '));
}

beforeEach(async () => {
  calls.length = messages.length = 0;
  stream = null;
  rejectStart = false;
  interruptFailures = 0;
  snapshot = current();
  external = { threadId, turn: { turnId }, status: 'running', result: { availability: 'pending' } };
  server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const data = raw ? JSON.parse(raw) : {};
    calls.push({ url: req.url, data });
    if (req.headers.authorization !== 'Bearer ' + secret || req.headers.origin !== url) {
      res.writeHead(401).end(secret);
      return;
    }
    const reply = value => res.end(JSON.stringify(value));
    if (req.url === '/api/ch/v1/events') {
      stream = res;
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      event({ type: 'hello', version: 1, cursor: { epoch, sequence: 0 } });
    } else if (req.url === '/api/ch/v1/rpc') {
      if (data.method === 'turn/start') {
        if (rejectStart) return res.writeHead(500).end(secret);
        reply({ result: { turn: { id: turnId } } });
      } else if (data.method === 'turn/interrupt' && interruptFailures > 0) {
        interruptFailures--;
        res.writeHead(400).end();
      } else reply({ result: { thread: { id: threadId } } });
    } else if (req.url === '/api/ch/v1/snapshot') reply({ result: snapshot });
    else if (req.url === '/api/ch/v1/respond') reply({ result: { resolved: true } });
    else if (req.url === '/v1/thread/read') reply(external);
    else if (req.url === '/v1/thread/cancel') reply({ threadId, turnId, cancelled: true });
    else if (req.url === '/v1/thread/answer') reply({ threadId, turnId, interactionId: data.interactionId });
    else if (['/v1/delegate/start', '/v1/thread/send'].includes(req.url)) reply({ threadId, turnId });
    else res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + server.address().port;
});

function start({ web = true, resume = '', restricted = false, callback = jest.fn(), interruptDelay } = {}) {
  const runtime = createRuntime('codexhost', { env: {
    HOME: __dirname,
    ...(web && { CHATCC_CODEXHOST_WEB_URL: url, CHATCC_CODEXHOST_WEB_TOKEN: secret }),
    CHATCC_CODEXHOST_EXTERNAL_URL: url, CHATCC_CODEXHOST_EXTERNAL_TOKEN: secret,
  } });
  bridge = new RuntimeBridge({
    sendCustomMessage: async (_to, cc_type, payload) => messages.push({ cc_type, ...payload }),
  }, { runtime, pollMs: 15, interruptDelay });
  completion = bridge.handleUserText('owner', 'hello', 'session', {
    cwd: __dirname, workspaceRestricted: restricted, requestId: 'req', runtimeID: 'codexhost', runtimeSessionID: resume,
    onRuntimeSessionId: callback,
  });
  return completion;
}

afterEach(async () => {
  await bridge?.killAll();
  await completion;
  stream?.end();
  await new Promise(resolve => server.close(resolve));
  for (const m of messages) expect(jsonBytes(m)).toBeLessThanOrEqual(11 * 1024);
  expect(JSON.stringify(messages)).not.toMatch(/private-|unknown-private/);
});

test('NDJSON is turn scoped, offset checked and reconciled without publishing history', async () => {
  const callback = jest.fn();
  const run = start({ callback });
  await waitFor(() => sent('agent_status').length);
  expect(callback).toHaveBeenCalledWith(threadId);
  expect(requests('/rpc').map(c => c.method)).toEqual(['thread/start', 'turn/start']);
  expect(requests('/rpc')[1].params.input).toMatchObject([{ type: 'text', text: 'hello', text_elements: [] }]);
  stream.write('\nnot-json\n');
  event({ type: 'future', content: 'private-value' });
  delta({ delta: 'private-value', threadId: 'other' });
  delta({ delta: 'private-value', turnId: 'old' });
  delta({ delta: 'private-command', kind: 'command' });
  delta({ delta: 'private-value', kind: 'reasoning' });
  delta({ delta: '你好' });
  delta({ delta: '你好' });
  await waitFor(() => text() === '你好');
  snapshot = current('completed', '你好！');
  changed('turn/completed');
  await run;
  expect(text()).toBe('你好！');
  expect(sent('stream_end')).toMatchObject([{ runtime_session_id: threadId, exit_code: 0 }]);
  expect(bridge.activeSummary()).toEqual([]);
});

test('resumed turn translates structured questions and both approval decisions, with owner checks', async () => {
  const run = start({ resume: threadId });
  await waitFor(() => sent('agent_status').length);
  expect(requests('/rpc')[0]).toEqual({ method: 'thread/resume', params: { threadId, excludeTurns: true } });
  const approval = {
    threadId, requestId: 42, request: { method: 'item/commandExecution/requestApproval', params: { turnId, command: 'echo hi' } },
    interaction: { type: 'approval', title: 'Approve?', actions: [
      { id: 'acceptForSession', effect: 'allowForSession' }, { id: 'accept', effect: 'allowOnce' },
      { id: 'decline', effect: 'deny' },
    ] },
  };
  const question = {
    threadId, requestId: 'q1', request: { method: 'item/tool/requestUserInput', params: { turnId } },
    interaction: { type: 'question', questions: [{ id: 'color', prompt: 'Color?', multiple: true, options: [{ label: 'red' }] }] },
  };
  snapshot = current('inProgress', '', [
    approval, { ...approval, requestId: 43 }, question,
    { ...question, requestId: 'stale', request: { params: { turnId: 'old' } } },
  ]);
  changed('item/tool/requestUserInput');
  changed('item/commandExecution/requestApproval');
  await waitFor(() => sent('user_question').length);
  const [yes, no] = sent('agent_tool').map(m => m.tool_use_id);
  expect(sent('agent_tool')[0]).toMatchObject({ state: 'pending', requires_approval: true, input: { command: 'echo hi' } });
  const resolve = (controlID, approved, from = 'owner') => bridge.resolveToolApproval({ ...route, controlID, from }, approved);
  expect((await resolve(yes, true, 'stranger')).ok).toBe(false);
  expect((await resolve(yes, true)).ok).toBe(true);
  expect((await resolve(yes, false)).ok).toBe(false);
  expect((await resolve(no, false)).ok).toBe(true);
  expect(sent('user_question')).toHaveLength(1);
  const controlID = sent('user_question')[0].tool_use_id;
  expect((await bridge.resolveQuestionAnswer({ ...route, controlID }, { 'Color?': ['red'] })).ok).toBe(true);
  expect(requests('/respond')).toEqual([
    { threadId, epoch, requestId: 42, result: { decision: 'accept' } },
    { threadId, epoch, requestId: 43, result: { decision: 'decline' } },
    { threadId, epoch, requestId: 'q1', result: { answers: { color: { answers: ['red'] } } } },
  ]);
  snapshot = current('completed', 'ok');
  changed('turn/completed');
  await run;
});

test.each([true, false])('cancels the matching request only (web=%s)', async web => {
  const run = start({ web });
  await waitFor(() => sent('agent_status').length);
  expect((await bridge.cancelGeneration({ ...route, targetRequestID: 'wrong' })).ok).toBe(false);
  expect((await bridge.cancelGeneration({ ...route, from: 'other' })).ok).toBe(false);
  expect((await bridge.cancelGeneration(route)).ok).toBe(true);
  await run;
  expect(sent('stream_end')).toMatchObject([{ final_state: 'cancelled' }]);
  if (web) expect(requests('/rpc').at(-1)).toEqual({ method: 'turn/interrupt', params: { threadId, turnId } });
  else expect(requests('/thread/cancel')).toEqual([{ threadId }]);
});

test('Web Stop retries a rejected interrupt for the exact turn without resubmitting', async () => {
  interruptFailures = 1;
  const run = start();
  await waitFor(() => sent('agent_status').length);
  const stops = await Promise.all([bridge.cancelGeneration(route), bridge.cancelGeneration(route)]);
  expect(stops).toMatchObject([{ ok: true, delivered: true }, { ok: true, delivered: true }]);
  await run;
  const expected = { method: 'turn/interrupt', params: { threadId, turnId } };
  expect(interrupts()).toEqual([expected, expected]);
  expect(requests('/rpc').filter(c => c.method === 'turn/start')).toHaveLength(1);
  expect(sent('stream_end')).toMatchObject([{ final_state: 'cancelled' }]);
});

test('Web Stop does not retry after completion during backoff', async () => {
  interruptFailures = 1;
  const run = start({ interruptDelay: async () => {
    snapshot = current('completed', 'done');
    changed('turn/completed');
    await completion;
  } });
  await waitFor(() => sent('agent_status').length);
  const result = await bridge.cancelGeneration(route);
  expect(result.ok).toBe(false);
  expect(sent('stream_end')).toHaveLength(1);
  await run;
  expect(interrupts()).toHaveLength(1);
  expect(sent('stream_end')).toMatchObject([{ final_state: 'completed' }]);
});

test.each(['replacement', 'changed ID', 'terminal snapshot'])(
  'Web Stop abandons the retry after a %s', async change => {
    interruptFailures = 1;
    const run = start({ interruptDelay: async () => {
      if (change === 'replacement') active.set('session', { ...turn });
      if (change === 'changed ID') turn.turnId = 'turn-B';
      if (change === 'terminal snapshot') turn.status = 'completed';
    } });
    await waitFor(() => sent('agent_status').length);
    const { active } = bridge.bridge;
    const turn = active.get('session');
    try {
      expect((await bridge.cancelGeneration(route)).ok).toBe(false);
      expect(interrupts()).toHaveLength(1);
    } finally {
      active.set('session', turn);
      turn.turnId = turnId;
      turn.status = 'running';
      snapshot = current('completed');
      changed('turn/completed');
      await run;
    }
  }
);

test('Web Stop exhaustion clears the pending cancel and leaves the turn running', async () => {
  interruptFailures = 6;
  const waits = [];
  const run = start({ interruptDelay: async ms => { waits.push(ms); } });
  await waitFor(() => sent('agent_status').length);
  const result = await bridge.cancelGeneration(route);
  interruptFailures = 0;
  expect(result).toMatchObject({ ok: false, code: 'CONTROL_DELIVERY_FAILED', retryable: true });
  expect(waits).toEqual([150, 300, 450, 600, 600]);
  expect(interrupts()).toHaveLength(6);
  expect(bridge.bridge.active.get('session').cancel).toBeNull();
  expect(sent('stream_end')).toHaveLength(0);
  expect((await bridge.cancelGeneration(route)).ok).toBe(true);
  await run;
});

test('external delegation answers current questions and returns only the final result', async () => {
  external.pendingQuestions = [{
    interactionId: 'pending-1', turnId, kind: 'requestUserInput',
    request: { questions: [{ id: 'q', question: 'Name?' }] },
  }];
  external.progress = [{ text: 'private-history' }];
  const run = start({ web: false });
  await waitFor(() => sent('user_question').length);
  expect(requests('/delegate/start')[0]).toMatchObject({ task: 'hello', cwd: __dirname, harnessId: 'codex', permissionModeId: ':workspace' });
  const controlID = sent('user_question')[0].tool_use_id;
  expect((await bridge.resolveQuestionAnswer({ ...route, controlID }, { 'Name?': 'Jane' })).ok).toBe(true);
  expect(requests('/thread/answer')).toEqual([{
    threadId, interactionId: 'pending-1', result: { answers: { q: { answers: ['Jane'] } } },
  }]);
  external = { ...external, status: 'completed', result: { availability: 'available', text: 'done' } };
  await run;
  expect(text()).toBe('done');
  expect(sent('user_question')).toHaveLength(1);
  expect(requests('/thread/read')[0]).toEqual({ threadId, view: 'result' });
});

test('external continuation splits large Unicode output and redacts bearer echoes', async () => {
  const output = '好🙂'.repeat(6000);
  external = { ...external, status: 'completed', result: { availability: 'available', text: output + secret } };
  await start({ web: false, resume: threadId });
  expect(requests('/thread/send')).toEqual([{ threadId, message: 'hello' }]);
  expect(text()).toBe(output + '[redacted]');
  expect(sent('agent_text').length).toBeGreaterThan(1);
});

test('large escaped deltas are split within the IM frame budget, disconnected streams reconcile', async () => {
  const run = start();
  await waitFor(() => sent('agent_status').length);
  delta({ delta: '\u0000'.repeat(6000) });
  await waitFor(() => text().length === 6000);
  expect(sent('agent_text').length).toBeGreaterThan(1);
  snapshot = current('completed');
  stream.end();
  await run;
  expect(sent('stream_end')[0].exit_code).toBe(0);
});

test('failed mutation neither leaks HTTP response nor retries on another transport', async () => {
  rejectStart = true;
  await start();
  expect(requests('/delegate/start')).toHaveLength(0);
  expect(sent('stream_end')).toMatchObject([{ exit_code: 1, code: 'CODEXHOST_FAILED' }]);
});

test('external cancellation refuses a thread that has moved on to a different turn', async () => {
  external.turn = { turnId: 'another' };
  const run = start({ web: false });
  await waitFor(() => requests('/thread/read').length > 0);
  expect((await bridge.cancelGeneration(route)).ok).toBe(false);
  expect(requests('/thread/cancel')).toHaveLength(0);
  external = { threadId, turn: { turnId }, status: 'interrupted' };
  await run;
  expect(sent('stream_end')).toMatchObject([{ final_state: 'cancelled' }]);
});

test('truncates oversized question fields without losing the answer mapping', async () => {
  const run = start();
  await waitFor(() => sent('agent_status').length);
  snapshot = current('inProgress', '', [{
    requestId: 'long', threadId, request: { params: { turnId } },
    interaction: { type: 'question', questions: [{ id: 'field', prompt: '问'.repeat(5000) }] },
  }]);
  changed('item/tool/requestUserInput');
  await waitFor(() => sent('user_question').length);
  const { questions, tool_use_id: controlID } = sent('user_question')[0];
  expect(questions[0].question).toContain('[truncated');
  const answer = await bridge.resolveQuestionAnswer({ ...route, controlID }, { [questions[0].question]: 'ok' });
  expect(answer.ok).toBe(true);
  expect(requests('/respond')[0].result.answers).toEqual({ field: { answers: ['ok'] } });
  snapshot = current('completed');
  changed('turn/completed');
  await run;
});

test('split credential echoes and replayed offsets cannot leak tokens or duplicate output', async () => {
  const run = start();
  await waitFor(() => sent('agent_status').length);
  const prefix = 'hello ' + secret.slice(0, 9);
  delta({ delta: prefix });
  await waitFor(() => text() === 'hello ');
  delta({ delta: secret.slice(9) + ' ok', offset: prefix.length });
  await waitFor(() => text() === 'hello [redacted] ok');
  snapshot = current('completed', 'hello ' + secret + ' ok');
  changed('turn/completed');
  await run;
  expect(text()).toBe('hello [redacted] ok');
});

test('an approval with only persistent grants cannot be accepted as a one-time grant', async () => {
  const run = start();
  await waitFor(() => sent('agent_status').length);
  snapshot = current('inProgress', '', [{
    threadId, requestId: 0, request: { method: 'item/fileChange/requestApproval', params: { turnId } },
    interaction: { type: 'approval', title: 'Apply?', actions: [
      { id: 'always', effect: 'allowAlways' }, { id: 'decline', effect: 'deny' },
    ] },
  }]);
  changed('item/fileChange/requestApproval');
  await waitFor(() => sent('agent_tool').length);
  const ctx = { ...route, controlID: sent('agent_tool')[0].tool_use_id };
  expect((await bridge.resolveToolApproval(ctx, true)).ok).toBe(false);
  expect(requests('/respond')).toHaveLength(0);
  expect((await bridge.resolveToolApproval(ctx, false)).ok).toBe(true);
  expect(requests('/respond')[0]).toMatchObject({ requestId: 0, result: { decision: 'decline' } });
  snapshot = current('completed');
  changed('turn/completed');
  await run;
});

test('Stop in the admission microtask prevents submission', async () => {
  const run = start();
  expect((await bridge.cancelGeneration(route)).ok).toBe(true);
  await run;
  expect(calls).toHaveLength(0);
  expect(sent('stream_end')).toMatchObject([{ final_state: 'cancelled' }]);
});

test.each([true, false])('restricted resume verifies workspace before mutation (web=%s)', async web => {
  snapshot.thread.cwd = external.cwd = '/different';
  await start({ web, restricted: true, resume: threadId });
  expect(requests('/rpc')).toHaveLength(0);
  expect(requests('/thread/send')).toHaveLength(0);
  expect(sent('stream_end')).toMatchObject([{ final_state: 'failed' }]);
});

test('already completed snapshots need no subsequent notification and omit credentials', async () => {
  snapshot = current('completed', 'Authorization: Bearer private-value eyJabc.private-marker.signature sk-private-fixture-value');
  await start();
  expect(sent('stream_end')[0].exit_code).toBe(0);
  expect(text()).toContain('[redacted_jwt]');
});

test('a truncated or credential-bearing approval cannot be decided remotely', async () => {
  snapshot = current('inProgress', '', ['x'.repeat(1900), 'Bearer private-value'].map((description, requestId) => ({
    threadId, requestId, request: { method: 'item/commandExecution/requestApproval', params: { turnId, command: 'echo ok' } },
    interaction: { type: 'approval', description, actions: [{ id: 'accept', effect: 'allowOnce' }] },
  })));
  const run = start();
  await waitFor(() => sent('agent_status').filter(m => m.status === 'needs_input').length >= 3);
  expect(sent('agent_tool')).toHaveLength(0);
  snapshot = current('completed');
  changed('turn/completed');
  await run;
});

test('secret async questions stay on the Host', async () => {
  external.pendingQuestions = [{
    interactionId: 'pending', turnId, kind: 'requestUserInputAsync',
    request: { title: 'private-prompt', secret: true },
  }];
  const run = start({ web: false });
  await waitFor(() => sent('agent_status').some(m => m.status === 'needs_input'));
  expect(sent('user_question')).toHaveLength(0);
  external.status = 'interrupted';
  await run;
});

test('an oversized complete NDJSON line falls back to a current-turn snapshot', async () => {
  const run = start();
  await waitFor(() => requests('/snapshot').length);
  snapshot = current('completed', 'recovered');
  delta({ delta: 'private-' + 'x'.repeat(1024 * 1024) });
  await run;
  expect(text()).toBe('recovered');
});

test('a split JWT, API key and bearer value remain redacted across deltas', async () => {
  const run = start();
  await waitFor(() => requests('/snapshot').length);
  let value = '';
  for (const part of ['ey', 'Jabc.private-', 'marker.signature ', 'sk', '-private-key-value ', 'Bear', 'er private-', 'marker done']) {
    delta({ delta: part, offset: value.length });
    value += part;
  }
  await waitFor(() => text().endsWith('done'));
  snapshot = current('completed', value);
  changed('turn/completed');
  await run;
  expect(text()).toBe('[redacted_jwt] sk-*** Bearer *** done');
});
