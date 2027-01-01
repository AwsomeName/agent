const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BLOCKED_ROOTS } = require('./security');

const WORKSPACE_LIST_VERSION = 1;
const DEFAULT_WORKSPACE_LIMIT = 25;
const MAX_WORKSPACE_LIMIT = 50;
const MAX_WORKSPACE_PAGE_BYTES = 7500;

function workspaceID(workspacePath) {
  return `ws_${crypto.createHash('sha256').update(workspacePath).digest('hex').slice(0, 20)}`;
}

function normalizeWorkspacePath(value, homeDir = os.homedir()) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const resolved = raw === '~' || raw === '~/'
    ? homeDir
    : raw.startsWith('~/')
      ? path.resolve(homeDir, raw.slice(2))
      : path.resolve(raw);
  return resolved;
}

function workspaceExists(workspacePath) {
  try { return fs.statSync(workspacePath).isDirectory(); } catch { return false; }
}

function safeWorkspaceName(value, workspacePath) {
  const requested = String(value || '').trim();
  return (requested || path.basename(workspacePath) || workspacePath).slice(0, 160);
}

function configuredWorkspaceFile(options = {}) {
  const stateDir = options.stateDir || path.join(options.homeDir || os.homedir(), '.chatcc');
  return options.configFile || path.join(stateDir, 'workspaces.json');
}

function configuredWorkspaceEntries(options = {}) {
  if (Array.isArray(options.configuredWorkspaces)) return options.configuredWorkspaces;
  const envValue = options.envValue ?? process.env.CHATCC_WORKSPACES;
  if (envValue) {
    try {
      const parsed = JSON.parse(envValue);
      if (Array.isArray(parsed)) return parsed;
      if (Array.isArray(parsed?.workspaces)) return parsed.workspaces;
    } catch {
      return String(envValue).split(path.delimiter).filter(Boolean);
    }
  }
  const filePath = configuredWorkspaceFile(options);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.workspaces)) return parsed.workspaces;
  } catch {}
  return [];
}

function parseConfiguredWorkspaceValue(value) {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.workspaces)) return parsed.workspaces;
  } catch {}
  return String(value).split(path.delimiter).filter(Boolean);
}

async function configuredWorkspaceEntriesAsync(options = {}) {
  if (Array.isArray(options.configuredWorkspaces)) return options.configuredWorkspaces;
  const envValue = options.envValue ?? process.env.CHATCC_WORKSPACES;
  if (envValue) return parseConfiguredWorkspaceValue(envValue);

  const filePath = configuredWorkspaceFile(options);
  const fsPromises = options.fsPromises || fs.promises;
  try {
    const parsed = JSON.parse(await fsPromises.readFile(filePath, 'utf8'));
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.workspaces)) return parsed.workspaces;
  } catch {}
  return [];
}

function isPathWithin(candidate, root) {
  return candidate === root || candidate.startsWith(root + path.sep);
}

function isBlockedWorkspacePath(workspacePath) {
  return BLOCKED_ROOTS.some(blocked => isPathWithin(workspacePath, blocked));
}

