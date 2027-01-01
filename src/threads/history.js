const { millis, validId, row, loaded, owners, verify } = require('./directory');
const { controls } = require('./interactions');
const { fail, requireValue } = require('./thread-error');

const tools = new Map([
  ['commandExecution', 'command'], ['fileChange', 'file_change'], ['mcpToolCall', 'mcp'],
  ['webSearch', 'web'], ['collabAgentToolCall', 'subagent'], ['dynamicToolCall', 'other'],
  ['imageView', 'other'], ['imageGeneration', 'other'],
]);

function chunk(text, offset) {
  let end = Math.min(text.length, offset + 8000);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return text.slice(offset, end);
}

function item(client, raw, running, full = false) {
  const { clean } = client;
  const result = { item_id: raw.id };
  const tool = tools.get(raw.type);
  let body;
  if (raw.type === 'userMessage') {
    result.type = 'user_text';
    body = Array.isArray(raw.content) ? raw.content.map(part => part.text || '').join('') : raw.text;
    const id = raw.clientId || raw.clientUserMessageId;
    if (validId(id) && clean(id) === id) result.client_message_id = id;
  } else if (raw.type === 'agentMessage') {
    result.type = 'agent_text';
    body = raw.text;
  } else if (tool) {
    result.type = 'tool';
    result.tool = tool;
    result.title = clean(raw.command || raw.tool || raw.query || raw.name || raw.type).slice(0, 512);
    result.status = ['failed', 'declined', 'completed'].includes(raw.status) ? raw.status
      : ['inProgress', 'running'].includes(raw.status) ? 'running' : raw.error ? 'failed' : 'completed';
    body = raw.aggregatedOutput ?? raw.output ?? raw.result ?? raw.changes ?? raw.error ?? '';
    if (typeof body !== 'string') body = JSON.stringify(body, null, 2);
  } else {
    result.type = 'notice';
    body = raw.text || raw.message || raw.summary?.join?.('\n') || raw.type;
  }
  const streaming = (running && raw.type === 'agentMessage') || result.status === 'running';
  const text = streaming ? client.live(body) : clean(body);
  const displayed = full ? text : chunk(text, 0);
  result[tool ? 'output' : 'text'] = displayed;
  result.length = text.length;
  result.truncated = displayed.length !== text.length;
  return result;
}

function turn(client, t, active) {
  const status = active === t.id || ['inProgress', 'running'].includes(t.status) ? 'running'
    : ['interrupted', 'cancelled'].includes(t.status) ? 'interrupted'
    : t.status === 'failed' ? 'failed' : 'completed';
  return {
    turn_id: t.id, status, started_at: millis(t.startedAtMs ?? t.startedAt),
    ended_at: status === 'running' ? null : millis(t.completedAtMs ?? t.completedAt ?? t.endedAt),
    summary_only: !!(t.summaryOnly || t.itemsView === 'summary' || t.codexhostTurnOutcome?.status === 'unknown'),
    items: (t.items || []).filter(i => validId(i.id) && client.clean(i.id) === i.id).map(i => item(client, i, status === 'running')),
  };
}

async function page(client, threadId, cursor) {
  const data = await client.rpc('thread/turns/list', {
    threadId, cursor, limit: 5, sortDirection: 'desc', itemsView: 'full',
  });
  requireValue(Array.isArray(data?.data), 'HOST_UNSUPPORTED');
  if (cursor && cursor === data.nextCursor) fail('INTERNAL');
  return data;
}

function matchingTurn(previous, raw) {
  const prior = previous?.known.get(raw.id);
  return prior && (!raw.fingerprint || raw.fingerprint === prior.fingerprint) ? prior : null;
}

function projectPage(client, input, active, previous) {
  const known = new Map();
  const turns = input.data.slice(0, 5).reverse().map(raw => {
    requireValue(validId(raw.id) && client.clean(raw.id) === raw.id, 'INTERNAL');
    if (raw.unchanged) {
      const prior = matchingTurn(previous, raw);
      requireValue(prior, 'INTERNAL');
      known.set(raw.id, prior);
      return prior.turn;
    }
    const projected = turn(client, raw, active);
    if (raw.fingerprint && projected.status !== 'running')
      known.set(raw.id, { turn: projected, fingerprint: raw.fingerprint });
    return projected;
  });
  return { known, turns, history_cursor: input.nextCursor || null };
}

async function metadata(client, cwd, threadId) {
  const result = await client.rpc('thread/read', { threadId, includeTurns: false });
  const thread = result?.thread;
  verify(thread, threadId, cwd);
  return thread;
}

