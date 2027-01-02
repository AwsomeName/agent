const fs = require('fs');
const path = require('path');
const os = require('os');
const { randomUUID } = require('crypto');
const { EventEmitter } = require('events');
const { createAgentMessageRouter } = require('../src/agent-message-router');
const { UtilityWorkerSupervisor } = require('../src/utility-worker-supervisor');
const { failure, splitBody } = require('../src/threads/wire');
const { transact } = require('../src/threads/receipts');
const vectors = require('./fixtures/codexhost-threads-v1-vectors.json');

let root, project, base, service, paired, routers, worker;
const tick = () => new Promise(resolve => require('timers').setImmediate(resolve));
function gate() {
  let start, release;
  const started = new Promise(resolve => { start = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  return { started, release, pause() { start(); return wait; } };
}

const receiptPath = () => path.join(root, 'thread-receipts', 'receipts.json');
const sent = { thread_id: 'th', turn_id: 't', delivery: 'started' };
const frame = (op, fields, id = randomUUID()) => ({
  cc_type: 'thread_' + op + '_request', request_id: id, v: 1, part: 0, parts: 1,
  body: JSON.stringify(fields),
});
const sendArgs = () => ({ ...base, client_message_id: randomUUID(), text: 'synthetic message' });

class Host extends EventEmitter {
  constructor() {
    super();
    this.watches = [];
    this.list = jest.fn(async () => ({ threads: [], next_cursor: null }));
    this.send = jest.fn(async () => sent);
    this.close = jest.fn();
    this.workspaces = jest.fn(async () => []);
    this.open = jest.fn(async ({ threadId }) => {
      const watch = { id: randomUUID(), close: jest.fn() };
      this.watches.push(watch);
      return { watch, thread: { thread_id: threadId }, interactions: [], turns: [],
        history_cursor: null, active_turn_id: null };
    });
  }

  publish(event, i = 0) {
    this.emit('event', { event, watchId: this.watches[i].id });
  }
}

function connect(overrides = {}) {
  const frames = [];
  const imClient = {
    sendCustomMessage: jest.fn(async (to, type, payload, push) => {
      frames.push({ to, type, payload, push });
    }),
  };
  const router = createAgentMessageRouter({
    imClient, threadService: service, pairedClientIDs: paired,
    workspaceDiscoveryOptions: { stateDir: root, homeDir: root, configuredWorkspaces: [] },
    ...overrides,
  });
  routers.push(router);
  function messages(id, to = 'phone') {
    const selected = frames.filter(row => row.to === to && (!id || row.payload.request_id === id));
    const results = [];
    let text = '';
    let seq;
    for (const { type, payload } of selected) {
      expect(Buffer.byteLength(payload.body)).toBeLessThanOrEqual(6500);
      if (type === 'thread_event') {
        if (payload.part === 0) seq = payload.seq;
        expect(payload.seq).toBe(seq);
      } else {
        expect(payload).not.toHaveProperty('seq');
      }
      text += payload.body;
      if (payload.part + 1 === payload.parts) {
        const body = JSON.parse(text);
        if (type === 'thread_event') expect(payload.seq).toBe(body.seq);
        results.push(body);
        text = '';
      }
    }
    return results;
  }
  async function call(op, args = base, to = 'phone') {
    const request = frame(op, args);
    await router.handle(to, request);
    return messages(request.request_id, to)[0];
  }
  return { router, frames, messages, call, imClient, receive: (data, to = 'phone') => router.handle(to, data) };
}

beforeEach(() => {
  // The workspace policy rejects the default Linux temp directory (/tmp).
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.thread-test-')));
  project = path.join(root, 'demo');
  fs.mkdirSync(project);
  base = { workspace_path: project, thread_id: 'th' };
  paired = new Set(['phone', 'tablet']);
  routers = [];
  service = new Host();
});

afterEach(async () => {
  await Promise.all(routers.map(router => router.shutdown()));
  worker?.close();
  worker = null;
  jest.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

test.each(['codex', 'claude_code', 'antigravity'])('%s shares turns and controls across two devices', async ai => {
  const { call, messages } = connect();
  const first = await call('open');
  const second = await call('open', base, 'tablet');
  expect(first.data).toMatchObject({ lease_seconds: 120, next_seq: 1 });
  expect(first.data).not.toHaveProperty('watch');
  const broadcast = event => service.watches.forEach((watch, index) => service.publish(event, index));
  let turn;
  service.send.mockImplementation(async ({ text, clientMessageId }) => {
    turn = randomUUID();
    broadcast({ type: 'turn_started', turn_id: turn, started_at: 1 });
    broadcast({ type: 'item', turn_id: turn, item: {
      type: 'user_text', item_id: 'i', text, client_message_id: clientMessageId,
    } });
    return { ...sent, turn_id: turn };
  });
  service.interrupt = jest.fn(async ({ turnId }) => {
    if (turnId !== turn) throw failure('TURN_CHANGED', { active_turn_id: turn });
    broadcast({ type: 'turn_ended', turn_id: turn, status: 'interrupted', ended_at: 2 });
    return { turn_id: turn };
  });
  const new_thread = { ai, model: null, permission_mode: null };
  const one = await call('send', { ...sendArgs(), thread_id: null, new_thread });
  expect(service.send.mock.calls[0][0]).toMatchObject({ threadId: null, newThread: new_thread });
  expect((await call('interrupt', { ...base, turn_id: one.data.turn_id }, 'tablet')).ok).toBe(true);
  const two = await call('send', sendArgs(), 'tablet');
  expect((await call('interrupt', { ...base, turn_id: one.data.turn_id })).error)
    .toMatchObject({ code: 'TURN_CHANGED', data: { active_turn_id: two.data.turn_id } });
  expect((await call('interrupt', { ...base, turn_id: two.data.turn_id })).ok).toBe(true);
  const pending = { interaction_id: 'x', action_id: 'deny' };
  let resolved = false;
  service.respond = jest.fn(async args => {
    if (resolved) throw failure('INTERACTION_CLOSED');
    expect(args).toEqual({ workspacePath: project, threadId: 'th', interactionId: 'x', actionId: 'deny' });
    resolved = true;
    broadcast({ type: 'interactions', interactions: [] });
    return { interaction_id: 'x' };
  });
  const replies = await Promise.all(['phone', 'tablet'].map(to => call('respond', { ...base, ...pending }, to)));
  expect(replies.filter(x => x.ok)).toHaveLength(1);
  expect(replies.find(x => !x.ok).error.code).toBe('INTERACTION_CLOSED');
  const received = messages(first.data.subscription_id);
  expect(received).toEqual(messages(second.data.subscription_id, 'tablet'));
  expect(received.map(x => x.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(received[6].events[0].interactions).toEqual([]);
});

test('maps parameters, rejects invalid controls, attachments and cross-project access', async () => {
  const { call } = connect();
  for (const op of ['history', 'respond', 'options', 'rename']) service[op] = jest.fn(async () => ({}));
  const answers = { question: ['A', 'B'] };
  for (const [op, params, expected] of [
    ['history', { cursor: 'earlier' }, { cursor: 'earlier' }],
    ['respond', { interaction_id: 'x', answers }, { interactionId: 'x', answers }],
    ['options', {}, {}],
    ['rename', { title: 'new title' }, { title: 'new title' }],
  ]) {
    expect((await call(op, { ...base, ...params })).ok).toBe(true);
    expect(service[op]).toHaveBeenCalledWith({
      workspacePath: project, ...(op === 'options' ? {} : { threadId: 'th' }), ...expected,
    });
  }
  expect((await call('respond', { ...base, answers, action_id: 'yes', interaction_id: 'x' })).error.code)
    .toBe('BAD_REQUEST');
  expect((await call('send', { ...sendArgs(), attachments: ['file'] })).error.code).toBe('UNSUPPORTED');
  expect((await call('send', { ...sendArgs(), client_message_id: 'bad' })).error.code).toBe('BAD_REQUEST');
  expect(service.send).not.toHaveBeenCalled();
  const link = path.join(root, 'link');
  fs.symlinkSync(os.tmpdir(), link, 'dir');
  for (const workspace_path of [link, path.join(root, 'missing'), '/etc']) {
    expect((await call('open', { ...base, workspace_path })).error.code).toBe('WORKSPACE_DENIED');
  }
  expect(service.open).not.toHaveBeenCalled();
  service.open.mockRejectedValueOnce(failure('THREAD_NOT_FOUND'));
  expect((await call('open')).error.code).toBe('THREAD_NOT_FOUND');
  service.open.mockRejectedValueOnce(new Error('private diagnostics'));
  const result = await call('open');
  expect(result.error.code).toBe('INTERNAL');
  expect(JSON.stringify(result)).not.toContain('private');
});

test('paginates 123 threads and reconstructs a long reply with UTF-16 offsets', async () => {
  const { call, frames } = connect();
  const rows = Array.from({ length: 123 }, (_, i) => ({ thread_id: String(i), title: '项目'.repeat(65) }));
  service.list.mockImplementation(async ({ cursor, limit }) => {
    const start = Number(cursor || 0);
    return { threads: rows.slice(start, start + limit),
      next_cursor: start + limit < rows.length ? String(start + limit) : null };
  });
  let cursor;
  const all = [];
  do {
    const { data } = await call('list', { workspace_path: project, cursor });
    all.push(...data.threads);
    cursor = data.next_cursor;
  } while (cursor);
  expect(all).toEqual(rows);
  expect(service.list).toHaveBeenCalledTimes(5);
  expect(frames.some(row => row.payload.parts > 1)).toBe(true);
  const text = '🪴你好'.repeat(6000);
  service.item = jest.fn(async ({ itemId, turnId, offset }) => {
    expect([itemId, turnId]).toEqual(['i', 't']);
    return { text: text.slice(offset, offset + 8000), offset, length: text.length,
      next_offset: offset + 8000 < text.length ? offset + 8000 : null };
  });
  let offset = 0;
  let assembled = '';
  do {
    const { data } = await call('item', { ...base, item_id: 'i', turn_id: 't', offset });
    assembled += data.text;
    offset = data.next_offset;
  } while (offset !== null);
  expect(assembled).toBe(text);
  expect(() => splitBody({ text: 'x'.repeat(32 * 6500) })).toThrow();
  service.list.mockResolvedValueOnce({ threads: [{ title: 'x'.repeat(32 * 6500) }] });
  expect((await call('list')).error.code).toBe('INTERNAL');
});

test('reassembles out of order once, rejects conflicting metadata, caps groups and expires missing parts', async () => {
  jest.useFakeTimers();
  const { receive, frames, messages } = connect();
  const make = () => ({ ...frame('list', {}), parts: 2, body: '{"workspace_path":' });
  const last = first => ({ ...first, part: 1, body: JSON.stringify(project) + '}' });
  const request = make();
  for (const piece of [last(request), last(request), request, request, last(request)]) await receive(piece);
  expect(service.list).toHaveBeenCalledTimes(1);
  expect(frames).toHaveLength(1);
  const mixed = make();
  await receive(mixed);
  await receive({ ...mixed, parts: 3 });
  await receive(last(mixed));
  expect(messages(mixed.request_id)).toEqual([expect.objectContaining({ ok: false })]);
  const groups = Array.from({ length: 9 }, make);
  for (const first of groups) await receive(first);
  expect(messages(groups[8].request_id)[0].error.code).toBe('BAD_REQUEST');
  await receive(groups[8], 'tablet');
  await receive(last(groups[8]), 'tablet');
  expect(service.list).toHaveBeenCalledTimes(2);
  jest.advanceTimersByTime(60001);
  await receive(last(groups[0]));
  for (const bad of [{ parts: 17 }, { part: -1 }, { body: 'x'.repeat(6501) }, { v: 2 }]) {
    const invalid = { ...make(), ...bad };
    await receive(invalid);
    expect(messages(invalid.request_id)[0].error.code).toBe('BAD_REQUEST');
  }
  expect(service.list).toHaveBeenCalledTimes(2);
});

test('removal revokes a lease, buffered text, partial input and delayed opens even after re-pairing', async () => {
  const { receive, call, frames } = connect({
    clientRemoveOptions: { revokeFromCloud: async () => true, removeLocal: async () => [] },
  });
  await call('open');
  service.publish(vectors.merged.input[0].event);
  const part = { ...frame('list', {}), parts: 2, body: '{"workspace_path":' };
  await receive(part);
  const block = gate();
  const original = service.open.getMockImplementation();
  service.open.mockImplementationOnce(async args => { await block.pause(); return original(args); });
  const inFlight = call('open');
  await block.started;
  await receive({ cc_type: 'client_remove', client_id: 'phone' }, 'tablet');
  expect(service.watches[0].close).toHaveBeenCalledTimes(1);
  await call('list');
  paired.add('phone');
  block.release();
  await inFlight;
  await receive({ ...part, part: 1, body: JSON.stringify(project) + '}' });
  expect(service.watches[1].close).toHaveBeenCalledTimes(1);
  expect(service.list).not.toHaveBeenCalled();
  expect(frames.filter(row => row.to === 'phone')).toHaveLength(1);
});

test('leases are owned by the device, renew for 120 seconds and evict the oldest of four', async () => {
  jest.useFakeTimers();
  const { call } = connect();
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await call('open')).data.subscription_id);
  const key = i => ({ subscription_id: ids[i] });
  expect(service.watches[0].close).toHaveBeenCalledTimes(1);
  expect((await call('renew', key(0))).error.code).toBe('SUBSCRIPTION_EXPIRED');
  expect((await call('renew', key(1), 'tablet')).error.code).toBe('SUBSCRIPTION_EXPIRED');
  await call('close', key(1), 'tablet');
  jest.advanceTimersByTime(119000);
  expect((await call('renew', key(1))).data.lease_seconds).toBe(120);
  jest.advanceTimersByTime(1001);
  expect((await call('renew', key(2))).error.code).toBe('SUBSCRIPTION_EXPIRED');
  expect(service.watches[1].close).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) expect((await call('close', key(1))).data).toEqual({});
  for (const watch of service.watches) expect(watch.close).toHaveBeenCalledTimes(1);
});

test('coalesces at 300 ms and flushes before controls with generic background notifications', async () => {
  jest.useFakeTimers();
  const { call, messages, frames } = connect();
  const { data } = await call('open');
  const { input, output } = vectors.merged;
  for (const { event } of input) {
    service.publish(event);
    jest.advanceTimersByTime(100);
  }
  await tick();
  expect(messages(data.subscription_id)).toEqual(output.map(v => v.body));
  service.publish(input[0].event);
  jest.advanceTimersByTime(299);
  await tick();
  expect(frames).toHaveLength(3);
  jest.advanceTimersByTime(1);
  await tick();
  expect(frames).toHaveLength(4);
  service.publish(input[0].event);
  service.publish({ type: 'interactions', interactions: [{ command: 'private-command', cwd: project }] });
  await tick();
  expect(messages(data.subscription_id).map(b => b.events[0].type)).toEqual([
    'text_append', 'turn_ended', 'text_append', 'text_append', 'interactions',
  ]);
  const pushes = frames.filter(f => f.push).map(f => f.push);
  expect(pushes).toHaveLength(2);
  for (const push of pushes) {
    expect(JSON.parse(push.ext).account_route).toBe('phone');
    expect(JSON.stringify(push)).not.toMatch(/private-command|demo|🪴/);
  }
});

test('queues events behind the open response and other frames, independently per device', async () => {
  const { call, frames, imClient } = connect();
  const block = gate();
  imClient.sendCustomMessage.mockImplementationOnce(block.pause);
  const opening = call('open');
  await block.started;
  service.publish({ type: 'item', item: { text: '🪴'.repeat(4000) } });
  service.publish({ type: 'turn_started', turn_id: 'next' });
  await call('list', base, 'tablet');
  expect(frames.map(f => f.to)).toEqual(['tablet']);
  block.release();
  await opening;
  await tick();
  expect(frames.slice(1).map(f => f.payload.part)).toEqual([0, 1, 2, 0]);
  expect(JSON.parse(frames[4].payload.body).seq).toBe(2);
});

test('failed event and failed reset leave a visible gap and retry reset until delivered', async () => {
  jest.useFakeTimers();
  const { call, messages, imClient } = connect();
  const { data } = await call('open');
  imClient.sendCustomMessage.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error());
  service.publish({ type: 'turn_started', turn_id: 't' });
  await tick();
  jest.advanceTimersByTime(1000);
  await tick();
  expect(messages(data.subscription_id)).toEqual([{ seq: 3, events: [{ type: 'reset', reason: 'delivery_failed' }] }]);
  expect(service.watches[0].close).toHaveBeenCalledTimes(1);
  expect((await call('renew', { subscription_id: data.subscription_id })).error.code).toBe('SUBSCRIPTION_EXPIRED');
});

test('host reconnect requires a fresh snapshot and invalidates the old watch', async () => {
  const { call, messages } = connect();
  const { data } = await call('open');
  service.publish({ type: 'host', state: 'disconnected' });
  service.publish(vectors.merged.input[0].event);
  service.publish({ type: 'host', state: 'connected' });
  await tick();
  expect(messages(data.subscription_id)).toEqual([
    { seq: 1, events: [{ type: 'host', state: 'disconnected' }] },
    { seq: 2, events: [{ type: 'reset', reason: 'reconnected' }] },
  ]);
  expect((await call('open')).data.subscription_id).not.toBe(data.subscription_id);
});

test('worker reserves before submit, shares concurrent results and persists only identifiers', async () => {
  worker = new UtilityWorkerSupervisor();
  const { call } = connect({ workerSupervisor: worker });
  const args = sendArgs();
  const block = gate();
  service.send.mockImplementationOnce(block.pause);
  const first = call('send', args);
  await block.started;
  const second = call('send', args);
  const file = receiptPath();
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(file))[0].outcome).toBeUndefined();
  const restart = connect({ workerSupervisor: worker });
  expect((await restart.call('send', args)).error.code).toBe('OUTCOME_UNKNOWN');
  block.release({ ...sent, extra: 'ignore' });
  expect(await first).toEqual({ ok: true, data: sent });
  expect(await second).toEqual({ ok: true, data: sent });
  expect(await restart.call('send', args)).toEqual({ ok: true, data: sent });
  expect((await call('send', { ...args, text: 'changed' })).error.code).toBe('BAD_REQUEST');
  expect(service.send).toHaveBeenCalledTimes(1);
  expect(service.send.mock.calls[0][0].clientMessageId).toBe(args.client_message_id);
  expect((await call('send', args, 'tablet')).ok).toBe(true);
  expect(service.send).toHaveBeenCalledTimes(2);
  const contents = fs.readFileSync(file, 'utf8');
  for (const value of [project, args.text, 'phone', 'ignore']) expect(contents).not.toContain(value);
});

