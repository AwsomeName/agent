const fs = require('fs');
const { randomUUID } = require('crypto');
const path = require('path');
const { resolveRemoteWorkspace } = require('../workspace-discovery');
const { fail, requireValue } = require('./thread-error');

const labels = { codex: 'Codex', 'claude-code': 'Claude Code', antigravity: 'agy' };
const millis = n => Number.isFinite(n) ? Math.round(n < 1e11 ? n * 1000 : n) : 0;
const validId = id => typeof id === 'string' && !!id.trim() && id.length <= 1024 && !/[\r\n\0]/.test(id);

// Native realpath uses the filesystem's spelling on case-insensitive volumes.
// Lowercasing strings would merge independent directories on Linux.
function real(cwd) {
  try {
    if (path.isAbsolute(cwd)) return fs.realpathSync.native(cwd);
  } catch { /* A stale Host directory must never match. */ }
}

async function workspace(value) {
  const cwd = real(value);
  if (!cwd || !(await resolveRemoteWorkspace(cwd)).ok) fail('WORKSPACE_DENIED');
  return cwd;
}

function verify(thread, id, cwd) {
  if (!thread || thread.id !== id || real(thread.cwd) !== cwd) fail('THREAD_NOT_FOUND');
}

function visible(t, parents) {
  return validId(t?.id) && !t.ephemeral && !t.archived && !t.archivedAt &&
    !t.parentThreadId && !t.agentRole && !t.agentNickname && !parents.has(t.id) &&
    (!t.threadSource || t.threadSource === 'user') &&
    !(t.source && typeof t.source === 'object') && !/^sub_?agent/i.test(t.source);
}

async function loaded(client) {
  const sessions = await client.rpc('codexhost/sessions/loaded/list');
  requireValue(Array.isArray(sessions), 'HOST_UNSUPPORTED');
  return new Map(sessions.map(s => [s.threadId, s.harnessId || 'codex']));
}

async function owners(client, ids) {
  if (!ids.length) return new Map();
  const result = await client.rpc('codexhost/thread/ownership/list', { threadIds: ids });
  requireValue(Array.isArray(result?.threads), 'HOST_UNSUPPORTED');
  return new Map(result.threads.map(t => [t.threadId, t.harnessId || (t.owner === 'codex' ? 'codex' : null)]));
}

function threadStatus(t, snapshot) {
  const flags = Array.isArray(t.status?.activeFlags) ? t.status.activeFlags : [];
  const waiting = snapshot ? snapshot.interactions.length : flags.some(f => /waiting(On|For)(Approval|UserInput)/i.test(f));
  const state = t.status?.type || t.status;
  return waiting ? 'waiting' : snapshot?.activeTurnId || state === 'active' ? 'running'
    : ['idle', 'notLoaded'].includes(state) ? 'idle' : 'unknown';
}

function row(client, t, sessions, harness, snapshot) {
  const id = t.id;
  const ai = sessions.get(id) || harness || t.harnessId || 'codex';
  requireValue(validId(ai) && client.clean(ai) === ai, 'HOST_UNSUPPORTED');
  const managed = ai !== 'codex' || t.modelProvider === 'codexhost' || /^codexhost/i.test(t.originator);
  const studio = t.originator === 'cclink_studio' && !managed && !sessions.has(id);
  const origin = managed || (t.originator === 'cclink_studio' && !studio) ? 'codexhost'
    : studio ? 'studio_local' : /^codex[ _]desktop$/i.test(t.originator) ? 'codex_desktop' : 'other';
  const reason = studio ? 'studio_local' : t.canAcceptDirectInput === false || t.nativeSendError || t.readOnly
    ? 'host_read_only' : null;
  return {
    thread_id: id, title: client.clean(t.name || t.preview).slice(0, 512),
    ai: { id: ai, label: labels[ai] || client.clean(ai) },
    origin, status: t.listStatus || threadStatus(t, snapshot), updated_at: millis(t.updatedAt),
    control: reason ? 'read_only' : managed || sessions.has(id) ? 'full' : 'confirm',
    control_reason: reason,
  };
}

