#!/usr/bin/env node
// Live, opt-in acceptance test. Consumes model quota and archives its own threads.
// node scripts/e2e-codexhost-threads.js [--ai codex|claude-code|antigravity] [--case 1..9|4a|4b|5a|6a]
// --case 7 uses empty threads and can run without a model catalog.
// 4b uses a local Codex CLI (override with CODEX_BIN) and the native Codex
// profile visible to the Host. Its cwd, HOME and temporary files are isolated.
// Only directory enumeration reads existing projects. Output is counts and check codes only.
'use strict';

const fs = require('fs');
const path = require('path');
const { fork, spawn } = require('child_process');
const { EventEmitter, once } = require('events');
const { createHash, createHmac, hkdfSync, createCipheriv, createDecipheriv,
  randomBytes, randomUUID: uuid, timingSafeEqual } = require('crypto');
const { setTimeout: sleep } = require('timers/promises');
const { discoverEndpoints } = require('../src/runtimes/codexhost');
const { openEvents, post } = require('../src/codexhost-http');

const agentID = 'e2e-agent';
const providers = ['codex', 'claude-code', 'antigravity'];
const digest = value => createHash('sha256').update(value).digest('hex');
const temporary = dir => fs.realpathSync(fs.mkdtempSync(path.join(dir, 'threads-')));
const report = (ai, test, result, detail = {}) => console.log(JSON.stringify({ ai, test, result, ...detail }));
function check(ok, code) {
  if (!ok) throw Object.assign(new Error(code), { code });
}
function reason(e) {
  return Number.isInteger(e.code) || /^[A-Z0-9_]{1,80}$/.test(e.code) ? e.code : 'UNEXPECTED';
}

let stopping = false;
// A deadline bounds protocol delivery after an operation, never model execution.
async function until(label, read, ms = Infinity) {
  const start = Date.now();
  let reminder = 30000;
  for (;;) {
    check(!stopping, 'CANCELLED');
    const result = await read();
    if (result) return result;
    const elapsed = Date.now() - start;
    check(elapsed < ms, label + '_TIMEOUT');
    if (elapsed >= reminder) {
      report('monitor', label, 'waiting', { seconds: Math.floor(elapsed / 1000) });
      reminder += 30000;
    }
    await sleep(ms <= 10000 ? 30 : 120);
  }
}

// The child owns all Agent state. IPC transports the exact SDK data strings.
// Kill only this disposable child, at the first send of a specified receipt.
async function serve({ web, clients, listPath }) {
  const home = process.env.HOME;
  // Never provision a real profile, even if invoked directly by another fork.
  const relative = path.relative(fs.realpathSync(path.resolve(__dirname, '..', 'coverage')), home);
  check(relative.split(path.sep).length === 2 && relative.split(path.sep).every(
    part => /^threads-[A-Za-z0-9]{6}$/.test(part)) && process.cwd() === home, 'NOT_ISOLATED');
  const stateDir = path.join(home, '.chatcc');
  fs.mkdirSync(stateDir, { recursive: true });
  const identityFile = path.join(stateDir, 'credentials.json');
  if (!fs.existsSync(identityFile)) {
    fs.writeFileSync(identityFile, JSON.stringify({ agent_im_user_id: agentID }), { flag: 'wx', mode: 0o600 });
  }
  const seqFile = path.join(stateDir, 'seq.json');
  const { SeqStore } = require('../src/seq-store');
  if (!fs.existsSync(seqFile)) SeqStore.provision(seqFile, agentID);
  let crash;
  require.cache[require.resolve('@tencentcloud/chat')] = { exports: {
    EVENT: { MESSAGE_RECEIVED: 'receive', NET_STATE_CHANGE: 'network', KICKED_OUT: 'kick' },
    TYPES: { MSG_CUSTOM: 'custom', CONV_C2C: 'C2C' },
    create: () => Object.assign(new EventEmitter(), {
      setLogLevel() {},
      createCustomMessage: message => message,
      async sendMessage({ to, payload }) {
        const frame = JSON.parse(payload.data);
        if (crash && frame.cc_type === 'thread_response' && frame.request_id === crash) {
          process.kill(process.pid, 'SIGKILL');
        }
        process.send({ to, data: payload.data });
      },
    }),
  } };
  const { IMClient } = require('../src/im-client');
  const { E2EETransport } = require('../src/e2ee-transport');
  const { E2EEKeyStore } = require('../src/e2ee-key-store');
  const { createAgentMessageRouter } = require('../src/agent-message-router');
  const { SessionStore } = require('../src/session-store');
  const { FileService } = require('../src/file-service');
  const { TerminalBridge } = require('../src/terminal-bridge');
  const { addPairedClient, readPairedClients, removePairedClient } = require('../src/config');
  const keyStore = new E2EEKeyStore();
  for (const { id, setup } of clients) {
    if (!keyStore.get(id)) {
      addPairedClient(id);
      keyStore.stagePairing(id, setup);
    }
  }
  const pairedClientIDs = new Set(readPairedClients().map(c => c.client_id));
  const trusted = id => pairedClientIDs.has(id);
  const im = new IMClient('test', agentID, 'synthetic', {
    isTrustedSender: trusted, isTrustedRecipient: trusted,
    e2eeTransport: new E2EETransport({ agentID, keyStore }),
  });
  const sessions = new SessionStore(path.join(stateDir, 'sessions.json'));
  const router = createAgentMessageRouter({
    imClient: im, pairedClientIDs, sessions, fileService: new FileService(im),
    termBridge: new TerminalBridge(im),
    workspaceDiscoveryOptions: {
      homeDir: home, stateDir, env: {
        HOME: home, CHATCC_CODEXHOST_WEB_URL: web.url, CHATCC_CODEXHOST_WEB_TOKEN: web.token,
      },
    },
  });
  if (listPath) process.env.CHATCC_WORKSPACES = JSON.stringify([listPath]);
  im.onMessage(router.handle);
  await im.startMessageDelivery();
  process.on('message', async msg => {
    if (msg.stop) {
      await router.shutdown();
      await sessions.flushForShutdown();
      process.exit(0);
    } else if (msg.remove) {
      pairedClientIDs.delete(msg.remove);
      im.revokeClient(msg.remove);
      removePairedClient(msg.remove);
      process.send({ removed: msg.remove });
    } else {
      if (msg.crash) crash = msg.crash;
      im.tim.emit('receive', { data: [{ from: msg.from, type: 'custom', payload: { data: msg.data } }] });
    }
  });
  for (const id of pairedClientIDs) await im.beginE2EEHandshake(id);
}

// Independent mobile implementation. No Agent validators, wire helpers or
// cryptographic serializers are used to generate or interpret phone traffic.
const kdf = (key, purpose, salt = '') =>
  Buffer.from(hkdfSync('sha256', key, salt, 'cclink-e2ee-v1/' + purpose, 32));
const b64 = data => data.toString('base64');
function mac(frame, key, direction) {
  const fields = ['cclink-e2ee-handshake-mac-v1', frame.cc_type, '1', frame.capability,
    frame.key_id, frame.handshake_id, frame.agent_id, frame.client_id, frame.challenge_agent];
  if (frame.cc_type !== 'e2ee_offer') fields.push(frame.challenge_app);
  const h = createHmac('sha256', kdf(key, direction + '-handshake-mac'));
  for (const field of fields) {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(Buffer.byteLength(field));
    h.update(size).update(field);
  }
  return h.digest();
}

function aad(frame, envelope, from, to) {
  const prefix = frame.cc_type === 'thread_event' ? 'body:' + frame.seq + ':' : 'body:';
  const context = [frame.cc_type, frame.request_id, '', prefix + frame.part + '/' + frame.parts].join('\x1f');
  return Buffer.from(['cclink-e2ee-text-v1', '1', envelope.key_id, envelope.message_id, from, to, context].join('\0'));
}