test('unconfirmed submissions never resubmit after restart', async () => {
  const { call } = connect();
  for (const [error, code] of [[new Error('lost reply'), 'OUTCOME_UNKNOWN'],
    [failure('OUTCOME_UNKNOWN'), 'OUTCOME_UNKNOWN']]) {
    const args = sendArgs();
    service.send.mockRejectedValueOnce(error);
    const reply = await call('send', args);
    expect(reply.error.code).toBe(code);
    expect(await connect().call('send', args)).toEqual(reply);
  }
  expect(service.send).toHaveBeenCalledTimes(2);
  fs.writeFileSync(receiptPath(), 'corrupt');
  expect((await call('send', sendArgs())).error.code).toBe('INTERNAL');
  expect(service.send).toHaveBeenCalledTimes(2);
});

test('a full store fails closed and cleans records only after 24 hours', () => {
  const now = 12345;
  const job = { stateDir: root, now, key: 'key', hash: 'hash' };
  transact(job);
  fs.writeFileSync(receiptPath(), JSON.stringify(Array.from({ length: 4096 }, (_, i) =>
    ({ key: String(i), hash: String(i), at: now }))));
  expect(transact({ ...job, now: now + 86399999 }).error.code).toBe('INTERNAL');
  expect(transact({ ...job, now: now + 86400000 })).toBeNull();
  expect(JSON.parse(fs.readFileSync(receiptPath()))).toHaveLength(1);
});

