const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { setTimeout: wait } = require('timers/promises');
const { ThreadService } = require('../src/threads/thread-service');
const { ThreadError } = require('../src/threads/thread-error');
const { post } = require('../src/codexhost-http');

let server, streams, calls, rpc, env, service, cwd, scope, thread, snap, sessions, events, seq, epoch;
const turn = (n, items = []) => ({
  id: 't' + n, status: 'completed', startedAt: n, completedAt: n + 1, items, fingerprint: 'f' + n,
});
const agent = text => ({ id: 'answer', type: 'agentMessage', text });
const next = () => new Promise(resolve => setImmediate(resolve));
const count = name => calls.filter(c => c.name === name).length;
const latest = name => calls.filter(c => c.name === name).pop()?.params;

async function until(test) {
  for (let n = 0; n < 160; n++) {
    if (test()) return;
    await wait(10);
  }
  throw Error('Expected notification');
}

function changed(method = 'item/agentMessage/delta', threadId = 'th') {
  const cursor = { epoch, sequence: ++seq };
  snap.cursor = cursor;
  for (const s of streams) s.write(JSON.stringify({ type: 'changed', cursor, threadId, method }) + '\n');
}

function handle(req, res) {
  if (req.url === '/api/ch/v1/events') {
    streams.add(res);
    res.on('close', () => streams.delete(res));
    res.write(JSON.stringify({ type: 'hello', cursor: { epoch, sequence: seq } }) + '\n');
    return;
  }
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', async () => {
    const input = JSON.parse(raw);
    const name = input.method || req.url.split('/').pop();
    const params = input.params || input;
    calls.push({ name, params });
    if (!rpc[name]) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: { code: -32601 } }));
    }
    const result = await rpc[name](params, res);
    if (!res.destroyed && !res.writableEnded) res.end(JSON.stringify({ result }));
  });
}

beforeEach(async () => {
  cwd = fs.mkdtempSync(path.join(os.homedir(), 'project-'));
  scope = { workspacePath: cwd, threadId: 'th' };
  streams = new Set();
  calls = [];
  seq = 0;
  epoch = 'one';
  sessions = [{ threadId: 'th', harnessId: 'codex' }];
  thread = { id: 'th', cwd, originator: 'codexhost_identity_reader', updatedAt: 1798000000,
    status: { type: 'idle' }, turns: [] };
  snap = { thread, cursor: { epoch, sequence: 0 }, turnsPage: { data: [], nextCursor: null }, interactions: [] };
  rpc = {
    'thread/read': () => ({ thread }),
    'thread/list': () => ({ data: [thread] }),
    'codexhost/thread/tree/read': () => ({ parents: {} }),
    'codexhost/sessions/loaded/list': () => sessions,
    'codexhost/thread/ownership/list': ({ threadIds }) => ({
      threads: threadIds.map(threadId => ({ threadId, owner: 'external', harnessId: 'antigravity' })),
    }),
    snapshot: () => snap,
    'thread/turns/list': () => snap.turnsPage,
    'thread/resume': () => ({ thread }),
    'turn/start': () => ({ turn: { id: snap.activeTurnId || 'new' } }),
    'turn/interrupt': () => ({}),
    'thread/name/set': p => { thread.name = p.name; return {}; },
  };
  server = http.createServer(handle);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  env = { HOME: os.homedir(), CHATCC_CODEXHOST_WEB_URL: 'http://127.0.0.1:' + server.address().port,
    CHATCC_CODEXHOST_WEB_TOKEN: randomUUID() };
  service = new ThreadService({ env });
  events = [];
  service.on('event', x => events.push(x));
});

afterEach(async () => {
  await service.close();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(cwd, { recursive: true, force: true });
});

test('HTTP errors retain only status and numeric code, for both envelopes', async () => {
  for (const status of [200, 400]) {
    rpc.fail = (_, res) => {
      res.statusCode = status;
      res.end(JSON.stringify({ error: { code: -32072, message: env.CHATCC_CODEXHOST_WEB_TOKEN } }));
    };
    const error = await post({ url: env.CHATCC_CODEXHOST_WEB_URL, token: 'x' }, '/api/ch/v1/fail', {}).catch(e => e);
    expect(error).toMatchObject({ status, code: -32072 });
    expect(error.message).toBe(status === 400 ? 'CodexHost rejected request' : 'CodexHost operation failed');
    expect(JSON.stringify(error)).not.toContain(env.CHATCC_CODEXHOST_WEB_TOKEN);
  }
});

