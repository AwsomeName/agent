const { isWorkspaceAllowed, resolveHomePath } = require('./security');
const { ClaudeSessionService } = require('./claude-session-service');
const { getSessionRuntime, hydrateSessionRuntime, serializeSessionRuntime } = require('./runtime-session');
const { createRuntime, isRuntimeSupported } = require('./runtimes');
const {
  normalizeWorkspacePath: normalizeWorkspacePathLexical,
  resolveRemoteWorkspace,
} = require('./workspace-discovery');

const REMOTE_WORKSPACE_MODE = 'remote_workspace';

function normalizeSessionID(value) {
  return String(value || '').trim();
}

async function resolveSyncableSession(id, sess = {}, options = {}) {
  const sessionID = normalizeSessionID(id);
  if (!sessionID || !String(sess.workspacePath || '').trim()) return null;
  const remoteWorkspace = sess.projectMode === REMOTE_WORKSPACE_MODE;
  const resolved = await resolveRemoteWorkspace(sess.workspacePath, {
    ...(options.workspaceDiscoveryOptions || {}),
    fsPromises: options.fsPromises,
    allowConfigured: remoteWorkspace,
  });
  if (!resolved.ok) return null;
  if (remoteWorkspace
      && (sess.workspaceRestricted !== true || sess.workspaceID !== resolved.workspaceID)) {
    return null;
  }
  return {
    sessionID,
    workspacePath: resolved.workspacePath,
  };
}

async function sendSessionCreateError(imClient, from, requestID, sessionID, code, message, extra = {}) {
  await imClient.sendCustomMessage(from, 'session_response', {
    request_id: requestID,
    status: 'error',
    session_id: sessionID,
    code,
    message,
    ...extra,
  });
}

function remoteBindingFields(session = {}) {
  return {
    workspace_id: session.workspaceID,
    workspace_path: session.workspacePath,
    workspace_restricted: true,
    project_mode: REMOTE_WORKSPACE_MODE,
  };
}