test('workspace discovery merges only permitted projects and never waits for an unavailable host', async () => {
  const { receive, frames } = connect();
  service.workspaces.mockResolvedValueOnce([
    { path: project, updated_at: 2 }, { path: project, updated_at: 3 }, { path: '/etc', updated_at: 4 },
  ]);
  const request = { cc_type: 'workspace_list_request' };
  await receive(request);
  expect(frames[0].payload.workspaces).toEqual([expect.objectContaining({
    path: project, lastUsedAt: 3, kind: 'recent', sources: ['recent'],
  })]);
  service.workspaces.mockImplementationOnce(() => new Promise(() => {}));
  await receive(request);
  expect(frames[1].type).toBe('workspace_list_response');
});

test('creation is lazy, failure is contained, and shutdown closes watches and the service', async () => {
  const factory = jest.fn().mockImplementationOnce(() => { throw new Error('details'); })
    .mockReturnValue(service);
  const { call, router } = connect({ threadServiceFactory: factory });
  expect(factory).not.toHaveBeenCalled();
  expect((await call('list')).error).toMatchObject({ code: 'HOST_UNAVAILABLE', data: { state: 'unreachable' } });
  expect((await call('open')).ok).toBe(true);
  await router.shutdown();
  expect(service.watches[0].close).toHaveBeenCalled();
  expect(service.listenerCount('event')).toBe(0);
  expect(service.close).toHaveBeenCalledTimes(1);
});

