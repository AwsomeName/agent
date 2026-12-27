const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocket } = require('ws');
const { WorkspacePtyManager, PTY_PROTOCOL_VERSION, validPtyIdentifier } = require('./workspace-pty-manager');
const { workspaceID } = require('./workspace-discovery');
const { PTY_API, PTY_ROUTES, ptyError, ptyEvent, StudioPtyTransport } = require('./studio-pty-transport');
const { TerminalBridge } = require('./terminal-bridge');
const { probeNodePtySupport } = require('./terminal-capabilities');
const { buildTerminalCapability } = require('./terminal-capability-summary');
const { RuntimeBridge } = require('./runtime-bridge');
const { CODEXHOST_RUNTIME_ID } = require('./runtimes/codexhost');
const { RuntimeRegistry, loadRuntimeDiscovery } = require('./runtime-registry');
const { UtilityWorkerSupervisor } = require('./utility-worker-supervisor');
const { collectServerMeta, ServerWorkspaceCache } = require('./server-info');
const { BLOCKED_ROOTS } = require('./security');
const {
  cooperativeSort,
  resolvePath,
  isSensitivePath,
  isBinary,
  mimeTypeForPath,
  FILE_SKIP_DIRS,
  FILE_READ_MAX_LINES,
  FILE_READ_MAX_SIZE,
} = require('./file-service');
const {
  REMOTE_CAPABILITIES,
  REMOTE_EVENT_TYPES,
  REMOTE_ERROR_CODES,
  RemoteProtocolError,
  okEnvelope,
  errorEnvelope,
  traceId,
  protocolCompatibilityCheck,
  mapImEventToRemoteEvent,
} = require('./remote-protocol');
const {
  validateRemoteSessionToken,
  tokenFromHttpRequest,
  requireScope,
} = require('./remote-auth');

const FILE_WRITE_MAX_SIZE = 2 * 1024 * 1024;
const DELETE_RECURSIVE_MAX_ENTRIES = 10000;
const RENAME_SECURITY_SCAN_MAX_ENTRIES = 10000;

function registryRuntimeReport(snapshot = {}) {
  const runtimes = Array.isArray(snapshot.diagnostics) ? snapshot.diagnostics : [];
  return {
    env_source: 'runtime_registry',
    env_file: '',
    refresh_state: snapshot.refresh_state || 'pending',
    checked_at: snapshot.checked_at || null,
    stale: !!snapshot.stale,
    count: runtimes.length,
    runtimes: runtimes.map(meta => ({
      ...meta,
      status: meta.preflight_pending ? 'checking' : meta.preflight_ok === false ? 'missing' : 'ok',
      capabilities: Object.entries(meta.capabilities || {})
        .filter(([, enabled]) => enabled === true)
        .map(([name]) => name)
        .sort(),
    })),
  };
}

function runtimeReportSummary(report = {}) {
  return {
    version: 1,
    refresh_state: report.refresh_state,
    checked_at: report.checked_at,
    stale: !!report.stale,
    count: Number.isSafeInteger(report.count) ? report.count : 0,
  };
}

function runtimeSelectorSummary(runtime = {}) {
  return {
    id: runtime.id,
    label: runtime.label || runtime.id,
    base_runtime: runtime.base_runtime,
    runtime_kind: runtime.runtime_kind,
    capabilities: runtime.capabilities,
  };
}

function scopedServerMeta(meta = {}) {
  const runtimeInventory = meta.runtime_inventory && typeof meta.runtime_inventory === 'object'
    ? meta.runtime_inventory
    : {};
  const {
    runtime_version: _runtimeVersion,
    runtime_adapter: _runtimeAdapter,
    runtime_adapter_status: _runtimeAdapterStatus,
    runtime_adapter_reason: _runtimeAdapterReason,
    legacy_cli_bridge: _legacyCliBridge,
    legacy_cli_deprecated: _legacyCliDeprecated,
    claude_version: _claudeVersion,
    claudeVersion: _claudeVersionLegacy,
    ...safeMeta
  } = meta;
  return {
    ...safeMeta,
    runtimes: Array.isArray(meta.runtimes)
      ? meta.runtimes.map(runtimeSelectorSummary)
      : [],
    runtime_inventory: {
      version: runtimeInventory.version,
      refresh_state: runtimeInventory.refresh_state,
      checked_at: runtimeInventory.checked_at,
      stale: !!runtimeInventory.stale,
      count: Array.isArray(runtimeInventory.runtimes)
        ? runtimeInventory.runtimes.length
        : 0,
    },
  };
}

function bytes(text) {
  return Buffer.byteLength(String(text || ''), 'utf8');
}

async function realpathMaybe(fsPromises, target) {
  try { return await fsPromises.realpath(target); } catch { return ''; }
}

