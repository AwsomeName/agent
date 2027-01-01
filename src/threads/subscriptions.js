const crypto = require('crypto');
const { threadPushOptions } = require('../push-options');
const { failure, splitBody } = require('./wire');
const { eventParts } = require('./packing');

const LEASE = 120;

function closeWatch(watch) {
  try { Promise.resolve(watch.close()).catch(() => {}); } catch {}
}

class Subscriptions {
  constructor(now) {
    this.now = now;
    this.byWatch = new Map();
    this.onEvent = ({ watchId, event }) => {
      const sub = this.byWatch.get(watchId);
      if (!sub || !this.active(sub) || sub.reset) return;
      if (sub.disconnected && event.type !== 'reset' && event.type !== 'host') return;
      if (event.type === 'text_append') {
        const last = sub.pending[sub.pending.length - 1];
        if (last && last.turn_id === event.turn_id && last.item_id === event.item_id
            && last.offset + last.text.length === event.offset) {
          last.text += event.text;
        } else {
          sub.pending.push({ ...event });
        }
        if (!sub.timer) {
          sub.timer = setTimeout(() => this.flush(sub), 300);
          sub.timer.unref?.();
        }
        return;
      }
      this.flush(sub);
      if (event.type === 'host' && event.state === 'disconnected') sub.disconnected = true;
      if (event.type === 'host' && event.state === 'connected' && sub.disconnected) {
        this.reset(sub, 'reconnected');
      } else if (event.type === 'reset') {
        this.reset(sub, event.reason);
      } else {
        this.emit(sub, [event], threadPushOptions(event, sub.client.id));
      }
    };
  }

  open(client, result) {
    const { watch, ...snapshot } = result;
    if (!client.valid()) {
      closeWatch(watch);
      throw failure('SUBSCRIPTION_EXPIRED');
    }
    const id = crypto.randomUUID();
    const sub = { id, client, watch, seq: 1, pending: [], queued: 0, until: Infinity };
    const owned = client.subscriptions;
    if (owned.size >= 4) this.close(owned.values().next().value);
    owned.set(id, sub);
    this.byWatch.set(watch.id, sub);
    this.renew(sub);
    return {
      sub,
      data: { ...snapshot, subscription_id: id, lease_seconds: LEASE, next_seq: sub.seq },
    };
  }

  active(sub) {
    if (!sub || sub.closed) return false;
    if (!sub.client.valid() || sub.until <= this.now()) {
      this.close(sub);
      return false;
    }
    return true;
  }

  renew(sub) {
    if (!this.active(sub) || sub.reset) throw failure('SUBSCRIPTION_EXPIRED');
    clearTimeout(sub.lease);
    sub.until = this.now() + LEASE * 1000;
    sub.lease = setTimeout(() => this.close(sub), LEASE * 1000);
    sub.lease.unref?.();
    return { lease_seconds: LEASE };
  }

  close(sub) {
    if (!sub || sub.closed) return {};
    sub.closed = true;
    sub.client.subscriptions.delete(sub.id);
    this.byWatch.delete(sub.watch.id);
    clearTimeout(sub.lease);
    clearTimeout(sub.timer);
    clearTimeout(sub.retry);
    sub.pending = [];
    closeWatch(sub.watch);
    return {};
  }

  flush(sub) {
    clearTimeout(sub.timer);
    sub.timer = null;
    if (sub.pending.length && this.active(sub)) {
      this.emit(sub, sub.pending);
      sub.pending = [];
    }
  }

  async deliver(sub, events, push) {
    const firstSeq = sub.seq;
    const batches = eventParts(firstSeq, events);
    sub.seq += batches.length;
    const valid = () => this.active(sub) && !sub.failed;
    await Promise.all(batches.map((chunks, i) => sub.client.send('thread_event', sub.id, chunks, {
      seq: firstSeq + i, valid, push: i === batches.length - 1 ? push : null,
    })));
  }

  emit(sub, events, push) {
    if (sub.queued >= 64) {
      sub.failed = true;
      this.reset(sub, 'delivery_failed');
      return;
    }
    sub.queued++;
    this.deliver(sub, events, push).catch(() => {
      if (!this.active(sub) || sub.failed) return;
      sub.failed = true;
      this.reset(sub, 'delivery_failed');
    }).finally(() => { sub.queued--; });
  }

  reset(sub, reason) {
    if (sub.reset || !this.active(sub)) return;
    sub.reset = true;
    const attempt = () => {
      if (!this.active(sub)) return;
      const body = { seq: sub.seq++, events: [{ type: 'reset', reason }] };
      sub.client.send('thread_event', sub.id, splitBody(body), { seq: body.seq, valid: () => this.active(sub) })
        .then(() => this.close(sub), () => {
          if (!this.active(sub)) return;
          sub.retry = setTimeout(attempt, 1000);
          sub.retry.unref?.();
        });
    };
    attempt();
  }
}

module.exports = { Subscriptions };