test('discovery distinguishes missing, idle, external-only and missing methods', async () => {
  const offline = new ThreadService({ env: { HOME: cwd } });
  const external = new ThreadService({ env: { HOME: cwd, CHATCC_CODEXHOST_EXTERNAL_TOKEN: randomUUID() } });
  try {
    expect(await offline.hostState()).toBe('not_installed');
    fs.mkdirSync(path.join(cwd, '.codexhost'));
    expect(await offline.hostState()).toBe('not_running');
    await expect(offline.list(scope)).rejects.toMatchObject({ code: 'HOST_UNAVAILABLE', data: { state: 'not_running' } });
    await expect(external.list(scope)).rejects.toMatchObject({ code: 'HOST_UNSUPPORTED' });
    delete rpc['codexhost/sessions/loaded/list'];
    await expect(service.open(scope)).rejects.toMatchObject({ code: 'HOST_UNSUPPORTED' });
    expect(count('snapshot')).toBe(0);
  } finally { await offline.close(); await external.close(); }
});

test('directory scans uneven pages, filters non-project rows and resolves actual filesystem aliases', async () => {
  const link = path.join(cwd, 'alias');
  fs.symlinkSync(cwd, link, 'dir');
  const variant = fs.existsSync(cwd.toUpperCase()) ? cwd.toUpperCase() : link;
  const all = Array.from({ length: 108 }, (_, n) => ({ ...thread, id: 'id' + n, cwd: n % 2 ? link : variant }));
  const extra = [{ parentThreadId: 'p' }, { ephemeral: true }, { archived: true }, { source: { subAgent: {} } },
    { agentRole: 'worker' }, { threadSource: 'subagent' }, {}, { cwd: '/missing' }];
  all.splice(7, 0, ...extra.map((x, n) => ({ ...thread, id: 'extra' + n, ...x })));
  rpc['codexhost/thread/tree/read'] = () => ({ parents: { extra6: 'parent' } });
  rpc['thread/list'] = ({ cursor }) => {
    const start = Number(cursor);
    return { data: all.slice(start, start + 13), nextCursor: start + 13 < all.length ? String(start + 13) : null };
  };
  let cursor;
  const ids = [];
  for (const size of [30, 50, 28]) {
    const result = await service.list({ ...scope, cursor, limit: cursor ? 100 : undefined });
    expect(result.threads).toHaveLength(size);
    ids.push(...result.threads.map(t => t.thread_id));
    cursor = result.next_cursor;
  }
  expect(cursor).toBeNull();
  expect(ids).toEqual(Array.from({ length: 108 }, (_, n) => 'id' + n));
  expect(await service.workspaces()).toEqual([{ path: cwd, updated_at: 1798000000000 }]);
});

test('a non-advancing Host cursor fails without poisoning a retry', async () => {
  rpc['thread/list'] = () => ({ data: [], nextCursor: 'repeat' });
  await expect(service.list(scope)).rejects.toMatchObject({ code: 'INTERNAL' });
  rpc['thread/list'] = () => ({ data: [thread] });
  expect((await service.list(scope)).threads).toHaveLength(1);
});

test('cold Studio stays read-only without snapshot/resume, loaded wins, other origins require confirmation', async () => {
  const input = { ...scope, text: 'text', clientMessageId: randomUUID() };
  sessions = [];
  thread.originator = 'cclink_studio';
  const opened = await service.open(scope);
  expect(opened.thread).toMatchObject({ origin: 'studio_local', control: 'read_only' });
  await expect(service.send({ ...input, confirmTakeover: true })).rejects.toMatchObject({
    code: 'THREAD_READ_ONLY', data: { reason: 'studio_local' },
  });
  expect(count('snapshot') + count('thread/resume')).toBe(0);
  sessions.push({ threadId: 'th', harnessId: 'codex' });
  expect((await service.list(scope)).threads[0]).toMatchObject({ origin: 'codexhost', control: 'full' });
  thread.originator = 'Codex Desktop';
  expect((await service.open(scope)).thread).toMatchObject({ origin: 'codex_desktop', control: 'full' });
  sessions = [];
  await expect(service.send(input)).rejects.toMatchObject({ code: 'TAKEOVER_REQUIRED' });
  expect((await service.send({ ...input, confirmTakeover: true })).delivery).toBe('started');
  expect(latest('thread/resume')).toEqual({ threadId: 'th', excludeTurns: true });
  expect(latest('turn/start')).toEqual({ threadId: 'th', clientUserMessageId: input.clientMessageId,
    input: [{ type: 'text', text: input.text, text_elements: [] }] });
  thread.originator = 'codexhost_identity_reader';
  expect((await service.open(scope)).thread.control).toBe('full');
  thread.modelProvider = 'codexhost';
  thread.originator = 'cclink_studio';
  expect((await service.open(scope)).thread).toMatchObject({ origin: 'codexhost', ai: { id: 'antigravity' } });
  thread.nativeSendError = 'private';
  await expect(service.send(input)).rejects.toMatchObject({ code: 'THREAD_READ_ONLY', data: { reason: 'host_read_only' } });
});