async function pathExists(fsPromises, target) {
  try {
    await fsPromises.lstat(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

async function lstatMaybe(fsPromises, target) {
  try {
    return await fsPromises.lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function writeWithoutFollowingFinalSymlink(fsPromises, target, content, createOnly) {
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const flags = fs.constants.O_WRONLY
    | fs.constants.O_CREAT
    | noFollow
    | (createOnly ? fs.constants.O_EXCL : fs.constants.O_TRUNC);
  const handle = await fsPromises.open(target, flags, 0o666);
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
}

function isInside(child, root) {
  if (!child || !root) return false;
  return child === root || child.startsWith(root + path.sep);
}

function safeName(name) {
  return typeof name === 'string'
    && name.length > 0
    && name.length <= 255
    && !name.includes('/')
    && !name.includes('\0')
    && name !== '.'
    && name !== '..';
}

function safeRelativeSegments(relativePath) {
  return String(relativePath || '')
    .split(path.sep)
    .filter(Boolean)
    .every(safeName);
}

function hasSensitiveScope(principal) {
  return Array.isArray(principal?.scopes) && principal.scopes.includes('files:sensitive');
}

async function nearestExistingAncestor(fsPromises, target) {
  let current = path.dirname(target);
  while (current && current !== path.dirname(current)) {
    if (await pathExists(fsPromises, current)) return current;
    current = path.dirname(current);
  }
  return await pathExists(fsPromises, current) ? current : '';
}

async function sortedDirectoryEntries(fsPromises, dirPath) {
  const entries = (await fsPromises.readdir(dirPath, { withFileTypes: true }))
    .filter(entry => !FILE_SKIP_DIRS.includes(entry.name) && !entry.name.startsWith('.') && !entry.isSymbolicLink());
  return cooperativeSort(entries, (a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

class RemoteEventSink {
  constructor(options = {}) {
    this.events = [];
    this.onEvent = options.onEvent || null;
    this.verbose = !!options.verbose;
  }

  async sendCustomMessage(to, ccType, payload = {}) {
    const event = mapImEventToRemoteEvent(ccType, payload);
    event.to = to;
    this.events.push(event);
    if (this.events.length > 1000) this.events.shift();
    if (this.verbose) {
      process.stderr.write(`${JSON.stringify({ type: 'remote_event', event })}\n`);
    }
    if (this.onEvent) await this.onEvent(event);
    return `${ccType}-${Date.now()}`;
  }
}

class CCLinkStudioRemoteRuntime {
  constructor(options = {}) {
    this.options = options;
    this.usageStore = options.usageStore || require('./usage-store').getUsageStore();
    this.subscriptionProbe = options.subscriptionProbe || require('./subscription-probe').probeSubscriptions;
    this.codexHostTurns = new Map();
    this.workspaceRoot = path.resolve(
      options.workspaceRoot
      || process.env.CCLINK_STUDIO_REMOTE_WORKSPACE_ROOT
      || process.cwd()
    );
    this.agentID = options.agentID || process.env.CHATCC_AGENT_ID || os.hostname();
    this.verbose = !!options.verboseProtocolLog;
    this._fs = options.fsPromises || fs.promises;
    this.ptyTransport = new StudioPtyTransport();
    // An injected manager is dedicated to this runtime, including its
    // transport and shutdown. Keep its pairing and workspace policies.
    this.workspacePtyManager = options.workspacePtyManager || null;
    if (this.workspacePtyManager) this.workspacePtyManager.imClient = this.ptyTransport;
    this.utilityWorkerSupervisor = options.utilityWorkerSupervisor || null;
    this.ownsUtilityWorkerSupervisor = !options.utilityWorkerSupervisor;
    this.runtimeDiscoveryTimeoutMs = Number(options.runtimeDiscoveryTimeoutMs || 15000);
    this.runtimeWorkerLogger = options.logger || console;
    if (options.runtimeRegistry) {
      this.runtimeRegistry = options.runtimeRegistry;
    } else {
      this.runtimeRegistry = new RuntimeRegistry({
        ...(options.runtimeFactory ? { runtimeFactory: options.runtimeFactory } : {}),
        loadDiscovery: () => this.loadRuntimeDiscovery(),
        logger: options.logger || console,
      });
    }
    this.serverWorkspaceCache = options.serverWorkspaceCache || new ServerWorkspaceCache({
      homeDir: options.homeDir || os.homedir(),
      fsPromises: this._fs,
    });
    if (options.autoRefresh !== false) {
      this.runtimeRegistry.refresh().catch(() => {});
      this.serverWorkspaceCache.refresh().catch(() => {});
      this.refreshTerminalProbe();
    }
  }

  async loadRuntimeDiscovery() {
    let supervisor = this.utilityWorkerSupervisor;
    if (!supervisor || supervisor.closed) {
      supervisor = new UtilityWorkerSupervisor({ logger: this.runtimeWorkerLogger });
      this.utilityWorkerSupervisor = supervisor;
      this.ownsUtilityWorkerSupervisor = true;
    }
    try {
      return await loadRuntimeDiscovery(supervisor, this.runtimeDiscoveryTimeoutMs);
    } finally {
      if (this.ownsUtilityWorkerSupervisor && this.utilityWorkerSupervisor === supervisor) {
        supervisor.close();
        this.utilityWorkerSupervisor = null;
      }
    }
  }

  authenticate(token, extra = {}) {
    const principal = validateRemoteSessionToken(token, {
      ...this.options,
      ...extra,
      workspaceRoots: this.workspaceRootsForClaims(extra.claims || {}),
    });
    if (!principal.workspaceRoots.length) principal.workspaceRoots = [this.workspaceRoot];
    return principal;
  }

  workspaceRootsForClaims() {
    return [this.workspaceRoot];
  }

  runtimeSnapshot() {
    return this.runtimeRegistry.refreshIfStale?.() || this.runtimeRegistry.snapshot();
  }

  capabilityProbe(principal, traceID) {
    requireScope(principal, 'server:meta');
    const runtimes = registryRuntimeReport(this.runtimeSnapshot());
    const terminal = this.terminalCapability();
    const capabilities = {
      [REMOTE_CAPABILITIES.SERVER_META]: true,
      [REMOTE_CAPABILITIES.CAPABILITY_PROBE]: true,
      [REMOTE_CAPABILITIES.FILE_TREE]: true,
      [REMOTE_CAPABILITIES.FILE_READ]: true,
      [REMOTE_CAPABILITIES.FILE_WRITE]: true,
      [REMOTE_CAPABILITIES.FILE_CREATE]: true,
      [REMOTE_CAPABILITIES.FILE_RENAME]: true,
      [REMOTE_CAPABILITIES.FILE_DELETE]: true,
      [REMOTE_CAPABILITIES.FILE_SEARCH]: true,
      [REMOTE_CAPABILITIES.TERMINAL_COMMAND]: terminal.level !== 'none',
      [REMOTE_CAPABILITIES.TERMINAL_PTY]: terminal.level === 'pty',
      [REMOTE_CAPABILITIES.RUNTIME_PROBE]: true,
      [REMOTE_CAPABILITIES.RUNTIME_SESSION_STREAM]: true,
      [REMOTE_CAPABILITIES.USAGE_SUBSCRIPTIONS]: true,
      [REMOTE_CAPABILITIES.VERBOSE_PROTOCOL_LOG]: true,
      [REMOTE_CAPABILITIES.PROTOCOL_COMPAT_CHECK]: true,
    };
    return okEnvelope(traceID, {
      capabilities,
      terminal_capability: terminal,
      pty_api: PTY_API,
      terminal_pty_api: PTY_API,
      model_usage: this.usageStore.capability(),
      capability_list: Object.keys(capabilities).filter(key => capabilities[key]),
      event_types: REMOTE_EVENT_TYPES,
      scopes_required: {
        server_meta: 'server:meta',
        files_read: 'files:read',
        files_write: 'files:write',
        terminal_command: 'terminal:exec',
        terminal_pty: 'terminal:pty',
        runtime_probe: 'runtime:probe',
        runtime_session_stream: 'runtime:run',
        model_usage: 'usage:read',
        [REMOTE_CAPABILITIES.USAGE_SUBSCRIPTIONS]: 'usage:read',
      },
      workspace_roots: this.publicRoots(principal),
      runtime_probe: runtimeReportSummary(runtimes),
    });
  }

  serverMeta(principal, traceID) {
    requireScope(principal, 'server:meta');
    const meta = collectServerMeta({
      agentID: this.agentID,
      runtimeSnapshot: this.runtimeSnapshot(),
      workspaceSnapshot: this.serverWorkspaceCache.snapshot(),
    });
    const remoteMeta = {
      protocol_version: 1,
      product: 'cclink.studio',
      workspace_roots: this.publicRoots(principal),
      error_codes: Object.values(REMOTE_ERROR_CODES),
      event_types: REMOTE_EVENT_TYPES,
      terminal_capability: this.terminalCapability(),
      pty_api: PTY_API,
      terminal_pty_api: PTY_API,
    };
    return okEnvelope(traceID, {
      server_meta: {
        ...scopedServerMeta(meta),
        cclink_studio_remote: remoteMeta,
      },
    });
  }

  protocolCheck(principal, body = {}, traceID) {
    requireScope(principal, 'server:meta');
    return okEnvelope(traceID, {
      compatibility: protocolCompatibilityCheck(body.peer || body),
      agent: {
        product: 'cclink.studio',
        protocol: 'cclink.studio.remote',
        protocol_version: 1,
        min_protocol_version: 1,
      },
    });
  }

  runtimeProbe(principal, body = {}, traceID) {
    requireScope(principal, 'runtime:probe');
    const report = registryRuntimeReport(this.runtimeSnapshot());
    const runtimeID = body.runtime || '';
    return okEnvelope(traceID, {
      requested_runtime: runtimeID,
      runtime_probe: runtimeID
        ? {
          ...report,
          runtimes: report.runtimes.filter(runtime => runtime.id === runtimeID || runtime.base_runtime === runtimeID),
        }
        : report,
    });
  }

  publicRoots(principal) {
    return this.allowedRoots(principal).map(root => ({ path: root, kind: root === this.workspaceRoot ? 'default' : 'token' }));
  }

  allowedRoots(principal) {
    const roots = (principal?.workspaceRoots?.length ? principal.workspaceRoots : [this.workspaceRoot])
      .map(root => path.resolve(String(root || this.workspaceRoot)))
      .filter(Boolean);
    return [...new Set(roots)];
  }

  async resolvedAllowedRoots(principal) {
    const roots = await Promise.all(this.allowedRoots(principal).map(async root => (
      await realpathMaybe(this._fs, root) || root
    )));
    return [...new Set(roots)];
  }

  // Real bounded spawn probe (same one the workspace PTY uses), cached.
  // Until the first probe completes the level is command_only with a pending
  // reason, never an optimistic package-load-only "pty".
  terminalCapability() {
    const manager = this.workspacePtyManager?.capability();
    const probe = this._ptyProbe || { available: false, reason: 'node_pty_probe_pending' };
    return buildTerminalCapability({
      ptyAvailable: manager?.terminal_workspace_pty ?? probe.available,
      reason: manager?.terminal_workspace_pty_reason ?? probe.reason,
      helperPath: probe.helperPath,
    });
  }

  refreshTerminalProbe() {
    if (this.options.workspacePtyManager) return this.workspacePtyManager.ready();
    if (!this._ptyProbePromise) {
      this._ptyProbePromise = Promise.resolve()
        .then(() => (this.options.probeNodePtySupport || probeNodePtySupport)())
        .then(result => {
          this._ptyProbe = {
            available: !!result.available,
            module: result.available ? result.module : null,
            reason: result.reason || '',
            helperPath: result.helperPath,
          };
        })
        .catch(error => { this._ptyProbe = { available: false, reason: `node_pty_probe_failed:${error?.code || 'UNKNOWN'}` }; })
        .finally(() => { this._ptyProbePromise = null; });
    }
    return this._ptyProbePromise;
  }

  async explainPath(principal, targetPath, options = {}) {
    const op = options.operation || 'read';
    const allowMissingTarget = !!options.allowMissingTarget;
    const resolved = resolvePath(String(targetPath || ''));
    if (!resolved) {
      return { allowed: false, code: REMOTE_ERROR_CODES.PATH_INVALID, reason: 'invalid_path', input_path: targetPath };
    }
    let checkPath = '';
    let parentReal = '';
    if (await pathExists(this._fs, resolved)) {
      checkPath = await realpathMaybe(this._fs, resolved);
      if (!checkPath) return { allowed: false, code: REMOTE_ERROR_CODES.NOT_FOUND, reason: 'not_found', resolved_path: resolved };
    } else if (allowMissingTarget) {
      const parentPath = path.dirname(resolved);
      const parentPathExists = await pathExists(this._fs, parentPath);
      const ancestorPath = parentPathExists
        ? parentPath
        : options.allowMissingParentDirs === true
          ? await nearestExistingAncestor(this._fs, resolved)
          : '';
      parentReal = await realpathMaybe(this._fs, ancestorPath);
      if (!parentReal) return { allowed: false, code: REMOTE_ERROR_CODES.NOT_FOUND, reason: 'parent_not_found', resolved_path: resolved };
      const relativeFromAncestor = path.relative(ancestorPath, resolved);
      if (!relativeFromAncestor || relativeFromAncestor.startsWith('..') || path.isAbsolute(relativeFromAncestor) || !safeRelativeSegments(relativeFromAncestor)) {
        return { allowed: false, code: REMOTE_ERROR_CODES.PATH_INVALID, reason: 'invalid_missing_path', resolved_path: resolved };
      }
      if (!safeName(path.basename(resolved))) {
        return { allowed: false, code: REMOTE_ERROR_CODES.PATH_INVALID, reason: 'invalid_basename', resolved_path: resolved };
      }
      checkPath = path.resolve(parentReal, relativeFromAncestor);
    } else {
      return { allowed: false, code: REMOTE_ERROR_CODES.NOT_FOUND, reason: 'not_found', resolved_path: resolved };
    }

    for (const blocked of BLOCKED_ROOTS) {
      if (checkPath === blocked || checkPath.startsWith(blocked + path.sep)) {
        return { allowed: false, code: REMOTE_ERROR_CODES.PATH_DENIED, reason: 'blocked_system_path', resolved_path: checkPath };
      }
    }

    const roots = await this.resolvedAllowedRoots(principal);
    const matchedRoot = roots.find(root => isInside(checkPath, root));
    if (!matchedRoot) {
      return {
        allowed: false,
        code: REMOTE_ERROR_CODES.PATH_DENIED,
        reason: 'outside_token_roots',
        resolved_path: checkPath,
        workspace_roots: roots,
      };
    }

    if (isSensitivePath(checkPath) && !hasSensitiveScope(principal)) {
      return { allowed: false, code: REMOTE_ERROR_CODES.PATH_DENIED, reason: 'sensitive_path', resolved_path: checkPath };
    }

    return {
      allowed: true,
      operation: op,
      input_path: targetPath,
      resolved_path: checkPath,
      parent_real_path: parentReal,
      root: matchedRoot,
    };
  }

  async assertPath(principal, targetPath, options = {}) {
    const decision = await this.explainPath(principal, targetPath, options);
    if (decision.allowed) return decision;
    const status = decision.code === REMOTE_ERROR_CODES.NOT_FOUND ? 404 : decision.code === REMOTE_ERROR_CODES.PATH_INVALID ? 400 : 403;
    throw new RemoteProtocolError(decision.code, `Path denied: ${decision.reason}`, decision, status);
  }

  async listFiles(principal, body = {}, traceID) {
    requireScope(principal, 'files:read');
    const decision = await this.assertPath(principal, body.path || this.workspaceRoot, { operation: 'list' });
    const stat = await this._fs.stat(decision.resolved_path);
    if (!stat.isDirectory()) throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'Path is not a directory', decision, 400);
    const cursor = Math.max(0, Number(body.cursor || 0));
    const limit = Math.min(Math.max(1, Number(body.limit || 80)), 100);
    const entries = await sortedDirectoryEntries(this._fs, decision.resolved_path);
    const visibleEntries = hasSensitiveScope(principal)
      ? entries
      : entries.filter(entry => !isSensitivePath(path.join(decision.resolved_path, entry.name)));
    const page = await Promise.all(visibleEntries.slice(cursor, cursor + limit).map(async entry => {
      const fullPath = path.join(decision.resolved_path, entry.name);
      const item = {
        name: entry.name,
        path: fullPath,
        type: entry.isDirectory() ? 'directory' : 'file',
      };
      if (entry.isDirectory()) item.has_children = true;
      if (entry.isFile()) {
        try { item.size = (await this._fs.stat(fullPath)).size; } catch {}
      }
      return item;
    }));
    return okEnvelope(traceID, {
      path: decision.resolved_path,
      items: page,
      total_count: visibleEntries.length,
      next_cursor: cursor + page.length < visibleEntries.length ? cursor + page.length : null,
      has_more: cursor + page.length < visibleEntries.length,
    });
  }

  async readFile(principal, body = {}, traceID) {
    requireScope(principal, 'files:read');
    const decision = await this.assertPath(principal, body.path, { operation: 'read' });
    const stat = await this._fs.stat(decision.resolved_path);
    if (!stat.isFile()) throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'Path is not a file', decision, 400);
    if (stat.size > FILE_READ_MAX_SIZE) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOO_LARGE, 'File is too large to read', {
        ...decision,
        size: stat.size,
        max_size: FILE_READ_MAX_SIZE,
      }, 413);
    }
    if (await isBinary(decision.resolved_path, this._fs)) {
      return okEnvelope(traceID, {
        path: decision.resolved_path,
        is_binary: true,
        size: stat.size,
        mime_type: mimeTypeForPath(decision.resolved_path),
      });
    }
    const content = await this._fs.readFile(decision.resolved_path, 'utf8');
    const lines = content.split('\n');
    const start = Math.max(1, Number(body.start_line || 1));
    const end = Math.min(Number(body.end_line || start + FILE_READ_MAX_LINES - 1), lines.length);
    return okEnvelope(traceID, {
      path: decision.resolved_path,
      content: lines.slice(start - 1, end).join('\n'),
      total_lines: lines.length,
      start_line: start,
      end_line: end,
      has_more: end < lines.length,
      language: path.extname(decision.resolved_path).slice(1) || 'text',
    });
  }

  async writeFile(principal, body = {}, traceID) {
    requireScope(principal, 'files:write');
    const lexicalPath = resolvePath(String(body.path || ''));
    const content = body.content_base64
      ? Buffer.from(String(body.content_base64), 'base64')
      : Buffer.from(String(body.content || ''), 'utf8');
    if (content.length > FILE_WRITE_MAX_SIZE) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOO_LARGE, 'File content is too large to write', {
        size: content.length,
        max_size: FILE_WRITE_MAX_SIZE,
      }, 413);
    }
    const decision = await this.assertPath(principal, body.path, {
      operation: 'write',
      allowMissingTarget: true,
      allowMissingParentDirs: body.mkdirp === true,
    });
    const lexicalStat = lexicalPath ? await lstatMaybe(this._fs, lexicalPath) : null;
    const exists = !!lexicalStat;
    if (lexicalStat?.isSymbolicLink()) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.PATH_DENIED, 'Refusing to write symlink', {
        ...decision,
        reason: 'symlink_mutation_denied',
      }, 403);
    }
    if (body.create_only === true && exists) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.CONFLICT, 'File already exists', decision, 409);
    }
    if (exists) {
      if (!lexicalStat.isFile()) throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'Path is not a file', decision, 400);
    } else if (body.mkdirp === true) {
      await this._fs.mkdir(path.dirname(lexicalPath), { recursive: true });
    }
    await writeWithoutFollowingFinalSymlink(this._fs, lexicalPath, content, body.create_only === true);
    return okEnvelope(traceID, {
      path: decision.resolved_path,
      bytes_written: content.length,
      created: !exists,
    });
  }

  async createFileNode(principal, body = {}, traceID) {
    requireScope(principal, 'files:write');
    const target = body.path || (body.parent && body.name ? path.join(body.parent, body.name) : '');
    const type = body.type === 'directory' ? 'directory' : 'file';
    if (body.name && !safeName(body.name)) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.PATH_INVALID, 'Invalid file name', { name: body.name }, 400);
    }
    const lexicalPath = resolvePath(String(target || ''));
    const decision = await this.assertPath(principal, target, {
      operation: 'create',
      allowMissingTarget: true,
      allowMissingParentDirs: body.recursive === true || body.mkdirp === true,
    });
    const lexicalStat = lexicalPath ? await lstatMaybe(this._fs, lexicalPath) : null;
    if (lexicalStat?.isSymbolicLink()) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.PATH_DENIED, 'Refusing to create through symlink', {
        ...decision,
        reason: 'symlink_mutation_denied',
      }, 403);
    }
    if (lexicalStat) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.CONFLICT, 'Path already exists', decision, 409);
    }
    if (type === 'directory') {
      await this._fs.mkdir(lexicalPath, { recursive: body.recursive === true });
    } else {
      const content = body.content_base64
        ? Buffer.from(String(body.content_base64), 'base64')
        : Buffer.from(String(body.content || ''), 'utf8');
      if (content.length > FILE_WRITE_MAX_SIZE) {
        throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOO_LARGE, 'File content is too large to create', {
          size: content.length,
          max_size: FILE_WRITE_MAX_SIZE,
        }, 413);
      }
      if (body.mkdirp === true) await this._fs.mkdir(path.dirname(lexicalPath), { recursive: true });
      await writeWithoutFollowingFinalSymlink(this._fs, lexicalPath, content, true);
    }
    return okEnvelope(traceID, { path: decision.resolved_path, type, created: true });
  }

  async renameFileNode(principal, body = {}, traceID) {
    requireScope(principal, 'files:write');
    const fromInput = body.from || body.path;
    const toInput = body.to || body.new_path;
    const fromLexicalPath = resolvePath(String(fromInput || ''));
    const toLexicalPath = resolvePath(String(toInput || ''));
    const from = await this.assertPath(principal, fromInput, { operation: 'rename_from' });
    const to = await this.assertPath(principal, toInput, { operation: 'rename_to', allowMissingTarget: true });
    if (await pathExists(this._fs, to.resolved_path)) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.CONFLICT, 'Destination already exists', to, 409);
    }
    const fromStat = await this._fs.lstat(fromLexicalPath);
    if (fromStat.isSymbolicLink()) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.PATH_DENIED, 'Refusing to rename symlink', {
        ...from,
        reason: 'symlink_mutation_denied',
      }, 403);
    }
    const toStat = await lstatMaybe(this._fs, toLexicalPath);
    if (toStat) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.CONFLICT, 'Destination already exists', to, 409);
    }
    if (fromStat.isDirectory()) {
      const inspection = await inspectDirectoryTree(
        this._fs,
        from.resolved_path,
        RENAME_SECURITY_SCAN_MAX_ENTRIES + 1,
        { detectSensitive: !hasSensitiveScope(principal) },
      );
      this.assertSafeDirectoryInspection(inspection, from, RENAME_SECURITY_SCAN_MAX_ENTRIES, 'rename');
    }
    await this._fs.rename(fromLexicalPath, toLexicalPath);
    return okEnvelope(traceID, { from: from.resolved_path, to: to.resolved_path, renamed: true });
  }

  async deleteFileNode(principal, body = {}, traceID) {
    requireScope(principal, 'files:write');
    const lexicalPath = resolvePath(String(body.path || ''));
    const decision = await this.assertPath(principal, body.path, { operation: 'delete' });
    const stat = await this._fs.lstat(lexicalPath);
    if (stat.isSymbolicLink()) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.PATH_DENIED, 'Refusing to delete symlink', {
        ...decision,
        reason: 'symlink_mutation_denied',
      }, 403);
    }
    if (stat.isDirectory()) {
      if (body.recursive !== true) {
        throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'Directory delete requires recursive=true', decision, 400);
      }
      const inspection = await inspectDirectoryTree(
        this._fs,
        decision.resolved_path,
        DELETE_RECURSIVE_MAX_ENTRIES + 1,
        { detectSensitive: !hasSensitiveScope(principal) },
      );
      this.assertSafeDirectoryInspection(inspection, decision, DELETE_RECURSIVE_MAX_ENTRIES, 'delete');
      await this._fs.rm(lexicalPath, { recursive: true, force: false });
      return okEnvelope(traceID, {
        path: decision.resolved_path,
        deleted: true,
        type: 'directory',
        entry_count: inspection.count,
      });
    }
    await this._fs.unlink(lexicalPath);
    return okEnvelope(traceID, { path: decision.resolved_path, deleted: true, type: 'file' });
  }

  async searchFiles(principal, body = {}, traceID) {
    requireScope(principal, 'files:read');
    const decision = await this.assertPath(principal, body.path || this.workspaceRoot, { operation: 'search' });
    const stat = await this._fs.stat(decision.resolved_path);
    if (!stat.isDirectory()) throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'Search path is not a directory', decision, 400);
    const pattern = String(body.pattern || body.query || '*').slice(0, 256);
    const regex = globToRegex(pattern);
    const limit = Math.min(Math.max(1, Number(body.limit || 100)), 200);
    const maxDepth = Math.min(Math.max(0, Number(body.max_depth || 5)), 10);
    const includeContent = body.content === true || body.mode === 'content';
    const contentRegex = includeContent ? new RegExp(escapeRegex(String(body.query || body.pattern || '')).slice(0, 512), 'i') : null;
    const results = [];
    const sensitiveAuthorized = hasSensitiveScope(principal);
    await walkFiles(this._fs, decision.resolved_path, maxDepth, async (file) => {
      if (results.length >= limit) return false;
      const nameMatch = regex.test(path.basename(file));
      if (!includeContent && nameMatch) {
        results.push({ path: file, name: path.basename(file), type: 'file' });
        return true;
      }
      if (includeContent && !await isBinary(file, this._fs)) {
        try {
          const text = await readTextPrefix(this._fs, file, 256 * 1024);
          if ((contentRegex && contentRegex.test(text)) || nameMatch) {
            results.push({ path: file, name: path.basename(file), type: 'file', match: nameMatch ? 'name' : 'content' });
          }
        } catch {}
      }
      return true;
    }, false, 0, {
      canVisit: async candidate => {
        const canonical = await realpathMaybe(this._fs, candidate);
        if (!canonical || !isInside(canonical, decision.resolved_path)) return false;
        return sensitiveAuthorized || !isSensitivePath(canonical);
      },
    });
    return okEnvelope(traceID, { path: decision.resolved_path, pattern, results, limit, truncated: results.length >= limit });
  }

  assertSafeDirectoryInspection(inspection, decision, maxEntries, operation) {
    if (inspection.sensitivePath) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.PATH_DENIED, 'Path denied: sensitive_path', {
        ...decision,
        reason: 'sensitive_path',
        sensitive_path: inspection.sensitivePath,
        operation,
      }, 403);
    }
    if (inspection.count > maxEntries) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOO_LARGE, `Directory has too many entries to ${operation} through Remote API`, {
        ...decision,
        entry_count: inspection.count,
        max_entries: maxEntries,
      }, 413);
    }
  }

  async getWorkspacePtyManager() {
    if (this._shutdownPromise) throw ptyError('TERMINAL_PTY_UNAVAILABLE', 'Runtime closed');
    if (!this.workspacePtyManager) {
      if (!this._ptyProbe || this._ptyProbePromise) await this.refreshTerminalProbe();
      const root = await realpathMaybe(this._fs, this.workspaceRoot);
      if (!root || !this._ptyProbe.available || !this._ptyProbe.module) {
        throw ptyError('TERMINAL_PTY_UNAVAILABLE', this._ptyProbe.reason || 'Workspace PTY unavailable');
      }
      if (!this._shutdownPromise && !this.workspacePtyManager) {
        this.workspacePtyManager = new WorkspacePtyManager({
          agentID: this.agentID,
          imClient: this.ptyTransport,
          // Studio authenticates each operation with a scoped token instead
          // of maintaining an IM pairing registry.
          pairedClientIDs: { has: id => typeof id === 'string' && !!id },
          workspaceDiscoveryOptions: { homeDir: root, allowConfigured: false, fsPromises: this._fs },
          ptyModule: this._ptyProbe.module,
        });
      }
    }
    return this.workspacePtyManager;
  }

  async terminalPty(action, body, principal, traceID, stream) {
    requireScope(principal, 'terminal:pty');
    const clientId = principal.clientId;
    if (typeof clientId !== 'string' || !clientId.trim()
        || (principal.claims && !principal.claims.client_id && !principal.claims.sub)) {
      throw ptyError('TERMINAL_FORBIDDEN', 'A client identity is required');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw ptyError('TERMINAL_INVALID_REQUEST', 'Expected a JSON object');
    }
    const events = action === 'events';
    if (events && !stream) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'Accept: text/event-stream required', {}, 406);
    }
    const id = action === 'open' ? body.terminal_id ?? crypto.randomUUID() : body.terminal_id;
    if (!(events && id === undefined) && !validPtyIdentifier(id)) {
      throw ptyError('TERMINAL_INVALID_REQUEST', 'Invalid terminal_id');
    }
    const data = {
      cc_type: `terminal_pty_${action}`,
      request_id: body.request_id || crypto.randomUUID(),
      trace_id: traceId(traceID),
      terminal_id: id,
    };
    if (action === 'open') {
      const cwd = body.cwd ?? body.path ?? this.workspaceRoot;
      if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
        throw ptyError('TERMINAL_INVALID_REQUEST', 'Invalid terminal cwd');
      }
      const decision = await this.assertPath(principal, path.resolve(this.workspaceRoot, cwd), { operation: 'terminal_cwd' });
      const root = await realpathMaybe(this._fs, this.workspaceRoot);
      if (!isInside(decision.resolved_path, root)) {
        throw new RemoteProtocolError(REMOTE_ERROR_CODES.PATH_DENIED, 'Terminal cwd outside workspace', {}, 403);
      }
      if (!(await this._fs.stat(decision.resolved_path)).isDirectory()) {
        throw ptyError('WORKSPACE_NOT_DIRECTORY', 'Terminal cwd is not a directory');
      }
      data.workspace_path = decision.resolved_path;
      data.workspace_id = workspaceID(data.workspace_path);
      data.agent_id = this.agentID;
      data.pty_protocol_version = body.pty_protocol_version ?? PTY_PROTOCOL_VERSION;
      data.cols = body.cols ?? 80;
      data.rows = body.rows ?? 24;
    } else if (action === 'attach' || events) {
      data.cc_type = 'terminal_pty_attach';
      const cursor = body.after_seq ?? body.last_seq ?? body.last_terminal_seq;
      if (cursor !== undefined) {
        if (!id || !['number', 'string'].includes(typeof cursor)
            || !/^[0-9]+$/.test(String(cursor)) || !Number.isSafeInteger(Number(cursor))) {
          throw ptyError('TERMINAL_INVALID_REQUEST', 'Replay requires terminal_id and a nonnegative sequence');
        }
        data.last_terminal_seq = Number(cursor);
      } else if (!events) data.last_terminal_seq = 0;
    } else if (action === 'input') {
      data.data = body.data;
      data.input_seq = body.input_seq;
    } else if (action === 'resize') {
      data.cols = body.cols;
      data.rows = body.rows;
    } else if (action === 'signal') {
      if (!['SIGINT', 'SIGTERM'].includes(body.signal)) {
        throw ptyError('TERMINAL_INVALID_REQUEST', 'Expected SIGINT or SIGTERM');
      }
      data.cc_type = body.signal === 'SIGINT' ? 'terminal_pty_interrupt' : 'terminal_pty_close';
    }

    const manager = await this.getWorkspacePtyManager();
    const capability = await manager?.ready();
    if (this._shutdownPromise || !capability?.terminal_workspace_pty) {
      throw ptyError('TERMINAL_PTY_UNAVAILABLE', capability?.terminal_workspace_pty_reason || 'Runtime closed');
    }
    if (events && !id) {
      this.ptyTransport.subscribe(stream, principal, okEnvelope(data.trace_id), []);
      return;
    }
    let response;
    const replay = [];
    await manager.handle(clientId, data, (type, payload) => {
      if (payload.replay) {
        replay.push(ptyEvent(type, payload));
        return;
      }
      if (payload.status === 'error') {
        response = ptyError(payload.code, payload.message);
        return;
      }
      response = okEnvelope(data.trace_id, {
        status: 'ok', request_id: data.request_id, terminal_id: id, session_id: id, ...payload,
      });
      if (events) this.ptyTransport.subscribe(stream, principal, response, replay);
      else if (action === 'attach') response.events = replay;
    });
    if (response instanceof RemoteProtocolError) throw response;
    if (!response) throw ptyError('TERMINAL_DELIVERY_RETRY_REQUIRED', 'No PTY acknowledgement');
    return response;
  }

  shutdown() {
    if (!this._shutdownPromise) {
      this.ptyTransport.close();
      this._shutdownPromise = Promise.all([
        this.workspacePtyManager?.shutdown(), this._ptyProbePromise,
        ...[...this.codexHostTurns.values()].map(bridge => bridge.killAll()),
      ]).then(() => {});
    }
    return this._shutdownPromise;
  }

  close() {
    return this.shutdown();
  }

  async runTerminalCommand(principal, body = {}, traceID, onEvent = null) {
    requireScope(principal, body.pty === true || body.advanced_mode === true ? 'terminal:pty' : 'terminal:exec');
    const cwdDecision = await this.assertPath(principal, body.cwd || body.path || this.workspaceRoot, { operation: 'terminal_cwd' });
    const stat = await this._fs.stat(cwdDecision.resolved_path);
    if (!stat.isDirectory()) throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'Terminal cwd is not a directory', cwdDecision, 400);
    const sink = new RemoteEventSink({
      verbose: this.verbose || body.verbose_protocol_log === true,
      onEvent: onEvent ? async (event) => {
        if (event.raw_type === 'terminal_state') {
          const mapped = {
            type: event.state === 'running' ? 'command_started' : 'command_completed',
            request_id: event.request_id,
            session_id: event.session_id,
            message: event.raw_payload?.content || event.message || '',
            trace_id: traceID,
          };
          await onEvent(mapped);
        } else if (event.raw_type === 'terminal_output') {
          await onEvent({
            type: 'command_completed',
            request_id: event.request_id,
            session_id: event.session_id,
            output: event.raw_payload?.content || event.text || '',
            exit_code: event.raw_payload?.exit_code ?? 0,
            trace_id: traceID,
          });
        } else {
          await onEvent(event);
        }
      } : null,
    });
    const bridge = new TerminalBridge(sink);
    const sessionID = body.session_id || `remote-terminal:${crypto.randomUUID()}`;
    await bridge.handleCommand(principal.clientId || 'cclink-studio-client', body.command || body.content || '', sessionID, {
      cwd: cwdDecision.resolved_path,
      requestId: body.request_id || traceID,
      advancedMode: body.pty === true || body.advanced_mode === true,
      traceId: traceID,
    });
    if (body.pty === true || body.advanced_mode === true) {
      return okEnvelope(traceID, { session_id: sessionID, started: true, events: sink.events });
    }
    const output = sink.events.find(event => event.raw_type === 'terminal_output') || {};
    return okEnvelope(traceID, {
      session_id: sessionID,
      cwd: cwdDecision.resolved_path,
      output: output.raw_payload?.content || output.content || '',
      exit_code: output.raw_payload?.exit_code ?? output.exit_code ?? 0,
      events: sink.events,
    });
  }

  _turnKey(principal, session, request) {
    return JSON.stringify([principal.issuer, principal.subject, principal.clientId,
      principal.sessionId, principal.workspaceRoots, session, request]);
  }

  async controlRuntimeSession(principal, body, traceID) {
    requireScope(principal, 'runtime:run');
    const key = this._turnKey(principal, body.session_id, body.target_request_id);
    const bridge = this.codexHostTurns.get(key);
    if (!bridge) throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'No matching active turn', {}, 404);
    const context = {
      sessionID: body.session_id, targetRequestID: body.target_request_id,
      runtimeID: CODEXHOST_RUNTIME_ID, from: principal.clientId || 'cclink-studio-client',
      controlID: body.tool_use_id, requestID: body.request_id, traceID,
    };
    let result;
    switch (body.control) {
      case 'cancel': result = await bridge.cancelGeneration(context); break;
      case 'approve':
      case 'deny': result = await bridge.resolveToolApproval(context, body.control === 'approve'); break;
      case 'answer': result = await bridge.resolveQuestionAnswer(context, body.answers); break;
      default: throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'Unknown runtime control', {}, 400);
    }
    return okEnvelope(traceID, result);
  }

  async runRuntimeSession(principal, body = {}, traceID, onEvent) {
    requireScope(principal, 'runtime:run');
    const runtimeID = body.runtime || process.env.CHATCC_RUNTIME || 'claude_code';
    const runtimeSnapshot = this.runtimeSnapshot();
    const availability = this.runtimeRegistry.availability(runtimeID, runtimeSnapshot);
    if (!availability.ok) {
      throw new RemoteProtocolError(
        REMOTE_ERROR_CODES.RUNTIME_UNAVAILABLE,
        availability.message || `Runtime unavailable: ${runtimeID}`,
        {
          runtime: runtimeID,
          runtime_code: availability.code || 'RUNTIME_UNAVAILABLE',
          retryable: availability.pending === true || availability.code !== 'UNSUPPORTED_RUNTIME',
        },
        availability.code === 'UNSUPPORTED_RUNTIME' ? 400 : 503
      );
    }
    const runtime = this.runtimeRegistry.get(runtimeID);
    if (!runtime) {
      throw new RemoteProtocolError(
        REMOTE_ERROR_CODES.RUNTIME_UNAVAILABLE,
        `Runtime instance unavailable: ${runtimeID}`,
        { runtime: runtimeID, runtime_code: 'RUNTIME_INSTANCE_UNAVAILABLE', retryable: true },
        503
      );
    }
    const cwdDecision = await this.assertPath(principal, body.cwd || body.workspace_path || this.workspaceRoot, { operation: 'runtime_cwd' });
    const sink = new RemoteEventSink({
      verbose: this.verbose || body.verbose_protocol_log === true,
      onEvent: async (event) => {
        event.trace_id = traceID;
        if (onEvent) await onEvent(event);
      },
    });
    const bridge = new RuntimeBridge(sink, {
      usageStore: this.usageStore,
      runtime,
      runtimeRegistry: this.runtimeRegistry,
      maxConcurrency: 1,
      queueTimeout: Number(body.queue_timeout_ms || 30000),
    });
    const sessionID = body.session_id || `remote-runtime:${crypto.randomUUID()}`;
    const key = this._turnKey(principal, sessionID, body.request_id || traceID);
    if (runtimeID === CODEXHOST_RUNTIME_ID) {
      if (this.codexHostTurns.has(key)) {
        throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'Turn already active', {}, 409);
      }
      this.codexHostTurns.set(key, bridge);
    }
    const resumeID = body.runtime_session_id || '';
    let runtimeSessionId = runtimeID === CODEXHOST_RUNTIME_ID ? '' : resumeID;
    try {
      await bridge.handleUserText(principal.clientId || 'cclink-studio-client', body.prompt || body.content || '', sessionID, {
        cwd: cwdDecision.resolved_path,
        runtime,
        runtimeSessionId: resumeID,
        claudeSessionId: resumeID,
        workspaceRestricted: runtimeID === CODEXHOST_RUNTIME_ID || body.workspace_restricted !== false,
        permissions: body.permissions || null,
        requestId: body.request_id || traceID,
        traceId: traceID,
        images: Array.isArray(body.images) ? body.images : [],
        usageMetadata: body.usage_metadata,
        onRuntimeSessionId: (id) => { runtimeSessionId = id; },
        onClaudeSessionId: (id) => { runtimeSessionId = id; },
      });
    } finally {
      if (runtimeID === CODEXHOST_RUNTIME_ID) this.codexHostTurns.delete(key);
      await bridge.killAll?.();
    }
    return okEnvelope(traceID, {
      session_id: sessionID,
      runtime: runtime.id,
      runtime_session_id: runtimeSessionId,
      events: sink.events,
    });
  }

  async handleAction(action, body = {}, principal, traceID, stream) {
    if (Object.values(PTY_ROUTES).includes(action)) {
      return this.terminalPty(action.slice('terminal.pty.'.length), body, principal, traceID, stream);
    }
    switch (action) {
      case 'usage.sync': {
        requireScope(principal, 'usage:read');
        const cwd = await this.assertPath(principal, body.cwd || this.workspaceRoot, { operation: 'runtime_cwd' });
        try {
          return okEnvelope(traceID, this.usageStore.sync(body, { project: require('./usage-collector').projectID(cwd.resolved_path) }));
        } catch (error) {
          const status = error.code === 'USAGE_CURSOR_INVALID' ? 409
            : ['USAGE_VERSION_UNSUPPORTED', 'USAGE_LIMIT_INVALID'].includes(error.code) ? 400 : 503;
          throw new RemoteProtocolError(error.code, error.code, {}, status);
        }
      }
      case 'usage.health':
        requireScope(principal, 'usage:read');
        return okEnvelope(traceID, { model_usage: this.usageStore.capability(), health: this.usageStore.health() });
      case 'usage.subscriptions':
        requireScope(principal, 'usage:read');
        try {
          return okEnvelope(traceID, await this.subscriptionProbe(body.runtime));
        } catch {
          throw new RemoteProtocolError(REMOTE_ERROR_CODES.INTERNAL, 'Subscription probe failed', {}, 500);
        }
      case 'server_meta': return this.serverMeta(principal, traceID);
      case 'capability_probe': return this.capabilityProbe(principal, traceID);
      case 'protocol_check': return this.protocolCheck(principal, body, traceID);
      case 'runtime_probe': return this.runtimeProbe(principal, body, traceID);
      case 'files.tree': return this.listFiles(principal, body, traceID);
      case 'files.read': return this.readFile(principal, body, traceID);
      case 'files.write': return this.writeFile(principal, body, traceID);
      case 'files.create': return this.createFileNode(principal, body, traceID);
      case 'files.rename': return this.renameFileNode(principal, body, traceID);
      case 'files.delete': return this.deleteFileNode(principal, body, traceID);
      case 'files.search': return this.searchFiles(principal, body, traceID);
      case 'terminal.command': return this.runTerminalCommand(principal, body, traceID);
      case 'runtime.session': return this.runRuntimeSession(principal, body, traceID);
      case 'runtime.control': return this.controlRuntimeSession(principal, body, traceID);
      default:
        throw new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, `Unknown CCLink Studio Remote action: ${action}`, { action }, 404);
    }
  }
}

