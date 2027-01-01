const fs = require('fs');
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
  const flags = Array.isArray(t.status?.activeFlags) ? t.status.activeFlags : [];
  const waiting = snapshot ? snapshot.interactions.length : flags.some(f => /waiting(On|For)(Approval|UserInput)/i.test(f));
  const state = t.status?.type || t.status;
  const status = waiting ? 'waiting' : snapshot?.activeTurnId || state === 'active' ? 'running'
    : ['idle', 'notLoaded'].includes(state) ? 'idle' : 'unknown';
  return {
    thread_id: id, title: client.clean(t.name || t.preview).slice(0, 512),
    ai: { id: ai, label: labels[ai] || client.clean(ai) },
    origin, status, updated_at: millis(t.updatedAt),
    control: reason ? 'read_only' : managed || sessions.has(id) ? 'full' : 'confirm',
    control_reason: reason,
  };
}

function decode(value) {
  if (value == null) return [null, 0];
  try {
    if (typeof value !== 'string') fail('BAD_REQUEST');
    const [cursor, index] = JSON.parse(Buffer.from(value, 'base64url'));
    if ((cursor === null || typeof cursor === 'string') && Number.isSafeInteger(index) && index >= 0)
      return [cursor, index];
  } catch { /* Invalid local cursor. */ }
  fail('BAD_REQUEST');
}

// A Host cwd predicate is lexical and can silently omit symlink aliases.
// Keep the raw page position, including rejected rows, when cutting a page.
async function* scan(client, value) {
  let [cursor, index] = decode(value);
  const tree = await client.rpc('codexhost/thread/tree/read');
  requireValue(tree?.parents && typeof tree.parents === 'object', 'HOST_UNSUPPORTED');
  const parents = new Set(Object.keys(tree.parents).filter(id => tree.parents[id]));
  const seen = new Set();
  const paths = new Map();
  const ids = new Set();
  do {
    if (seen.has(cursor)) fail('INTERNAL');
    seen.add(cursor);
    const page = await client.rpc('thread/list', {
      archived: false, cursor, sortKey: 'updated_at', sortDirection: 'desc', limit: 100,
    });
    requireValue(Array.isArray(page?.data), 'HOST_UNSUPPORTED');
    for (; index < page.data.length; index++) {
      const t = page.data[index];
      if (!visible(t, parents) || ids.has(t.id) || client.clean(t.id) !== t.id) continue;
      ids.add(t.id);
      if (!paths.has(t.cwd)) paths.set(t.cwd, real(t.cwd));
      const cwd = paths.get(t.cwd);
      if (cwd) yield { t, cwd, cursor, index };
    }
    cursor = page.nextCursor;
    index = 0;
  } while (cursor);
}

async function list(client, cwd, cursor, limit = 30) {
  requireValue(Number.isSafeInteger(limit) && limit > 0);
  const page = [];
  let next_cursor = null;
  for await (const entry of scan(client, cursor)) {
    if (entry.cwd !== cwd) continue;
    if (page.length === Math.min(limit, 50)) {
      next_cursor = Buffer.from(JSON.stringify([entry.cursor, entry.index])).toString('base64url');
      break;
    }
    page.push(entry.t);
  }
  const [sessions, harnesses] = await Promise.all([
    loaded(client), owners(client, page.filter(t => t.modelProvider === 'codexhost').map(t => t.id)),
  ]);
  return { threads: page.map(t => row(client, t, sessions, harnesses.get(t.id))), next_cursor };
}

async function workspaces(client) {
  const found = new Map();
  for await (const { t, cwd } of scan(client)) {
    if (!found.has(cwd)) found.set(cwd, client.clean(cwd) === cwd && (await resolveRemoteWorkspace(cwd)).ok ? 0 : null);
    if (found.get(cwd) !== null) found.set(cwd, Math.max(found.get(cwd), millis(t.updatedAt)));
  }
  return [...found].filter(([, time]) => time !== null).map(([path, updated_at]) => ({ path, updated_at }));
}

module.exports = { labels, millis, validId, workspace, verify, loaded, owners, row, list, workspaces };