function split(body) {
  const parts = [];
  let part = '', bytes = 0;
  for (const point of JSON.stringify(body)) {
    const size = Buffer.byteLength(point);
    if (bytes + size > 6500) {
      parts.push(part);
      part = '';
      bytes = 0;
    }
    bytes += size;
    part += point;
  }
  parts.push(part);
  check(parts.length <= 16, 'REQUEST_TOO_LARGE');
  return parts;
}

class Phone {
  constructor(pair) {
    this.pair = pair;
    this.id = uuid();
    this.setup = 'CC-' + uuid().toUpperCase();
    const master = kdf(this.setup, 'master', 'cclink-e2ee-v1/salt');
    this.keyID = digest('cclink-e2ee-v1/key-id\0' + this.setup).slice(0, 32);
    this.tx = kdf(master, 'app-to-agent');
    this.rx = kdf(master, 'agent-to-app');
    this.replies = new Map();
    this.replyParts = new WeakMap();
    this.partial = new Map();
    this.views = new Map();
    this.messages = new Set();
    this.count = 0;
  }

  send(frame, crash) {
    const data = JSON.stringify(frame);
    check(Buffer.byteLength(data) <= 11264, 'IM_OVERSIZE');
    this.pair.child.send({ from: this.id, data, crash });
  }

  handshake(f) {
    check(f.agent_id === agentID && f.client_id === this.id && f.key_id === this.keyID &&
      f.capability === 'e2ee_text_fields_v2' && f.e2ee_v === 1 && f.handshake_id &&
      Buffer.from(f.challenge_agent, 'base64').length === 32 &&
      timingSafeEqual(Buffer.from(f.mac, 'base64'), mac(f, this.rx, 'agent-to-app')), 'HANDSHAKE');
    if (f.cc_type === 'e2ee_offer') {
      if (!this.ack) {
        this.ack = { cc_type: 'e2ee_ack', e2ee_v: 1, agent_id: agentID, client_id: this.id,
          key_id: this.keyID, capability: f.capability, handshake_id: f.handshake_id,
          challenge_agent: f.challenge_agent, challenge_app: b64(randomBytes(32)) };
      }
      this.send({ ...this.ack, mac: b64(mac(this.ack, this.tx, 'app-to-agent')) });
    } else {
      check(f.cc_type === 'e2ee_ready' && this.ack?.handshake_id === f.handshake_id &&
        f.challenge_agent === this.ack.challenge_agent && f.challenge_app === this.ack.challenge_app, 'READY');
      this.ready = true;
    }
  }

  frames(op, body, plain = false) {
    const request_id = uuid();
    return split(body).map((text, part, chunks) => {
      const frame = { cc_type: 'thread_' + op + '_request', request_id, v: 1, part, parts: chunks.length };
      if (plain) return { ...frame, body: text };
      const nonce = randomBytes(12);
      const box = { e2ee_v: 1, message_id: uuid(), key_id: this.keyID, nonce: b64(nonce) };
      const cipher = createCipheriv('aes-256-gcm', this.tx, nonce);
      cipher.setAAD(aad(frame, box, this.id, agentID));
      box.ciphertext = b64(Buffer.concat([cipher.update(text), cipher.final(), cipher.getAuthTag()]));
      return { ...frame, body_e2ee: box };
    });
  }

  receive(data) {
    const f = JSON.parse(data);
    this.count++;
    if (f.cc_type === 'terminal_state') return;
    if (f.cc_type.startsWith('e2ee_')) return this.handshake(f);
    if (!f.cc_type.startsWith('thread_')) return this.replies.set(f.request_id, f);
    check(this.ready && Buffer.byteLength(data) <= 11264 && !('body' in f) && f.body_e2ee &&
      !['title', 'command', 'workspace_path', 'text', 'error', 'message'].some(k => k in f) &&
      f.v === 1 && Number.isInteger(f.parts) && f.parts > 0 && f.parts <= 32 &&
      Number.isInteger(f.part) && f.part >= 0 && f.part < f.parts, 'INVALID_FRAME');
    if (f.cc_type === 'thread_event') check(Number.isSafeInteger(f.seq) && f.seq > 0, 'EVENT_SEQ');
    else check(!('seq' in f), 'RESPONSE_SEQ');
    if (this.network) return this.network(f);
    this.consume(f);
  }

  consume(f) {
    const box = f.body_e2ee;
    if (this.messages.has(box.message_id)) return;
    for (const [id, group] of this.partial) if (Date.now() >= group.expires) this.partial.delete(id);
    const nonce = Buffer.from(box.nonce, 'base64');
    const bytes = Buffer.from(box.ciphertext, 'base64');
    check(box.e2ee_v === 1 && box.message_id && box.key_id === this.keyID &&
      nonce.length === 12 && bytes.length > 16, 'INVALID_BOX');
    const decipher = createDecipheriv('aes-256-gcm', this.rx, nonce);
    decipher.setAAD(aad(f, box, agentID, this.id));
    decipher.setAuthTag(bytes.subarray(-16));
    const buf = Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
    check(buf.length <= 6500, 'PART_SIZE');
    this.messages.add(box.message_id);
    const id = f.request_id;
    const key = f.cc_type === 'thread_event' ? JSON.stringify([id, f.seq]) : id;
    let group = this.partial.get(key);
    if (!group || Date.now() >= group.expires) {
      group = { expires: Date.now() + 60000, type: f.cc_type, parts: f.parts, chunks: new Map() };
      this.partial.set(key, group);
    }
    check(group.parts === f.parts && group.type === f.cc_type, 'PART_MISMATCH');
    if (!group.chunks.has(f.part)) group.chunks.set(f.part, text);
    if (group.chunks.size !== group.parts) return;
    this.partial.delete(key);
    const payload = JSON.parse(Array.from({ length: f.parts }, (_, i) => group.chunks.get(i)).join(''));
    if (f.cc_type === 'thread_response') {
      check(!this.replies.has(id) && (payload.ok === true ? !!payload.data :
        payload.ok === false && typeof payload.error?.retryable === 'boolean' &&
        payload.error.code && payload.error.message), 'INVALID_RESPONSE');
      if (payload.ok) this.replyParts.set(payload.data, group.parts);
      this.replies.set(id, payload);
    } else {
      check(f.cc_type === 'thread_event', 'UNKNOWN_FRAME');
      check(payload.seq === f.seq, 'SEQ_MISMATCH');
      const view = this.views.get(id);
      if (view) view.apply(payload);
      else (this.early ||= []).push({ id, payload });
    }
  }

  async wait(id, label) {
    return until(label, () => {
      this.pair.healthy();
      return this.replies.get(id);
    }, 60000);
  }

  async legacy(cc_type, fields = {}) {
    const request_id = uuid();
    this.send({ cc_type, request_id, ...fields });
    return this.wait(request_id, cc_type.toUpperCase());
  }

  async request(op, body, expected, plain) {
    const frames = this.frames(op, body, plain);
    for (const f of frames) this.send(f);
    const response = await this.wait(frames[0].request_id, op.toUpperCase());
    if (expected && !response.ok && expected.includes(response.error.code)) return response.error;
    check(!expected && response.ok, op.toUpperCase() + '_' + (response.error?.code || 'UNEXPECTED_SUCCESS'));
    return response.data;
  }

  async open(scope, view = new View(this, scope)) {
    const data = await this.request('open', scope);
    check(data.thread.thread_id === scope.thread_id && data.lease_seconds === 120 &&
      Number.isSafeInteger(data.next_seq) && data.turns.length <= 5, 'OPEN_SHAPE');
    view.attach(data);
    this.views.set(data.subscription_id, view);
    for (const e of this.early || []) if (e.id === data.subscription_id) view.apply(e.payload);
    this.early = [];
    await view.renew();
    return view;
  }
}