test('a process exit inside submit leaves a reservation that survives restart', async () => {
  const args = sendArgs();
  const script = `
    const { EventEmitter } = require('events');
    const { createAgentMessageRouter } = require('./src/agent-message-router');
    const service = new EventEmitter();
    service.send = () => process.exit(42);
    const router = createAgentMessageRouter({
      threadService: service,
      pairedClientIDs: new Set(['phone']),
      imClient: { sendCustomMessage: async () => {} },
      workspaceDiscoveryOptions: { homeDir: process.argv[1], stateDir: process.argv[1] },
    });
    router.handle('phone', JSON.parse(process.argv[2]));
  `;
  const child = require('child_process').spawnSync(process.execPath,
    ['-e', script, root, JSON.stringify(frame('send', args))], { cwd: path.join(__dirname, '..') });
  expect(child.status).toBe(42);
  const offline = connect({ threadServiceFactory: () => { throw new Error(); } });
  expect((await offline.call('send', args)).error.code).toBe('OUTCOME_UNKNOWN');
  expect((await connect().call('send', args)).error.code).toBe('OUTCOME_UNKNOWN');
  expect(service.send).not.toHaveBeenCalled();
});

test('missing optional module leaves old messages and workspace discovery operational', async () => {
  jest.doMock('../src/threads/thread-service', () => {
    throw Object.assign(new Error(), { code: 'MODULE_NOT_FOUND' });
  }, { virtual: true });
  const handleTreeRequest = jest.fn();
  const handleInput = jest.fn(async () => {});
  const { call, receive, frames } = connect({
    threadService: null, fileService: { handleTreeRequest }, termBridge: { handleInput },
  });
  expect((await call('list')).error.code).toBe('HOST_UNAVAILABLE');
  await receive({ cc_type: 'ping' });
  await receive({ cc_type: 'file_tree_request', file_scope: 'server' });
  await receive({ cc_type: 'terminal_input', content: '' });
  await receive({ cc_type: 'workspace_list_request' });
  expect(handleTreeRequest).toHaveBeenCalled();
  expect(handleInput).toHaveBeenCalled();
  expect(frames.map(row => row.type)).toEqual(['thread_response', 'pong', 'workspace_list_response']);
});

