const {
  loadConfig,
  startRenewalTimer,
  renewAgentNow,
  startClientValidationTimer,
  validatePairedClients,
  readPairedClients,
  fetchVersionMatrix,
  syncPairedClientsFromCloud,
  readCachedCredentials,
  sendAgentPresence,
  claimE2EEKey,
} = require('./config');
const { isThreadRequest } = require('./agent-message-catalog');
const { IMClient } = require('./im-client');
const { E2EETransport } = require('./e2ee-transport');
const { getDefaultE2EEKeyStore } = require('./e2ee-key-store');
const { RuntimeBridge } = require('./runtime-bridge');
const { TerminalBridge } = require('./terminal-bridge');
const { WorkspacePtyManager } = require('./workspace-pty-manager');
const { CLAUDE_CODE_RUNTIME_ID } = require('./runtimes');
const { getVersion } = require('./version');
const { FileService } = require('./file-service');
const {
  FileMutationService,
  isFileMutationRequestType,
} = require('./file-mutation-route');
const { MarkdownFileService } = require('./markdown-file-service');
const { collectServerMeta, ServerWorkspaceCache } = require('./server-info');
const { getLogFilePath, cleanupOldLogs, rotateLogStream } = require('./log-rotation');
const { SessionStore } = require('./session-store');
const { capabilityMap } = require('./runtime-manifest');
const { protocolCompatibilityError, featureSupportError, senderSummary } = require('./protocol-compat');
const { GlmProxyService } = require('./glm-proxy-service');
const { RecentToolApprovalCache } = require('./tool-approval-dedupe');
const { createAgentMessageRouter } = require('./agent-message-router');
const { replaceSetContents, revokeCanonicalPairing } = require('./client-handler');
const { BLOCKED_ROOTS, buildPermissions } = require('./security');
const { createMessageGuard } = require('./message-guard');
const {
  isTerminalUserTextGuardDrop,
  sendDroppedUserTextFinalError,
} = require('./user-text-route');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const logUploader = require('./log-uploader');
const trace = require('./trace');
const requestLifecycle = require('./request-lifecycle');
const { EventLoopMonitor } = require('./event-loop-monitor');
const { RuntimeRegistry, loadRuntimeDiscovery } = require('./runtime-registry');
const { platformModeLabel } = require('./platform-profile');
const { AgentMaintenanceService } = require('./agent-maintenance-service');
const { UtilityWorkerSupervisor } = require('./utility-worker-supervisor');
const {
  fileSessionDeniedForStore,
  resolveFileConstraintForStore,
} = require('./file-request-route');
const { cleanupSessionsForClients } = require('./session-lifecycle');
const {
  publishDaemonProtocol,
} = require('./daemon-protocol-state');

const isDaemon = process.argv.includes('--daemon');
const CHATCC_DIR = path.join(os.homedir(), '.chatcc');
const { applyHostDefaultEnv, hostEnvSummary } = require('./host-env');
const hostEnvResult = isDaemon ? applyHostDefaultEnv(process.env) : null;

// Setup log file for daemon mode (with daily rotation)
let logStream = null;
let appMessageRouter = null;
let workspacePtyManager = null;
let fileMutationService = null;
let markdownFileService = null;
const recentToolApprovals = new RecentToolApprovalCache();
if (isDaemon) {
  if (!fs.existsSync(CHATCC_DIR)) fs.mkdirSync(CHATCC_DIR, { recursive: true });
  const _logPath = getLogFilePath(CHATCC_DIR);
  try { if (fs.existsSync(_logPath)) fs.chmodSync(_logPath, 0o600); } catch {}
  logStream = fs.createWriteStream(_logPath, { flags: 'a', mode: 0o600 });
  const origLog = console.log;
  const origWarn = console.warn;
  const origErr = console.error;
  const ts = () => new Date().toISOString().slice(0, 19);
  const bindStream = (stream) => {
    console.log = (...args) => { origLog(...args); stream.write(`[${ts()}] ` + args.join(' ') + '\n'); };
    console.warn = (...args) => {
      origWarn(...args); stream.write(`[${ts()}] WARN ` + args.join(' ') + '\n');
      logUploader.collect('WARN', args.join(' ')); // 采样上报到 CLS（未 start 时为空操作）
    };
    console.error = (...args) => {
      origErr(...args); stream.write(`[${ts()}] ERROR ` + args.join(' ') + '\n');
      logUploader.collect('ERROR', args.join(' '));
    };
  };
  bindStream(logStream);
  console.log(`[HostEnv] ${hostEnvSummary(hostEnvResult)}`);
  cleanupOldLogs(CHATCC_DIR);
  const logRotationTimer = setInterval(() => {
    logStream = rotateLogStream(CHATCC_DIR, logStream);
    bindStream(logStream);
  }, 24 * 60 * 60 * 1000);
  logRotationTimer.unref();
}

// Global error handlers for daemon stability
const RECOVERABLE_ERRORS = ['WebSocket was closed', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'socket hang up'];
const _recoverableTimes = [];
process.on('uncaughtException', (err) => {
  const msg = err?.message || '';
  if (RECOVERABLE_ERRORS.some(e => msg.includes(e))) {
    const now = Date.now();
    _recoverableTimes.push(now);
    while (_recoverableTimes.length > 0 && now - _recoverableTimes[0] > 60000) _recoverableTimes.shift();
    if (_recoverableTimes.length > 10) {
      console.error(`[Fatal] Too many recoverable errors (${_recoverableTimes.length} in 60s). Exiting to allow restart.`);
      process.exit(1);
    }
    console.error('[Recoverable] Uncaught exception (not fatal):', msg);
    return;
  }
  console.error('[Fatal] Uncaught exception:', err);
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  const msg = (reason instanceof Error ? reason.message : String(reason)) || '';
  // TIM SDK internal errors (e.g. code 2801) — log and continue
  if (RECOVERABLE_ERRORS.some(e => msg.includes(e))) {
    console.error('[Recoverable] Unhandled rejection (not fatal):', msg);
    return;
  }
  if (msg.includes('@tencentcloud/chat') || (reason && reason.code === 2801)) {
    console.error('[Recoverable] TIM SDK internal rejection:', msg);
    return;
  }
  console.error('[Fatal] Unhandled rejection:', reason);
  process.exit(1);
});