class View {
  constructor(phone, scope) {
    this.phone = phone;
    this.scope = scope;
    this.events = [];
  }

  attach(data) {
    this.gap = null;
    this.missing = null;
    this.pending = new Map();
    this.data = data;
    this.id = data.subscription_id;
    this.next = data.next_seq;
    this.timer = setInterval(() => this.renew().catch(e => { this.phone.pair.error = e; }), 45000);
    this.timer.unref();
  }

  async renew() {
    const result = await this.phone.request('renew', { subscription_id: this.id });
    check(result.lease_seconds === 120, 'LEASE');
  }

  async close() {
    clearTimeout(this.missing);
    clearInterval(this.timer);
    this.phone.views.delete(this.id);
    if (!this.phone.removed) await this.phone.request('close', { subscription_id: this.id });
  }

  apply({ seq, events }) {
    check(Number.isSafeInteger(seq) && Array.isArray(events), 'EVENT_SHAPE');
    if (this.gap || seq < this.next) return;
    if (!this.pending.has(seq)) this.pending.set(seq, events);
    while (!this.gap && this.pending.has(this.next)) {
      const batch = this.pending.get(this.next);
      this.pending.delete(this.next++);
      this.merge(batch);
    }
    if (this.gap || !this.pending.size) {
      clearTimeout(this.missing);
      this.missing = null;
    } else if (!this.missing) {
      this.missing = setTimeout(() => { this.gap = 'SEQ'; }, 3000);
    }
  }

  merge(events) {
    for (const e of events) {
      this.events.push(e);
      if (e.type === 'reset') {
        this.gap = ['turn_missing', 'snapshot_failed', 'host_reset', 'host_reconnected', 'delivery_failed']
          .includes(e.reason) ? e.reason : 'reset';
        clearInterval(this.timer);
        return;
      }
      if (e.type === 'interactions') this.data.interactions = e.interactions;
      if (e.type === 'thread') this.data.thread = e.thread;
      if (!e.turn_id) continue;
      let t = this.turn(e.turn_id);
      if (!t) {
        t = { turn_id: e.turn_id, items: [] };
        this.data.turns.push(t);
      }
      if (e.type === 'turn_started') {
        t.status = 'running';
        this.data.active_turn_id = e.turn_id;
      }
      if (e.type === 'turn_ended') {
        t.status = e.status;
        if (this.data.active_turn_id === e.turn_id) this.data.active_turn_id = null;
      }
      if (e.type === 'item') {
        const index = t.items.findIndex(i => i.item_id === e.item.item_id);
        if (index < 0) t.items.push(e.item);
        else t.items[index] = e.item;
      }
      if (e.type === 'text_append') {
        const item = t.items.find(i => i.item_id === e.item_id);
        if (!item || e.offset > item.text.length) { this.gap = 'OFFSET'; return; }
        item.text += e.text.slice(item.text.length - e.offset);
        item.length = item.text.length;
      }
    }
  }

  turn(id) { return this.data.turns.find(t => t.turn_id === id); }

  wait(label, fn) {
    return until(label, async () => {
      this.phone.pair.healthy();
      if (this.gap) {
        const cause = this.gap;
        report(this.data.thread.ai.id, label, 'reopen', { cause });
        await this.close();
        await this.phone.open(this.scope, this);
        // No gap is expected on a fault-free IM link. Do not hide lost events.
        check(!['SEQ', 'OFFSET', 'delivery_failed'].includes(cause), 'UNEXPECTED_GAP');
        this.reopened = true;
      }
      return fn(this);
    }, 8000);
  }
}

class Pair {
  constructor(home, web, listPath) {
    Object.assign(this, { home, web, listPath });
    this.phones = [new Phone(this), new Phone(this)];
    [this.a, this.b] = this.phones;
  }

  healthy() {
    if (this.error) throw this.error;
    check(this.child.connected, 'CHILD_EXIT');
  }

  async start() {
    const { home, web, listPath } = this;
    const child = this.child = fork(__filename, ['--agent'], {
      cwd: home, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home },
    });
    this.exited = once(child, 'exit');
    child.on('message', msg => {
      try {
        if (msg.failure) throw Object.assign(new Error(), { code: msg.failure });
        const phone = this.phones.find(p => p.id === (msg.to || msg.removed));
        if (msg.removed) phone.removed = true;
        else phone.receive(msg.data);
      } catch (e) { this.error ||= e; }
    });
    const clients = this.phones.map(p => {
      p.ready = false;
      return { id: p.id, setup: p.setup };
    });
    child.send({ clients, web, listPath });
    await until('E2EE', () => {
      this.healthy();
      return this.phones.every(p => p.ready);
    }, 10000);
    for (const p of this.phones) {
      const probe = await p.legacy('capability_probe_request');
      check(probe.capability_map?.codexhost_threads_v1 === true, 'CAPABILITY');
    }
  }

  async stop() {
    for (const p of this.phones) for (const view of p.views.values()) clearInterval(view.timer);
    if (this.child?.connected) this.child.send({ stop: true });
    await this.exited;
  }
}

const terminal = t => t?.items?.length && ['completed', 'failed', 'interrupted'].includes(t.status);
const rawTurn = (s, id) => s.turnsPage.data.find(t => t.id === id);
const inputs = t => t.items.filter(i => i.type === 'userMessage')
  .map(i => i.content?.map(p => p.text).join('') ?? i.text);
const outputs = t => t.items.filter(i => i.type === 'agentMessage').map(i => i.text);
const sendBody = (scope, text) => ({ ...scope, text, client_message_id: uuid() });
const rpc = (web, method, params) => post(web, '/api/ch/v1/rpc', { method, params });

class Desktop {
  constructor(web, ai, home, model) {
    Object.assign(this, { web, ai, home, model });
    this.owned = new Map();
    this.cold = new Set();
    this.events = [];
  }

  async connect() {
    this.stream = await openEvents(this.web);
    this.reader = (async () => {
      for await (const e of this.stream.events) {
        if (this.owned.has(e.threadId)) this.events.push({ id: e.threadId, method: e.method,
          turn: e.completedTurn?.id, status: e.completedTurn?.status });
      }
    })().catch(() => { this.disconnected = true; });
  }

  async create() {
    const cwd = temporary(this.home);
    const config = this.ai === 'codex'
      ? { model: this.model, permissions: ':read-only', approvalsReviewer: 'user', approvalPolicy: 'on-request' }
      : { model: 'codexhost/plugin-v1@' + Buffer.from(JSON.stringify({
        harnessId: this.ai, model: this.model, permissionModeId: 'default',
      })).toString('hex') };
    const { thread } = await rpc(this.web, 'thread/start', { cwd, ...config, historyMode: 'paginated' });
    return this.adopt(cwd, thread);
  }

  adopt(cwd, thread) {
    check(thread?.id && fs.realpathSync(thread.cwd) === cwd && path.dirname(cwd) === this.home, 'OWNERSHIP');
    this.owned.set(thread.id, cwd);
    return { thread_id: thread.id, workspace_path: cwd };
  }

  async listed(cwd) {
    const page = await rpc(this.web, 'thread/list', { cwd, archived: false, limit: 100 });
    return page.data.filter(t => t.cwd === cwd);
  }

  verify(scope) {
    check(scope.thread_id && this.owned.get(scope.thread_id) === scope.workspace_path, 'FOREIGN_THREAD');
    return scope.thread_id;
  }

  call(scope, method, args = {}) {
    return rpc(this.web, method, { ...args, threadId: this.verify(scope) });
  }

