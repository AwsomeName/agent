const { randomUUID } = require('crypto');
const { read } = require('./history');

const RETRY_MS = [150, 450];

function same(a, b) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function changes(before, after, emit) {
  const previous = new Map(before.turns.map(t => [t.turn_id, t]));
  if (before.active_turn_id && !after.turns.some(t => t.turn_id === before.active_turn_id) &&
      after.active_turn_id !== before.active_turn_id) {
    // Some harnesses drop a just-interrupted turn from history.
    emit({ type: 'reset', reason: 'turn_missing' });
    return;
  }
  for (const turn of after.turns) {
    const { turn_id, status, started_at, ended_at } = turn;
    const prior = previous.get(turn_id);
    if (prior === turn) continue;
    if (!prior || (status === 'running' && prior.status !== 'running'))
      emit({ type: 'turn_started', turn_id, started_at });
    const items = new Map(prior?.items.map(item => [item.item_id, item]));
    for (const item of turn.items) {
      const old = items.get(item.item_id);
      if (same(old, item)) continue;
      if (old?.type === 'agent_text' && item.type === old.type && !old.truncated && !item.truncated &&
          item.text.startsWith(old.text)) {
        emit({ type: 'text_append', turn_id, item_id: item.item_id,
          offset: old.text.length, text: item.text.slice(old.text.length) });
      } else emit({ type: 'item', turn_id, item });
    }
    if (status !== 'running' && prior?.status !== status)
      emit({ type: 'turn_ended', turn_id, status, ended_at });
  }
  if (!same(before.interactions, after.interactions)) emit({ type: 'interactions', interactions: after.interactions });
  if (!same(before.thread, after.thread)) emit({ type: 'thread', thread: after.thread });
}

// One invalidation queue per watched thread. Register before the initial
// read. A change arriving during any read schedules a trailing read.
class WatchGroup {
  constructor(service, client, cwd, threadId) {
    this.service = service;
    this.client = client;
    this.cwd = cwd;
    this.threadId = threadId;
    this.watches = new Set();
    this.last = 0;
    this.failures = 0;
  }

  async open() {
    const id = randomUUID();
    const slot = { queue: [] };
    const close = () => {
      if (!this.watches.delete(slot)) return;
      this.service.closers.delete(close);
      this.service.host.watch(-1);
      slot.state = null;
      if (!this.watches.size) {
        clearTimeout(this.timer);
        if (this.service.groups.get(this.threadId) === this) this.service.groups.delete(this.threadId);
      }
    };
    this.watches.add(slot);
    this.service.closers.add(close);
    this.service.host.watch(1);
    try {
      const snapshot = await read(this.client, this.cwd, this.threadId);
      slot.state = { data: snapshot.data, known: snapshot.known, sequence: snapshot.sequence };
      if (slot.dirty) this.schedule(true);
      slot.emit = event => this.service.emit('event', { watchId: id, event });
      setImmediate(() => {
        for (const event of slot.queue) {
          if (this.watches.has(slot)) slot.emit(event);
        }
        slot.queue = null;
      });
      return { ...snapshot.data, watch: { id, close } };
    } catch (error) {
      close();
      throw error;
    }
  }

  deliver(slot, event) {
    if (!this.watches.has(slot)) return;
    if (slot.queue) slot.queue.push(event);
    else slot.emit(event);
  }

  state(event) {
    clearTimeout(this.timer);
    this.stale = true;
    for (const slot of this.watches) this.deliver(slot, event);
  }

  invalidate(frame) {
    if (this.stale) return;
    const seq = frame.cursor?.sequence;
    let needed = false;
    for (const slot of this.watches) {
      if (!slot.state) slot.dirty = true;
      else if (seq == null || slot.state.sequence == null || seq > slot.state.sequence) needed = true;
    }
    if (needed) this.schedule(/turn\/(started|completed)|requestApproval|elicitation|question|requestUserInput|serverRequest|request_user_input/i.test(frame.method));
  }

  schedule(urgent) {
    if (this.stale || !this.watches.size) return;
    this.dirty = true;
    this.urgent ||= urgent;
    // Even urgent invalidations join a pending retry without moving its deadline.
    if (this.reading || (this.timer && (!urgent || this.failures))) return;
    clearTimeout(this.timer);
    const delay = this.failures ? RETRY_MS[this.failures - 1]
      : this.urgent ? 0 : Math.max(0, this.last + 300 - Date.now());
    this.timer = setTimeout(() => this.refresh(), delay);
  }

  async refresh() {
    this.timer = null;
    this.reading = true;
    this.urgent = this.dirty = false;
    const ready = [...this.watches].filter(slot => slot.state);
    let next;
    try {
      if (!ready.length) return;
      next = await read(this.client, this.cwd, this.threadId, ready[0].state);
      if (this.stale) return;
      this.failures = 0;
      for (const slot of ready) {
        if (!this.watches.has(slot) || slot.state.sequence > next.sequence) continue;
        changes(slot.state.data, next.data, event => this.deliver(slot, event));
        slot.state = { data: next.data, known: next.known, sequence: next.sequence };
      }
    } catch (error) {
      if (this.stale || !this.watches.size) return;
      // Only repeat reads. Once diff delivery starts, replay could duplicate an append.
      if (!next && error.retryable && this.failures < RETRY_MS.length) {
        this.failures++;
        this.dirty = true;
      } else this.state({ type: 'reset', reason: 'snapshot_failed' });
    } finally {
      this.last = Date.now();
      this.reading = false;
      if (this.dirty) this.schedule(this.urgent);
    }
  }
}

module.exports = { WatchGroup };