async function snapshot(client, cwd, threadId, knownTurns) {
  const raw = await client.call('snapshot', knownTurns ? { threadId, knownTurns } : { threadId });
  verify(raw?.thread, threadId, cwd);
  if (!raw.cursor?.epoch || !Array.isArray(raw.interactions) || !Array.isArray(raw.turnsPage?.data))
    fail('HOST_UNSUPPORTED');
  if (raw.cursor.epoch !== client.epoch) fail('HOST_UNAVAILABLE', { state: 'unreachable' }, false);
  return raw;
}

async function head(client, cwd, threadId, previous) {
  const sessions = await loaded(client);
  let raw, harness;
  // A native snapshot can implicitly resume a cold thread. A read-only
  // visitor must not change ownership just by viewing its history.
  if (!sessions.has(threadId)) {
    const thread = await metadata(client, cwd, threadId);
    if (thread.modelProvider === 'codexhost') harness = (await owners(client, [threadId])).get(threadId);
    if (row(client, thread, sessions, harness).control !== 'full') {
      raw = { thread, turnsPage: await page(client, threadId, null), interactions: [] };
    }
  }
  if (!raw) {
    const knownTurns = previous ? Array.from(previous.known, ([id, t]) => ({ id, fingerprint: t.fingerprint })) : [];
    raw = await snapshot(client, cwd, threadId, knownTurns);
    // Never merge a placeholder with a different revision. Fetch just the
    // current page again, without opting into snapshot compaction.
    if (raw.turnsPage.data.some(t => t.unchanged && !matchingTurn(previous, t))) {
      raw = await snapshot(client, cwd, threadId);
      requireValue(!raw.turnsPage.data.some(t => t.unchanged), 'INTERNAL');
    }
  }
  const input = raw.turnsPage;
  requireValue(Array.isArray(input?.data), 'HOST_UNSUPPORTED');
  return { sessions, raw, harness, input };
}

async function read(client, cwd, threadId, previous) {
  const { sessions, raw, harness, input } = await head(client, cwd, threadId, previous);
  const active = raw.activeTurnId === undefined
    ? input.data.find(t => ['inProgress', 'running'].includes(t.status))?.id || null : raw.activeTurnId;
  requireValue(active === null || (validId(active) && client.clean(active) === active), 'INTERNAL');
  const pending = controls(client, raw);
  const { known, ...history } = projectPage(client, input, active, previous);
  return {
    known, pending, loaded: sessions.has(threadId), sequence: raw.cursor?.sequence,
    data: {
      thread: row(client, raw.thread, sessions, harness, { activeTurnId: active, interactions: pending }), ...history,
      active_turn_id: active, interactions: pending.map(p => p.card),
    },
  };
}

async function history(client, cwd, threadId, cursor) {
  requireValue(typeof cursor === 'string' && cursor.length > 0);
  await metadata(client, cwd, threadId);
  const { turns, history_cursor } = projectPage(client, await page(client, threadId, cursor));
  // Remember only cursor hints. Every item request still checks the current
  // directory and loads the actual text from the Host.
  for (const t of turns) {
    client.pages.set(JSON.stringify([threadId, t.turn_id]), cursor);
    if (client.pages.size > 256) client.pages.delete(client.pages.keys().next().value);
  }
  return { turns, history_cursor };
}

async function readItem(client, cwd, threadId, turnId, itemId, offset = 0) {
  requireValue(validId(turnId) && validId(itemId) && Number.isSafeInteger(offset) && offset >= 0);
  const hint = client.pages.get(JSON.stringify([threadId, turnId]));
  let input, found;
  if (hint) {
    await metadata(client, cwd, threadId);
    try {
      const older = await page(client, threadId, hint);
      if (older.data.some(t => t.id === turnId)) input = older;
    } catch (error) {
      if (error.code !== 'BAD_REQUEST') throw error;
    }
  }
  if (!input) input = (await head(client, cwd, threadId)).input;
  const seen = new Set();
  for (;;) {
    const t = input.data.find(t => t.id === turnId);
    if (t) {
      const raw = t.items?.find(i => i.id === itemId);
      if (raw) found = item(client, raw, ['inProgress', 'running'].includes(t.status), true);
      break;
    }
    const cursor = input.nextCursor;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
    input = await page(client, threadId, cursor);
  }
  requireValue(found);
  const body = found.output ?? found.text;
  requireValue(offset <= body.length && !/[\uDC00-\uDFFF]/.test(body[offset] || ''));
  const text = chunk(body, offset);
  return { offset, text, length: body.length, next_offset: offset + text.length < body.length ? offset + text.length : null };
}

module.exports = { read, history, readItem };
