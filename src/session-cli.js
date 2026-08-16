const fs = require('fs');
const os = require('os');
const path = require('path');
const { isWorkspaceAllowed, resolveHomePath } = require('./security');
const { getRuntimeSessionId, getSessionRuntime } = require('./runtime-session');

const DEFAULT_LIMIT = 50;

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, data: null };
  const raw = fs.readFileSync(filePath, 'utf-8');
  return { exists: true, data: JSON.parse(raw) };
}

function readPairedClientIDs(chatccDir) {
  const ids = new Set();
  const multiPath = path.join(chatccDir, 'paired-clients.json');
  const singlePath = path.join(chatccDir, 'paired-client.json');

  try {
    const multi = readJsonIfExists(multiPath);
    if (Array.isArray(multi.data?.clients)) {
      for (const client of multi.data.clients) {
        if (client?.client_id) ids.add(String(client.client_id));
      }
    }
  } catch {}

  try {
    const single = readJsonIfExists(singlePath);
    if (single.data?.client_id) ids.add(String(single.data.client_id));
  } catch {}

  return ids;
}

function workspaceHealth(workspacePath) {
  const resolved = workspacePath ? resolveHomePath(workspacePath) : '';
  const exists = !!resolved && fs.existsSync(resolved);
  let isDirectory = false;
  if (exists) {
    try { isDirectory = fs.statSync(resolved).isDirectory(); } catch {}
  }
  return {
    resolved_path: resolved || '',
    workspace_exists: exists,
    workspace_is_directory: isDirectory,
    workspace_allowed: exists && isDirectory && isWorkspaceAllowed(resolved),
  };
}

function normalizeSessionEntry(sessionID, session, pairedClientIDs, now = Date.now()) {
  const runtime = getSessionRuntime(session || {});
  const runtimeSessionID = getRuntimeSessionId(session || {});
  const workspace = workspaceHealth(String(session?.workspacePath || ''));
  const clientID = String(session?.clientID || '');
  const createdAt = Number(session?.createdAt || 0);
  const lastActiveAt = Number(session?.lastActiveAt || createdAt || 0);
  const clientPaired = clientID ? pairedClientIDs.has(clientID) : false;
  const warnings = [];

  if (!clientID) warnings.push('missing clientID');
  else if (!clientPaired) warnings.push('client is not in paired-clients.json');
  if (!workspace.resolved_path) warnings.push('missing workspacePath');
  else if (!workspace.workspace_exists) warnings.push('workspace path does not exist');
  else if (!workspace.workspace_is_directory) warnings.push('workspace path is not a directory');
  else if (!workspace.workspace_allowed) warnings.push('workspace path is not allowed');
  if (!runtimeSessionID) warnings.push('missing runtimeSessionId');

  return {
    session_id: String(sessionID || ''),
    client_id: clientID,
    workspace_path: String(session?.workspacePath || ''),
    ...workspace,
    runtime,
    runtime_session_id: runtimeSessionID || null,
    claude_session_id: session?.claudeSessionId || null,
    workspace_restricted: !!session?.workspaceRestricted,
    created_at: createdAt || null,
    last_active_at: lastActiveAt || null,
    age_ms: lastActiveAt ? Math.max(0, now - lastActiveAt) : null,
    client_paired: clientPaired,
    warnings,
  };
}

function parseSessionsArgs(args = []) {
  const options = {
    json: false,
    limit: DEFAULT_LIMIT,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--limit') {
      const value = Number(args[++i]);
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error('--limit must be a positive integer');
      }
      options.limit = value;
    } else if (arg.startsWith('--limit=')) {
      const value = Number(arg.slice('--limit='.length));
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error('--limit must be a positive integer');
      }
      options.limit = value;
    } else {
      throw new Error(`Unknown sessions option: ${arg}`);
    }
  }
  return options;
}