test('close prevents the rest of a multipart event from leaving the queue', async () => {
  const { call, imClient } = connect();
  const { data } = await call('open');
  const block = gate();
  imClient.sendCustomMessage.mockImplementationOnce(block.pause);
  service.publish({ type: 'item', item: { text: 'x'.repeat(15000) } });
  await block.started;
  const closing = call('close', { subscription_id: data.subscription_id });
  expect(service.watches[0].close).toHaveBeenCalled();
  block.release();
  await closing;
  expect(imClient.sendCustomMessage.mock.calls.map(row => row[1])).toEqual([
    'thread_response', 'thread_event', 'thread_response',
  ]);
});

test('typed service reasons and delivery identifiers survive translation, diagnostics do not', async () => {
  const { call } = connect();
  for (const state of ['not_installed', 'not_running', 'unreachable']) {
    service.list.mockRejectedValueOnce(Object.assign(new Error('details'), {
      code: 'HOST_UNAVAILABLE', retryable: true, data: { state, diagnostics: 'details' },
    }));
    const result = await call('list');
    expect(result.error).toMatchObject({ code: 'HOST_UNAVAILABLE', retryable: true, data: { state } });
    expect(JSON.stringify(result)).not.toContain('details');
  }
  service.send.mockResolvedValueOnce({ ...sent, delivery: 'steered' });
  const args = { ...sendArgs(), confirm_takeover: true };
  expect((await call('send', args)).data.delivery).toBe('steered');
  expect(service.send.mock.calls[0][0]).toMatchObject({ confirmTakeover: true, threadId: 'th' });
});