// The Web client changes on reconnect. Never reuse directory data across
// credentials or Host generations. Only keep the fields needed for a row.
const directories = new WeakMap();
const FRESH_MS = 30000;
const CURSOR_MS = 5 * 60000;
const MAX_VIEWS = 64;

function directory(client) {
  if (!directories.has(client)) directories.set(client, { pages: new Map() });
  return directories.get(client);
}

function invalidate(client, frame) {
  const index = directories.get(client)?.index;
  if (!index) return;
  if (frame) {
    // Bursts from other clients should not trigger back-to-back global
    // scans. Bound event-driven refreshes to one per ten seconds.
    if (frame.type !== 'reset' && !['thread/started', 'thread/archived', 'thread/unarchived',
      'thread/deleted', 'thread/name/updated'].includes(frame.method)) return;
    index.ttl = Math.min(index.ttl, 10000);
  } else {
    index.ttl = 0;
  }
}

function entry(client, t) {
  const { id, cwd, updatedAt, harnessId } = t;
  return {
    id, cwd, updatedAt, harnessId,
    name: client.clean(t.name || t.preview).slice(0, 512),
    originator: /^codexhost/i.test(t.originator) ? 'codexhost'
      : /^codex[ _]desktop$/i.test(t.originator) ? 'codex_desktop'
      : t.originator === 'cclink_studio' ? 'cclink_studio' : null,
    modelProvider: t.modelProvider === 'codexhost' ? 'codexhost' : null,
    readOnly: !!(t.nativeSendError || t.readOnly || t.canAcceptDirectInput === false),
    listStatus: threadStatus(t),
  };
}

// A state-DB-only query can disagree with the ordinary list on a thread's
// actual cwd. A lexical cwd query can miss aliases. Always finish the normal
// unscoped traversal before declaring the end of a project.
async function fetchPage(client, cursor, cwd) {
  const page = await client.rpc('thread/list', {
    archived: false, cursor, sortKey: 'updated_at', sortDirection: 'desc', limit: 100,
    ...(cwd ? { cwd } : {}),
  });
  requireValue(Array.isArray(page?.data), 'HOST_UNSUPPORTED');
  return page;
}

function collect(client, parents, page, rows) {
  for (const t of page.data) {
    if (!visible(t, parents) || rows.has(t.id) || client.clean(t.id) !== t.id ||
        typeof t.cwd !== 'string' || client.clean(t.cwd) !== t.cwd) continue;
    rows.set(t.id, entry(client, t));
  }
}

function start(client, state) {
  const index = { rows: new Map(), scoped: new Map(), started: Date.now(), ttl: FRESH_MS };
  state.index = index;
  index.head = Promise.all([client.rpc('codexhost/thread/tree/read'), fetchPage(client, null)])
    .then(([tree, page]) => {
      requireValue(tree?.parents && typeof tree.parents === 'object', 'HOST_UNSUPPORTED');
      index.parents = new Set(Object.keys(tree.parents).filter(id => tree.parents[id]));
      collect(client, index.parents, page, index.rows);
      return page.nextCursor;
    });
  index.complete = index.head.then(async cursor => {
    const seen = new Set();
    while (cursor) {
      if (seen.has(cursor)) fail('INTERNAL');
      seen.add(cursor);
      const page = await fetchPage(client, cursor);
      collect(client, index.parents, page, index.rows);
      cursor = page.nextCursor;
    }
    index.finished = Date.now();
    index.scoped.clear();
  });
  // A recent project can already have returned a first page. Propagate a
  // later scan failure to continuations and allow a fresh request to retry.
  index.complete.catch(() => {
    if (state.index === index) state.index = null;
  });
  return index;
}

function current(client) {
  const state = directory(client);
  const index = state.index;
  if (index && (index.finished == null || Date.now() - index.finished < index.ttl)) return index;
  return start(client, state);
}

// Re-resolve distinct spellings on each request. A symlink may have moved
// since discovery, even while the metadata cache is still fresh.
function byPath(rows) {
  const paths = new Map();
  const result = new Map();
  for (const t of rows.values()) {
    if (!paths.has(t.cwd)) paths.set(t.cwd, real(t.cwd));
    const cwd = paths.get(t.cwd);
    if (!cwd) continue;
    if (!result.has(cwd)) result.set(cwd, []);
    result.get(cwd).push(t);
  }
  return result;
}

