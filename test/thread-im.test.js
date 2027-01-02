const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { E2EETransport } = require('../src/e2ee-transport');
const { decryptText, encryptText, E2EE_CAPABILITY } = require('../src/e2ee-protocol');
const { IMClient } = require('../src/im-client');
const { createAgentMessageRouter } = require('../src/agent-message-router');
const { sanitizeOutgoingCustomMessage } = require('../src/im-payload-budget');
const { collectServerMeta, collectCapabilityProbe } = require('../src/server-info');
const { errorBody, failure, splitBody } = require('../src/threads/wire');
const vectors = require('./fixtures/codexhost-threads-v1-vectors.json');

jest.mock('../src/seq-store', () => ({ SeqStore: class { next() { return 1; } } }));
jest.mock('@tencentcloud/chat', () => ({
  EVENT: { MESSAGE_RECEIVED: 'in', NET_STATE_CHANGE: 'network', KICKED_OUT: 'kick' },
  TYPES: { MSG_CUSTOM: 'custom' },
  create: () => Object.assign(new (require('events').EventEmitter)(), {
    setLogLevel() {}, createCustomMessage: msg => msg, sendMessage: jest.fn(),
  }),
}));

const { app, agent } = vectors;
const key = direction => Buffer.from(vectors.keys_hex[direction], 'hex');
let root, im, transport, router, service, frames, record;
function request(op, body = { workspace_path: root }) {
  return { cc_type: 'thread_' + op + '_request', v: 1, request_id: randomUUID(),
    part: 0, parts: 1, body: JSON.stringify(body) };
}
function context(f) {
  const prefix = f.cc_type === 'thread_event' ? 'body:' + f.seq + ':' : 'body:';
  return [f.cc_type, f.request_id, '', prefix + f.part + '/' + f.parts].join('\u001f');
}
function encrypt({ body, ...outer }) {
  return { ...outer, body_e2ee: encryptText(body, {
    sender: app, recipient: agent, keyID: vectors.key_id,
    key: key('app_to_agent'), fieldContext: context(outer),
  }) };
}
function decrypt(message) {
  expect(message).not.toHaveProperty('body');
  return decryptText(message.body_e2ee, {
    key: key('agent_to_app'), sender: agent, recipient: app, fieldContext: context(message),
  });
}
function incoming(frame, from = app) {
  im.tim.emit('in', { data: [{ from, type: 'custom', payload: { data: JSON.stringify(frame) } }] });
  return im._drainPromise;
}

beforeEach(async () => {
  // The workspace policy rejects the default Linux temp directory (/tmp).
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.thread-im-')));
  frames = [];
  record = { state: 'verified', capability: E2EE_CAPABILITY, key_id: vectors.key_id,
    ever_verified: true, handshake: { handshake_id: 'verified-handshake' } };
  transport = new E2EETransport({ agentID: agent, keyStore: {
    get: () => record, stateFor: () => record?.state || 'legacy',
    handshakeMatches: () => true, keyMaterial: (_, direction) => key(direction),
  } });
  transport.readySendSucceeded(app, record.handshake.handshake_id);
  im = new IMClient('app', agent, 'synthetic', {
    e2eeTransport: transport, isTrustedSender: id => id === app, isTrustedRecipient: id => id === app,
  });
  im.tim.sendMessage.mockImplementation(async msg => { frames.push(JSON.parse(msg.payload.data)); });
  service = Object.assign(new EventEmitter(), {
    list: jest.fn(async () => ({ threads: [], next_cursor: null })), close: jest.fn(),
  });
  router = createAgentMessageRouter({ imClient: im, threadService: service, pairedClientIDs: new Set([app]),
    workspaceDiscoveryOptions: { homeDir: root, stateDir: root } });
  im.onMessage(router.handle);
  await im.startMessageDelivery();
});
afterEach(async () => {
  await router.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
});