async function resolveRemoteWorkspace(requestedPath, options = {}) {
  const fsPromises = options.fsPromises || fs.promises;
  const homeDir = options.homeDir || os.homedir();
  const normalizedPath = normalizeWorkspacePath(requestedPath, homeDir);
  if (!normalizedPath) {
    return {
      ok: false,
      code: 'SESSION_WORKSPACE_PATH_REQUIRED',
      message: 'workspace_path is required for remote workspace sessions',
    };
  }

  let canonicalPath;
  try {
    canonicalPath = await fsPromises.realpath(normalizedPath);
  } catch (error) {
    return {
      ok: false,
      code: 'SESSION_WORKSPACE_NOT_FOUND',
      message: `Workspace path does not exist: ${normalizedPath}`,
    };
  }

  let stat;
  try {
    stat = await fsPromises.stat(canonicalPath);
  } catch {
    return {
      ok: false,
      code: 'SESSION_WORKSPACE_NOT_FOUND',
      message: `Workspace path does not exist: ${canonicalPath}`,
    };
  }
  if (!stat.isDirectory()) {
    return {
      ok: false,
      code: 'SESSION_WORKSPACE_NOT_DIRECTORY',
      message: `Workspace path is not a directory: ${canonicalPath}`,
    };
  }

  let allowed = !isBlockedWorkspacePath(canonicalPath) && isPathWithin(canonicalPath, homeDir);
  if (!allowed && options.allowConfigured !== false && !isBlockedWorkspacePath(canonicalPath)) {
    const configured = await configuredWorkspaceEntriesAsync({ ...options, homeDir, fsPromises });
    for (const entry of configured) {
      const entryPath = normalizeWorkspacePath(typeof entry === 'string' ? entry : entry?.path, homeDir);
      if (!entryPath) continue;
      try {
        const configuredCanonicalPath = await fsPromises.realpath(entryPath);
        if (configuredCanonicalPath === canonicalPath) {
          allowed = true;
          break;
        }
      } catch {}
    }
  }

  if (!allowed) {
    return {
      ok: false,
      code: 'SESSION_WORKSPACE_NOT_ALLOWED',
      message: `Workspace path is not allowed: ${canonicalPath}`,
    };
  }

  return {
    ok: true,
    workspacePath: canonicalPath,
    workspaceID: workspaceID(canonicalPath),
  };
}