async function inspectDirectoryTree(fsPromises, dir, maxEntries, options = {}) {
  const root = await realpathMaybe(fsPromises, dir);
  if (!root) throw new Error('Directory cannot be resolved');
  const stack = [root];
  let count = 0;

  while (stack.length) {
    const current = stack.pop();
    const entries = await fsPromises.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      count += 1;
      if (count >= maxEntries) return { count, sensitivePath: '' };
      if (entry.isSymbolicLink()) continue;

      const candidate = path.join(current, entry.name);
      const canonical = await realpathMaybe(fsPromises, candidate);
      if (!canonical || !isInside(canonical, root)) {
        return { count, sensitivePath: canonical || candidate };
      }
      if (options.detectSensitive && isSensitivePath(canonical)) {
        return { count, sensitivePath: canonical };
      }
      if (entry.isDirectory()) stack.push(canonical);
    }
  }
  return { count, sensitivePath: '' };
}

async function countEntries(fsPromises, dir, maxEntries) {
  const inspection = await inspectDirectoryTree(fsPromises, dir, maxEntries);
  return inspection.count;
}

async function walkFiles(fsPromises, dir, maxDepth, visitor, includeDirs = false, depth = 0, options = {}) {
  if (depth > maxDepth) return true;
  let entries = [];
  try { entries = await sortedDirectoryEntries(fsPromises, dir); } catch { return true; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (options.canVisit && !await options.canVisit(full, entry)) continue;
    if (entry.isDirectory()) {
      if (includeDirs && await visitor(full, entry) === false) return false;
      if (await walkFiles(fsPromises, full, maxDepth, visitor, includeDirs, depth + 1, options) === false) return false;
    } else if (entry.isFile()) {
      if (await visitor(full, entry) === false) return false;
    }
  }
  return true;
}