test('shared vectors reproduce each field context, nonce and ciphertext', () => {
  for (const vector of [vectors.list, vectors.multipart, vectors.response, vectors.error,
    vectors.open_preview, vectors.history_preview, ...vectors.takeover, ...vectors.merged.output,
    ...vectors.interleaved.messages]) {
    const inbound = vector.direction === 'app_to_agent';
    expect(splitBody(vector.body)).toEqual(vector.frames.map(f => f.plain.body));
    for (const { plain, encrypted, field_context } of vector.frames) {
      const { message_id, nonce } = encrypted.body_e2ee;
      for (const frame of [plain, encrypted]) {
        if (frame.cc_type === 'thread_event') expect(frame.seq).toBe(vector.body.seq);
        else expect(frame).not.toHaveProperty('seq');
      }
      expect(field_context).toBe(context(plain));
      expect(encryptText(plain.body, {
        sender: inbound ? app : agent, recipient: inbound ? agent : app,
        key: key(vector.direction), keyID: vectors.key_id, messageID: message_id,
        nonce: Buffer.from(nonce, 'base64'), fieldContext: field_context,
      })).toEqual(encrypted.body_e2ee);
      expect(inbound ? transport.readThreadBody(app, encrypted) : decrypt(encrypted)).toBe(plain.body);
    }
  }
  expect(errorBody(failure('TURN_CHANGED', { active_turn_id: 't2' }))).toEqual(vectors.error.body);
});

// Model the receiving App. Complete groups can arrive ahead of an earlier seq.
function assembleEvents(arrivals) {
  const groups = new Map();
  const complete = [];
  for (const frame of arrivals) {
    const key = frame.request_id + ':' + frame.seq;
    if (!groups.has(key)) groups.set(key, Array(frame.parts).fill(null));
    const parts = groups.get(key);
    parts[frame.part] = frame.body ?? decrypt(frame);
    if (parts.includes(null)) continue;
    groups.delete(key);
    const body = JSON.parse(parts.join(''));
    if (frame.seq !== body.seq) throw new Error('Reopen thread');
    complete.push(body);
  }
  return complete;
}

test.each(['plain', 'encrypted'])('interleaved %s event parts stay grouped by subscription and sequence', async mode => {
  const { messages, arrival } = vectors.interleaved;
  const expected = [messages[1].body, messages[0].body];
  expect(assembleEvents(arrival.map(({ message, part }) => messages[message].frames[part][mode]))).toEqual(expected);

  service.open = async () => ({ watch: { id: 'watch', close() {} }, turns: [] });
  const open = request('open', { workspace_path: root, thread_id: 'th' });
  if (mode === 'plain') {
    transport.forgetClient(app);
    record = null;
    await incoming(open);
  } else {
    await incoming(encrypt(open));
  }
  const response = frames.shift();
  expect(response).not.toHaveProperty('seq');
  const { subscription_id } = JSON.parse(response.body ?? decrypt(response)).data;
  for (const { body } of messages) service.emit('event', { watchId: 'watch', event: body.events[0] });
  await new Promise(resolve => setImmediate(resolve));
  expect(frames).toHaveLength(4);
  frames.forEach((frame, i) => {
    expect(frame).toMatchObject({ cc_type: 'thread_event', request_id: subscription_id,
      seq: Math.floor(i / 2) + 1, part: i % 2, parts: 2 });
    expect(frame).toHaveProperty(mode === 'plain' ? 'body' : 'body_e2ee');
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(11264);
  });
  expect(assembleEvents(arrival.map(({ message, part }) => frames[message * 2 + part]))).toEqual(expected);
});

test('a swapped sequence fails authentication or requires a fresh snapshot for plaintext', () => {
  const { messages, tampered } = vectors.interleaved;
  const parts = messages[0].frames;
  expect(tampered.encrypted).toEqual({ ...parts[1].encrypted, seq: 2 });
  expect(() => decrypt(tampered.encrypted)).toThrow(expect.objectContaining({ code: tampered.expected_error }));
  expect(() => assembleEvents(parts.map(({ plain }) => ({ ...plain, seq: 2 })))).toThrow('Reopen thread');
});