let bridge = null;
let termBridge = null;
let glmProxyService = null;
let imClient = null;
let isShuttingDown = false;
const pairedClientIDs = new Set();
const PAIRING_RELOAD_FILE = path.join(CHATCC_DIR, 'pairing-reload.json');
const pendingRevokedClientIDs = new Set();
let sessions = null;
const sessionsWithTitles = new Set();
const tempFiles = new Set();
let runtime = null;
let supportedCapabilities = capabilityMap();
let activeConfig = null;
let presenceHeartbeatTimer = null;
let pairingReloadTimer = null;
let eventLoopMonitor = null;
let runtimeRegistry = null;
let serverWorkspaceCache = null;
let utilityWorkerSupervisor = null;
let skillInventorySnapshot = {
  version: 1,
  roots: [],
  skills: [],
  refresh_state: 'checking',
  checked_at: null,
};

function createSingleflight(task) {
  let inFlight = null;
  return (...args) => {
    if (inFlight) return inFlight;
    const current = Promise.resolve().then(() => task(...args));
    inFlight = current;
    void current.then(
      () => {
        if (inFlight === current) inFlight = null;
      },
      () => {
        if (inFlight === current) inFlight = null;
      }
    );
    return current;
  };
}

async function performPairedClientsSyncBeforeReject(reason = 'incoming_message') {
  const credentials = readCachedCredentials();
  const agentUserID = activeConfig?.agentUserID || credentials?.agent_im_user_id || '';
  if (!agentUserID || !credentials?.renew_token || !credentials?.tcb_env) return [];

  const clients = await syncPairedClientsFromCloud(agentUserID, credentials);
  const allowed = new Set((clients || []).map(client => client.client_id).filter(Boolean));
  const added = [];
  const removed = [];
  for (const clientID of pairedClientIDs) {
    if (!allowed.has(clientID)) removed.push(clientID);
  }
  for (const clientID of allowed) {
    if (!pairedClientIDs.has(clientID)) added.push(clientID);
  }
  replaceSetContents(pairedClientIDs, allowed);
  for (const clientID of removed) imClient?.revokeClient(clientID);
  if (added.length > 0) {
    console.log(`[Client] Synced paired clients from cloud reason=${reason}: ${added.join(', ')}`);
  }
  return added;
}

const syncPairedClientsBeforeReject = createSingleflight(performPairedClientsSyncBeforeReject);

async function reportAgentPresence(status = 'online', reason = 'heartbeat') {
  const agentUserID = activeConfig?.agentUserID || '';
  if (!agentUserID) return false;
  try {
    await sendAgentPresence(agentUserID, status);
    console.log(`[Presence] ${status} reason=${reason}`);
    return true;
  } catch (e) {
    console.warn(`[Presence] ${status} failed reason=${reason}: ${e.message}`);
    logUploader.collect('WARN', '[Presence] heartbeat failed', {
      tag: 'Presence',
      status,
      reason,
      agent_id: agentUserID,
      error: e.message,
    });
    return false;
  }
}

function cleanupTempFiles() {
  for (const f of tempFiles) {
    try { fs.unlinkSync(f); } catch {}
  }
  tempFiles.clear();
}

// Remove sessions belonging to removed clients.
// If removedClientIDs is a Set, remove sessions whose clientID is IN that set.
// If it's the full pairedClientIDs set, remove sessions whose clientID is NOT in the set.
async function cleanupSessions(validClientIDs, mode = 'exclude') {
  return cleanupSessionsForClients({
    sessions,
    sessionsWithTitles,
    workspacePtyManager,
    runtimeBridge: bridge,
    validClientIDs,
    mode,
  });
}

async function cleanupKnownRevokedClients(clientIDs) {
  const targets = new Set([...clientIDs].filter(Boolean));
  if (targets.size === 0) return true;
  for (const clientID of targets) {
    pendingRevokedClientIDs.add(clientID);
    // Seal the transport before attempting runtime cleanup. A stubborn task
    // may continue producing output, but it can no longer reach this client.
    imClient?.revokeClient(clientID);
  }
  const cleaned = await cleanupSessions(targets, 'include');
  if (cleaned) {
    for (const clientID of targets) pendingRevokedClientIDs.delete(clientID);
  }
  return cleaned;
}

async function cleanupKnownRevokedClientsOrThrow(clientIDs) {
  const cleaned = await cleanupKnownRevokedClients(new Set(clientIDs));
  if (cleaned) return true;
  const error = new Error('One or more revoked-client sessions could not be closed.');
  error.code = 'REVOKED_CLIENT_CLEANUP_PENDING';
  throw error;
}