async function readTextPrefix(fsPromises, filePath, maxBytes) {
  const handle = await fsPromises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close().catch(() => {});
  }
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegex(pattern) {
  const escaped = escapeRegex(pattern || '*')
    .replace(/\\\*\\\*/g, '.*')
    .replace(/\\\*/g, '[^/]*')
    .replace(/\\\?/g, '[^/]');
  return new RegExp(`^${escaped}$`, 'i');
}

function parseJsonBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
      if (bytes(body) > limit) {
        reject(new RemoteProtocolError(REMOTE_ERROR_CODES.TOO_LARGE, 'Request body too large', { max_size: limit }, 413));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try { resolve(JSON.parse(body)); } catch (error) {
        reject(new RemoteProtocolError(REMOTE_ERROR_CODES.BAD_REQUEST, 'Invalid JSON request body', { reason: error.message }, 400));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, traceID) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-trace-id': traceID || payload.trace_id || '',
  });
  res.end(`${JSON.stringify(payload)}\n`);
}

function startSse(res, traceID) {
  if (res.headersSent) return true;
  if (res.destroyed || res.writableEnded) return false;
  try {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-trace-id': traceID,
    });
    return true;
  } catch {
    return false;
  }
}

function writeSseEvent(res, eventType, payload) {
  if (res.destroyed || res.writableEnded) return false;
  try {
    res.write(`event: ${eventType}\n`);
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function routeToAction(method, pathname) {
  const routes = {
    ...PTY_ROUTES,
    'GET /cclink-studio/v1/server_meta': 'server_meta',
    'GET /cclink-studio/v1/capabilities': 'capability_probe',
    'POST /cclink-studio/v1/protocol/check': 'protocol_check',
    'GET /cclink-studio/v1/runtime/probe': 'runtime_probe',
    'POST /cclink-studio/v1/runtime/probe': 'runtime_probe',
    'POST /cclink-studio/v1/runtime/session': 'runtime.session',
    'POST /cclink-studio/v1/runtime/control': 'runtime.control',
    'POST /cclink-studio/v1/usage/sync': 'usage.sync',
    'GET /cclink-studio/v1/usage/health': 'usage.health',
    'GET /cclink-studio/v1/usage/subscriptions': 'usage.subscriptions',
    'POST /cclink-studio/v1/files/tree': 'files.tree',
    'POST /cclink-studio/v1/files/read': 'files.read',
    'POST /cclink-studio/v1/files/write': 'files.write',
    'POST /cclink-studio/v1/files/create': 'files.create',
    'POST /cclink-studio/v1/files/rename': 'files.rename',
    'POST /cclink-studio/v1/files/delete': 'files.delete',
    'POST /cclink-studio/v1/files/search': 'files.search',
    'POST /cclink-studio/v1/terminal/command': 'terminal.command',
  };
  return routes[`${method} ${pathname}`] || '';
}

function createCCLinkStudioRemoteServer(options = {}) {
  const runtime = options.runtime || new CCLinkStudioRemoteRuntime(options);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const traceID = traceId(req.headers['x-trace-id'] || url.searchParams.get('trace_id'));
    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, okEnvelope(traceID, { status: 'ok' }), traceID);
      return;
    }
    const action = routeToAction(req.method, url.pathname);
    if (!action) {
      sendJson(res, 404, errorEnvelope(traceID, new RemoteProtocolError(REMOTE_ERROR_CODES.NOT_FOUND, 'Unknown route', {
        method: req.method,
        path: url.pathname,
      }, 404)), traceID);
      return;
    }
    let body = {};
    let sseTerminalSent = false;
    try {
      body = req.method === 'GET'
        ? Object.fromEntries(url.searchParams.entries())
        : await parseJsonBody(req);
      const token = tokenFromHttpRequest(req, options) || body?.remote_session_token || body?.token || '';
      const principal = runtime.authenticate(token, options);
      if (action === 'terminal.pty.events') {
        const acceptsSse = String(req.headers.accept || '').split(',').some(item =>
          /^text\/event-stream\s*(;|$)/i.test(item.trim()) && !/;\s*q=0(?:\.0*)?\s*(;|$)/i.test(item)
        );
        const stream = acceptsSse ? {
          req, res,
          start: () => startSse(res, traceID),
          write: event => writeSseEvent(res, event.type, event),
        } : null;
        await runtime.handleAction(action, body, principal, traceID, stream);
        return;
      }
      if (action === 'runtime.session' && String(req.headers.accept || '').includes('text/event-stream')) {
        const result = await runtime.runRuntimeSession(principal, body, traceID, async (event) => {
          if (sseTerminalSent) return;
          const eventType = event.type || 'message';
          const isTerminalError = eventType === 'error'
            || event.ok === false
            || (event.final === true && Number(event.exit_code || 0) !== 0);
          if (isTerminalError) sseTerminalSent = true;
          if (!startSse(res, traceID)) return;
          writeSseEvent(res, eventType, {
            request_id: event.request_id || body.request_id || '',
            ...event,
            trace_id: event.trace_id || traceID,
          });
        });
        if (sseTerminalSent) {
          if (!res.writableEnded && !res.destroyed) res.end();
          return;
        }
        const runtimeSessionId = typeof result?.runtime_session_id === 'string'
          ? result.runtime_session_id
          : '';
        if (!runtimeSessionId.trim()) {
          throw new RemoteProtocolError(
            REMOTE_ERROR_CODES.RUNTIME_SESSION_ID_MISSING,
            'Runtime completed without a session ID',
            { runtime: result?.runtime || body.runtime || '' },
            500
          );
        }
        if (startSse(res, traceID)) {
          sseTerminalSent = true;
          writeSseEvent(res, 'done', okEnvelope(traceID, {
            request_id: body.request_id || '',
            session_id: result.session_id || body.session_id || '',
            runtime_session_id: runtimeSessionId,
            done: true,
          }));
          if (!res.writableEnded && !res.destroyed) res.end();
        }
        return;
      }
      const result = await runtime.handleAction(action, body, principal, traceID);
      sendJson(res, 200, result, traceID);
    } catch (error) {
      const status = error instanceof RemoteProtocolError ? error.status : 500;
      const payload = errorEnvelope(traceID, error, {
        request_id: body?.request_id || '',
        session_id: body?.session_id || '',
        final: true,
      });
      if (!res.headersSent) {
        sendJson(res, status, payload, traceID);
        return;
      }
      if (!sseTerminalSent) {
        sseTerminalSent = true;
        writeSseEvent(res, 'error', payload);
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  });
  // Waiting for the server's close event would deadlock on active SSE requests.
  const close = server.close.bind(server);
  server.close = callback => {
    const stopped = Promise.resolve(runtime.shutdown?.());
    return close(error => stopped.then(() => callback?.(error), failure => callback?.(failure)));
  };
  return { server, runtime };
}