test('event frames account for a long sequence and double escaping in the plaintext budget', async () => {
  record = null;
  transport.forgetClient(app);
  const seq = Number.MAX_SAFE_INTEGER;
  const body = { seq, events: [{ type: 'text_append', text: '"'.repeat(12000) }] };
  const chunks = splitBody(body);
  const request_id = randomUUID();
  for (const [part, text] of chunks.entries()) {
    await im.sendCustomMessage(app, 'thread_event', { request_id, seq, part, parts: chunks.length, body: text });
  }
  for (const frame of frames) expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(11264);
  expect(assembleEvents(frames)).toEqual([body]);
  await expect(im.sendCustomMessage(app, 'thread_event', { request_id })).rejects.toThrow(/sequence/);
});

test('encrypted multipart in both directions survives reordering, duplicate parts, Unicode and the IM budget', async () => {
  const data = { threads: [{ title: '🪴'.repeat(5000) }], next_cursor: null };
  service.list.mockResolvedValueOnce(data);
  const f = request('list', { workspace_path: root, cursor: 'a'.repeat(6450) + '🌎'.repeat(50) });
  const parts = splitBody(JSON.parse(f.body));
  const chunks = parts.map((body, part) => encrypt({ ...f, body, part, parts: parts.length }));
  for (const piece of [chunks[1], chunks[1], chunks[0]]) await incoming(piece);
  expect(service.list).toHaveBeenCalledTimes(1);
  expect(frames).toHaveLength(4);
  for (const [part, message] of frames.entries()) {
    expect(message).toMatchObject({ v: 1, cc_type: 'thread_response', request_id: f.request_id, parts: 4, part });
    expect(Buffer.byteLength(JSON.stringify(message))).toBeLessThanOrEqual(11264);
    expect(message).not.toHaveProperty('payload_truncated');
  }
  expect(JSON.parse(frames.map(decrypt).join(''))).toEqual({ ok: true, data });
});

test('rejects plaintext, mixed and tampered frames without changing encryption or executing calls', async () => {
  const part = encrypt({ ...request('list'), parts: 2 });
  for (const bad of [request('list'), { ...encrypt(request('list')), body: '{}' },
    { ...part, part: 1 }, { ...encrypt(request('list')), request_id: randomUUID() }]) await incoming(bad);
  expect(frames).toHaveLength(4);
  for (const f of frames) expect(JSON.parse(decrypt(f)).error.code).toBe('ENCRYPTION_REQUIRED');
  await incoming(encrypt(request('list')), 'removed');
  expect(service.list).not.toHaveBeenCalled();
  expect(transport.stateFor(app)).toBe('verified');
  await incoming(encrypt(request('list')));
  expect(service.list).toHaveBeenCalledTimes(1);
});

test('outgoing failures cannot fall back or disable legacy encrypted fields', async () => {
  const f = { ...request('list'), cc_type: 'thread_response' };
  expect(() => transport.wrapOutgoing(app, f, { maxBytes: 200 })).toThrow();
  expect(() => sanitizeOutgoingCustomMessage({ ...f, body: 'a'.repeat(12000) })).toThrow();
  const spy = jest.spyOn(transport, '_encryptField').mockImplementationOnce(() => { throw new Error(); });
  await incoming(encrypt(request('list')));
  expect(spy).toHaveBeenCalled();
  expect(frames).toEqual([]);
  await im.sendCustomMessage(app, 'agent_text', { content: 'legacy field' });
  expect(frames[0]).toHaveProperty('content_e2ee');
  expect(frames[0]).not.toHaveProperty('content');
  transport.outboundReadyHandshakes.clear();
  await incoming(encrypt(request('list')));
  record.state = 'unavailable';
  await incoming(request('list'));
  record = null;
  await incoming(request('list'));
  expect(frames).toHaveLength(1);
  expect(service.list).toHaveBeenCalledTimes(1);
});

test('legacy client keeps thread JSON intact, even when quotes expand it on the wire', async () => {
  transport.forgetClient(app);
  record = null;
  const data = { threads: [{ title: '"'.repeat(12000) }], next_cursor: null };
  service.list.mockResolvedValueOnce(data);
  await incoming(request('list'));
  expect(frames.length).toBeGreaterThan(1);
  expect(JSON.parse(frames.map(f => f.body).join('')).data).toEqual(data);
  for (const f of frames) expect(Buffer.byteLength(JSON.stringify(f))).toBeLessThanOrEqual(11264);
});

