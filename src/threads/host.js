const { createHash } = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { discoverEndpoints } = require('../runtimes/codexhost');
const { openEvents, post } = require('../codexhost-http');
const { hostFilters } = require('../codexhost-redaction');
const { ThreadError, fail } = require('./thread-error');

function offline(env) {
  if (env.CHATCC_CODEXHOST_WEB_URL || env.CHATCC_CODEXHOST_WEB_TOKEN) return 'unreachable';
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const installed = fs.existsSync(path.join(home, '.codexhost')) ||
    (env.PATH || '').split(path.delimiter).some(dir => dir &&
      fs.existsSync(path.join(dir, process.platform === 'win32' ? 'codexhost.cmd' : 'codexhost')));
  return installed ? 'not_running' : 'not_installed';
}

function translate(error, write, threadId) {
  if (error instanceof ThreadError) throw error;
  const { code, status } = error;
  if (code === -32601 || status === 404 || status === 405) fail('HOST_UNSUPPORTED');
  if (status === 401 || status === 403 || code === -32001)
    fail('HOST_UNAVAILABLE', { state: 'unreachable' }, false);
  if (code === -32072) fail('THREAD_BUSY');
  if (code === -32602) fail('BAD_REQUEST');
  if (code === -32078) fail(threadId && !write ? 'THREAD_NOT_FOUND' : 'UNSUPPORTED');
  if (code === -32600 && threadId && !write) fail('THREAD_NOT_FOUND');
  if (write) fail('OUTCOME_UNKNOWN');
  // The Web gateway can wrap even a server-side RPC failure in HTTP 400.
  if (code === -32603) fail('INTERNAL', undefined, true);
  if (code === -32090) fail('HOST_UNAVAILABLE', { state: 'unreachable' }, false);
  if (status === 408 || status === 429 || status >= 500 || code === -32093 ||
      code === 'ECONNRESET' || code === 'ETIMEDOUT') fail('HOST_UNAVAILABLE', { state: 'unreachable' });
  if (code) fail('INTERNAL');
  fail('HOST_UNAVAILABLE', { state: 'unreachable' });
}

class WebClient {
  constructor(endpoints, stream) {
    this.endpoint = endpoints.web;
    this.epoch = stream.epoch;
    const { clean } = hostFilters(endpoints);
    const scrub = text => text.replaceAll(this.endpoint.url, '[redacted]');
    this.clean = value => scrub(clean(value));
    // Snapshots start at offset zero. Use a fresh prefix filter for each live
    // snapshot so a split credential cannot leak via an earlier append.
    this.live = value => scrub(hostFilters(endpoints).filter(typeof value === 'string' ? value : ''));
    this.pages = new Map();
  }

  async call(route, body, write = false) {
    try {
      const result = await post(this.endpoint, '/api/ch/v1/' + route, body);
      if (result === undefined) fail(write ? 'OUTCOME_UNKNOWN' : 'HOST_UNSUPPORTED');
      if (route === 'snapshot') this.snapshotAvailable = true;
      return result;
    } catch (error) {
      // A working snapshot endpoint can forward -32601 from native history
      // while Codex is creating its first page. Scope this exception to the
      // proven endpoint on this connection, never to an unsupported RPC.
      if (route === 'snapshot' && this.snapshotAvailable && error.status === 400 && error.code === -32601)
        fail('INTERNAL', undefined, true);
      translate(error, write, body.threadId || body.params?.threadId);
    }
  }

  rpc(method, params = {}, write = false) {
    return this.call('rpc', { method, params }, write);
  }
}

// A service is shared by all paired clients. Also share the socket when
// multiple services use the same discovery environment within the Agent.
const connections = new Map();

class Host extends EventEmitter {
  static acquire(env) {
    const key = createHash('sha256').update(JSON.stringify([
      env.HOME || env.USERPROFILE || os.homedir(), env.CHATCC_CODEXHOST_WEB_URL,
      env.CHATCC_CODEXHOST_WEB_TOKEN, env.CHATCC_CODEXHOST_EXTERNAL_TOKEN,
    ])).digest('hex');
    const host = connections.get(key) || new Host(env);
    host.key = key;
    connections.set(key, host);
    host.users++;
    return host;
  }

  constructor(env) {
    super();
    this.env = env;
    this.users = this.watches = this.deadline = 0;
    this.backoff = 250;
  }

  release() {
    if (--this.users) return;
    connections.delete(this.key);
    this.stop();
  }

  watch(delta) {
    this.watches += delta;
    this.expire();
  }

  expire() {
    clearTimeout(this.idle);
    if (this.watches) return;
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) return this.stop();
    this.idle = setTimeout(() => this.expire(), remaining);
    this.idle.unref();
  }

  stop() {
    clearTimeout(this.idle);
    clearTimeout(this.retry);
    this.retry = this.client = this.connecting = null;
    this.controller?.abort();
    this.down = false;
  }

  async use() {
    if (!this.users) fail('HOST_UNAVAILABLE', { state: 'unreachable' });
    this.deadline = Date.now() + 120000;
    this.expire();
    if (this.client) return this.client;
    if (this.retry) fail('HOST_UNAVAILABLE', { state: 'unreachable' });
    return this.connect();
  }

  connect() {
    if (this.connecting) return this.connecting;
    const controller = this.controller = new AbortController();
    this.connecting = this.start(controller.signal).finally(() => {
      if (controller === this.controller) this.connecting = null;
    });
    return this.connecting;
  }

  async start(signal) {
    try {
      const endpoints = await discoverEndpoints(this.env);
      if (!endpoints.web || new URL(endpoints.web.url).port === '4398') {
        if (endpoints.external || endpoints.web) fail('HOST_UNSUPPORTED');
        fail('HOST_UNAVAILABLE', { state: offline(this.env) });
      }
      const stream = await openEvents(endpoints.web, signal);
      if (signal.aborted) fail('HOST_UNAVAILABLE', { state: 'unreachable' });
      const client = this.client = new WebClient(endpoints, stream);
      if (this.down) this.emit('state', { type: 'reset', reason: 'host_reconnected' });
      this.down = false;
      this.consume(stream, signal);
      return client;
    } catch (error) {
      if (!signal.aborted && this.down) this.reconnect();
      translate(error);
    }
  }

  reconnect() {
    this.retry = setTimeout(() => {
      this.retry = null;
      this.connect().catch(() => {});
    }, this.backoff);
    this.retry.unref();
    this.backoff = Math.min(30000, this.backoff * 2);
  }

  async consume(stream, signal) {
    const start = Date.now();
    try {
      for await (const frame of stream.events) {
        if (signal.aborted || (frame.cursor && frame.cursor.epoch !== stream.epoch)) break;
        if (frame.type === 'reset' || (frame.type === 'hello' && frame.reset)) this.emit('state', { type: 'reset', reason: 'host_reset' });
        else if (frame.threadId) this.emit('change', frame);
      }
    } catch { /* No replay across a gap. */ }
    stream.close();
    if (signal.aborted) return;
    if (Date.now() - start >= 10000) this.backoff = 250;
    this.down = true;
    this.client = null;
    this.reconnect();
    this.emit('state', { type: 'host', state: 'disconnected' });
  }
}

module.exports = { Host };