async function first(client, index, cwd) {
  await index.head;
  // Let fast Hosts finish short scans and render a full page. This only
  // bounds the wait for more rows, never the traversal itself.
  const remaining = index.started + 150 - Date.now();
  if (index.finished == null && remaining > 0) {
    let timer;
    try {
      await Promise.race([index.complete, new Promise(resolve => { timer = setTimeout(resolve, remaining); })]);
    } finally { clearTimeout(timer); }
  }
  if (index.finished != null) return;
  const hits = byPath(index.rows).get(cwd);
  if (hits) return hits;
  // A sparse, older project may be at the very end of the global list.
  // Race a single filtered page against the shared traversal, never rely
  // on the filter for authorization or as proof the project is empty.
  if (!index.scoped.has(cwd)) {
    const lookup = fetchPage(client, null, cwd).then(page => {
      const rows = new Map();
      collect(client, index.parents, page, rows);
      return byPath(rows).get(cwd);
    }).catch(() => null);
    index.scoped.set(cwd, lookup);
  }
  const filtered = await Promise.race([index.complete, index.scoped.get(cwd)]);
  if (filtered) return filtered;
  await index.complete;
}

function remember(client, cwd, index, rows, limit) {
  const pages = directory(client).pages;
  for (const [key, value] of pages) if (value.expires <= Date.now()) pages.delete(key);
  if (pages.size >= MAX_VIEWS) pages.delete(pages.keys().next().value);
  const key = randomUUID();
  const view = { key, cwd, expires: Date.now() + CURSOR_MS };
  pages.set(key, view);
  if (index.finished != null) {
    view.rows = rows;
  } else {
    // Pin what the caller saw, then append only unseen IDs. A newer scan
    // or an alias appearing on a later Host page cannot shift this cursor.
    const prefix = rows.slice(0, limit);
    view.ready = index.complete.then(() => {
      const all = byPath(index.rows).get(cwd) || [];
      const seen = new Set(prefix.map(t => t.id));
      view.rows = prefix.concat(all.filter(t => !seen.has(t.id)));
    });
    view.ready.catch(() => { /* Report the scan failure when the cursor is used. */ });
  }
  return view;
}

async function list(client, cwd, cursor, limit = 30) {
  requireValue(Number.isSafeInteger(limit) && limit > 0);
  limit = Math.min(limit, 50);
  let view, rows, offset = 0;
  if (cursor == null) {
    const index = current(client);
    rows = await first(client, index, cwd);
    if (index.finished != null) rows = byPath(index.rows).get(cwd) || [];
    if (index.finished == null || rows.length > limit) view = remember(client, cwd, index, rows, limit);
  } else {
    requireValue(typeof cursor === 'string');
    const [key, pos, extra] = cursor.split('.');
    view = directory(client).pages.get(key);
    offset = Number(pos);
    requireValue(view && view.cwd === cwd && view.expires > Date.now() && extra === undefined &&
      Number.isSafeInteger(offset) && offset > 0);
    await view.ready;
    rows = view.rows;
  }
  const page = [];
  while (offset < rows.length && page.length < limit) {
    const t = rows[offset++];
    if (real(t.cwd) === cwd) page.push(t);
  }
  const next_cursor = view && (!view.rows || offset < view.rows.length) ? view.key + '.' + offset : null;
  const [sessions, harnesses] = await Promise.all([
    loaded(client), owners(client, page.filter(t => t.modelProvider === 'codexhost').map(t => t.id)),
  ]);
  return { threads: page.map(t => row(client, t, sessions, harnesses.get(t.id))), next_cursor };
}

async function workspaces(client) {
  const index = current(client);
  await index.complete;
  const found = [];
  for (const [path, rows] of byPath(index.rows)) {
    if (client.clean(path) !== path || !(await resolveRemoteWorkspace(path)).ok) continue;
    const updated_at = rows.reduce((time, t) => Math.max(time, millis(t.updatedAt)), 0);
    found.push({ path, updated_at });
  }
  return found;
}

module.exports = { labels, millis, validId, workspace, verify, loaded, owners, row, list, workspaces, invalidate };