const reconcilePairedClients = createSingleflight(async (reason = 'manual') => {
  if (pendingRevokedClientIDs.size > 0) {
    await cleanupKnownRevokedClients(new Set(pendingRevokedClientIDs));
  }
  const credentials = readCachedCredentials();
  const agentUserID = activeConfig?.agentUserID || credentials?.agent_im_user_id || '';
  const tcbEnv = activeConfig?.tcbEnv || credentials?.tcb_env || '';
  const result = await validatePairedClients(
    pairedClientIDs,
    tcbEnv,
    removedIDs => cleanupKnownRevokedClientsOrThrow(removedIDs),
    agentUserID
  );
  const finalResult = pendingRevokedClientIDs.size === 0
    ? result
    : {
      ...result,
      ok: false,
      code: 'REVOKED_CLIENT_CLEANUP_PENDING',
      error: 'One or more revoked-client sessions are still waiting for local process cleanup.',
    };
  console.log(
    `[Validation] Canonical reconcile reason=${reason} ok=${finalResult?.ok === true} `
    + `removed=${finalResult?.invalid?.length || 0} code=${finalResult?.code || 'OK'} `
    + `cleanup_pending=${pendingRevokedClientIDs.size}`
  );
  return finalResult;
});

const lastPairingReconcileBySender = new Map();
const PAIRING_RECONCILE_MIN_INTERVAL_MS = 5_000;

function isInvalidIMRecipientError(error) {
  return /Invalid sender or receiver identifier/i.test(String(error?.message || error || ''));
}

async function removeInvalidPairedClient(clientID, error, source) {
  if (!isInvalidIMRecipientError(error)) return false;
  const revocation = await revokeCanonicalPairing(clientID, pairedClientIDs, {
    onClientRemoved: async (removedClientID) => {
      imClient?.revokeClient(removedClientID);
      await workspacePtyManager?.closeByClient(removedClientID, 'client_unpaired');
      return cleanupSessions(new Set([removedClientID]), 'include');
    },
  });
  if (!revocation.ok) {
    console.warn(
      `[Client] Invalid recipient retained pending canonical verification source=${source} client=${clientID} error=${revocation.error?.message || 'cloud unavailable'}`
    );
    return false;
  }
  console.log(
    `[Client] Removed invalid paired client source=${source} client=${clientID} cloud=yes `
    + `local_cleanup=${revocation.localCleanup.ok ? 'ok' : 'pending'}`
  );
  return true;
}

async function resolveLegacyWorkspacePath(workspacePathRaw) {
  if (typeof workspacePathRaw !== 'string' || !workspacePathRaw.trim()) return null;
  const home = os.homedir();
  const requested = workspacePathRaw === '~' || workspacePathRaw === '~/'
    ? home
    : workspacePathRaw.startsWith('~/')
      ? path.resolve(home, workspacePathRaw.slice(2))
      : path.resolve(workspacePathRaw);
  const canonicalHome = await fs.promises.realpath(home).catch(() => path.resolve(home));
  const canonicalPath = await fs.promises.realpath(requested).catch(() => null);
  if (!canonicalPath) return null;
  if (canonicalPath !== canonicalHome && !canonicalPath.startsWith(canonicalHome + path.sep)) return null;
  if (BLOCKED_ROOTS.some(root => canonicalPath === root || canonicalPath.startsWith(root + path.sep))) return null;
  const stat = await fs.promises.stat(canonicalPath).catch(() => null);
  return stat?.isDirectory() ? canonicalPath : null;
}