test.each(['THREAD_BUSY', 'HOST_UNAVAILABLE', 'TAKEOVER_REQUIRED', 'INTERNAL'])(
  'confirmed %s releases the ID before replying, including for retries after restart', async code => {
    worker = new UtilityWorkerSupervisor();
    const args = sendArgs();
    service.send.mockRejectedValueOnce(failure(code, { active_turn_id: 't' }));
    const first = await connect({ workerSupervisor: worker }).call('send', args);
    expect(first.error.code).toBe(code);
    expect(JSON.parse(fs.readFileSync(receiptPath()))).toHaveLength(0);
    const retry = { ...args, confirm_takeover: code === 'TAKEOVER_REQUIRED' };
    const next = connect({ workerSupervisor: worker });
    expect((await next.call('send', retry)).data).toEqual(sent);
    expect(service.send.mock.calls[1][0].confirmTakeover).toBe(retry.confirm_takeover);
    expect((await next.call('send', { ...args, confirm_takeover: !retry.confirm_takeover })).data).toEqual(sent);
    expect(service.send).toHaveBeenCalledTimes(2);
  }
);

test('a failed release leaves an uncertain reservation', async () => {
  const fakeWorker = { run: async (_, job) => {
    if (job.release) throw new Error('write failed');
    return transact(job);
  } };
  const args = sendArgs();
  service.send.mockRejectedValueOnce(failure('THREAD_BUSY'));
  const first = await connect({ workerSupervisor: fakeWorker }).call('send', args);
  expect(first.error.code).toBe('OUTCOME_UNKNOWN');
  expect((await connect().call('send', args)).error.code).toBe('OUTCOME_UNKNOWN');
  expect(service.send).toHaveBeenCalledTimes(1);
});