async function handleSessionCreate(imClient, from, data, sessions, options = {}) {
  const requestID = typeof data.request_id === 'string' ? data.request_id : '';
  const requestedSessionID = normalizeSessionID(data.session_id);
  const rawProjectMode = data.project_mode;
  const hasProjectMode = rawProjectMode !== undefined
    && rawProjectMode !== null
    && String(rawProjectMode).length > 0;
  const remoteWorkspace = data.project_mode === REMOTE_WORKSPACE_MODE;
  if (hasProjectMode && !remoteWorkspace) {
    await sendSessionCreateError(
      imClient,
      from,
      requestID,
      requestedSessionID,
      'PROJECT_MODE_UNSUPPORTED',
      `Unsupported project_mode: ${String(rawProjectMode)}`
    );
    return;
  }
  const hasWorkspaceID = Object.prototype.hasOwnProperty.call(data, 'workspace_id');
  if (hasWorkspaceID && !remoteWorkspace) {
    await sendSessionCreateError(
      imClient,
      from,
      requestID,
      requestedSessionID,
      'REMOTE_WORKSPACE_MODE_REQUIRED',
      'workspace_id requires project_mode=remote_workspace'
    );
    return;
  }
  const sessionID = remoteWorkspace
    ? requestedSessionID
    : (requestedSessionID || ('sess-' + Date.now()));

  if (remoteWorkspace && !requestID.trim()) {
    await sendSessionCreateError(
      imClient,
      from,
      requestID,
      sessionID,
      'SESSION_REQUEST_ID_REQUIRED',
      'request_id is required for remote workspace sessions'
    );
    return;
  }
  if (remoteWorkspace && !sessionID) {
    await sendSessionCreateError(
      imClient,
      from,
      requestID,
      '',
      'SESSION_ID_REQUIRED',
      'session_id is required for remote workspace sessions'
    );
    return;
  }
  const requestedWorkspaceID = typeof data.workspace_id === 'string' ? data.workspace_id : '';
  if (remoteWorkspace && !requestedWorkspaceID.trim()) {
    await sendSessionCreateError(
      imClient,
      from,
      requestID,
      sessionID,
      'SESSION_WORKSPACE_ID_REQUIRED',
      'workspace_id is required for remote workspace sessions'
    );
    return;
  }
  if (remoteWorkspace && (typeof data.workspace_path !== 'string' || !data.workspace_path.trim())) {
    await sendSessionCreateError(
      imClient,
      from,
      requestID,
      sessionID,
      'SESSION_WORKSPACE_PATH_REQUIRED',
      'workspace_path is required for remote workspace sessions'
    );
    return;
  }
  if (remoteWorkspace && data.workspace_restricted !== true) {
    await sendSessionCreateError(
      imClient,
      from,
      requestID,
      sessionID,
      'SESSION_WORKSPACE_RESTRICTED_REQUIRED',
      'workspace_restricted must be true for remote workspace sessions'
    );
    return;
  }
  const agentID = String(options.agentID || '').trim();
  if (remoteWorkspace && !agentID) {
    await sendSessionCreateError(
      imClient,
      from,
      requestID,
      sessionID,
      'SESSION_AGENT_ID_UNAVAILABLE',
      'Agent identity is unavailable; remote workspace Session was not created'
    );
    return;
  }

  if (!remoteWorkspace && !requestID.trim()) {
    console.warn(`[Session] legacy_missing_request_id session=${sessionID} from=${from}`);
  }
  const existing = sessions.get(sessionID);
  if (existing && existing.clientID && existing.clientID !== from) {
    console.warn(`[Security] session_create rejected: client ${from} tried to overwrite session ${sessionID} owned by ${existing.clientID}`);
    await imClient.sendCustomMessage(from, 'session_response', {
      request_id: requestID,
      status: 'error',
      session_id: sessionID,
      message: 'Session already belongs to another client',
      code: 'SESSION_ID_CONFLICT',
    });
    return;
  }
  if (existing?.projectMode === REMOTE_WORKSPACE_MODE && !remoteWorkspace) {
    await sendSessionCreateError(
      imClient,
      from,
      requestID,
      sessionID,
      'REMOTE_WORKSPACE_BINDING_IMMUTABLE',
      'Remote workspace binding cannot be downgraded to a legacy Session'
    );
    return;
  }

  let workspacePath;
  let resolvedWorkspaceID = '';
  if (remoteWorkspace) {
    const resolved = await resolveRemoteWorkspace(data.workspace_path, {
      ...(options.workspaceDiscoveryOptions || {}),
      fsPromises: options.fsPromises,
    });
    if (!resolved.ok) {
      await sendSessionCreateError(
        imClient,
        from,
        requestID,
        sessionID,
        resolved.code,
        resolved.message
      );
      return;
    }
    workspacePath = resolved.workspacePath;
    resolvedWorkspaceID = resolved.workspaceID;
    if (requestedWorkspaceID !== resolvedWorkspaceID) {
      await sendSessionCreateError(
        imClient,
        from,
        requestID,
        sessionID,
        'SESSION_WORKSPACE_MISMATCH',
        'Workspace ID and path do not identify the same Agent workspace'
      );
      return;
    }
    if (existing?.projectMode === REMOTE_WORKSPACE_MODE
        && (existing.workspaceID !== resolvedWorkspaceID || existing.workspacePath !== workspacePath)) {
      await sendSessionCreateError(
        imClient,
        from,
        requestID,
        sessionID,
        'REMOTE_WORKSPACE_BINDING_IMMUTABLE',
        'Remote workspace binding cannot be changed for an existing Session'
      );
      return;
    }
  } else {
    const resolved = await resolveRemoteWorkspace(data.workspace_path || '~', {
      ...(options.workspaceDiscoveryOptions || {}),
      fsPromises: options.fsPromises,
      allowConfigured: false,
    });
    if (!resolved.ok) {
      console.log(`[Session] Blocked workspace: ${data.workspace_path || '~'}`);
      const legacyMessage = resolved.code === 'SESSION_WORKSPACE_NOT_DIRECTORY'
        ? `Not a directory: ${data.workspace_path}`
        : resolved.code === 'SESSION_WORKSPACE_NOT_FOUND'
          ? `Path does not exist: ${data.workspace_path}`
          : `Workspace path not allowed: ${data.workspace_path}`;
      await imClient.sendCustomMessage(from, 'session_response', {
        request_id: requestID,
        status: 'error', session_id: sessionID, message: legacyMessage,
      });
      return;
    }
    workspacePath = resolved.workspacePath;
  }

  const runtimeRegistry = options.runtimeRegistry || null;
  const requestedRuntimeID = data.runtime || runtimeRegistry?.defaultRuntimeID || '';
  if (requestedRuntimeID && runtimeRegistry) {
    const availability = runtimeRegistry.availability(requestedRuntimeID);
    if (!availability.ok) {
      await imClient.sendCustomMessage(from, 'session_response', {
        request_id: requestID,
        status: 'error',
        session_id: sessionID,
        message: availability.message || `Runtime unavailable: ${requestedRuntimeID}`,
        runtime: requestedRuntimeID,
        code: availability.code || (availability.pending ? 'RUNTIME_STATUS_PENDING' : 'RUNTIME_UNAVAILABLE'),
      });
      return;
    }
  } else if (requestedRuntimeID && !isRuntimeSupported(requestedRuntimeID)) {
    await imClient.sendCustomMessage(from, 'session_response', {
      request_id: requestID,
      status: 'error', session_id: sessionID, message: 'Unsupported runtime: ' + requestedRuntimeID,
    });
    return;
  }
  if (requestedRuntimeID && !runtimeRegistry) {
    const requestedRuntime = createRuntime(requestedRuntimeID);
    const preflight = requestedRuntime.preflight?.() || { ok: true };
    if (!preflight.ok) {
      await imClient.sendCustomMessage(from, 'session_response', {
        request_id: requestID,
        status: 'error',
        session_id: sessionID,
        message: `${requestedRuntime.label || requestedRuntimeID} runtime unavailable: ${preflight.message || 'preflight failed'}`,
        runtime: requestedRuntimeID,
        code: 'RUNTIME_PREFLIGHT_FAILED',
      });
      return;
    }
  }

  const session = hydrateSessionRuntime({
    workspacePath,
    workspaceID: remoteWorkspace ? resolvedWorkspaceID : undefined,
    projectMode: remoteWorkspace ? REMOTE_WORKSPACE_MODE : undefined,
    clientID: from,
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    runtime: requestedRuntimeID || data.runtime,
    runtimeSessionId: data.runtime_session_id,
    claudeSessionId: data.claude_session_id || null,
    workspaceRestricted: remoteWorkspace ? true : !!data.workspace_restricted,
    permissions: null,
  });
  sessions.set(sessionID, session);

  console.log(`[Session] Created ${sessionID} at ${workspacePath} for ${from} restricted=${session.workspaceRestricted}`);

  await imClient.sendCustomMessage(from, 'session_response', {
    request_id: requestID,
    status: 'ok',
    session_id: sessionID,
    ...(remoteWorkspace ? {
      agent_id: agentID,
      ...remoteBindingFields(session),
    } : {
      workspace_path: workspacePath,
      workspace_restricted: !!data.workspace_restricted,
    }),
    ...serializeSessionRuntime(session),
  });
}