function inspectSessions(options = {}) {
  const chatccDir = options.chatccDir || path.join(os.homedir(), '.chatcc');
  const sessionsPath = path.join(chatccDir, 'sessions.json');
  const pairedClientIDs = readPairedClientIDs(chatccDir);
  const now = options.now || Date.now();
  const limit = options.limit || DEFAULT_LIMIT;

  const sessionsFile = readJsonIfExists(sessionsPath);
  const rawSessions = sessionsFile.data && typeof sessionsFile.data === 'object' && !Array.isArray(sessionsFile.data)
    ? sessionsFile.data
    : {};
  const sessions = Object.entries(rawSessions)
    .map(([sessionID, session]) => normalizeSessionEntry(sessionID, session, pairedClientIDs, now))
    .sort((a, b) => (b.last_active_at || 0) - (a.last_active_at || 0));

  return {
    store: sessionsPath,
    exists: sessionsFile.exists,
    count: sessions.length,
    shown: sessions.slice(0, limit),
    limit,
    paired_client_count: pairedClientIDs.size,
  };
}

function formatAge(ms) {
  if (ms === null || ms === undefined) return '-';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour}h ago`;
  const day = Math.floor(hour / 24);
  return `${day}d ago`;
}

function formatTime(ts) {
  if (!ts) return '-';
  try { return new Date(ts).toISOString(); } catch { return '-'; }
}

function formatSessionsReport(report) {
  const lines = [];
  lines.push('CCLink Agent Sessions');
  lines.push(`  store: ${report.store}`);
  lines.push(`  exists: ${report.exists ? 'yes' : 'no'}`);
  lines.push(`  count: ${report.count}`);
  lines.push(`  paired_clients: ${report.paired_client_count}`);
  if (report.count > report.shown.length) lines.push(`  shown: ${report.shown.length} (limit ${report.limit})`);
  lines.push('');

  if (report.shown.length === 0) {
    lines.push('  No local Agent sessions found.');
    return lines.join('\n');
  }

  report.shown.forEach((session, index) => {
    lines.push(`${index + 1}. ${session.session_id}`);
    lines.push(`   client: ${session.client_id || '-'}`);
    lines.push(`   workspace: ${session.workspace_path || '-'}`);
    if (session.resolved_path && session.resolved_path !== session.workspace_path) {
      lines.push(`   resolved: ${session.resolved_path}`);
    }
    lines.push(`   runtime: ${session.runtime || '-'}`);
    lines.push(`   runtime_session_id: ${session.runtime_session_id || '-'}`);
    lines.push(`   claude_session_id: ${session.claude_session_id || '-'}`);
    lines.push(`   restricted: ${session.workspace_restricted ? 'yes' : 'no'}`);
    lines.push(`   last_active: ${formatTime(session.last_active_at)} (${formatAge(session.age_ms)})`);
    lines.push(`   created: ${formatTime(session.created_at)}`);
    lines.push('   health:');
    lines.push(`     workspace_exists: ${session.workspace_exists ? 'yes' : 'no'}`);
    lines.push(`     workspace_allowed: ${session.workspace_allowed ? 'yes' : 'no'}`);
    lines.push(`     client_paired: ${session.client_paired ? 'yes' : 'no'}`);
    if (session.warnings.length) {
      lines.push('   warnings:');
      for (const warning of session.warnings) lines.push(`     - ${warning}`);
    }
    lines.push('');
  });

  return lines.join('\n').trimEnd();
}

function runSessionsCommand(args = process.argv.slice(3), deps = {}) {
  try {
    const options = parseSessionsArgs(args);
    const report = inspectSessions({ ...options, chatccDir: deps.chatccDir, now: deps.now });
    const stdout = deps.stdout || process.stdout;
    if (options.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      stdout.write(`${formatSessionsReport(report)}\n`);
    }
    return 0;
  } catch (error) {
    const stderr = deps.stderr || process.stderr;
    stderr.write(`sessions failed: ${error.message}\n`);
    stderr.write('Usage: chatcc sessions [--json] [--limit N]\n');
    return 1;
  }
}

module.exports = {
  DEFAULT_LIMIT,
  parseSessionsArgs,
  inspectSessions,
  formatSessionsReport,
  runSessionsCommand,
};