async function restoreSessionFromClient(from, data) {
  const sid = data.session_id;
  const workspacePathRaw = data.workspace_path;
  if (!sid || !workspacePathRaw) return null;
  if (data.project_mode === 'remote_workspace'
      || (typeof data.workspace_id === 'string' && data.workspace_id.trim())) {
    console.warn(`[Session] Reject remote workspace restore for ${sid}: explicit session_create required`);
    return null;
  }

  const workspacePath = await resolveLegacyWorkspacePath(workspacePathRaw);
  if (!workspacePath) {
    console.warn(`[Session] Reject restore for ${sid}: workspace not allowed or unavailable (${workspacePathRaw})`);
    return null;
  }

  const restored = {
    workspacePath,
    clientID: from,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    runtime: data.runtime,
    workspaceRestricted: !!data.workspace_restricted,
    permissions: buildPermissions(data.permissions),
  };
  sessions.set(sid, restored);
  console.warn(`[Session] Restored ${sid} from client payload workspace=${workspacePath} for ${from}`);
  logUploader.collect('WARN', '[ChatTrace] restored missing session from client payload', {
    tag: 'ChatTrace',
    request_id: data.request_id || '',
    session_id: sid,
    workspace_path: workspacePath,
    from,
    critical: true,
    flushSoon: true,
  });
  return sessions.get(sid);
}

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n[${signal}] Shutting down...`);
  if (presenceHeartbeatTimer) clearInterval(presenceHeartbeatTimer);
  if (pairingReloadTimer) clearInterval(pairingReloadTimer);
  if (eventLoopMonitor) eventLoopMonitor.stop();
  await appMessageRouter?.shutdown();
  if (utilityWorkerSupervisor) utilityWorkerSupervisor.close();
  if (bridge) await bridge.killAll();
  if (termBridge) await termBridge.killAll();
  if (workspacePtyManager) await workspacePtyManager.shutdown();
  if (fileMutationService) await fileMutationService.shutdown();
  if (glmProxyService) await glmProxyService.killRuntime().catch(() => {});
  cleanupTempFiles();
  await reportAgentPresence('offline', signal).catch(() => {});
  const sessionsDurable = sessions
    ? await sessions.flushForShutdown({ attempts: 3, retryDelayMs: 100, timeoutMs: 5000 })
    : true;
  if (!sessionsDurable) {
    const status = sessions?.persistenceStatus?.() || {};
    console.error(
      `[SessionStore] Shutdown persistence failed version=${status.version ?? ''} `
      + `persisted=${status.persistedVersion ?? ''} code=${status.lastError?.code || 'SESSION_STORE_WRITE_FAILED'} `
      + `error=${status.lastError?.message || ''}`
    );
  }
  await logUploader.stop(); // 退出前把缓冲日志 flush 到云函数
  if (imClient) {
    try { await imClient.logout(); } catch {}
  }
  if (logStream) logStream.end();
  process.exit(sessionsDurable ? 0 : 1);
}

process.on('exit', cleanupTempFiles);

async function logVersionMatrix(tcbEnv) {
  try {
    const matrix = await fetchVersionMatrix(tcbEnv);
    if (!matrix) return;
    const protocol = matrix.protocol || {};
    const agent = matrix.agent || {};
    const cloud = matrix.cloud || {};
    console.log('[Version] matrix loaded',
      `cloud=${cloud.version || matrix.version || ''}`,
      `agent=${getVersion()}`,
      `agent_min=${agent.min_version || matrix.min_agent_version || ''}`,
      `agent_latest=${agent.latest_version || matrix.latest_agent_version || ''}`,
      `im=${protocol.im_current || agent.im_protocol_version || ''}/${protocol.im_min || agent.min_im_protocol_version || ''}`);
    logUploader.collect('INFO', '[Version] matrix loaded', {
      tag: 'Version',
      agent_version: getVersion(),
      cloud_version: cloud.version || matrix.version || '',
      min_agent_version: agent.min_version || matrix.min_agent_version || '',
      latest_agent_version: agent.latest_version || matrix.latest_agent_version || '',
      im_current: protocol.im_current || agent.im_protocol_version || '',
      im_min: protocol.im_min || agent.min_im_protocol_version || '',
    });
  } catch (e) {
    console.warn('[Version] matrix load failed:', e.message);
  }
}

async function checkForUpdates(agentID, pairedClientIDs) {
  try {
    const currentVersion = getVersion();
    const result = await utilityWorkerSupervisor.run('npm_check_update', {
      currentVersion,
    }, { timeoutMs: 45000 });
    const latestVersion = result.latest_version;
    if (result.update_available) {
      console.log(`[Update] New version available: ${currentVersion} -> ${latestVersion}`);
      for (const clientID of pairedClientIDs) {
      imClient.sendCustomMessage(clientID, 'update_available', {
        current_version: currentVersion,
        latest_version: latestVersion,
        }).catch(async (e) => {
          await removeInvalidPairedClient(clientID, e, 'update_available');
        });
      }
    }
  } catch (e) {
    // Non-fatal: network issues, npm unavailable, etc.
    console.log(`[Update] Check failed code=${e.code || 'UNKNOWN'}:`, e.message, e.stack);
  }
}

async function refreshSkillInventory() {
  try {
    const inventory = await utilityWorkerSupervisor.run(
      'skill_inventory',
      {},
      { timeoutMs: 30000 }
    );
    skillInventorySnapshot = {
      ...inventory,
      refresh_state: 'ready',
      checked_at: new Date().toISOString(),
    };
  } catch (error) {
    skillInventorySnapshot = {
      ...skillInventorySnapshot,
      refresh_state: 'error',
      error_code: error.code || 'SKILL_INVENTORY_FAILED',
      error: error.message,
      checked_at: new Date().toISOString(),
    };
    console.warn(`[SkillInventory] refresh failed code=${error.code || 'UNKNOWN'}: ${error.message}`);
  }
  return skillInventorySnapshot;
}

async function main() {
  if (isDaemon) publishDaemonProtocol(CHATCC_DIR);
  eventLoopMonitor = new EventLoopMonitor({
    activeSummary: () => [
      ...requestLifecycle.activeSummary(),
      ...(bridge?.activeSummary?.() || []),
    ],
  }).start();
  utilityWorkerSupervisor = new UtilityWorkerSupervisor();
  const defaultRuntimeID = process.env.CHATCC_RUNTIME || CLAUDE_CODE_RUNTIME_ID;
  runtimeRegistry = new RuntimeRegistry({
    defaultRuntimeID,
    loadDiscovery: () => loadRuntimeDiscovery(utilityWorkerSupervisor),
  });
  const routerRuntime = {
    id: defaultRuntimeID,
    get label() {
      return runtimeRegistry.status(defaultRuntimeID)?.label || defaultRuntimeID;
    },
    meta() {
      return runtimeRegistry.status(defaultRuntimeID) || {
        id: defaultRuntimeID,
        label: defaultRuntimeID,
        preflight_ok: false,
        preflight_pending: true,
        preflight_code: 'RUNTIME_STATUS_PENDING',
        preflight_error: 'Runtime status check is still running',
        capabilities: {},
      };
    },
    createBridge(...args) {
      const currentRuntime = runtimeRegistry.get(defaultRuntimeID);
      if (!currentRuntime) {
        const error = new Error(`Runtime unavailable: ${defaultRuntimeID}`);
        error.code = runtimeRegistry.availability(defaultRuntimeID).code || 'RUNTIME_UNAVAILABLE';
        throw error;
      }
      return currentRuntime.createBridge(...args);
    },
  };
  const runtimeRefresh = runtimeRegistry.refresh();
  serverWorkspaceCache = new ServerWorkspaceCache();
  const serverWorkspaceRefresh = serverWorkspaceCache.refresh();
  const skillInventoryRefresh = refreshSkillInventory();
  supportedCapabilities = capabilityMap();

  const config = await loadConfig();
  activeConfig = config;

  // 启动日志上报（采样 error/warn → 云函数 → CLS）；仅 daemon 模式上报，前台调试只落本地
  if (isDaemon) logUploader.start({ agentUserID: config.agentUserID, tcbEnv: config.tcbEnv });

  console.log('╔══════════════════════════════════════╗');
  console.log('║       CCLink Agent v' + getVersion() + '             ║');
  console.log('╚══════════════════════════════════════╝');
  console.log('');
  console.log('  SDKAppID:', config.sdkAppID);
  console.log('  Agent ID:', config.agentUserID);
  console.log('  Mode:', config.mode);
  console.log('  Platform mode:', platformModeLabel());
  console.log('  Runtime:', defaultRuntimeID, '(checking in Utility Worker)');
  await logVersionMatrix(config.tcbEnv);

  replaceSetContents(pairedClientIDs, (config.pairedClientIDs || []).map(c => c.client_id));
  sessions = new SessionStore(path.join(CHATCC_DIR, 'sessions.json'), {
    maxSessions: MAX_SESSIONS,
    ttlDays: 30,
  });
  await cleanupSessions(pairedClientIDs);

  if (pairedClientIDs.size > 0) {
    console.log('  Paired clients:', [...pairedClientIDs].join(', '));
  }
  console.log('');

  // Create IM client and login
  const e2eeKeyStore = getDefaultE2EEKeyStore();
  imClient = new IMClient(config.sdkAppID, config.agentUserID, config.userSig, {
    seqFilePath: path.join(CHATCC_DIR, 'seq.json'),
    isTrustedSender: from => pairedClientIDs.has(from),
    isTrustedRecipient: to => pairedClientIDs.has(to),
    refreshTrustedSenders: () => syncPairedClientsBeforeReject('control_message'),
    e2eeTransport: new E2EETransport({
      agentID: config.agentUserID,
      keyStore: e2eeKeyStore,
    }),
    onE2EEEnableRequest: async (clientID, generationID) => {
      const bootstrap = await claimE2EEKey(generationID, clientID);
      e2eeKeyStore.stagePairing(clientID, bootstrap.keySeed);
      await imClient.beginE2EEHandshake(clientID);
    },
    onFatal: () => shutdown('IM_FATAL'),
    onNetworkStateChange: connected => {
      workspacePtyManager?.setTransportConnected(connected);
      if (connected) {
        reconcilePairedClients('im_reconnect')
          .catch(error => {
            console.error('[Validation] Reconnect reconcile failed:', error.message);
          })
          .finally(() => {
            imClient?.resumeE2EEHandshakes([...pairedClientIDs]).catch(error => {
              console.error('[E2EE] Reconnect handshake recovery failed:', error.message);
            });
          });
      }
    },
    onUserSigExpired: async () => {
      console.log('[UserSig] Refreshing from CloudBase...');
      try {
        await renewAgentNow(config.agentUserID);
        const data = JSON.parse(await fs.promises.readFile(path.join(CHATCC_DIR, 'credentials.json'), 'utf-8'));
        console.log('[UserSig] Refreshed successfully');
        return data.agent_im_user_sig;
      } catch (e) {
        console.error('[UserSig] Refresh failed:', e.message, e.stack);
      }
      return null;
    },
  });

  console.log('  Connecting to Tencent IM...');
  await imClient.login();

  console.log('  ✓ Online as', config.agentUserID);
  console.log('');
  console.log('  Waiting for messages...');
  console.log('');

  for (const clientID of pairedClientIDs) {
    imClient.beginE2EEHandshake(clientID).then(result => {
      if (result.mode !== 'legacy') {
        console.log(`[E2EE] handshake state=${result.mode} client=${clientID} key=${String(result.keyID || '').slice(0, 12)}`);
      }
    }).catch(error => {
      console.warn(`[E2EE] handshake unavailable client=${clientID} code=${error.code || error.message}`);
    });
  }

  let pairingReloadInFlight = false;
  pairingReloadTimer = setInterval(async () => {
    if (pairingReloadInFlight || !fs.existsSync(PAIRING_RELOAD_FILE)) return;
    pairingReloadInFlight = true;
    try {
      const beforeReload = new Set(pairedClientIDs);
      replaceSetContents(
        pairedClientIDs,
        readPairedClients().map(client => client.client_id).filter(Boolean)
      );
      for (const clientID of beforeReload) {
        if (!pairedClientIDs.has(clientID)) imClient.revokeClient(clientID);
      }
      await imClient.resumeE2EEHandshakes([...pairedClientIDs]);
      try { fs.unlinkSync(PAIRING_RELOAD_FILE); } catch {}
      console.log('[Pairing] Hot reload complete; active runtime tasks were preserved.');
    } catch (error) {
      console.error(`[Pairing] Hot reload pending: ${error.message}`);
    } finally {
      pairingReloadInFlight = false;
    }
  }, 1000);
  pairingReloadTimer.unref?.();

  workspacePtyManager = new WorkspacePtyManager({
    imClient,
    sessions,
    pairedClientIDs,
    agentID: imClient.userID || config.agentUserID,
    workspaceDiscoveryOptions: { stateDir: CHATCC_DIR },
  });
  const initialWorkspacePtyCapability = await workspacePtyManager.ready();
  const fileService = new FileService(imClient, {
    getAllowedRoots: () => Object.values(sessions.getAll()).map(s => s.workspacePath),
    requestPermission: (from, filePath, operation) => {
      return new Promise((resolve) => {
        const reqId = crypto.randomUUID();
        imClient.sendCustomMessage(from, 'permission_request', {
          request_id: reqId,
          path: filePath,
          operation,
        }, {
          title: '权限请求',
          desc: '需要您的确认',
          ext: JSON.stringify({ push_type: 'tool_confirm', account_route: from }),
          ignoreBadge: true,
        }).catch(() => {});
        const timer = setTimeout(() => {
          fileService._pendingPermissions.delete(reqId);
          resolve(false);
        }, 10000);
        fileService._pendingPermissions.set(reqId, { resolve, timer, path: filePath, from, operation });
      });
    },
  });
  fileMutationService = await FileMutationService.create({
    imClient,
    agentID: imClient.userID || config.agentUserID,
    pairedClientIDs,
    sessions,
    fileService,
    stateDir: path.join(CHATCC_DIR, 'file-mutation-receipts'),
    identityBindingPath: path.join(CHATCC_DIR, 'file-mutation-credential-binding.json'),
  });
  markdownFileService = new MarkdownFileService({
    imClient,
    agentID: imClient.userID || config.agentUserID,
    pairedClientIDs,
    executor: fileMutationService.executor,
    chunkedSaveAvailable: fileMutationService.capability().file_mutation_chunked === true,
    homeDir: os.homedir(),
  });

  await reportAgentPresence('online', 'im_login');
  presenceHeartbeatTimer = setInterval(() => {
    reportAgentPresence('online', 'heartbeat').catch(() => {});
  }, 60 * 1000);
  presenceHeartbeatTimer.unref();

  // Start credential auto-renewal
  startRenewalTimer(config.agentUserID);

  // Start periodic client validation
  if (config.tcbEnv) {
    await validatePairedClients(pairedClientIDs, config.tcbEnv, (removedIDs) => {
      return cleanupKnownRevokedClientsOrThrow(removedIDs).catch(error => {
        console.error('[Session] Removed-client cleanup failed:', error.message);
        throw error;
      });
    }, config.agentUserID);
    startClientValidationTimer(pairedClientIDs, config.tcbEnv, (removedIDs) => {
      return cleanupKnownRevokedClientsOrThrow(removedIDs).catch(error => {
        console.error('[Session] Removed-client cleanup failed:', error.message);
        throw error;
      });
    }, config.agentUserID);
  }

  // Notify all paired clients
  if (pairedClientIDs.size > 0) {
    const meta = collectServerMeta({
      agentID: imClient.userID || config.agentUserID,
      runtimeSnapshot: runtimeRegistry.snapshot(),
      skillInventory: skillInventorySnapshot,
      workspaceSnapshot: serverWorkspaceCache.snapshot(),
      workspacePtyCapability: initialWorkspacePtyCapability,
      fileMutationCapability: fileMutationService.capability(),
      markdownFileCapability: markdownFileService.capability(),
    });
    for (const clientID of pairedClientIDs) {
      imClient.sendCustomMessage(clientID, 'server_meta', meta).then(() => {
        console.log('[Online] Notified paired client:', clientID);
      }).catch(async (e) => {
        await removeInvalidPairedClient(clientID, e, 'online_server_meta');
        console.error('[Online] Failed to notify client:', e.message, e.stack);
      });
    }
  }

  runtimeRefresh.then((snapshot) => {
    runtime = runtimeRegistry.get(defaultRuntimeID);
    supportedCapabilities = capabilityMap(runtime?.capabilities?.() || {});
    console.log(`[RuntimeRegistry] refresh complete checked_at=${snapshot.checked_at} available=${snapshot.availableRuntimes.map(item => item.id).join(',') || 'none'}`);
    const refreshedMeta = collectServerMeta({
      agentID: imClient.userID || config.agentUserID,
      runtimeSnapshot: snapshot,
      skillInventory: skillInventorySnapshot,
      workspaceSnapshot: serverWorkspaceCache.snapshot(),
      workspacePtyCapability: workspacePtyManager.capability(),
      fileMutationCapability: fileMutationService.capability(),
      markdownFileCapability: markdownFileService.capability(),
    });
    for (const clientID of pairedClientIDs) {
      imClient.sendCustomMessage(clientID, 'server_meta', refreshedMeta).catch((error) => {
        console.error(`[RuntimeRegistry] Failed to send refreshed server_meta to ${clientID}:`, error.message);
      });
    }
  }).catch((error) => {
    console.warn('[RuntimeRegistry] initial refresh failed:', error.message);
  });

  skillInventoryRefresh.then(() => {
    const refreshedMeta = collectServerMeta({
      agentID: imClient.userID || config.agentUserID,
      runtimeSnapshot: runtimeRegistry.snapshot(),
      skillInventory: skillInventorySnapshot,
      workspaceSnapshot: serverWorkspaceCache.snapshot(),
      workspacePtyCapability: workspacePtyManager.capability(),
      fileMutationCapability: fileMutationService.capability(),
      markdownFileCapability: markdownFileService.capability(),
    });
    for (const clientID of pairedClientIDs) {
      imClient.sendCustomMessage(clientID, 'server_meta', refreshedMeta).catch((error) => {
        console.error(`[SkillInventory] Failed to send refreshed server_meta to ${clientID}:`, error.message);
      });
    }
  });

  serverWorkspaceRefresh.then((snapshot) => {
    const refreshedMeta = collectServerMeta({
      agentID: imClient.userID || config.agentUserID,
      runtimeSnapshot: runtimeRegistry.snapshot(),
      skillInventory: skillInventorySnapshot,
      workspaceSnapshot: snapshot,
      workspacePtyCapability: workspacePtyManager.capability(),
      fileMutationCapability: fileMutationService.capability(),
      markdownFileCapability: markdownFileService.capability(),
    });
    for (const clientID of pairedClientIDs) {
      imClient.sendCustomMessage(clientID, 'server_meta', refreshedMeta).catch((error) => {
        console.error(`[ServerWorkspace] Failed to send refreshed server_meta to ${clientID}:`, error.message);
      });
    }
  }).catch((error) => {
    console.warn('[ServerWorkspace] initial refresh failed:', error.message);
  });

  // Auto-update check: on startup and every 24h
  checkForUpdates(config.agentUserID, pairedClientIDs);
  const updateInterval = setInterval(() => {
    checkForUpdates(config.agentUserID, pairedClientIDs);
  }, 24 * 60 * 60 * 1000);
  updateInterval.unref();

  // Setup services
  termBridge = new TerminalBridge(imClient);
  glmProxyService = new GlmProxyService();
  await glmProxyService.initialize();
  glmProxyService.ensureStarted().catch((e) => {
    console.warn('[GLMProxy] Startup recovery skipped:', e.message);
  });

  bridge = new RuntimeBridge(imClient, {
    usageStore: require('./usage-store').getUsageStore(),
    runtime,
    runtimeRegistry,
    maxConcurrency: parseInt(process.env.CHATCC_MAX_CONCURRENT) || 5,
    queueTimeout: parseInt(process.env.CHATCC_QUEUE_TIMEOUT) || 300000,
    onToolApprovalTerminal: receipt => recentToolApprovals.markTerminal(receipt),
  });
  const messageGuard = createMessageGuard({
    maxRequestAgeMs: Number(process.env.CHATCC_MAX_REQUEST_AGE_MS) || undefined,
    startupReplayGraceMs: Number(process.env.CHATCC_STARTUP_REPLAY_GRACE_MS) || undefined,
  });
  const maintenanceService = new AgentMaintenanceService({
    imClient,
    getVersion,
    workerSupervisor: utilityWorkerSupervisor,
  });
  appMessageRouter = createAgentMessageRouter({
    workerSupervisor: utilityWorkerSupervisor,
    imClient,
    subscriptionProbe: require('./subscription-probe').probeSubscriptions,
    bridge,
    sessions,
    runtime: routerRuntime,
    fileService,
    termBridge,
    workspacePtyManager,
    fileMutationService,
    markdownFileService,
    config,
    sessionsWithTitles,
    tempFiles,
    restoreSessionFromClient,
    recentToolApprovals,
    workspaceDiscoveryOptions: { stateDir: CHATCC_DIR },
    runtimeRegistry,
    pairedClientIDs,
    clientRemoveOptions: {
      onClientRemoved: clientID => cleanupKnownRevokedClients(new Set([clientID])),
    },
    pairingReconcileHandler: async ({ from }) => {
      const now = Date.now();
      const last = lastPairingReconcileBySender.get(from) || 0;
      if (now - last < PAIRING_RECONCILE_MIN_INTERVAL_MS) {
        return {
          ok: false,
          code: 'PAIRING_RECONCILE_RATE_LIMITED',
          error: 'Pairing reconciliation was requested too frequently.',
          removedClientCount: 0,
        };
      }
      lastPairingReconcileBySender.set(from, now);
      const result = await reconcilePairedClients('app_unpair');
      return {
        ok: result?.ok === true,
        code: result?.code,
        error: result?.error,
        removedClientCount: result?.invalid?.length || 0,
      };
    },
    skillProbeHandler: ({ skillID, trigger, runtimeMeta }) => utilityWorkerSupervisor.run(
      'skill_probe',
      { skillID, trigger, runtimeMeta },
      { timeoutMs: 30000 }
    ),
    getSkillInventory: () => skillInventorySnapshot,
    getServerWorkspaceSnapshot: () => serverWorkspaceCache.snapshot(),
    glmProxyService,
    maintenanceService,
  });

  appMessageRouter.prefetchThreadWorkspaces();

  // Route incoming messages
  const processIncomingMessage = async (from, data) => {
    const qs = bridge.getQueueStatus();
    const requestID = data.request_id || '';
    const traceID = trace.getTraceId() || '';
    console.log(`[Message] from=${from} cc_type=${data.cc_type} request=${requestID} trace=${traceID} queue_active=${qs.activeCount} queue_waiting=${qs.queuedCount}`);
    logUploader.collect('INFO', `[ChatTrace] received cc_type=${data.cc_type}`, {
      tag: 'ChatTrace',
      from,
      cc_type: data.cc_type,
      request_id: requestID,
      session_id: data.session_id || '',
      queue_active: qs.activeCount,
      queue_waiting: qs.queuedCount,
    });
    const inboundSender = senderSummary(data);
    if (inboundSender.version || inboundSender.protocol_version !== '') {
      console.log(
        `[Version] inbound sender kind=${inboundSender.kind || 'unknown'}`,
        `version=${inboundSender.version || '-'}`,
        `protocol=${inboundSender.protocol_version || '-'}/${inboundSender.min_protocol_version || '-'}`,
        `capabilities=${inboundSender.capability_count}`
      );
      logUploader.collect('INFO', '[Version] inbound sender', {
        tag: 'Version',
        from,
        request_id: requestID,
        session_id: data.session_id || '',
        sender_kind: inboundSender.kind,
        sender_version: inboundSender.version,
        sender_platform: inboundSender.platform,
        sender_protocol_version: inboundSender.protocol_version,
        sender_min_protocol_version: inboundSender.min_protocol_version,
        sender_capability_count: inboundSender.capability_count,
        sender_capabilities: inboundSender.capabilities.join(','),
      });
    }

    const mutationRequest = isFileMutationRequestType(data.cc_type);
    const guard = mutationRequest ? { drop: false } : messageGuard.check(data);
    if (guard.drop) {
      console.warn(
        `[MessageGuard] Dropped ${guard.reason} cc_type=${data.cc_type} request=${requestID} from=${from} age_ms=${guard.ageMs ?? ''}`
      );
      logUploader.collect('WARN', '[ChatTrace] dropped inbound replay', {
        tag: 'ChatTrace',
        from,
        cc_type: data.cc_type || '',
        request_id: requestID,
        session_id: data.session_id || '',
        reason: guard.reason,
        request_ts: guard.requestTs || '',
        age_ms: guard.ageMs ?? '',
        queue_active: qs.activeCount,
        queue_waiting: qs.queuedCount,
        critical: true,
        flushSoon: true,
      });
      if (isTerminalUserTextGuardDrop(data, guard)) {
        if (!pairedClientIDs.has(from)) {
          await syncPairedClientsBeforeReject('expired_user_text');
        }
        if (pairedClientIDs.has(from)) {
          await sendDroppedUserTextFinalError({
            from,
            data,
            guard,
            imClient,
            traceID,
          });
        }
      }
      return;
    }

    // All messages require authenticated sender
    if (!pairedClientIDs.has(from)) {
      await syncPairedClientsBeforeReject('incoming_message');
    }
    if (pairedClientIDs.size === 0 || !pairedClientIDs.has(from)) {
      console.log(`[Security] Rejected message from unpaired user: ${from}`);
      if (mutationRequest) return;
      imClient.sendCustomMessage(from, 'pair_required', {
        agent_id: config.agentUserID,
      }).catch(() => {});
      return;
    }

    const versionError = protocolCompatibilityError(data);
    if (versionError) {
      console.warn(`[Security] Rejected ${from}: protocol ${versionError.reason} request=${requestID}`);
      imClient.sendCustomMessage(from, 'version_error', versionError).catch(() => {});
      return;
    }

    const runtimeCapabilities = runtimeRegistry?.snapshot()?.defaultRuntime?.capabilities;
    const mutationCapabilities = fileMutationService.capability();
    const markdownCapabilities = markdownFileService.capability();
    const mutationCapabilityMap = {
      file_write: mutationCapabilities.file_write,
      file_create: mutationCapabilities.file_create,
      file_create_direct: mutationCapabilities.file_create_direct,
      file_rename: mutationCapabilities.file_rename,
      file_rename_direct: mutationCapabilities.file_rename_direct,
      file_delete: mutationCapabilities.file_delete,
      file_mutation_chunked: mutationCapabilities.file_mutation_chunked,
    };
    const featureError = featureSupportError(
      data,
      runtimeCapabilities
        ? capabilityMap({
          ...runtimeCapabilities,
          terminal_workspace_pty: workspacePtyManager.capability().terminal_workspace_pty,
          ...mutationCapabilityMap,
          file_markdown_open_v3: markdownCapabilities.file_markdown_open_v3,
          file_markdown_save_v3: markdownCapabilities.file_markdown_save_v3,
          file_markdown_open_v4: markdownCapabilities.file_markdown_open_v4,
          file_markdown_download_v2: markdownCapabilities.file_markdown_download_v2,
          file_markdown_save_chunked_v1: markdownCapabilities.file_markdown_save_chunked_v1,
        })
        : {
          ...supportedCapabilities,
          terminal_workspace_pty: workspacePtyManager.capability().terminal_workspace_pty,
          ...mutationCapabilityMap,
          file_markdown_open_v3: markdownCapabilities.file_markdown_open_v3,
          file_markdown_save_v3: markdownCapabilities.file_markdown_save_v3,
          file_markdown_open_v4: markdownCapabilities.file_markdown_open_v4,
          file_markdown_download_v2: markdownCapabilities.file_markdown_download_v2,
          file_markdown_save_chunked_v1: markdownCapabilities.file_markdown_save_chunked_v1,
        }
    );
    if (featureError
        && featureError.payload.feature !== 'terminal_workspace_pty'
        && !mutationRequest) {
      console.warn(`[Security] Rejected ${from}: unsupported feature=${featureError.payload.feature} cc_type=${data.cc_type}`);
      imClient.sendCustomMessage(from, featureError.ccType, featureError.payload).catch(() => {});
      return;
    }

    requestLifecycle.mark('dispatch_started');
    await appMessageRouter.handle(from, data, { traceID });
  };
  const handleIncomingMessage = (from, data) => {
    // Thread v1 has its own version, multipart replay guard and pairing checks.
    if (isThreadRequest(data.cc_type)) return appMessageRouter.handle(from, data);
    return requestLifecycle.runInbound(
      { from, data },
      () => trace.startTrace(
        data && (data.trace_id || data.traceId || data.request_id),
        () => processIncomingMessage(from, data)
      )
    );
  };
  imClient.onMessage(handleIncomingMessage);
  await imClient.startMessageDelivery();

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const MAX_SESSIONS = 50;

// --setup: interactive credential refresh only, then exit
if (require.main === module) {
  if (process.argv.includes('--setup')) {
    loadConfig().then(() => {
      console.log('Setup complete.');
      process.exit(0);
    }).catch((err) => {
      console.error('Setup failed:', err.message, err.stack);
      process.exit(1);
    });
  } else {
    main().catch((err) => {
      console.error('Fatal error:', err);
      process.exit(1);
    });
  }
}

module.exports = {
  createSingleflight,
  fileSessionDeniedForStore,
  resolveFileConstraintForStore,
};