async function handleSessionUpdateSettings(imClient, from, data, sessions) {
  const sid = data.session_id;
  const sess = sessions.get(sid);
  if (!sess) {
    await imClient.sendCustomMessage(from, 'session_update_settings_response', {
      status: 'error', message: 'Session not found',
    }).catch(() => {});
    return;
  }
  if (sess.clientID !== from) {
    console.warn(`[Security] session_update_settings rejected: client ${from} tried to modify session ${sid} owned by ${sess.clientID}`);
    await imClient.sendCustomMessage(from, 'session_update_settings_response', {
      status: 'error', message: 'Not your session',
    }).catch(() => {});
    return;
  }
  if (sess.projectMode === REMOTE_WORKSPACE_MODE) {
    const workspaceRestrictedChanged = data.workspace_restricted !== undefined && data.workspace_restricted !== true;
    const workspaceIDChanged = data.workspace_id !== undefined && data.workspace_id !== sess.workspaceID;
    const workspacePathChanged = data.workspace_path !== undefined
      && normalizeWorkspacePathLexical(data.workspace_path) !== sess.workspacePath;
    const projectModeChanged = data.project_mode !== undefined && data.project_mode !== REMOTE_WORKSPACE_MODE;
    if (workspaceRestrictedChanged || workspaceIDChanged || workspacePathChanged || projectModeChanged) {
      await imClient.sendCustomMessage(from, 'session_update_settings_response', {
        status: 'error',
        session_id: sid,
        code: 'REMOTE_WORKSPACE_BINDING_IMMUTABLE',
        message: 'Remote workspace binding cannot be changed',
      }).catch(() => {});
      return;
    }
    sess.workspaceRestricted = true;
  }
  if (data.workspace_restricted !== undefined) {
    sess.workspaceRestricted = sess.projectMode === REMOTE_WORKSPACE_MODE
      ? true
      : !!data.workspace_restricted;
  }
  if (data.permissions) {
    console.log(`[Session] Ignored legacy permissions update for ${sid}; App permissions are local/global`);
  }
  sess.lastActiveAt = Date.now();
  sessions.set(sid, sess);
  console.log(`[Session] Updated ${sid} restricted=${sess.workspaceRestricted}`);
  await imClient.sendCustomMessage(from, 'session_update_settings_response', {
    status: 'ok', session_id: sid, workspace_restricted: sess.workspaceRestricted,
  }).catch(() => {});
}