test('interrupt, respond and close bypass an unresolved ordered request', async () => {
  const watch = { id: 'watch', close: jest.fn() };
  service.open = async () => ({ watch, turns: [] });
  service.interrupt = jest.fn(async () => ({}));
  service.respond = jest.fn(async () => ({}));
  const base = { workspace_path: root, thread_id: 'th' };
  await incoming(encrypt(request('open', base)));
  const { subscription_id } = JSON.parse(decrypt(frames[0])).data;
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  service.list.mockReturnValueOnce(waiting);
  const draining = incoming(encrypt(request('list')));
  incoming(encrypt(request('list')));
  const done = new Promise(resolve => {
    im.tim.sendMessage.mockImplementation(async message => {
      frames.push(JSON.parse(message.payload.data));
      if (frames.length === 4) resolve();
    });
  });
  incoming(encrypt(request('interrupt', { ...base, turn_id: 't' })));
  incoming(encrypt(request('respond', { ...base, interaction_id: 'x', action_id: 'deny' })));
  incoming(encrypt(request('close', { subscription_id })));
  await done;
  expect(watch.close).toHaveBeenCalled();
  expect(service.interrupt).toHaveBeenCalled();
  expect(service.respond).toHaveBeenCalled();
  expect(service.list.mock.calls.length).toBeLessThanOrEqual(1);
  release({});
  await draining;
  expect(service.list).toHaveBeenCalledTimes(2);
});

test('successful probe and meta retain the flag through diagnostic compaction', async () => {
  const meta = collectServerMeta({ runtimeMeta: { id: 'test' } });
  const probe = collectCapabilityProbe({ runtimeMeta: { id: 'test' } });
  const huge = Array.from({ length: 200 }, (_, i) => ({ id: String(i), label: 'x'.repeat(300) }));
  await im.sendCustomMessage(app, 'server_meta', { ...meta, runtimes: huge });
  await im.sendCustomMessage(app, 'capability_probe_response', { ...probe, runtime_probe: { runtimes: huge } });
  const { version } = require('../package.json');
  expect(frames[0]).toMatchObject({ agentVersion: version, agent_version: version });
  expect(frames[0].capabilities.codexhost_threads_v1).toBe(true);
  expect(frames[1].capability_map.codexhost_threads_v1).toBe(true);
  expect(frames[1].capability_probe_complete).toBe(true);
  for (const f of frames) expect(Buffer.byteLength(JSON.stringify(f))).toBeLessThanOrEqual(11264);
});

test('encrypted open keeps the live prefix intact and trimmed tool text is recoverable by item ID', async () => {
  const base = { workspace_path: root, thread_id: 'thread' };
  const output = '"🌎\\'.repeat(2000);
  const live = '新'.repeat(8000);
  const items = Array.from({ length: 32 }, (_, i) => ({
    item_id: 'tool-' + i, type: 'tool', output, length: output.length, truncated: false,
  }));
  service.open = async () => ({
    thread: { thread_id: base.thread_id }, history_cursor: 'more', active_turn_id: 'live', interactions: [],
    turns: [{ turn_id: 'past', status: 'completed', items },
      { turn_id: 'live', status: 'running', items: [{ type: 'agent_text', item_id: 'a', text: live }] }],
    watch: { id: 'w', close() {} },
  });
  service.item = async ({ turnId, itemId, offset }) => {
    expect(turnId).toBe('past');
    expect(itemId).toBe('tool-0');
    return { text: output.slice(offset), length: output.length, offset, next_offset: null };
  };
  await incoming(encrypt(request('open', base)));
  expect(frames.length).toBeLessThanOrEqual(12);
  const snapshot = JSON.parse(frames.map(decrypt).join('')).data;
  expect(snapshot.turns[1].items[0].text).toBe(live);
  const preview = snapshot.turns[0].items[0];
  expect(preview).toMatchObject({ length: output.length, truncated: true });
  frames.length = 0;
  await incoming(encrypt(request('item', {
    ...base, turn_id: 'past', item_id: preview.item_id, offset: preview.output.length,
  })));
  expect(preview.output + JSON.parse(frames.map(decrypt).join('')).data.text).toBe(output);
});