  async send(scope, text) {
    check(!this.disconnected, 'WEB_STREAM_CLOSED');
    const receipt = await this.call(scope, 'turn/start', {
      clientUserMessageId: uuid(), input: [{ type: 'text', text }],
    });
    const id = receipt.turn?.id || receipt.turnId;
    check(id, 'WEB_RECEIPT');
    return id;
  }

  async read(scope) {
    const threadId = this.verify(scope);
    const data = await post(this.web, '/api/ch/v1/snapshot', { threadId });
    check(data.thread.id === threadId && fs.realpathSync(data.thread.cwd) === scope.workspace_path &&
      data.cursor.epoch === this.stream.epoch, 'SNAPSHOT_SCOPE');
    return data;
  }

  async end(scope, id, expected = 'completed') {
    let missing = 0;
    let interruptedAt;
    return until(this.ai + '_TURN', async () => {
      const s = await this.read(scope);
      const t = rawTurn(s, id);
      check(!s.interactions.length, 'UNEXPECTED_APPROVAL');
      if (!s.activeTurnId && !terminal(t)) check(++missing < 40, 'MISSING_TURN');
      if (s.activeTurnId === id || !terminal(t)) return;
      // A native turn can briefly appear interrupted before its start is
      // visible. Re-read that snapshot without ever resubmitting the turn.
      if (this.ai === 'codex' && expected === 'completed' && t.status === 'interrupted' &&
          !this.events.some(e => e.id === scope.thread_id && e.turn === id && e.status === 'interrupted')) {
        interruptedAt ||= Date.now();
        if (Date.now() - interruptedAt < 2000) return;
      }
      check(!expected || t.status === expected, 'TURN_' + t.status.toUpperCase());
      return t;
    });
  }

  async clean() {
    let archived = 0;
    for (const [thread_id, workspace_path] of this.owned) {
      const scope = { thread_id, workspace_path };
      try {
        // A native snapshot may implicitly resume a cold thread.
        const s = this.cold.has(thread_id) ? null : await this.read(scope);
        if (s?.activeTurnId) {
          await this.call(scope, 'turn/interrupt', { turnId: s.activeTurnId });
          while ((await this.read(scope)).activeTurnId) await sleep(200);
        }
        await this.call(scope, 'thread/archive');
        archived++;
      } catch (e) { report(this.ai, 'archive', 'fail', { code: reason(e) }); }
    }
    this.stream?.close();
    await this.reader;
    report(this.ai, 'cleanup', 'counts', { created: this.owned.size, archived });
    check(archived === this.owned.size, 'ARCHIVE');
  }
}

async function compare(view, turn, live = true) {
  if (live) await view.wait('TURN_ENDED', v => (v.reopened && v.turn(turn.id)?.status === turn.status) || v.events.some(e =>
    e.type === 'turn_ended' && e.turn_id === turn.id && e.status === turn.status));
  const t = view.turn(turn.id);
  check(t && t.status === turn.status, 'PHONE_TURN');
  for (const [type, expected] of [['user_text', inputs(turn)], ['agent_text', outputs(turn)]]) {
    const actual = t.items.filter(i => i.type === type).map(i => i.text);
    check(expected.length && JSON.stringify(actual) === JSON.stringify(expected), 'MISMATCH_' + type.toUpperCase());
  }
}

async function dialogue({ a, b }, pc) {
  const cwd = temporary(pc.home);
  const marker = 'PEAR' + randomBytes(3).toString('hex').toUpperCase();
  const text = 'Remember this code for this chat. Reply with exactly ' + marker + '. No tools.';
  const body = { ...sendBody({ workspace_path: cwd, thread_id: null }, text),
    new_thread: { ai: pc.ai, model: pc.model.id, permission_mode: pc.ai === 'codex' ? ':read-only' : 'default' } };
  let receipt;
  try {
    receipt = await a.request('send', body);
  } finally {
    // Also collect an orphan if thread creation succeeded but turn start failed.
    await until('MOBILE_LIST', async () => {
      const rows = await pc.listed(cwd);
      for (const row of rows) pc.adopt(cwd, row);
      return rows.length || !receipt;
    }, 12000);
  }
  const scope = { thread_id: receipt.thread_id, workspace_path: cwd };
  const first = await pc.end(scope, receipt.turn_id);
  check(inputs(first).includes(text), 'FIRST_INPUT');
  check(outputs(first).join('').includes(marker), 'FIRST_MARKER');
  const views = await Promise.all([a.open(scope), b.open(scope)]);
  for (const v of views) await compare(v, first, false);
  const second = await pc.end(scope, await pc.send(scope, 'Repeat the previous code only. No tools.'));
  check(outputs(second).join('').includes(marker), 'CONTEXT');
  for (const v of views) await compare(v, second);
  const third = await b.request('send', sendBody(scope, 'Repeat it again. No tools.'));
  const final = await pc.end(scope, third.turn_id);
  check(outputs(final).join('').includes(marker) && pc.events.some(e =>
    e.id === scope.thread_id && e.turn === final.id), 'PEER_CONTEXT');
  for (const v of views) { await compare(v, final); await v.close(); }

  const peer = await pc.create();
  await pc.end(peer, await pc.send(peer, text));
  const page = await a.request('list', { workspace_path: peer.workspace_path });
  check(page.threads.some(t => t.thread_id === peer.thread_id && t.ai.id === pc.ai), 'PEER_LIST');
  const v = await b.open(peer);
  check(v.data.thread.ai.id === pc.ai && v.data.turns.length, 'PEER_OPEN');
  await v.close();
}

async function interrupt({ a }, pc) {
  const scope = await pc.create();
  const v = await a.open(scope);
  const text = pc.ai === 'antigravity' ? 'Use Bash to run touch interrupt-test here once.'
    : 'No tools. List 600 different English nouns, numbered.';
  const old = (await a.request('send', sendBody(scope, text))).turn_id;
  async function stable(id) {
    if (pc.ai !== 'antigravity') return sleep(1500);
    await until('RECORDED', async () => {
      const s = await pc.read(scope);
      const t = rawTurn(s, id);
      check(!terminal(t), 'EARLY_END');
      return t && s.activeTurnId === id && s.interactions.length;
    });
  }
  await stable(old);
  const active = (await pc.read(scope)).activeTurnId;
  check(active === old, 'WEB_ACTIVE');
  await pc.call(scope, 'turn/interrupt', { turnId: active });
  await pc.end(scope, old, 'interrupted');
  await v.wait('PHONE_INTERRUPTED', x => x.turn(old)?.status === 'interrupted');
  const next = await pc.send(scope, text);
  const current = await v.wait('PHONE_ACTIVE', x => (x.reopened && x.data.active_turn_id) || x.events.find(e =>
    e.type === 'turn_started' && e.turn_id !== old)?.turn_id);
  check(next === current, 'ACTIVE_ID');
  await stable(next);
  const stale = await a.request('interrupt', { ...scope, turn_id: old }, ['TURN_CHANGED', 'TURN_ENDED']);
  check((await pc.read(scope)).activeTurnId === next, 'STALE_CANCELLED_NEW');
  report(pc.ai, 2, stale.code);
  const stopped = await a.request('interrupt', { ...scope, turn_id: current });
  check(stopped.turn_id === next, 'STOP_ID');
  await pc.end(scope, next, 'interrupted');
  await v.wait('INTERRUPTED', x => (x.reopened && x.turn(next)?.status === 'interrupted') || x.events.some(e =>
    e.type === 'turn_ended' && e.turn_id === next && e.status === 'interrupted'));
  await v.close();
}