test('older digests protect successes and unresolved sends while old rejection records are released', async () => {
  const digest = value => require('crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const args = sendArgs();
  const key = digest(['phone', args.client_message_id]);
  const hash = digest({ workspacePath: project, threadId: 'th', clientMessageId: args.client_message_id,
    text: args.text, confirmTakeover: false });
  const confirmed = { ...args, confirm_takeover: true };
  transact({ stateDir: root, now: Date.now(), key, hash });
  expect((await connect().call('send', confirmed)).error.code).toBe('OUTCOME_UNKNOWN');
  const write = outcome => fs.writeFileSync(receiptPath(), JSON.stringify([{ key, hash, at: Date.now(), outcome }]));
  write({ data: sent });
  expect((await connect().call('send', confirmed)).data).toEqual(sent);
  expect(service.send).not.toHaveBeenCalled();
  write({ error: { code: 'TAKEOVER_REQUIRED' } });
  expect((await connect().call('send', confirmed)).data).toEqual(sent);
  expect(service.send).toHaveBeenCalledTimes(1);
});

test('paired startup prefetch runs once off the startup path and shares the first discovery', async () => {
  const block = gate();
  service.hostState = jest.fn(async () => 'connected');
  service.workspaces.mockImplementationOnce(block.pause);
  const { router, frames, receive } = connect();
  router.prefetchThreadWorkspaces();
  expect(service.hostState).not.toHaveBeenCalled();
  await block.started;
  const waiting = receive({ cc_type: 'workspace_list_request' });
  block.release([{ path: project, updated_at: 7 }]);
  await waiting;
  expect(frames[0].payload.workspaces[0].path).toBe(project);
  expect(service.workspaces).toHaveBeenCalledTimes(1);
});

test('no unpaired startup scan or automatic retries when Host is down', async () => {
  paired.clear();
  const { router, receive } = connect();
  service.hostState = jest.fn(async () => 'not_running');
  router.prefetchThreadWorkspaces();
  await tick();
  expect(service.hostState).not.toHaveBeenCalled();
  paired.add('phone');
  router.prefetchThreadWorkspaces();
  await tick();
  await receive({ cc_type: 'workspace_list_request' });
  await receive({ cc_type: 'workspace_list_request' });
  expect(service.hostState).toHaveBeenCalledTimes(1);
  expect(service.workspaces).not.toHaveBeenCalled();
});

test('a still-running prefetch never holds a page beyond 150 ms and warms the next page', async () => {
  jest.useFakeTimers();
  const block = gate();
  service.workspaces.mockImplementationOnce(block.pause);
  const { router, frames, receive } = connect();
  router.prefetchThreadWorkspaces();
  jest.advanceTimersByTime(0);
  await block.started;
  const waiting = receive({ cc_type: 'workspace_list_request' });
  await jest.advanceTimersByTimeAsync(150);
  await waiting;
  expect(frames[0].payload.workspaces).toEqual([]);
  block.release([{ path: project, updated_at: 7 }]);
  await tick();
  await receive({ cc_type: 'workspace_list_request' });
  expect(frames[1].payload.workspaces[0].path).toBe(project);
  expect(service.workspaces).toHaveBeenCalledTimes(1);
});

function tool(i, output = '') {
  return { type: 'tool', item_id: String(i), title: 'command', status: 'completed', tool: 'command',
    output, truncated: false, length: output.length };
}

function textItem(id, text) {
  return { type: 'agent_text', item_id: id, text, truncated: false, length: text.length };
}

function supplySnapshot(data) {
  const open = service.open.getMockImplementation();
  service.open.mockImplementation(async args => ({ ...await open(args), ...data }));
  service.history = async () => ({ turns: data.turns, history_cursor: data.history_cursor });
}

test.each(['open', 'history'])('%s fits a large page, retaining recoverable tool previews and cursor', async op => {
  const { call, frames } = connect();
  const output = '界🪴'.repeat(235);
  const turns = Array.from({ length: 5 }, (_, i) => ({
    turn_id: 't' + i, status: 'completed', summary_only: false,
    items: Array.from({ length: i ? 85 : 84 }, (_, j) => tool(j, output)),
  }));
  const data = { turns, history_cursor: 'previous-page' };
  supplySnapshot(data);
  const reply = await call(op, { ...base, cursor: 'page' });
  expect(reply.ok).toBe(true);
  expect(frames.length).toBeLessThanOrEqual(12);
  expect(reply.data.history_cursor).toBe(data.history_cursor);
  const previews = reply.data.turns.flatMap(t => t.items);
  expect(previews).toHaveLength(424);
  expect(previews.every(item => item.length === output.length && item.truncated && output.startsWith(item.output))).toBe(true);
  expect(turns[0].items[0].output).toEqual(output);
  expect(turns[0].items[0].truncated).toBe(false);
});

test('older tools shrink before newer tools, and text above the soft target stays intact', async () => {
  const { call, frames } = connect();
  const output = 'x'.repeat(2047) + '🌎' + 'y'.repeat(5951);
  const turns = [0, 1].map(i => ({
    turn_id: 't' + i, status: 'completed', items: Array.from({ length: 5 }, (_, j) => tool(j, output)),
  }));
  supplySnapshot({ turns });
  const { data } = await call('open');
  expect(data.turns[0].items[0]).toMatchObject({ output: 'x'.repeat(2047), length: 8000, truncated: true });
  expect(data.turns[1]).toEqual(turns[1]);
  expect(frames.length).toBeLessThanOrEqual(12);

  turns[0].items = Array.from({ length: 14 }, (_, i) => textItem(String(i), 'x'.repeat(8000)));
  const history = await call('history', { ...base, cursor: 'more' });
  expect(history.data.turns[0]).toEqual(turns[0]);
});

test.each(['open', 'history'])('%s shortens ended text only under hard pressure and preserves active offsets', async op => {
  const { call, frames, messages } = connect();
  const old = Array.from({ length: 15 }, (_, i) => textItem(String(i), '界'.repeat(3999) + '🌎' + '界'.repeat(3999)));
  const live = textItem('current', '🪴'.repeat(4000));
  const turns = [{ turn_id: 'old', status: 'completed', items: old },
    { turn_id: 'active', status: 'running', items: [live] }];
  supplySnapshot({ turns, history_cursor: 'cursor', active_turn_id: 'active' });
  const { data } = await call(op, { ...base, cursor: 'page' });
  expect(frames.length).toBeLessThanOrEqual(32);
  expect(data.turns[1].items[0]).toEqual(live);
  expect(data.turns[0].items[0]).toMatchObject({ length: 8000, truncated: true });
  expect(data.turns[0].items[0].text).toMatch(/^界+$/u);
  expect(old[0].truncated).toBe(false);
  if (op === 'open') {
    service.publish({ type: 'text_append', turn_id: 'active', item_id: 'current', offset: 8000, text: '!' });
    service.publish({ type: 'turn_ended', turn_id: 'active' });
    await tick();
    expect(messages(data.subscription_id)[0].events[0].offset).toBe(data.turns[1].items[0].text.length);
  }
});

test('only the oldest tools are omitted when item metadata alone exceeds the budget', async () => {
  const { call, frames } = connect();
  const tools = Array.from({ length: 1800 }, (_, i) => tool(i));
  const text = textItem('keep', 'answer');
  supplySnapshot({ turns: [{ turn_id: 'a', status: 'completed', items: [text, ...tools] },
    { turn_id: 'b', status: 'running', items: [text], summary_only: false }] });
  const { data } = await call('open');
  expect(frames.length).toBeLessThanOrEqual(32);
  const [older, newer] = data.turns;
  expect(older.summary_only).toBe(true);
  expect(older.items[0].item_id).toBe('keep');
  const kept = older.items.slice(1);
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.length).toBeLessThan(tools.length);
  expect(kept).toEqual(tools.slice(-kept.length));
  expect(newer.items).toEqual([text]);
  expect(newer.summary_only).toBe(false);
});

