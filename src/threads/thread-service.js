const { EventEmitter } = require('events');
const { Host } = require('./host');
const { fail, requireValue } = require('./thread-error');
const { workspace, verify, list, workspaces, invalidate, validId } = require('./directory');
const { read, history, readItem } = require('./history');
const { response } = require('./interactions');
const { create, options } = require('./options');
const { WatchGroup } = require('./watch');

function writable(snapshot, takeover = false) {
  const { control, control_reason } = snapshot.data.thread;
  if (control === 'read_only') fail('THREAD_READ_ONLY', { reason: control_reason });
  if (control === 'confirm' && !takeover) fail('TAKEOVER_REQUIRED');
}

function checkTurn({ active_turn_id }, turnId) {
  if (!active_turn_id) fail('TURN_ENDED');
  if (active_turn_id !== turnId) fail('TURN_CHANGED', { active_turn_id });
}

class ThreadService extends EventEmitter {
  constructor(options = {}) {
    super();
    this.host = Host.acquire(options.env || process.env);
    this.groups = new Map();
    this.closers = new Set();
    this.pending = new Set();
    this.onChange = frame => {
      invalidate(this.host.client, frame);
      this.groups.get(frame.threadId)?.invalidate(frame);
    };
    this.onState = event => {
      if (event.type === 'reset') invalidate(this.host.client, event);
      for (const group of this.groups.values()) group.state(event);
    };
    this.host.on('change', this.onChange);
    this.host.on('state', this.onState);
  }

  async client() {
    if (this.closed) fail('HOST_UNAVAILABLE', { state: 'unreachable' });
    return this.host.use();
  }

  async hostState() {
    try {
      await this.client();
      return 'connected';
    } catch (error) {
      return error.data?.state || 'unreachable';
    }
  }

  async list({ workspacePath, cursor, limit }) {
    const cwd = await workspace(workspacePath);
    return list(await this.client(), cwd, cursor, limit);
  }

  async workspaces() {
    return workspaces(await this.client());
  }

  async options({ workspacePath }) {
    await workspace(workspacePath);
    return options(await this.client());
  }

  async scope(workspacePath, threadId) {
    requireValue(validId(threadId));
    const cwd = await workspace(workspacePath);
    const client = await this.client();
    requireValue(client.clean(threadId) === threadId);
    return { cwd, client };
  }

  async open({ workspacePath, threadId }) {
    const { cwd, client } = await this.scope(workspacePath, threadId);
    let group = this.groups.get(threadId);
    if (group && !group.stale && group.cwd !== cwd) fail('THREAD_NOT_FOUND');
    if (!group || group.stale || group.client !== client) {
      group = new WatchGroup(this, client, cwd, threadId);
      this.groups.set(threadId, group);
    }
    return group.open();
  }

  async history({ workspacePath, threadId, cursor }) {
    const { cwd, client } = await this.scope(workspacePath, threadId);
    return history(client, cwd, threadId, cursor);
  }

  async item({ workspacePath, threadId, turnId, itemId, offset }) {
    const { cwd, client } = await this.scope(workspacePath, threadId);
    return readItem(client, cwd, threadId, turnId, itemId, offset);
  }

  async send({ workspacePath, threadId, clientMessageId, text, confirmTakeover, newThread, images, attachments }) {
    if (images?.length || attachments?.length || Array.isArray(text)) fail('UNSUPPORTED');
    requireValue(typeof text === 'string' && text.trim() &&
      typeof clientMessageId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientMessageId));
    let client, active;
    if (threadId == null) {
      const cwd = await workspace(workspacePath);
      client = await this.client();
      threadId = await create(client, cwd, newThread);
    } else {
      requireValue(newThread == null);
      const scope = await this.scope(workspacePath, threadId);
      client = scope.client;
      const snapshot = await read(client, scope.cwd, threadId);
      writable(snapshot, confirmTakeover === true);
      active = snapshot.data.active_turn_id;
      if (active && snapshot.data.thread.ai.id !== 'codex') fail('THREAD_BUSY', { active_turn_id: active });
      if (!active && !snapshot.loaded) {
        const resumed = await client.rpc('thread/resume', { threadId, excludeTurns: true }, true);
        if (resumed?.thread) verify(resumed.thread, threadId, scope.cwd);
        else requireValue(resumed?.threadId === threadId, 'OUTCOME_UNKNOWN');
      }
    }
    let receipt;
    try {
      receipt = await client.rpc('turn/start', {
        threadId, clientUserMessageId: clientMessageId, input: [{ type: 'text', text, text_elements: [] }],
      }, true);
    } catch (error) {
      if (error.code === 'THREAD_BUSY') {
        const snapshot = await read(client, await workspace(workspacePath), threadId);
        fail('THREAD_BUSY', { active_turn_id: snapshot.data.active_turn_id });
      }
      throw error;
    }
    if (newThread) invalidate(client);
    const id = receipt?.turn?.id || receipt?.turnId;
    if (!validId(id) || receipt.queued || client.clean(id) !== id) fail('OUTCOME_UNKNOWN');
    return { thread_id: threadId, turn_id: id, delivery: active === id || receipt.delivery === 'steered' ? 'steered' : 'started' };
  }

  async interrupt({ workspacePath, threadId, turnId }) {
    requireValue(validId(turnId));
    const { cwd, client } = await this.scope(workspacePath, threadId);
    const snapshot = await read(client, cwd, threadId);
    writable(snapshot);
    checkTurn(snapshot.data, turnId);
    await client.rpc('turn/interrupt', { threadId, turnId }, true);
    return { turn_id: turnId };
  }

  async respond({ workspacePath, threadId, interactionId, actionId, answers }) {
    requireValue(validId(interactionId));
    const { cwd, client } = await this.scope(workspacePath, threadId);
    if (this.pending.has(interactionId)) fail('INTERACTION_CLOSED');
    this.pending.add(interactionId);
    try {
      const before = await read(client, cwd, threadId);
      const pending = before.pending.find(p => p.card.interaction_id === interactionId);
      if (!pending) fail('INTERACTION_CLOSED');
      writable(before);
      const result = response(pending, actionId, answers);
      let receipt, failure;
      try {
        receipt = await client.call('respond', {
          threadId, epoch: client.epoch, requestId: pending.raw.requestId, result,
        }, true);
      } catch (error) { failure = error; }
      const after = await read(client, cwd, threadId).catch(() => fail('OUTCOME_UNKNOWN'));
      this.groups.get(threadId)?.schedule(true);
      if (failure) {
        if (failure.code !== 'OUTCOME_UNKNOWN' && !after.pending.some(p => p.card.interaction_id === interactionId))
          fail('INTERACTION_CLOSED');
        throw failure;
      }
      if (receipt?.resolved !== true) fail('INTERACTION_CLOSED');
      return { interaction_id: interactionId };
    } finally {
      this.pending.delete(interactionId);
    }
  }

  async rename({ workspacePath, threadId, title }) {
    requireValue(typeof title === 'string' && title.trim());
    const { cwd, client } = await this.scope(workspacePath, threadId);
    writable(await read(client, cwd, threadId));
    await client.rpc('thread/name/set', { threadId, name: title }, true);
    invalidate(client);
    const after = await read(client, cwd, threadId).catch(() => fail('OUTCOME_UNKNOWN'));
    return { thread: after.data.thread };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.host.off('change', this.onChange);
    this.host.off('state', this.onState);
    for (const close of this.closers) close();
    this.host.release();
    this.removeAllListeners();
  }
}

module.exports = { ThreadService };