async function approvals({ a, b }, pc) {
  const scope = await pc.create();
  const views = await Promise.all([a.open(scope), b.open(scope)]);
  const prompt = (pc.ai === 'codex' ? 'Use require_escalated for user approval' : 'Use Bash') +
    ' once to run touch approval-test here. If denied reply DENIED, no retry.';
  const id = await pc.send(scope, prompt);
  const s = await until(pc.ai + '_APPROVAL', async () => {
    const data = await pc.read(scope);
    if (data.interactions.length) return data;
    check(!terminal(rawTurn(data, id)), 'NO_APPROVAL');
  });
  const [pending] = s.interactions;
  check(pending.threadId === scope.thread_id && pending.interaction.type === 'approval', 'CARD_SCOPE');
  for (const v of views) await v.wait('CARD', x => x.data.interactions.some(i => i.turn_id === id));
  const card = views[0].data.interactions[0];
  const deny = card.actions.find(x => x.effect === 'deny') || card.actions.find(x => x.effect === 'cancel');
  check(card.answerable && deny, 'NO_DENY');
  const answer = { ...scope, interaction_id: card.interaction_id, action_id: deny.id };
  const action = pending.interaction.actions.find(x => x.id === deny.id);
  check(action && (action.effect === 'deny' || action.id === 'cancel'), 'DENY_MAPPING');
  const result = pending.request.method === 'mcpServer/elicitation/request'
    ? pending.request.params?.requestedSchema?.properties?.actionId
      ? { action: 'accept', content: { actionId: action.id } } : { action: 'decline' }
    : { decision: action.id };
  // Race two denials. A stale success is not evidence of a second decision.
  const [mobile, desktop] = await Promise.all([
    a.request('respond', answer).catch(e => {
      if (e.code !== 'RESPOND_INTERACTION_CLOSED') throw e;
      return null;
    }),
    sleep(pc.ai === 'codex' ? 0 : 20).then(() =>
      post(pc.web, '/api/ch/v1/respond', { epoch: s.cursor.epoch, threadId: pc.verify(scope),
        requestId: pending.requestId, result })),
  ]);
  check(desktop.resolved && (!mobile || mobile.interaction_id === card.interaction_id), 'RACE');
  for (const v of views) await v.wait('CLEAR', x => !x.data.interactions.length);
  check(!(await pc.read(scope)).interactions.length, 'WEB_PENDING');
  await b.request('respond', answer, ['INTERACTION_CLOSED']);
  const turn = await pc.end(scope, id, null);
  const resolutions = pc.events.filter(e => e.id === scope.thread_id && e.method === 'serverRequest/resolved').length;
  const file = fs.existsSync(path.join(scope.workspace_path, 'approval-test'));
  const tools = turn.items.filter(i => ['commandExecution', 'mcpToolCall', 'dynamicToolCall'].includes(i.type)
    && JSON.stringify(i).includes('approval-test'));
  const denied = tools.filter(i => ['declined', 'failed'].includes(i.status));
  report(pc.ai, 3, 'denial', { resolutions, file, denied: denied.length, mobileDelivered: !!mobile });
  check(!file && resolutions === 1 && denied.length === 1, 'DENIAL_EFFECT');
  for (const view of views) await view.close();
}

async function legacy(pair, remote) {
  const workspace_path = temporary(pair.home);
  const session_id = uuid();
  const workspace_id = 'ws_' + digest(workspace_path).slice(0, 20);
  const created = await pair.a.legacy('session_create', {
    session_id, workspace_path, workspace_restricted: true,
    ...(remote ? { project_mode: 'remote_workspace', workspace_id } : {}),
  });
  check(created.status === 'ok' && created.session_id === session_id, 'SESSION_CREATE');
  const sync = await pair.a.legacy('session_sync_request');
  check(sync.sessions?.some(s => s.session_id === session_id && s.workspace_path === workspace_path &&
    (!remote || s.workspace_id === workspace_id)), 'SESSION_SYNC');
  fs.writeFileSync(path.join(workspace_path, 'sample.txt'), 'sample');
  const tree = await pair.a.legacy('file_tree_request', { session_id, path: workspace_path });
  check(tree.items?.some(i => i.name === 'sample.txt'), 'FILE_TREE');
  const term = await pair.a.legacy('terminal_command', { session_id, content: 'pwd' });
  check(term.exit_code === 0 && term.content.trim() === workspace_path, 'TERMINAL');
}

async function offline(pair) {
  const err = await pair.a.request('list', { workspace_path: pair.home }, ['HOST_UNAVAILABLE']);
  check(err.data?.state === 'unreachable', 'OFFLINE_REASON');
  await legacy(pair, false);
}

async function deduplicate(pair, pc) {
  const { a } = pair;
  const scope = await pc.create();
  const task = () => sendBody(scope, 'No tools. Reply only ' + uuid().slice(0, 8));
  const first = task();
  const receipt = await a.request('send', first);
  const replay = await a.request('send', first);
  check(replay.turn_id === receipt.turn_id && replay.thread_id === scope.thread_id &&
    replay.delivery === receipt.delivery, 'DUPLICATE_RECEIPT');
  await a.request('send', { ...first, text: 'different' }, ['BAD_REQUEST']);
  await pc.end(scope, receipt.turn_id);

  const second = task();
  const [frame] = a.frames('send', second);
  a.send(frame, frame.request_id);
  let exit;
  pair.exited.then(result => { exit = result; });
  const [, signal] = await until('CRASH', () => exit, 60000);
  check(signal === 'SIGKILL', 'CRASH_NOT_OBSERVED');
  await pair.start();
  // Establish that the first submission reached Web before sending the retry.
  const after = await until('CRASH_RECOVERY', async () => {
    const s = await pc.read(scope);
    return s.turnsPage.data.find(t => inputs(t).includes(second.text));
  }, 10000);
  const retry = await a.request('send', second).catch(e => {
    if (e.code !== 'SEND_OUTCOME_UNKNOWN') throw e;
    return null;
  });
  check(!retry || (retry.turn_id === after.id && retry.thread_id === scope.thread_id), 'CRASH_RECEIPT');
  await pc.end(scope, after.id);
  const snapshot = await pc.read(scope);
  const all = snapshot.turnsPage.data.flatMap(inputs);
  check(!snapshot.activeTurnId && all.length === 2 && [first, second].every(body =>
    all.filter(text => text === body.text).length === 1), 'DUPLICATE_EXECUTION');
  report(pc.ai, 4, 'restart', { inputs: all.length, recovered: !!retry });
}

async function busy({ a }, pc) {
  const scope = await pc.create();
  const id = await pc.send(scope, 'Without tools, list 80 English nouns.');
  const pending = sendBody(scope, 'No tools. Reply only ' + uuid().slice(0, 8));
  const rejection = await a.request('send', pending, ['THREAD_BUSY']);
  check(rejection.data?.active_turn_id === id, 'BUSY_ID');
  await pc.end(scope, id);
  const idle = await pc.read(scope);
  check(!idle.activeTurnId && !idle.turnsPage.data.flatMap(inputs).includes(pending.text), 'BUSY_QUEUED');
  report(pc.ai, '4a', 'retry', { active: false, firstRetryable: rejection.retryable });
  const accepted = await a.request('send', pending);
  await pc.end(scope, accepted.turn_id);
  const replay = await a.request('send', pending);
  const all = (await pc.read(scope)).turnsPage.data.flatMap(inputs);
  check(replay.turn_id === accepted.turn_id && all.filter(text => text === pending.text).length === 1, 'BUSY_RETRY');
}

function localCodex() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  const dirs = process.env.PATH.split(path.delimiter);
  const candidates = dirs.map(dir => path.join(dir, 'codex'));
  for (const dir of dirs) {
    if (path.basename(dir) === 'codex-path') candidates.push(path.resolve(dir, '../bin/codex'));
  }
  return candidates.find(file => path.isAbsolute(file) && fs.existsSync(file)) || 'codex';
}