test('oversized interaction lists keep all IDs and disable incomplete cards in snapshots and events', async () => {
  const { call, messages, frames } = connect();
  const interactions = Array.from({ length: 12 }, (_, i) => ({
    interaction_id: 'id-' + i, turn_id: 't', kind: 'approval', command: '界'.repeat(8000),
    answerable: true, actions: [{ id: 'yes', label: 'allow', effect: 'allow_once' }],
  }));
  const header = { thread: { thread_id: 'th', title: 'demo' }, active_turn_id: 't', history_cursor: 'next' };
  supplySnapshot({ ...header, interactions, turns: [] });
  const { data } = await call('open');
  expect(data).toMatchObject(header);
  service.publish({ type: 'interactions', interactions });
  await tick();
  const events = messages(data.subscription_id);
  expect(events).toHaveLength(1);
  expect(events[0].events[0].type).toBe('interactions');
  for (const cards of [data.interactions, events[0].events[0].interactions]) {
    expect(cards.map(x => x.interaction_id)).toEqual(interactions.map(x => x.interaction_id));
    expect(cards.some(x => !x.answerable)).toBe(true);
    cards.forEach((card, i) => {
      if (card.answerable) expect(card).toEqual(interactions[i]);
      else expect(card).toMatchObject({ actions: [], blocked_reason: 'requires_host' });
    });
  }
  expect(frames.every(f => f.payload.parts <= 32)).toBe(true);
  expect(interactions.every(x => x.answerable)).toBe(true);
});

test('oversized merged text spans ordered event messages with exact UTF-16 offsets before turn end', async () => {
  const { call, messages, frames } = connect();
  const { data } = await call('open');
  const text = '🪴'.repeat(35001);
  const all = [];
  for (const item_id of ['one', 'two']) {
    for (let i = 0; i < 2; i++) {
      service.publish({ type: 'text_append', turn_id: 't', item_id, offset: 3 + i * text.length, text });
    }
  }
  service.publish({ type: 'turn_ended', turn_id: 't', status: 'completed' });
  await tick();
  const received = messages(data.subscription_id);
  expect(received.length).toBeGreaterThan(3);
  received.forEach((body, i) => {
    expect(body.seq).toBe(data.next_seq + i);
    all.push(...body.events);
  });
  expect(all.pop().type).toBe('turn_ended');
  for (const id of ['one', 'two']) {
    let merged = '';
    while (all[0]?.item_id === id) {
      const append = all.shift();
      expect(append.type).toBe('text_append');
      expect(append.offset).toBe(3 + merged.length);
      expect(append.text).not.toMatch(/[\ud800-\udfff]/u);
      merged += append.text;
    }
    expect(merged).toBe(text + text);
  }
  expect(all).toEqual([]);
  expect(frames.every(f => f.payload.parts <= 32)).toBe(true);
});

test('concurrent rejected submissions share a result and a later confirmed retry can execute', async () => {
  const { call } = connect();
  const args = sendArgs();
  service.send.mockRejectedValueOnce(failure('TAKEOVER_REQUIRED'));
  const concurrent = await Promise.all([call('send', args), call('send', args)]);
  expect(concurrent.map(r => r.error?.code)).toEqual(['TAKEOVER_REQUIRED', 'TAKEOVER_REQUIRED']);
  expect(service.send).toHaveBeenCalledTimes(1);
  expect((await call('send', { ...args, confirm_takeover: true })).data).toEqual(sent);
  expect(service.send).toHaveBeenCalledTimes(2);
});

test('a single oversized item event needs no reset or reopen', async () => {
  const { call, messages } = connect();
  const { data } = await call('open');
  const text = 'x'.repeat(7999) + '🌎'.repeat(60000);
  service.publish({ type: 'item', turn_id: 'active', item: textItem('i', text) });
  service.publish({ type: 'item', turn_id: 'active', item: tool(1, text) });
  await tick();
  const batches = messages(data.subscription_id);
  const events = batches.flatMap(body => body.events);
  expect(batches.map(b => b.seq)).toEqual(batches.map((_, i) => i + 1));
  expect(events.pop().item).toMatchObject({ length: text.length, truncated: true, output: text.slice(0, 7999) });
  let seen = events.shift().item.text;
  for (const event of events) {
    expect(event).toMatchObject({ type: 'text_append', item_id: 'i', offset: seen.length });
    seen += event.text;
  }
  expect(seen).toBe(text);
  expect(service.watches[0].close).not.toHaveBeenCalled();
});