test('all targeted calls recheck the Host cwd, even while a subscription exists', async () => {
  const opened = await service.open(scope);
  thread.cwd = os.homedir();
  const p = { ...scope, text: 'x', clientMessageId: randomUUID(), interactionId: 'x',
    itemId: 'x', turnId: 'x', title: 'x', cursor: 'x' };
  for (const method of ['open', 'history', 'item', 'interrupt', 'respond', 'send', 'rename'])
    await expect(service[method](p)).rejects.toMatchObject({ code: 'THREAD_NOT_FOUND' });
  changed('turn/started');
  await until(() => events.length);
  expect(events.map(e => e.event.type)).toEqual(['reset']);
  expect(count('thread/resume') + count('turn/start')).toBe(0);
  await expect(service.open({ ...scope, workspacePath: '/' })).rejects.toMatchObject({ code: 'WORKSPACE_DENIED' });
  opened.watch.close();
});

test('history is chronological, long output uses UTF-16, and credentials are masked before slicing', async () => {
  const text = 'a'.repeat(7999) + '😀' + env.CHATCC_CODEXHOST_WEB_TOKEN;
  const command = { id: 'tool', type: 'commandExecution', command: 'pwd', aggregatedOutput: text, status: 'inProgress' };
  snap.turnsPage = { data: [turn(7, [agent('token=abc'), { id: 'n', type: 'unexpected' }]), turn(6),
    turn(5), turn(4), turn(3)], nextCursor: 'older' };
  rpc['thread/turns/list'] = ({ cursor }) => cursor ? { data: [turn(2, [command]), turn(1)] } : snap.turnsPage;
  const head = await service.open(scope);
  expect(head.turns.map(t => t.turn_id)).toEqual(['t3', 't4', 't5', 't6', 't7']);
  expect(head.turns[4].items[0].text).toBe('token=***');
  expect(head.turns[4].items[1].type).toBe('notice');
  const old = await service.history({ ...scope, cursor: head.history_cursor });
  expect(old.turns[0].started_at).toBe(1000);
  expect(old.turns[1].items[0]).toMatchObject({ status: 'running', truncated: true, length: 8011 });
  const p = { ...scope, turnId: 't2', itemId: 'tool' };
  const first = await service.item(p);
  expect(first.next_offset).toBe(7999);
  expect(await service.item({ ...p, offset: first.next_offset })).toEqual({
    text: '😀[redacted]', offset: 7999, next_offset: null, length: 8011,
  });
});

test('one stream, subscribe before reading, defer open events and share bounded refreshes', async () => {
  let during = true;
  const other = new ThreadService({ env });
  try {
    rpc.snapshot = async () => {
      if (during) {
        during = false;
        const original = JSON.parse(JSON.stringify(snap));
        snap.activeTurnId = 't2';
        snap.turnsPage.data = [{ ...turn(2, [agent('hi')]), status: 'inProgress' }, turn(1)];
        changed('turn/started');
        await wait(20);
        return original;
      }
      return snap;
    };
    snap.turnsPage.data = [turn(1)];
    const a = await service.open(scope);
    expect(events).toEqual([]);
    await until(() => events.some(x => x.event.type === 'item'));
    expect(events.map(x => x.event.type).slice(0, 2)).toEqual(['turn_started', 'item']);
    const b = await service.open(scope);
    expect(await other.hostState()).toBe('connected');
    expect(streams.size).toBe(1);
    events = [];
    const reads = count('snapshot');
    snap.turnsPage.data[0].items = [agent('hi😀')];
    snap.turnsPage.data[1] = { id: 't1', unchanged: true, items: [], status: 'completed' };
    for (let i = 0; i < 60; i++) changed();
    await until(() => events.length === 2);
    expect(count('snapshot')).toBe(reads + 1);
    expect(latest('snapshot').knownTurns).toEqual([{ id: 't1', fingerprint: 'f1' }]);
    expect(events[0].event).toEqual({ type: 'text_append', item_id: 'answer', turn_id: 't2', offset: 2, text: '😀' });
    expect(new Set(events.map(x => x.watchId))).toEqual(new Set([a.watch.id, b.watch.id]));
    a.watch.close();
    events = [];
    changed('turn/completed', 'unrelated');
    await wait(20);
    expect(count('snapshot')).toBe(reads + 1);
    snap.activeTurnId = null;
    snap.turnsPage.data[0] = turn(2, [agent('hi😀 final')]);
    changed('turn/completed');
    await until(() => events.some(x => x.event.type === 'turn_ended'));
    expect(events[0].event).toMatchObject({ type: 'text_append', offset: 4, text: ' final' });
    expect(events[1].event.type).toBe('turn_ended');
    expect(events.every(x => x.watchId === b.watch.id)).toBe(true);
    events = [];
    snap.turnsPage.data.unshift(turn(3, [agent('all at once')]));
    changed('turn/completed');
    await until(() => events.length >= 3);
    expect(events.map(e => e.event.type)).toEqual(['turn_started', 'item', 'turn_ended']);
    expect(events[1].event.item.text).toBe('all at once');
    b.watch.close();
  } finally { await other.close(); }
});

