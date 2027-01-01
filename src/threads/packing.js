const { serializeBody, trySplit, failure } = require('./wire');

const TARGET = 12;

function boundary(text, end) {
  return /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
}

function shorten(item, field, limit) {
  const value = item[field];
  if (typeof value !== 'string' || value.length <= limit) return false;
  item[field] = value.slice(0, boundary(value, limit));
  item.length = item.length ?? value.length;
  item.truncated = true;
  return true;
}

// Find the smallest prefix to remove without serializing once per item.
function fitPrefix(count, attempt) {
  let low = 1;
  let high = count;
  let result = null;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const chunks = attempt(mid);
    if (chunks) {
      result = chunks;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return result;
}

// Interactions replace the entire pending list. Never page them, drop an ID
// or present an actionable card with a partially visible command or question.
function fitCards(cards, pack) {
  const ranked = cards.map((card, i) => ({ i, size: Buffer.byteLength(JSON.stringify(card)) }))
    .sort((a, b) => b.size - a.size);
  const compact = cards.map(card => ({
    interaction_id: card.interaction_id, turn_id: card.turn_id, kind: card.kind,
    title: '', description: '', command: '', cwd: '', actions: [], questions: [],
    answerable: false, blocked_reason: 'requires_host',
  }));
  return fitPrefix(cards.length, count => {
    const next = cards.slice();
    for (let i = 0; i < count; i++) next[ranked[i].i] = compact[ranked[i].i];
    return pack(next);
  });
}

function snapshotParts(data) {
  const encoded = serializeBody({ ok: true, data });
  const original = trySplit(encoded, TARGET);
  if (original) return original;

  // The service may reuse the same objects for later watch diffs.
  const body = JSON.parse(encoded);
  const snapshot = body.data;
  const turns = snapshot.turns || [];
  const pack = limit => trySplit(JSON.stringify(body), limit);
  const running = turn => turn.status === 'running'
    || (snapshot.active_turn_id != null && turn.turn_id === snapshot.active_turn_id);

  // If cards and mandatory fields alone overflow, discarding history cannot
  // solve the problem. Compact just enough cards before fitting the page.
  if (snapshot.interactions?.length) {
    const required = turns.map(turn => ({
      ...turn, items: running(turn) ? turn.items.filter(item => item.type !== 'tool') : [],
    }));
    const fits = interactions => trySplit(JSON.stringify({
      ok: true, data: { ...snapshot, turns: required, interactions },
    }));
    if (!fits(snapshot.interactions)) {
      const compact = fitCards(snapshot.interactions, cards => fits(cards) && cards);
      if (compact) snapshot.interactions = compact;
    }
  }

  for (const limit of [2048, 512, 128, 0]) {
    for (const turn of turns) {
      let changed = false;
      for (const item of turn.items) {
        if (item.type === 'tool' && shorten(item, 'output', limit)) changed = true;
      }
      const parts = changed && pack(TARGET);
      if (parts) return parts;
    }
  }
  // The soft target alone never justifies losing conversation text.
  const withText = pack();
  if (withText) return withText;
  for (const limit of [4000, 1000, 256, 0]) {
    for (const turn of turns) {
      if (running(turn)) continue;
      let changed = false;
      for (const item of turn.items) {
        if (shorten(item, 'text', limit)) changed = true;
      }
      const parts = changed && pack();
      if (parts) return parts;
    }
  }

  const tools = turns.flatMap(turn => turn.items.filter(item => item.type === 'tool'));
  const omit = count => {
    const removed = new Set(tools.slice(0, count));
    snapshot.turns = turns.map(turn => {
      const items = turn.items.filter(item => !removed.has(item));
      return items.length === turn.items.length ? turn : { ...turn, items, summary_only: true };
    });
    return pack();
  };
  const withoutTools = fitPrefix(tools.length, omit);
  if (withoutTools) return withoutTools;

  const withCards = fitCards(snapshot.interactions || [], cards => {
    snapshot.interactions = cards;
    return pack();
  });
  if (withCards) return withCards;
  // No v1 continuation exists for mandatory metadata or live text.
  throw failure('INTERNAL');
}

function eventParts(seq, events) {
  const encoded = serializeBody({ seq, events });
  const original = trySplit(encoded, 32, seq);
  if (original) return [original];

  // Redact before slicing. Each logical event message gets its own sequence
  // number, and all its transport parts stay adjacent on the client queue.
  const result = [];
  function append(batch) {
    const current = seq + result.length;
    const pack = entries => trySplit(JSON.stringify({ seq: current, events: entries }), 32, current);
    const parts = pack(batch);
    if (parts) {
      result.push(parts);
      return;
    }
    if (batch.length > 1) {
      const mid = Math.floor(batch.length / 2);
      append(batch.slice(0, mid));
      append(batch.slice(mid));
      return;
    }
    const [event] = batch;
    if (event.type === 'text_append') {
      const mid = boundary(event.text, Math.floor(event.text.length / 2));
      if (mid > 0) {
        append([{ ...event, text: event.text.slice(0, mid) }]);
        append([{ ...event, offset: event.offset + mid, text: event.text.slice(mid) }]);
        return;
      }
    }
    if (event.type === 'item') {
      const { item, turn_id } = event;
      if (item.type === 'agent_text' && item.text.length > 8000) {
        const offset = boundary(item.text, 8000);
        append([{ ...event, item: { ...item, text: item.text.slice(0, offset), length: offset } }]);
        append([{ type: 'text_append', turn_id, item_id: item.item_id, offset, text: item.text.slice(offset) }]);
        return;
      }
      if (shorten(item, item.type === 'tool' ? 'output' : 'text', 8000)) {
        append(batch);
        return;
      }
    }
    if (event.type === 'interactions') {
      const cards = fitCards(event.interactions, interactions => pack([{ ...event, interactions }]));
      if (cards) {
        result.push(cards);
        return;
      }
    }
    throw failure('INTERNAL');
  }
  append(JSON.parse(encoded).events);
  return result;
}

module.exports = { snapshotParts, eventParts };