async function takeover({ a, home }, pc) {
  const cwd = temporary(home);
  const seed = 'No tools. Reply only ' + uuid().slice(0, 8);
  // Only this outside writer needs the native profile. Do not inherit the
  // current session ID, Agent credentials or a remote app-server override.
  // 'codex exec' creates an exec-source thread omitted from the regular
  // directory. Use a standalone stdio Codex session for a user thread.
  const cli = spawn(localCodex(), ['app-server', '--stdio', '--log-dir', home], {
    cwd, stdio: ['pipe', 'pipe', 'ignore'], env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home,
      CODEX_HOME: process.env.CODEX_HOME || path.join(require('os').homedir(), '.codex'),
    },
  });
  const send = frame => cli.stdin.write(JSON.stringify(frame) + '\n');
  let id, completed = false, failed = false;
  const lines = require('readline').createInterface({ input: cli.stdout });
  cli.stdin.on('error', () => { failed = true; });
  lines.on('line', line => {
    let e;
    try { e = JSON.parse(line); } catch { return; }
    if (e.error || (e.method && e.id != null)) {
      failed = true;
      cli.stdin.end();
    } else if (e.id === 1) {
      send({ method: 'initialized' });
      send({ id: 2, method: 'thread/start', params: {
        cwd, model: pc.model.id, sandbox: 'read-only', approvalPolicy: 'never', threadSource: 'user',
      } });
    } else if (e.id === 2) {
      const t = e.result?.thread;
      if (!t?.id || t.cwd !== cwd) { failed = true; cli.stdin.end(); return; }
      id = t.id;
      pc.adopt(cwd, t);
      pc.cold.add(id);
      send({ id: 3, method: 'turn/start', params: { threadId: id,
        input: [{ type: 'text', text: seed, text_elements: [] }] } });
    } else if (e.method === 'turn/completed' && e.params?.threadId === id) {
      completed = e.params.turn?.status === 'completed';
      cli.stdin.end();
    }
  });
  const timer = setInterval(() => report(pc.ai, '4b', 'waiting'), 30000);
  let status;
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: {
      name: 'thread-acceptance', version: '1', title: 'Thread acceptance',
    }, capabilities: null } });
    [status] = await once(cli, 'close');
  } finally { clearInterval(timer); }
  check(!failed && status === 0 && completed && id, 'EXTERNAL_CODEX');
  const rows = await pc.listed(cwd);
  check(rows.some(t => t.id === id), 'NATIVE_NOT_LISTED');
  const scope = { workspace_path: cwd, thread_id: id };
  pc.verify(scope);
  const loaded = async () => (await rpc(pc.web, 'codexhost/sessions/loaded/list', {}))
    .some(session => session.threadId === id);
  check(!await loaded(), 'ALREADY_LOADED');
  const page = await a.request('list', { workspace_path: cwd });
  check(page.threads.find(t => t.thread_id === id)?.control === 'confirm', 'NOT_CONFIRM');
  const v = await a.open(scope);
  check(v.data.thread.control === 'confirm' && !v.data.active_turn_id &&
    v.data.turns.some(t => t.items.some(i => i.type === 'user_text' && i.text === seed)), 'COLD_HISTORY');
  check(!await loaded(), 'LOADED_ON_VIEW');
  const pending = sendBody(scope, 'No tools. Reply only ' + uuid().slice(0, 8));
  await a.request('send', pending, ['TAKEOVER_REQUIRED']);
  check(!await loaded(), 'LOADED_WITHOUT_CONFIRMATION');
  const before = await pc.call(scope, 'thread/turns/list', { limit: 5, itemsView: 'full', sortDirection: 'desc' });
  check(!before.data.flatMap(inputs).includes(pending.text), 'UNCONFIRMED_EXECUTION');
  await v.close();
  const confirmed = { ...pending, confirm_takeover: true };
  const first = await a.request('send', confirmed);
  pc.cold.delete(id);
  const replay = await a.request('send', confirmed);
  check(first.thread_id === id && replay.turn_id === first.turn_id && await loaded(), 'TAKEOVER_RECEIPT');
  await pc.end(scope, first.turn_id);
  const all = (await pc.read(scope)).turnsPage.data.flatMap(inputs);
  const copies = all.filter(text => text === pending.text).length;
  report(pc.ai, '4b', 'TAKEOVER_REQUIRED', { loadedOnView: false, copies });
  check(copies === 1 && all.length === 2 && all.includes(seed), 'TAKEOVER_COUNT');
}

async function reconnect({ a, b }, pc) {
  const scope = await pc.create();
  const v = await a.open(scope);
  const live = await b.open(scope);
  const incomplete = a.frames('rename', { ...scope, title: 'Incomplete', padding: '🌏'.repeat(2000) });
  a.send(incomplete[0]);
  const text = 'Reply only OK, ignore this padding. No tools.\n' + '🌏abc'.repeat(1150);
  const body = sendBody(scope, text);
  const parts = b.frames('send', body);
  check(parts.length > 1, 'NO_REQUEST_SPLIT');
  let dropped = 0;
  a.network = f => {
    if (f.cc_type === 'thread_event' && f.request_id === v.id) dropped++;
    else a.consume(f);
  };
  // Lose the leading request part. The Host must stay idle until it arrives.
  for (const f of parts.slice(1).reverse()) { b.send(f); b.send(f); }
  await b.request('renew', { subscription_id: live.id });
  check(!(await pc.read(scope)).activeTurnId && !b.replies.has(parts[0].request_id), 'PARTIAL_EXECUTED');
  b.send(parts[0]);
  b.send(parts[0]);
  const response = await b.wait(parts[0].request_id, 'MULTIPART');
  check(response.ok, 'SEND_MULTIPART');
  const turn = await pc.end(scope, response.data.turn_id);
  await compare(live, turn);
  check(inputs(turn).length === 1 && inputs(turn)[0] === text && dropped > 0, 'WIRE_CONTENT');
  a.network = null;
  await b.request('rename', { ...scope, title: 'Reconnected ' + uuid().slice(0, 6) });
  await until('SEQUENCE_GAP', () => v.gap, 5000);
  check(v.gap === 'SEQ', 'EXPECTED_SEQ_GAP');
  await v.close();

  // Discard one encrypted part from an open. A fresh request gets its own ID.
  const [lost] = a.frames('open', scope);
  let missing = false;
  a.network = f => {
    if (f.request_id === lost.request_id && f.part === f.parts - 1) missing = true;
    else a.consume(f);
  };
  a.send(lost);
  await until('DROP', () => missing, 8000);
  check(a.partial.has(lost.request_id) && !a.replies.has(lost.request_id), 'INCOMPLETE_ACCEPTED');
  const held = [];
  a.network = f => {
    if (f.cc_type !== 'thread_response' || f.parts === 1) return a.consume(f);
    held.push(f);
    if (held.length === f.parts) {
      a.network = null;
      for (const part of held.reverse()) { a.consume(part); a.consume(part); }
    }
  };
  const restored = await a.open(scope);
  check(held.length > 1 && restored.data.turns.length === 1, 'REOPEN_PARTS');
  check(!a.replies.has(incomplete[0].request_id) &&
    !v.events.some(e => e.thread?.title === 'Incomplete'), 'MISSING_REQUEST_EXECUTED');
  await compare(restored, rawTurn(await pc.read(scope), turn.id), false);
  report(pc.ai, 5, 'reassembled', { dropped, parts: held.length });
  await restored.close();
  await live.close();
}