test('a disconnect during open is buffered until after return, then reconnect resets without replay', async () => {
  rpc.snapshot = async () => {
    for (const stream of streams) stream.end();
    await wait(20);
    return snap;
  };
  const { watch } = await service.open(scope);
  expect(events).toEqual([]);
  await next();
  expect(events).toEqual([{ watchId: watch.id, event: { type: 'host', state: 'disconnected' } }]);
  epoch = 'two';
  await until(() => events.length === 2);
  expect(events[1].event.type).toBe('reset');
  changed('turn/started');
  await wait(20);
  expect(count('snapshot')).toBe(1);
  watch.close();
});

test('a quiet stream stays open with watchers and expires after two minutes without activity', async () => {
  const { watch } = await service.open(scope);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 120001);
  try {
    expect(streams.size).toBe(1);
    watch.close();
    await until(() => !streams.size);
    expect(await service.hostState()).toBe('connected');
  } finally { clock.mockRestore(); }
});

test('turn-specific interrupt, steering, busy and lost receipts never enqueue or resubmit', async () => {
  const input = { ...scope, text: 'x', clientMessageId: randomUUID() };
  const old = { ...scope, turnId: 'old' };
  await expect(service.interrupt(old)).rejects.toMatchObject({ code: 'TURN_ENDED' });
  snap.activeTurnId = 'live';
  await expect(service.interrupt(old)).rejects.toMatchObject({ code: 'TURN_CHANGED', data: { active_turn_id: 'live' } });
  expect(count('turn/interrupt')).toBe(0);
  expect(await service.interrupt({ ...scope, turnId: 'live' })).toEqual({ turn_id: 'live' });
  expect(latest('turn/interrupt')).toEqual({ threadId: 'th', turnId: 'live' });
  expect(await service.send(input)).toEqual({ delivery: 'steered', turn_id: 'live', thread_id: 'th' });
  sessions[0].harnessId = 'claude-code';
  await expect(service.send(input)).rejects.toMatchObject({ code: 'THREAD_BUSY', data: { active_turn_id: 'live' } });
  expect(count('turn/start')).toBe(1);
  snap.activeTurnId = null;
  rpc['turn/start'] = (_, res) => {
    snap.activeTurnId = 'race';
    res.statusCode = 400;
    res.end(JSON.stringify({ error: { code: -32072 } }));
  };
  await expect(service.send(input)).rejects.toMatchObject({ code: 'THREAD_BUSY', data: { active_turn_id: 'race' } });
  snap.activeTurnId = null;
  rpc['turn/start'] = (_, res) => res.destroy();
  await expect(service.send(input)).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN', retryable: false });
  expect(count('turn/start')).toBe(3);
  expect((await service.rename({ ...scope, title: 'changed' })).thread.title).toBe('changed');
});

function approval() {
  snap.activeTurnId = 'live';
  const entry = {
    threadId: 'th', requestId: 12,
    request: { method: 'item/commandExecution/requestApproval', params: { command: 'pwd', cwd, turnId: 'live' } },
    interaction: { type: 'approval', title: 'Run', actions: [
      { id: 'approve', label: 'Always', effect: 'allowAlways' },
      { id: 'decline', label: 'Decline', effect: 'deny' },
      { id: 'session', label: 'Session', effect: 'allowForSession' },
    ] },
  };
  snap.interactions = [entry];
  rpc.respond = () => { snap.interactions = []; return { resolved: true }; };
  return entry;
}

