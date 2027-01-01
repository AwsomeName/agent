const os = require('os');
const path = require('path');
const { Requests, errorBody, failure, splitBody, UUID } = require('./threads/wire');
const { snapshotParts } = require('./threads/packing');
const { Receipts } = require('./threads/receipts');
const { argumentsFor, sendArgs, string, workspace } = require('./threads/requests');
const { Subscriptions } = require('./threads/subscriptions');

function createService(options) {
  const { ThreadService } = require('./threads/thread-service');
  return new ThreadService(options);
}

class ThreadProtocol {
  constructor({ imClient, pairedClientIDs, workspaceDiscoveryOptions, now, service, serviceFactory, worker }) {
    this.im = imClient;
    this.paired = pairedClientIDs;
    this.now = now;
    this.options = workspaceDiscoveryOptions;
    this.serviceFactory = serviceFactory || (service ? () => service : createService);
    this.clients = new Map();
    this.refreshAfter = 0;
    this.subscriptions = new Subscriptions(now);
    this.receipts = new Receipts(this.options.stateDir || path.join(os.homedir(), '.chatcc'), worker, now);
    this.transport = this.im.bindThreadProtocol?.(this);
  }

  getService() {
    if (!this.service && !this.closed) {
      try {
        const service = this.serviceFactory(this.options);
        service.on('event', this.subscriptions.onEvent);
        this.service = service;
      } catch {
        throw failure('HOST_UNAVAILABLE', { state: 'unreachable' }, true);
      }
    }
    return this.service;
  }

  prefetchWorkspaces() {
    if (!this.paired.size) return;
    setImmediate(() => {
      if (!this.closed && this.paired.size) this.refreshWorkspaces();
    });
  }

  refreshWorkspaces() {
    if (this.closed || this.refresh || this.now() < this.refreshAfter) return this.refresh;
    this.refresh = Promise.resolve().then(async () => {
      const service = this.getService();
      if (service.hostState && await service.hostState() !== 'connected') return [];
      if (this.closed || !this.paired.size) return [];
      return service.workspaces();
    }).then(rows => {
      this.recent = Array.isArray(rows) ? rows : [];
    }).catch(() => {
      this.recent = [];
    }).finally(() => {
      // Only a later explicit request can refresh the cache. No retry timer.
      this.refreshAfter = this.now() + 30000;
      this.refresh = null;
    });
    return this.refresh;
  }

  async workspaces() {
    if (this.closed) return [];
    const refresh = this.refreshWorkspaces();
    if (refresh && !this.recent?.length) {
      let timer;
      await Promise.race([refresh, new Promise(resolve => { timer = setTimeout(resolve, 150); })]);
      clearTimeout(timer);
    }
    const rows = [];
    for (const entry of this.recent || []) {
      try {
        const canonical = await workspace(entry.path, this.options);
        rows.push({ path: canonical, updated_at: entry.updated_at });
      } catch {}
    }
    return rows;
  }

  client(id) {
    if (this.closed || !this.paired.has(id)) return null;
    if (!this.clients.has(id)) {
      const client = {
        id, requests: new Requests(this.now), subscriptions: new Map(),
        valid: () => !this.closed && this.paired.has(id) && this.clients.get(id) === client,
        tail: Promise.resolve(),
        send: (type, requestID, chunks, { valid = client.valid, push = null, seq } = {}) => {
          const task = client.tail.then(async () => {
            for (let part = 0; part < chunks.length; part++) {
              if (!valid()) return;
              const payload = { v: 1, request_id: requestID, part, parts: chunks.length, body: chunks[part] };
              if (type === 'thread_event') payload.seq = seq;
              await this.im.sendCustomMessage(id, type, payload, part === chunks.length - 1 ? push : null);
            }
          });
          client.tail = task.catch(() => console.warn(`[Threads] ${type} DELIVERY_FAILED`));
          return task;
        },
      };
      this.clients.set(id, client);
    }
    return this.clients.get(id);
  }

  revoke(id) {
    const client = this.clients.get(id);
    if (!client) return;
    this.clients.delete(id);
    client.requests.close();
    for (const sub of client.subscriptions.values()) this.subscriptions.close(sub);
  }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    this.im.bindThreadProtocol?.(null);
    clearInterval(this.receipts.timer);
    for (const id of this.clients.keys()) this.revoke(id);
    if (this.service) {
      this.service.removeListener('event', this.subscriptions.onEvent);
      try { await this.service.close(); } catch { console.warn('[Threads] CLOSE_FAILED'); }
    }
  }

  reject(from, frame, code) {
    return this.handle(from, frame, code);
  }

  async handle(from, frame, rejection) {
    const client = this.client(from);
    const id = frame.request_id;
    if (!client || typeof id !== 'string' || !UUID.test(id) || client.requests.seen(id)) return true;
    let sub;
    let chunks;
    try {
      if (rejection) throw failure(rejection);
      const body = client.requests.accept(frame, this.transport, from);
      if (!body) return true;
      client.requests.finish(id);
      const op = frame.cc_type.slice('thread_'.length, -'_request'.length);
      const result = await this.execute(client, op, body);
      sub = result.sub;

      chunks = op === 'open' || op === 'history'
        ? snapshotParts(result.data)
        : splitBody({ ok: true, data: result.data });
    } catch (error) {
      client.requests.finish(id);
      if (sub) this.subscriptions.close(sub);
      chunks = splitBody(errorBody(error));
    }
    try {
      await client.send('thread_response', id, chunks);
    } catch {
      if (sub) this.subscriptions.close(sub);
    }
    return true;
  }

  async execute(client, op, body) {
    if (op === 'renew' || op === 'close') {
      const sub = client.subscriptions.get(string(body.subscription_id));
      return { data: this.subscriptions[op](sub) };
    }
    if (op === 'send') {
      const input = { workspacePath: string(body.workspace_path), ...sendArgs(body) };
      const data = await this.receipts.send(client.id, input, async () => {
        const canonical = await workspace(input.workspacePath, this.options);
        if (!client.valid()) throw failure('WORKSPACE_DENIED');
        return canonical;
      }, args => {
        if (!client.valid()) throw failure('WORKSPACE_DENIED');
        return this.getService().send(args);
      });
      return { data };
    }
    const args = await argumentsFor(op, body, this.options);
    if (!client.valid()) throw failure('WORKSPACE_DENIED');
    const service = this.getService();
    if (op === 'open') return this.subscriptions.open(client, await service.open(args));
    return { data: await service[op](args) };
  }
}

module.exports = { ThreadProtocol };