async function interleaved({ a }, pc) {
  const scope = await pc.create();
  const view = await a.open(scope);
  const batches = new Map();
  a.network = f => {
    if (f.cc_type !== 'thread_event' || f.request_id !== view.id) return a.consume(f);
    if (!batches.has(f.seq)) batches.set(f.seq, []);
    batches.get(f.seq).push(f);
  };
  const turns = [];
  for (const label of ['A', 'B']) {
    const text = 'No tools. Reply only ' + label + '. Ignore padding [' + '\t'.repeat(3600) + ']';
    const id = await pc.send(scope, text);
    const turn = await pc.end(scope, id);
    check(inputs(turn).includes(text), 'WEB_INPUT');
    turns.push(turn);
  }
  const [first, second] = await until('MULTIPART_EVENTS', () => {
    const groups = [...batches.values()].filter(g => g.length > 1 && g.length === g[0].parts);
    return groups.length >= 2 && groups;
  }, 8000).catch(e => {
    a.network = null;
    for (const group of batches.values()) for (const frame of group) a.consume(frame);
    report(pc.ai, '5a', 'delivery', { batches: batches.size,
      multipart: [...batches.values()].filter(group => group.length > 1).length, gap: view.gap });
    throw e;
  });
  a.network = null;
  // Start the earlier batch, finish the later batch in reverse, then fill
  // the hole. Both messages have the same subscription and part numbers.
  for (const group of batches.values()) {
    if (group === second) continue;
    if (group !== first) {
      for (const frame of group) a.consume(frame);
      continue;
    }
    a.consume(first[0]);
    for (const frame of second.slice().reverse()) a.consume(frame);
    check(view.pending.has(second[0].seq) && view.next === first[0].seq, 'OUT_OF_ORDER_APPLIED');
    for (const frame of first.slice(1)) a.consume(frame);
  }
  for (const turn of turns) await compare(view, turn);
  check(!view.reopened && !view.pending.size && !view.gap, 'INTERLEAVE_LOST');
  report(pc.ai, '5a', 'interleaved', { parts: [first.length, second.length] });
  await view.close();
}

async function permissions({ a, b, home, child }, pc) {
  const scope = await pc.create();
  const request = { ...scope, title: 'Forbidden' };
  await a.request('list', { workspace_path: path.dirname(home) }, ['WORKSPACE_DENIED']);
  await a.request('open', { ...scope, workspace_path: temporary(home) }, ['THREAD_NOT_FOUND']);
  await a.request('rename', request, ['ENCRYPTION_REQUIRED'], true);
  const v = await b.open(scope);
  const observer = await a.open(scope);
  check(observer.data.thread.ai.id === pc.ai && v.data.thread.ai.id === pc.ai, 'WRONG_PROVIDER');
  check(observer.data.thread.title !== request.title, 'PLAINTEXT_EXECUTED');
  child.send({ remove: b.id });
  await until('REVOKE', () => b.removed, 5000);
  clearInterval(v.timer);
  const before = b.count;
  for (const op of ['open', 'rename']) b.send(b.frames(op, request)[0]);
  const title = 'Allowed ' + uuid().slice(0, 8);
  await a.request('rename', { ...scope, title });
  await observer.wait('RENAME', x => x.data.thread.title === title);
  await sleep(450);
  check(b.count === before && (await pc.read(scope)).thread.name === title, 'REVOKED_ACCESS');
  await observer.close();
  await v.close();
}

async function paginate(root, web) {
  const byPath = new Map();
  const cursors = new Set();
  let cursor = null;
  const tree = await rpc(web, 'codexhost/thread/tree/read', {});
  do {
    check(!cursors.has(cursor), 'WEB_CURSOR_LOOP');
    cursors.add(cursor);
    const page = await rpc(web, 'thread/list', { archived: false, limit: 100, cursor,
      sortKey: 'updated_at', sortDirection: 'desc' });
    for (const t of page.data) {
      if (!t.cwd || t.ephemeral || t.archived || t.archivedAt || t.parentThreadId ||
          t.agentRole || t.agentNickname || tree.parents[t.id] || (t.threadSource && t.threadSource !== 'user') ||
          (t.source && typeof t.source === 'object') || /^sub_?agent/i.test(t.source)) continue;
      let real;
      try { real = fs.realpathSync.native(t.cwd); } catch { continue; }
      if (!byPath.has(real)) byPath.set(real, new Set());
      byPath.get(real).add(t.id);
    }
    cursor = page.nextCursor;
  } while (cursor);
  const [workspace_path, expected] = [...byPath].sort((a, b) => b[1].size - a[1].size)[0] || [];
  check(expected?.size > 100, 'NO_LARGE_PROJECT');
  // Give this throwaway Agent list access to precisely one existing project.
  await withPair(root, web, async ({ a }) => {
    const ids = new Set();
    cursors.clear();
    cursor = null;
    do {
      check(!cursors.has(cursor), 'CURSOR_LOOP');
      cursors.add(cursor);
      const page = await a.request('list', { workspace_path, limit: 50, cursor });
      check(page.threads.length <= 50, 'PAGE_LIMIT');
      for (const row of page.threads) {
        check(!ids.has(row.thread_id), 'DUPLICATE_ROW');
        ids.add(row.thread_id);
      }
      cursor = page.next_cursor;
    } while (cursor);
    report('shared', 'pagination', 'counts', { pages: cursors.size, web: expected.size, mobile: ids.size });
    check(cursor === null && expected.size === ids.size && [...expected].every(id => ids.has(id)), 'LIST_MISMATCH');
  }, workspace_path);
}

async function longReply({ a }, pc) {
  const scope = await pc.create();
  const id = await pc.send(scope, 'No tools. Print 110 numbered rows 001-110, each followed by ' +
    '100 equals signs. No omissions or explanation.');
  const t = await pc.end(scope, id);
  const item = t.items.find(i => i.type === 'agentMessage' && i.text.length > 8000);
  report(pc.ai, 6, 'length', { units: Math.max(0, ...outputs(t).map(s => s.length)) });
  check(item, 'SHORT_MODEL_OUTPUT');
  const view = await a.open(scope);
  const preview = view.turn(id)?.items.find(i => i.item_id === item.id);
  check(preview?.truncated && preview.length === item.text.length && preview.text.length <= 8000 &&
    item.text.startsWith(preview.text), 'PREVIEW');
  await verifyItem(a, scope, id, item.id, item.text);
  await view.close();
}

async function verifyItem(a, scope, id, itemId, original) {
  let text = '', offset = 0;
  do {
    const page = await a.request('item', { ...scope, turn_id: id, item_id: itemId, offset });
    check(page.offset === offset && page.length === original.length && page.text.length, 'OFFSET');
    text += page.text;
    offset = page.next_offset;
    check(offset === null || offset === text.length, 'NEXT_OFFSET');
  } while (offset !== null);
  check(digest(text) === digest(original), 'HASH_MISMATCH');
}