function sortWorkspaceRecords(workspaces) {
  return workspaces.sort((a, b) => {
    if (a.exists !== b.exists) return a.exists ? -1 : 1;
    if ((a.lastUsedAt || 0) !== (b.lastUsedAt || 0)) return (b.lastUsedAt || 0) - (a.lastUsedAt || 0);
    if (a.kind !== b.kind) return a.kind === 'configured' ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
}

function collectWorkspaceRecords(options, configuredEntries, exists) {
  const homeDir = options.homeDir || os.homedir();
  const records = new Map();

  const upsert = ({ workspacePath, name, kind, lastUsedAt = null }) => {
    const normalizedPath = normalizeWorkspacePath(workspacePath, homeDir);
    if (!normalizedPath) return;
    const existing = records.get(normalizedPath);
    const timestamp = Number(lastUsedAt);
    const normalizedTimestamp = Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null;
    const configured = kind === 'configured';
    const sources = new Set(existing?.sources || []);
    sources.add(kind);
    records.set(normalizedPath, {
      id: workspaceID(normalizedPath),
      name: safeWorkspaceName(name || existing?.name, normalizedPath),
      path: normalizedPath,
      kind: configured || existing?.kind === 'configured' ? 'configured' : 'recent',
      lastUsedAt: Math.max(existing?.lastUsedAt || 0, normalizedTimestamp || 0) || null,
      exists: exists(normalizedPath),
      sources: [...sources].sort(),
    });
  };

  const sessions = typeof options.sessions?.getAll === 'function'
    ? options.sessions.getAll()
    : (options.sessions || {});
  for (const session of Object.values(sessions || {})) {
    upsert({
      workspacePath: session?.workspacePath,
      kind: 'recent',
      lastUsedAt: session?.lastActiveAt || session?.createdAt,
    });
  }

  for (const entry of options.threadRecords || []) {
    upsert({ workspacePath: entry.path, kind: 'recent', lastUsedAt: entry.updated_at });
  }

  for (const entry of configuredEntries) {
    const record = typeof entry === 'string' ? { path: entry } : (entry || {});
    upsert({
      workspacePath: record.path,
      name: record.name,
      kind: 'configured',
      lastUsedAt: record.lastUsedAt,
    });
  }

  return [...records.values()];
}

function collectWorkspaces(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const configured = configuredWorkspaceEntries({ ...options, homeDir });
  return sortWorkspaceRecords(collectWorkspaceRecords(
    { ...options, homeDir },
    configured,
    workspaceExists
  ));
}

async function canonicalizeWorkspaceRecords(workspaces, options = {}) {
  const fsPromises = options.fsPromises || fs.promises;
  const records = new Map();
  for (const workspace of workspaces) {
    let canonicalPath = workspace.path;
    let exists = workspace.exists;
    if (exists) {
      try {
        canonicalPath = await fsPromises.realpath(workspace.path);
        exists = (await fsPromises.stat(canonicalPath)).isDirectory();
      } catch {
        canonicalPath = workspace.path;
        exists = false;
      }
    }
    const candidate = {
      ...workspace,
      id: workspaceID(canonicalPath),
      path: canonicalPath,
      exists,
    };
    const current = records.get(canonicalPath);
    if (!current) {
      records.set(canonicalPath, candidate);
      continue;
    }
    const sources = [...new Set([...(current.sources || []), ...(candidate.sources || [])])].sort();
    const preferred = current.kind === 'configured'
      ? current
      : candidate.kind === 'configured' ? candidate : current;
    records.set(canonicalPath, {
      ...preferred,
      id: workspaceID(canonicalPath),
      path: canonicalPath,
      kind: current.kind === 'configured' || candidate.kind === 'configured' ? 'configured' : 'recent',
      lastUsedAt: Math.max(current.lastUsedAt || 0, candidate.lastUsedAt || 0) || null,
      exists: current.exists || candidate.exists,
      sources,
    });
  }
  return [...records.values()];
}

async function collectWorkspacesAsync(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const [configured, threadRecords] = await Promise.all([
    configuredWorkspaceEntriesAsync({ ...options, homeDir }),
    options.threadWorkspaces?.(),
  ]);
  const candidates = collectWorkspaceRecords(
    { ...options, homeDir, threadRecords },
    configured,
    () => true
  );
  const canonical = await canonicalizeWorkspaceRecords(candidates, options);
  return sortWorkspaceRecords(canonical);
}

function workspaceListPage(workspaces, request = {}) {
  const requestedLimit = Number(request.limit);
  const limit = Number.isInteger(requestedLimit)
    ? Math.min(Math.max(requestedLimit, 1), MAX_WORKSPACE_LIMIT)
    : DEFAULT_WORKSPACE_LIMIT;
  const requestedCursor = Number.parseInt(String(request.cursor || '0'), 10);
  const cursor = Number.isInteger(requestedCursor) && requestedCursor >= 0 ? requestedCursor : 0;
  const candidates = workspaces.slice(cursor, cursor + limit);
  const items = [];
  for (const candidate of candidates) {
    const nextItems = [...items, candidate];
    if (items.length > 0 && Buffer.byteLength(JSON.stringify(nextItems), 'utf8') > MAX_WORKSPACE_PAGE_BYTES) break;
    items.push(candidate);
  }
  const nextOffset = cursor + items.length;
  return {
    version: WORKSPACE_LIST_VERSION,
    cursor: String(cursor),
    workspaces: items,
    total: workspaces.length,
    next_cursor: nextOffset < workspaces.length ? String(nextOffset) : null,
  };
}

async function handleWorkspaceListRequest({ imClient, from, data = {}, sessions, agentID, options = {} }) {
  const workspaces = await collectWorkspacesAsync({ ...options, sessions });
  const page = workspaceListPage(workspaces, data);
  await imClient.sendCustomMessage(from, 'workspace_list_response', {
    request_id: data.request_id || '',
    agent_id: String(agentID || ''),
    client_id: from,
    generated_at: Date.now(),
    ...page,
  });
  return page;
}

module.exports = {
  WORKSPACE_LIST_VERSION,
  DEFAULT_WORKSPACE_LIMIT,
  MAX_WORKSPACE_LIMIT,
  MAX_WORKSPACE_PAGE_BYTES,
  collectWorkspaces,
  collectWorkspacesAsync,
  canonicalizeWorkspaceRecords,
  configuredWorkspaceEntries,
  configuredWorkspaceEntriesAsync,
  handleWorkspaceListRequest,
  normalizeWorkspacePath,
  resolveRemoteWorkspace,
  workspaceID,
  workspaceListPage,
};