test('fresh pending state on both sides, opaque ids, unchanged decisions, duplicate and late replies', async () => {
  const entry = approval();
  const card = (await service.open(scope)).interactions[0];
  expect(card.actions.map(x => x.effect)).toEqual(['allow_always', 'deny', 'allow_session']);
  const p = { ...scope, interactionId: card.interaction_id, actionId: 'session' };
  await expect(service.respond({ ...p, actionId: 'invented' })).rejects.toBeInstanceOf(ThreadError);
  expect(count('respond')).toBe(0);
  const n = count('snapshot');
  const results = await Promise.allSettled([service.respond(p), service.respond(p)]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(count('snapshot')).toBeGreaterThanOrEqual(n + 2);
  expect(latest('respond')).toEqual({ threadId: 'th', epoch, requestId: 12, result: { decision: 'session' } });
  await expect(service.respond(p)).rejects.toMatchObject({ code: 'INTERACTION_CLOSED' });
  expect(count('respond')).toBe(1);
  entry.request.method = 'mcpServer/elicitation/request';
  entry.request.params.requestedSchema = { properties: { actionId: {} } };
  snap.interactions = [entry];
  const updated = (await service.open(scope)).interactions[0];
  await expect(service.respond(p)).rejects.toMatchObject({ code: 'INTERACTION_CLOSED' });
  await service.respond({ ...p, interactionId: updated.interaction_id, actionId: 'decline' });
  expect(latest('respond').result).toEqual({ action: 'accept', content: { actionId: 'decline' } });
});

test('questions preserve multiple selections and secret/oversized approvals cannot be submitted', async () => {
  const entry = approval();
  for (const command of ['a'.repeat(8001), env.CHATCC_CODEXHOST_WEB_TOKEN, 'password=synthetic']) {
    entry.request.params.command = command;
    const card = (await service.open(scope)).interactions[0];
    expect(card.answerable).toBe(false);
    expect(JSON.stringify(card)).not.toContain(command);
    await expect(service.respond({ ...scope, interactionId: card.interaction_id, actionId: 'approve' }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED' });
  }
  entry.request = { method: 'item/tool/requestUserInput', params: {} };
  entry.interaction = { type: 'question', questions: [{ id: 'q', prompt: 'choose', multiple: true,
    options: [{ label: 'one' }, { label: 'two' }] }] };
  const card = (await service.open(scope)).interactions[0];
  expect(card.questions[0]).toMatchObject({ question: 'choose', multi_select: true });
  await service.respond({ ...scope, interactionId: card.interaction_id, answers: { q: ['one', 'two'] } });
  expect(latest('respond').result).toEqual({ answers: { q: { answers: ['one', 'two'] } } });
});

test('inspect actual capabilities, preserve defaults and verify external route before submitting', async () => {
  rpc['codexhost/harness/plugins/list'] = () => ({ plugins: [{ id: 'antigravity' }, { id: 'usage', kind: 'usage' }] });
  rpc['codexhost/harness/inspect'] = () => ({
    status: 'ready', catalog: { models: [{ ref: { id: 'model' }, label: 'Model' }], defaultModel: { id: 'model' } },
    permissionModes: { modes: [{ id: 'ask', label: 'Ask' }], defaultModeId: 'ask' },
  });
  rpc['thread/start'] = () => ({ thread });
  const { ais } = await service.options(scope);
  expect(ais.map(a => a.id)).toEqual(['codex', 'antigravity']);
  expect(ais[1]).toMatchObject({ ready: true, label: 'agy', default_model: 'model', default_permission_mode: 'ask' });
  const input = { workspacePath: cwd, text: 'new', clientMessageId: randomUUID() };
  const spec = { ai: 'antigravity', model: 'model', permission_mode: 'ask' };
  rpc['thread/list'] = () => ({ data: count('thread/start') ? [thread] : [] });
  expect(await service.workspaces()).toEqual([]);
  await service.send({ ...input, newThread: spec });
  expect(await service.workspaces()).toHaveLength(1);
  const model = latest('thread/start').model;
  expect(JSON.parse(Buffer.from(model.split('@')[1], 'hex'))).toEqual({
    harnessId: 'antigravity', model: { id: 'model' }, permissionModeId: 'ask',
  });
  await expect(service.send({ ...input, newThread: { ...spec, permission_mode: 'unknown' } }))
    .rejects.toMatchObject({ code: 'UNSUPPORTED' });
  rpc['codexhost/thread/ownership/list'] = () => ({ threads: [{ threadId: 'th', owner: 'codex' }] });
  await service.send({ ...input, newThread: { ai: 'codex', model: null, permission_mode: null } });
  expect(latest('thread/start')).toEqual({ cwd, historyMode: 'paginated' });
  await expect(service.send({ ...input, newThread: spec })).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
  expect(count('turn/start')).toBe(2);
});

test('running snapshots hold partial credentials and the final comparison uses redacted offsets', async () => {
  const secret = env.CHATCC_CODEXHOST_WEB_TOKEN;
  snap.activeTurnId = 't1';
  snap.turnsPage.data = [{ ...turn(1, [agent('prefix ' + secret.slice(0, 9))]), status: 'inProgress' }];
  const initial = await service.open(scope);
  expect(initial.turns[0].items[0].text).toBe('prefix ');
  snap.activeTurnId = null;
  snap.turnsPage.data = [turn(1, [agent('prefix ' + secret)])];
  changed('turn/completed');
  await until(() => events.some(e => e.event.type === 'turn_ended'));
  expect(events[0].event).toMatchObject({ type: 'text_append', offset: 7, text: '[redacted]' });
  expect(JSON.stringify(events)).not.toContain(secret);
});

test('old approval ids cannot answer a reused request id after a Host restart', async () => {
  approval();
  const { interactions, watch } = await service.open(scope);
  epoch = 'replacement';
  snap.cursor = { epoch, sequence: 0 };
  for (const stream of streams) stream.end();
  await until(() => events.some(e => e.event.type === 'reset'));
  const fresh = await service.open(scope);
  expect(fresh.interactions[0].interaction_id).not.toBe(interactions[0].interaction_id);
  await expect(service.respond({ ...scope, interactionId: interactions[0].interaction_id, actionId: 'decline' }))
    .rejects.toMatchObject({ code: 'INTERACTION_CLOSED' });
  expect(count('respond')).toBe(0);
  watch.close();
  fresh.watch.close();
});

test('refresh during a slow read is serialized, and a closed watch never receives trailing changes', async () => {
  const { watch } = await service.open(scope);
  let inFlight = 0, peak = 0;
  rpc.snapshot = async () => {
    const copy = JSON.parse(JSON.stringify(snap));
    peak = Math.max(peak, ++inFlight);
    await wait(50);
    inFlight--;
    return copy;
  };
  snap.activeTurnId = 't1';
  snap.turnsPage.data = [{ ...turn(1), status: 'inProgress' }];
  changed('turn/started');
  await until(() => inFlight);
  snap.activeTurnId = null;
  snap.turnsPage.data = [turn(1, [agent('done')])];
  changed('turn/completed');
  await until(() => events.some(e => e.event.type === 'turn_ended'));
  expect(peak).toBe(1);
  expect(events.filter(e => e.event.type === 'item')).toHaveLength(1);
  events = [];
  changed('turn/started');
  await until(() => inFlight);
  watch.close();
  await until(() => !inFlight);
  expect(events).toEqual([]);
});

function rejectRead(res, status, code) {
  res.statusCode = status;
  res.end(JSON.stringify({ error: { code } }));
}

test.each([
  ['snapshot', 503, undefined],
  ['snapshot', 400, -32601],
  ['snapshot', 400, -32603],
  ['codexhost/sessions/loaded/list', 400, -32093],
])('a temporary %s failure (%i, %s) recovers without another notification', async (method, status, code) => {
  await service.open(scope);
  const success = rpc[method];
  rpc[method] = (_, res) => {
    rpc[method] = success;
    rejectRead(res, status, code);
  };
  snap.turnsPage.data = [turn(1, [agent('finished')])];
  changed('turn/completed');
  await until(() => events.length);
  expect(count(method)).toBe(3);
  expect(events.map(x => x.event.type)).toEqual(['turn_started', 'item', 'turn_ended']);
  expect(events[1].event.item.text).toBe('finished');
});

test('an unproven snapshot endpoint and an unsupported RPC still fail immediately', async () => {
  const snapshot = rpc.snapshot;
  delete rpc.snapshot;
  await expect(service.open(scope)).rejects.toMatchObject({ code: 'HOST_UNSUPPORTED', retryable: false });
  expect(count('snapshot')).toBe(1);
  rpc.snapshot = snapshot;
  await service.open(scope);
  delete rpc['codexhost/sessions/loaded/list'];
  changed();
  await until(() => events.length);
  expect(count('codexhost/sessions/loaded/list')).toBe(3);
  expect(events.map(x => x.event)).toEqual([{ type: 'reset', reason: 'snapshot_failed' }]);
});

test('urgent changes wait for backoff and changes during recovery produce one trailing diff', async () => {
  await service.open(scope);
  const attempts = [];
  rpc.snapshot = async (_, res) => {
    attempts.push(Date.now());
    if (attempts.length === 1) return rejectRead(res, 400, -32072);
    if (attempts.length === 2) {
      const copy = JSON.parse(JSON.stringify(snap));
      snap.activeTurnId = null;
      snap.turnsPage.data = [turn(1, [agent('hello')])];
      changed('turn/completed');
      await wait(30);
      return copy;
    }
    return snap;
  };
  changed('turn/started');
  await until(() => attempts.length);
  snap.activeTurnId = 't1';
  snap.turnsPage.data = [{ ...turn(1, [agent('hel')]), status: 'inProgress' }];
  for (let i = 0; i < 10; i++) changed('turn/started');
  await until(() => events.some(x => x.event.type === 'turn_ended'));
  expect(attempts).toHaveLength(3);
  expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(100);
  expect(events.map(x => x.event.type)).toEqual(['turn_started', 'item', 'thread', 'text_append', 'turn_ended', 'thread']);
  expect(events[1].event.item.text).toBe('hel');
  expect(events[3].event).toMatchObject({ offset: 3, text: 'lo' });
});

test('persistent errors back off twice and issue a single reset', async () => {
  await service.open(scope);
  const attempts = [];
  rpc.snapshot = (_, res) => {
    attempts.push(Date.now());
    rejectRead(res, 502);
  };
  changed();
  await until(() => events.length);
  changed('turn/completed');
  await wait(30);
  expect(attempts).toHaveLength(3);
  expect(attempts[2] - attempts[1]).toBeGreaterThan(attempts[1] - attempts[0]);
  expect(events.map(x => x.event)).toEqual([{ type: 'reset', reason: 'snapshot_failed' }]);
});

test.each(['close', 'disconnect'])('%s during backoff cancels the pending read', async action => {
  const { watch } = await service.open(scope);
  rpc.snapshot = (_, res) => rejectRead(res, 503);
  changed();
  await until(() => service.groups.get('th').failures === 1);
  if (action === 'close') watch.close();
  else for (const stream of streams) stream.end();
  await wait(200);
  expect(count('codexhost/sessions/loaded/list')).toBe(2);
  expect(count('snapshot')).toBe(2);
  expect(events.map(x => x.event)).toEqual(action === 'close' ? [] : [{ type: 'host', state: 'disconnected' }]);
});

test.each(['missing', 'forbidden', 'epoch', 'workspace', 'offline'])('%s invalidates a watch without retries', async kind => {
  await service.open(scope);
  rpc.snapshot = (_, res) => {
    if (kind === 'missing') return rejectRead(res, 400, -32078);
    if (kind === 'forbidden') return rejectRead(res, 403);
    if (kind === 'offline') return rejectRead(res, 400, -32090);
    if (kind === 'epoch') return { ...snap, cursor: { epoch: 'other', sequence: seq } };
    return { ...snap, thread: { ...thread, cwd: path.dirname(cwd) } };
  };
  changed();
  await until(() => events.length);
  expect(count('snapshot')).toBe(2);
  expect(events.map(x => x.event)).toEqual([{ type: 'reset', reason: 'snapshot_failed' }]);
});

test.each(['t1', 'unknown'])('unusable placeholder %s triggers one uncompressed page read', async id => {
  snap.turnsPage.data = [turn(1, [agent('old')])];
  await service.open(scope);
  rpc.snapshot = params => {
    if ('knownTurns' in params) return { ...snap, turnsPage: { data: [{ id, fingerprint: 'other', unchanged: true }] } };
    return snap;
  };
  snap.turnsPage.data = [turn(1, [agent('replacement')])];
  changed();
  await until(() => events.length);
  expect(count('snapshot')).toBe(3);
  expect(latest('snapshot')).toEqual({ threadId: 'th' });
  expect(events.map(x => x.event)).toMatchObject([{ type: 'item', item: { text: 'replacement' } }]);
});

test('the uncompressed fallback checks the workspace again before delivering anything', async () => {
  await service.open(scope);
  rpc.snapshot = params => 'knownTurns' in params
    ? { ...snap, turnsPage: { data: [{ id: 't1', unchanged: true }] } }
    : { ...snap, thread: { ...thread, cwd: path.dirname(cwd) } };
  snap.turnsPage.data = [turn(1, [agent('outside')])];
  changed();
  await until(() => events.length);
  expect(count('snapshot')).toBe(3);
  expect(events.map(x => x.event)).toEqual([{ type: 'reset', reason: 'snapshot_failed' }]);
});

test('a retry rechecks loaded sessions before taking another native snapshot', async () => {
  thread.originator = 'cclink_studio';
  await service.open(scope);
  rpc.snapshot = (_, res) => {
    sessions = [];
    rejectRead(res, 503);
  };
  changed();
  await until(() => events.length);
  expect(events.map(x => x.event)).toMatchObject([{ type: 'thread', thread: { control: 'read_only' } }]);
  expect(count('snapshot')).toBe(2);
  expect(count('thread/turns/list')).toBe(1);
  expect(count('thread/resume')).toBe(0);
});

test('closing one watch during the shared snapshot leaves the other watch live', async () => {
  const first = await service.open(scope);
  const second = await service.open(scope);
  rpc.snapshot = () => {
    first.watch.close();
    return snap;
  };
  snap.turnsPage.data = [turn(1, [agent('ok')])];
  changed();
  await until(() => events.length);
  expect(events.map(x => x.event.type)).toEqual(['turn_started', 'item', 'turn_ended']);
  expect(events.every(x => x.watchId === second.watch.id)).toBe(true);
});

test('service validation rejects non-text input and invalid message ids before making any request', async () => {
  await expect(service.send({ ...scope, text: 'x', attachments: [{}], clientMessageId: randomUUID() }))
    .rejects.toMatchObject({ code: 'UNSUPPORTED' });
  await expect(service.send({ ...scope, text: 'x', clientMessageId: 'invalid' }))
    .rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(calls).toEqual([]);
});

test('a slow global scan yields a real first page, then fills in aliases once without repeating ids', async () => {
  const alias = path.join(cwd, 'symlink');
  fs.symlinkSync(cwd, alias, 'dir');
  const another = path.join(cwd, 'other');
  fs.mkdirSync(another);
  const first = { ...thread, id: 'first' };
  const second = { ...thread, id: 'second', cwd: alias };
  const third = { ...thread, id: 'third', cwd: fs.existsSync(cwd.toUpperCase()) ? cwd.toUpperCase() : alias };
  const unrelated = { ...thread, id: 'other', cwd: another };
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  rpc['thread/list'] = async params => {
    if (params.useStateDbOnly) return { data: [unrelated] };
    if (params.cwd) return { data: [unrelated, first, first] };
    if (!params.cursor) return { data: [unrelated], nextCursor: 'tail' };
    await gate;
    return { data: [second, first, third, second] };
  };
  const work = service.workspaces();
  const concurrent = service.workspaces();
  let a, b;
  try {
    [a, b] = await Promise.all([service.list(scope), service.list({ workspacePath: alias })]);
    for (const result of [a, b]) {
      expect(result.threads.map(t => t.thread_id)).toEqual(['first']);
      expect(result.next_cursor).toBeTruthy();
    }
    expect(count('thread/list')).toBe(3);
    expect(count('codexhost/thread/tree/read')).toBe(1);
  } finally { resume(); }
  const results = await Promise.all([work, concurrent]);
  expect(results[0]).toEqual(results[1]);
  expect(results[0]).toHaveLength(2);
  await expect(service.list({ workspacePath: another, cursor: a.next_cursor }))
    .rejects.toMatchObject({ code: 'BAD_REQUEST' });
  const rest = await service.list({ ...scope, cursor: a.next_cursor });
  expect(rest.threads.map(t => t.thread_id)).toEqual(['second', 'third']);
  expect(rest.next_cursor).toBeNull();
  expect(await service.list({ ...scope, cursor: a.next_cursor })).toEqual(rest);
  expect(count('thread/list')).toBe(3);
});

test('an empty lexical lookup still finds an alias on a late page', async () => {
  const link = path.join(cwd, 'link');
  fs.symlinkSync(cwd, link, 'dir');
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  rpc['thread/list'] = async params => {
    if (params.cwd) return { data: [] };
    if (!params.cursor) return { data: [], nextCursor: 'late' };
    await gate;
    return { data: [{ ...thread, cwd: link }] };
  };
  const result = service.list(scope);
  try { await until(() => count('thread/list') === 3); } finally { resume(); }
  expect((await result).threads.map(t => t.thread_id)).toEqual(['th']);
  fs.unlinkSync(link);
  expect((await service.list(scope)).threads).toEqual([]);
  expect(await service.workspaces()).toEqual([]);
});

test('a refresh cannot shift a live cursor and directory notifications are coalesced', async () => {
  const clock = jest.spyOn(Date, 'now');
  const now = Date.now();
  clock.mockReturnValue(now);
  try {
    const another = path.join(cwd, 'other');
    fs.mkdirSync(another);
    const rows = [thread, { ...thread, id: 'b' }, { ...thread, id: 'c' }];
    rpc['thread/list'] = () => ({ data: rows });
    const a = await service.list({ ...scope, limit: 1 });
    expect(a.threads[0].thread_id).toBe('th');
    rows.unshift({ ...thread, id: 'new' }, { ...thread, id: 'other', cwd: another });
    for (let i = 0; i < 10; i++) changed('thread/started', 'new');
    await wait(20);
    expect(await service.workspaces()).toHaveLength(1);
    expect(count('thread/list')).toBe(1);
    clock.mockReturnValue(now + 10001);
    const [fresh, projects] = await Promise.all([service.list(scope), service.workspaces()]);
    expect(fresh.threads.map(t => t.thread_id)).toEqual(['new', 'th', 'b', 'c']);
    expect(projects).toHaveLength(2);
    expect(count('thread/list')).toBe(2);
    const b = await service.list({ ...scope, cursor: a.next_cursor });
    expect(b.threads.map(t => t.thread_id)).toEqual(['b', 'c']);
    rows.splice(1, 1);
    clock.mockReturnValue(now + 41000);
    expect(await service.workspaces()).toHaveLength(1);
    expect(count('thread/list')).toBe(3);
    clock.mockReturnValue(now + 310000);
    await expect(service.list({ ...scope, cursor: a.next_cursor })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  } finally { clock.mockRestore(); }
});

test('the recent head can return before the next Host page, and a rename invalidates it', async () => {
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  rpc['thread/list'] = async params => {
    if (!params.cursor) return { data: [thread], nextCursor: 'late' };
    await gate;
    return { data: [{ ...thread, id: 'later' }] };
  };
  let first;
  try {
    first = await service.list(scope);
    expect(first.threads.map(t => t.thread_id)).toEqual(['th']);
    expect(count('thread/list')).toBe(2);
  } finally { resume(); }
  const tail = await service.list({ ...scope, cursor: first.next_cursor });
  expect(tail.threads.map(t => t.thread_id)).toEqual(['later']);
  await service.rename({ ...scope, title: 'test name' });
  expect((await service.list(scope)).threads[0].title).toBe('test name');
  expect(count('thread/list')).toBe(4);
});