async function handleClaudeSessionList(imClient, from, data) {
  const requestID = data.request_id;
  const workspacePath = data.workspace_path;

  if (!workspacePath) {
    await imClient.sendCustomMessage(from, 'claude_session_list_response', {
      request_id: requestID,
      error: 'workspace_path is required',
    });
    return;
  }

  const resolvedPath = resolveHomePath(workspacePath);

  if (!resolvedPath || !isWorkspaceAllowed(resolvedPath)) {
    await imClient.sendCustomMessage(from, 'claude_session_list_response', {
      request_id: requestID,
      error: 'Workspace path not allowed',
    });
    return;
  }

  try {
    const sessionList = await ClaudeSessionService.listSessions(resolvedPath);
    await imClient.sendCustomMessage(from, 'claude_session_list_response', {
      request_id: requestID,
      sessions: sessionList,
    });
  } catch (e) {
    console.error('[ClaudeSessionList] Error:', e.message, e.stack);
    await imClient.sendCustomMessage(from, 'claude_session_list_response', {
      request_id: requestID,
      error: e.message,
    });
  }
}

async function handlePermissionGrant(imClient, from, data, fileService) {
  console.warn(`[Security] deprecated permission_grant rejected from=${from} path=${data.path || ''}`);
  await imClient.sendCustomMessage(from, 'permission_grant_ack', {
    status: 'error',
    message: 'Direct permission grants are no longer accepted. Reply to a permission_request instead.',
    code: 'PERMISSION_GRANT_DEPRECATED',
  }).catch(() => {});
}

async function handleSessionDelete(imClient, from, data, sessions, options = {}) {
  const sessionID = data.session_id;
  if (!sessionID) {
    console.warn('[SessionDelete] Missing session_id');
    return false;
  }

  const sess = sessions.get(sessionID);
  if (!sess) {
    console.log(`[SessionDelete] ${sessionID} not found, ignoring`);
    return false;
  }
  if (sess.clientID !== from) {
    console.warn(`[Security] session_delete rejected: client ${from} tried to delete session ${sessionID} owned by ${sess.clientID}`);
    return false;
  }

  try {
    await options.runtimeBridge?.closeSession?.({
      sessionID,
      runtimeID: getSessionRuntime(sess),
      from,
      reason: 'session_deleted',
    });
  } catch (error) {
    console.error(
      `[SessionDelete] Runtime cleanup failed session=${sessionID} owner=${from} `
      + `code=${error.code || 'SESSION_RUNTIME_CLOSE_FAILED'} error=${error.message}`
    );
    return false;
  }

  const deleted = await sessions.delete(sessionID);
  console.log(`[SessionDelete] ${deleted ? 'Deleted' : 'Failed to delete'} ${sessionID} for ${from}`);
  return deleted;
}

async function handleSessionSync(imClient, from, data, sessions, options = {}) {
  const requestID = data.request_id;
  const allSessions = sessions.getAll();
  const clientSessions = [];

  const seen = new Set();
  for (const [rawID, sess] of Object.entries(allSessions)) {
    const id = normalizeSessionID(rawID);
    if (!id || seen.has(id)) continue;
    if (sess.clientID === from) {
      const syncable = await resolveSyncableSession(id, sess, options);
      if (!syncable) continue;
      seen.add(id);
      const workspacePath = syncable.workspacePath;
      const activeTurn = await options.runtimeBridge?.getActiveTurn?.({
        sessionID: id,
        runtimeID: getSessionRuntime(sess),
        from,
      }) || null;
      clientSessions.push({
        session_id: id,
        workspace_path: workspacePath,
        ...(sess.projectMode === REMOTE_WORKSPACE_MODE ? {
          workspace_id: sess.workspaceID,
          project_mode: REMOTE_WORKSPACE_MODE,
        } : {}),
        ...serializeSessionRuntime(sess),
        workspace_restricted: !!sess.workspaceRestricted,
        created_at: sess.createdAt,
        last_active_at: sess.lastActiveAt,
        active_turn: activeTurn,
      });
    }
  }

  const activeTurnCount = clientSessions.filter(session => session.active_turn).length;
  console.log(
    `[SessionSync] Sending ${clientSessions.length} sessions to ${from} active_turns=${activeTurnCount}`
  );
  await imClient.sendCustomMessage(from, 'session_sync_response', {
    request_id: requestID,
    sessions: clientSessions,
  });
}

module.exports = {
  handleSessionCreate,
  handleSessionUpdateSettings,
  handleClaudeSessionList,
  handlePermissionGrant,
  handleSessionSync,
  handleSessionDelete,
  resolveSyncableSession,
};