function connectCCLinkStudioRemoteWebSocket(options = {}) {
  if (!options.connectUrl) return null;
  const runtime = options.runtime || new CCLinkStudioRemoteRuntime(options);
  const ws = new WebSocket(options.connectUrl, {
    headers: options.devToken ? { authorization: `Bearer ${options.devToken}` } : undefined,
  });
  if (!options.runtime) ws.once('close', () => runtime.shutdown());
  ws.on('open', () => {
    ws.send(JSON.stringify({
      type: 'agent_hello',
      product: 'cclink.studio',
      protocol: 'cclink.studio.remote',
      protocol_version: 1,
      agent_id: runtime.agentID,
    }));
  });
  ws.on('message', async (raw) => {
    let msg;
    const traceID = traceId();
    try {
      msg = JSON.parse(String(raw || '{}'));
      const principal = runtime.authenticate(msg.remote_session_token || msg.token || options.devToken || '', options);
      const result = await runtime.handleAction(msg.action, msg.payload || {}, principal, msg.trace_id || traceID);
      ws.send(JSON.stringify({ type: 'agent_result', id: msg.id || '', result }));
    } catch (error) {
      ws.send(JSON.stringify({ type: 'agent_error', id: msg?.id || '', error: errorEnvelope(msg?.trace_id || traceID, error) }));
    }
  });
  return ws;
}

module.exports = {
  CCLinkStudioRemoteRuntime,
  RemoteEventSink,
  createCCLinkStudioRemoteServer,
  connectCCLinkStudioRemoteWebSocket,
  __testing: {
    globToRegex,
    countEntries,
    routeToAction,
    scopedServerMeta,
  },
};