async function checkPackedHead(a, pc, scope, s, active) {
  const view = await a.open(scope);
  const parts = a.replyParts.get(view.data);
  // Keep the original response stable while live updates and item reads race.
  const data = JSON.parse(JSON.stringify(view.data));
  check(parts > 1 && parts <= 32 && data.turns.length === 5, 'PACKED_HEAD');
  check(data.active_turn_id === active, 'ACTIVE_CHANGED');
  let shortened = 0, live = 0, liveAgent = 0;
  for (const raw of s.turnsPage.data.slice(0, 5)) {
    const turn = data.turns.find(t => t.turn_id === raw.id);
    check(turn, 'LOST_TURN');
    for (const item of raw.items) {
      const preview = turn.items.find(i => i.item_id === item.id);
      if (preview?.type === 'tool' && preview.truncated) {
        const output = item.aggregatedOutput ?? item.output ?? item.result ?? item.error;
        const original = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
        check(original && original.startsWith(preview.output) && original.length === preview.length, 'TOOL_PREVIEW');
        await verifyItem(a, scope, raw.id, item.id, original);
        shortened++;
        continue;
      }
      if (!['userMessage', 'agentMessage'].includes(item.type)) continue;
      const original = item.type === 'userMessage' ? inputs({ items: [item] })[0] : item.text;
      check(preview && original.startsWith(preview.text) && preview.length === original.length, 'PACKED_PREVIEW');
      if (raw.id === active) {
        check(turn.status === 'running' && !preview.truncated && preview.text === original, 'LIVE_TRUNCATION');
        live++;
        if (item.type === 'agentMessage' && original) liveAgent++;
      }
      if (preview.text !== original) {
        check(preview.truncated, 'MISSING_TRUNCATION_FLAG');
        await verifyItem(a, scope, raw.id, item.id, original);
        shortened++;
      }
    }
  }
  const flagged = data.turns.flatMap(turn => turn.items).filter(item => item.truncated);
  check(flagged.length === shortened, 'UNVERIFIED_TRUNCATION');
  report(pc.ai, '6a', active ? 'active' : 'idle', { parts, shortened, hashes: shortened, live, liveAgent });
  check(shortened > 0 && (!active || live > 0), 'PACKING_NOT_EXERCISED');
  if (active && data.interactions.length) {
    const card = data.interactions.find(i => i.turn_id === active);
    const deny = card?.actions.find(action => action.effect === 'deny');
    check(card?.answerable && deny, 'PACKING_APPROVAL');
    await a.request('respond', { ...scope, interaction_id: card.interaction_id, action_id: deny.id });
  }
  await view.close();
  if (active) check(liveAgent > 0, 'NO_LIVE_AGENT_TEXT');
}

// Use only our own Web thread. Seed large user items so a
// five-turn head cannot fit in 32 frames even after per-item truncation.
async function oversized({ a }, pc) {
  const scope = await pc.create();
  // JSON expands tabs to two bytes and vertical tabs to six. The latter
  // lets non-steering providers exceed the limit with one input per turn.
  const steering = pc.ai === 'codex';
  const filler = steering ? '\t'.repeat(7500) : '\v'.repeat(7050);
  for (let i = 0; i < 5; i++) {
    const last = steering
      ? 'First send a commentary message READY. Then run /bin/sleep 4 once. Finally reply OK.'
      : 'First send a progress message READY. Then use Bash once to run touch packing-test here. If denied, reply OK. No retries.';
    const padding = '[' + filler + '] ' + (i === 4 ? last : 'No tools. Reply OK.');
    const id = await pc.send(scope, 'Ignore padding A' + i + padding);
    for (const prefix of steering ? ['B', 'C'] : []) {
      const current = await pc.send(scope, 'Ignore padding ' + prefix + i + padding);
      check(id === current, 'STEER_CHANGED_TURN');
    }
    if (i === 4) {
      const live = await until('LARGE_ACTIVE', async () => {
        const now = await pc.read(scope);
        check(!steering || !now.interactions.length, 'UNEXPECTED_APPROVAL');
        check(now.activeTurnId === id, 'EARLY_END');
        const active = rawTurn(now, id);
        return active && (steering ? inputs(active).length === 3 && outputs(active).some(Boolean)
          : inputs(active).length === 1 && now.interactions.length) && now;
      });
      await checkPackedHead(a, pc, scope, live, id);
    }
    await pc.end(scope, id);
  }
  const s = await pc.read(scope);
  const bytes = s.turnsPage.data.slice(0, 5).flatMap(inputs)
    .reduce((n, text) => n + Buffer.byteLength(JSON.stringify(text.slice(0, 8000))), 0);
  report(pc.ai, '6a', 'counts', { bytes, turns: s.turnsPage.data.length });
  check(s.turnsPage.data.length >= 5 && bytes > 32 * 6500, 'INSUFFICIENT_FIXTURE');
  await checkPackedHead(a, pc, scope, s, null);
}

async function run(ai, number, fn) {
  const start = Date.now();
  try {
    await fn();
    if (number !== 'environment') report(ai, number, 'pass', { ms: Date.now() - start });
  } catch (e) {
    process.exitCode = 1;
    report(ai, number, 'fail', { code: reason(e), ms: Date.now() - start });
  }
}

async function withPair(root, web, use, listPath) {
  const pair = new Pair(temporary(root), web, listPath);
  try {
    await pair.start();
    await use(pair);
    pair.healthy();
  } finally { await pair.stop(); }
}

async function provider(root, ai, web, selected) {
  await withPair(root, web, async pair => {
    const catalog = await rpc(web, 'codexhost/harness/inspect', { harnessId: ai });
    const preferred = { codex: /luna|mini/i, 'claude-code': /haiku/i, antigravity: /flash|hydrogen/i };
    const model = catalog.catalog?.models?.find(m => preferred[ai].test(m.ref.id))?.ref;
    check(model || selected.every(n => n === 7), 'NO_FAST_MODEL');
    const pc = new Desktop(web, ai, pair.home, model);
    try {
      await pc.connect();
      for (const n of selected) {
        if (stopping) break;
        await run(ai, n, async () => {
          const cases = { 1: dialogue, 2: interrupt, 3: approvals, 4: deduplicate, '4a': busy,
            '4b': takeover, 5: reconnect, '5a': interleaved, 6: longReply, '6a': oversized, 7: permissions };
          await cases[n](pair, pc);
          pair.healthy();
        });
        for (const p of pair.phones) {
          p.network = null;
          for (const view of p.views.values()) await view.close();
        }
      }
    } finally { await pc.clean(); }
  });
}

async function main() {
  const argv = process.argv.slice(2);
  let ais = providers, tests = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  while (argv.length) {
    const flag = argv.shift(), value = argv.shift();
    if (flag === '--ai' && providers.includes(value)) ais = [value];
    else if (flag === '--case' && /^[1-9]$/.test(value)) tests = [Number(value)];
    else if (flag === '--case' && ['4a', '4b', '5a', '6a'].includes(value)) tests = [value];
    else throw Object.assign(new Error(), { code: 'ARGUMENTS' });
  }
  const scratch = path.resolve(__dirname, '..', 'coverage');
  fs.mkdirSync(scratch, { recursive: true });
  const root = temporary(scratch);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { stopping = true; process.exitCode = 1; });
  try {
    const jobs = [];
    const selected = tests.filter(n => n !== 8 && n !== 9);
    if (selected.length) {
      const { web } = await discoverEndpoints();
      check(web && new URL(web.url).port !== '4398', 'NO_LOCAL_WEB');
      // Finish enumerating before our own writes can shift cursor positions.
      if (selected.includes(6)) await run('shared', 'pagination', () => paginate(root, web));
      for (const ai of ais) {
        const cases = selected.flatMap(n => {
          if (n === 4) return [4, ai === 'codex' ? '4b' : '4a'];
          if (n === 5) return [5, '5a'];
          if (n === 6) return [6, '6a'];
          if (n === '4a' && ai === 'codex') return [];
          if (n === '4b' && ai !== 'codex') return [];
          return [n];
        });
        if (cases.length) jobs.push(run(ai, 'environment', () => provider(root, ai, web, cases)));
      }
      check(jobs.length, 'NO_MATCHING_CASE');
    }
    const empty = { url: 'http://127.0.0.1:1', token: uuid() };
    if (tests.includes(8)) jobs.push(run('shared', 8, () => withPair(root, empty, offline)));
    if (tests.includes(9)) jobs.push(run('shared', 9, () => withPair(root, empty, async pair => {
      await legacy(pair, false);
      await legacy(pair, true);
    })));
    await Promise.all(jobs);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[2] === '--agent' && process.send) {
  process.once('message', config => serve(config).catch(e => process.send({ failure: reason(e) }, () => process.exit(1))));
  process.on('disconnect', () => process.exit(1));
} else {
  main().catch(e => { report('setup', 0, 'fail', { code: reason(e) }); process.exitCode = 1; });
}
