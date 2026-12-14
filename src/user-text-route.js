const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { CLAUDE_CODE_PROTOCOL_PROFILES } = require('./claude-adapter');
const { downloadImage } = require('./image-downloader');
const logUploader = require('./log-uploader');
const { getVersion } = require('./version');
const { buildPermissions, resolveHomePath } = require('./security');
const { normalizeWorkspacePath, workspaceID } = require('./workspace-discovery');
const {
  clearRuntimeSessionId,
  getRuntimeSessionId,
  getSessionRuntime,
  setRuntimeSessionId,
} = require('./runtime-session');

function agentStreamFinalErrorPayload(payload = {}) {
  return {
    final_state: 'final_error',
    claude_code_version: '',
    adapter_profile: CLAUDE_CODE_PROTOCOL_PROFILES.UNKNOWN,
    claude_model: '',
    agent_version: getVersion(),
    node_version: process.version,
    platform: os.platform(),
    ...payload,
  };
}

function runtimeAvailability(bridge, runtimeID) {
  const registry = bridge?.runtimeRegistry;
  if (!registry?.availability) return { ok: true };
  const availability = registry.availability(runtimeID);
  if (!availability.ok) return availability;
  if (!registry.get?.(runtimeID)) {
    return {
      ok: false,
      pending: false,
      code: 'RUNTIME_INSTANCE_UNAVAILABLE',
      message: `Runtime instance unavailable: ${runtimeID}`,
    };
  }
  return availability;
}

async function sendRuntimeFinalError({ from, data, imClient, runtimeID, availability, traceID }) {
  return sendUserTextFinalError({
    from,
    data,
    imClient,
    runtimeID,
    traceID,
    code: availability.code || 'RUNTIME_UNAVAILABLE',
    message: availability.message || `Runtime unavailable: ${runtimeID}`,
    retryable: availability.pending === true || availability.code !== 'UNSUPPORTED_RUNTIME',
  });
}

async function sendUserTextFinalError({
  from,
  data,
  imClient,
  runtimeID,
  traceID,
  code,
  message,
  retryable = false,
}) {
  const resolvedTraceID = traceID || data.trace_id || data.traceId || data.request_id || '';
  try {
    await imClient.sendCustomMessage(from, 'stream_end', {
      msg_id: data.msg_id || data.request_id || data.session_id || '',
      request_id: data.request_id || '',
      session_id: data.session_id || '',
      trace_id: resolvedTraceID,
      traceId: resolvedTraceID,
      runtime: runtimeID,
      retryable,
      ...agentStreamFinalErrorPayload({
        exit_code: 1,
        error: message,
        code,
      }),
    });
  } catch (error) {
    console.error(`[UserText] Failed to send final error session=${data.session_id || ''}:`, error.message);
  }
}

const TERMINAL_USER_TEXT_DROP_REASONS = new Set([
  'startup_replay',
  'stale_request',
]);

function isTerminalUserTextGuardDrop(data = {}, guard = {}) {
  return data.cc_type === 'user_text'
    && guard.drop === true
    && TERMINAL_USER_TEXT_DROP_REASONS.has(guard.reason);
}

async function sendDroppedUserTextFinalError({
  from,
  data,
  guard,
  imClient,
  traceID = '',
}) {
  if (!isTerminalUserTextGuardDrop(data, guard)) return false;

  const startupReplay = guard.reason === 'startup_replay';
  await sendUserTextFinalError({
    from,
    data,
    imClient,
    runtimeID: data.runtime || '',
    traceID,
    code: startupReplay ? 'USER_TEXT_STARTUP_REPLAY' : 'USER_TEXT_STALE_REQUEST',
    message: startupReplay
      ? 'Agent 启动后拒绝执行启动前遗留的消息，请在 App 中重新发送。'
      : '该消息已过期，Agent 未执行；请在 App 中重新发送。',
    retryable: true,
  });
  return true;
}

function trackedTempFiles(tempFiles, ownedFiles) {
  return {
    add(filePath) {
      ownedFiles.add(filePath);
      tempFiles.add(filePath);
      return this;
    },
    delete(filePath) {
      ownedFiles.delete(filePath);
      return tempFiles.delete(filePath);
    },
    has(filePath) {
      return ownedFiles.has(filePath);
    },
  };
}

async function cleanupTempFiles(ownedFiles, tempFiles) {
  const paths = [...ownedFiles];
  ownedFiles.clear();
  await Promise.all(paths.map(async (filePath) => {
    try {
      await fs.promises.unlink(filePath);
      tempFiles.delete(filePath);
    } catch (error) {
      if (error.code === 'ENOENT') {
        tempFiles.delete(filePath);
        return;
      }
      ownedFiles.add(filePath);
      const safeName = String(filePath || '').split(/[\\/]/).pop() || 'unknown';
      console.error('[Image] Async cleanup failed:', safeName, error.message);
    }
  }));
}

async function sendImageNotice(imClient, from, payload) {
  try {
    await imClient.sendCustomMessage(from, 'error', payload);
  } catch (error) {
    console.error(`[Image] Failed to send image notice session=${payload.session_id || ''}:`, error.message);
  }
}

async function validateRemoteExecutionContext({
  from,
  data,
  imClient,
  sessions,
  pairedClientIDs,
}) {
  const session = sessions.get(data.session_id) || null;
  if (!session
      || session.clientID !== from
      || session.projectMode !== 'remote_workspace'
      || session.workspaceRestricted !== true
      || !session.workspaceID
      || !session.workspacePath) {
    return {
      ok: false,
      code: 'SESSION_AUTHORIZATION_CHANGED',
      message: '远程项目会话的实时授权已变化，请重新进入或创建会话后再试。',
    };
  }
  if (pairedClientIDs && !pairedClientIDs.has(from)) {
    return {
      ok: false,
      code: 'CLIENT_AUTHORIZATION_REVOKED',
      message: '当前客户端授权已撤销，Agent 已拒绝继续执行。',
    };
  }
  const currentAgentID = String(imClient?.userID || '');
  if (!currentAgentID || (data.agent_id !== undefined && data.agent_id !== currentAgentID)) {
    return {
      ok: false,
      code: 'SESSION_AGENT_MISMATCH',
      message: '远程项目绑定的 Agent 身份不匹配，请刷新服务器状态后重试。',
    };
  }
  if (data.workspace_id !== undefined && data.workspace_id !== session.workspaceID) {
    return {
      ok: false,
      code: 'SESSION_WORKSPACE_MISMATCH',
      message: '会话工作区 ID 与 Agent 实时记录不一致，请重新创建会话。',
    };
  }
  if (data.project_mode !== undefined && data.project_mode !== 'remote_workspace') {
    return {
      ok: false,
      code: 'SESSION_WORKSPACE_MISMATCH',
      message: '会话项目模式与 Agent 实时记录不一致，请重新创建会话。',
    };
  }

  try {
    const canonicalWorkspace = await fs.promises.realpath(session.workspacePath);
    const stat = await fs.promises.stat(canonicalWorkspace);
    const requestedWorkspace = data.workspace_path === undefined
      ? canonicalWorkspace
      : normalizeWorkspacePath(data.workspace_path);
    if (!stat.isDirectory()
        || canonicalWorkspace !== session.workspacePath
        || workspaceID(canonicalWorkspace) !== session.workspaceID
        || requestedWorkspace !== canonicalWorkspace) {
      return {
        ok: false,
        code: 'SESSION_WORKSPACE_MISMATCH',
        message: '会话 canonical 工作区校验失败，请重新创建会话。',
      };
    }
    return { ok: true, session, canonicalWorkspace, agentID: currentAgentID };
  } catch (error) {
    return {
      ok: false,
      code: 'SESSION_WORKSPACE_UNAVAILABLE',
      message: `远程项目目录当前不可用：${error.code || 'WORKSPACE_UNAVAILABLE'}`,
    };
  }
}

async function handleUserTextMessage({
  from,
  data,
  imClient,
  bridge,
  sessions,
  runtime,
  sessionsWithTitles,
  tempFiles,
  traceID = '',
  restoreSessionFromClient = () => null,
  pairedClientIDs = null,
}) {
  const sid = data.session_id;
  if (!sid) {
    console.warn(`[Session] user_text rejected: missing session_id from ${from}`);
    await imClient.sendCustomMessage(from, 'stream_end', {
      msg_id: data.msg_id || data.request_id || 'missing-session',
      request_id: data.request_id || '',
      session_id: '',
      ...agentStreamFinalErrorPayload({
        exit_code: 1,
        error: '消息缺少 session_id，Agent 已拒绝执行以避免串会话。',
        code: 'SESSION_ID_MISSING',
      }),
    }).catch(() => {});
    return;
  }

  let sess = sessions.get(sid) || null;
  const remoteWorkspaceRestore = data.project_mode === 'remote_workspace'
    || (typeof data.workspace_id === 'string' && data.workspace_id.trim());
  if (!sess && !remoteWorkspaceRestore) {
    sess = await restoreSessionFromClient(from, data);
  }
  if (!sess) {
    console.warn(`[Session] user_text rejected: unknown session ${sid} from ${from}`);
    await imClient.sendCustomMessage(from, 'stream_end', {
      msg_id: data.msg_id || data.request_id || sid,
      request_id: data.request_id || '',
      session_id: sid,
      ...agentStreamFinalErrorPayload({
        exit_code: 1,
        error: 'Agent 丢失了该会话的工作区映射，请重新进入会话或重新创建会话后再发送。',
        code: 'SESSION_NOT_FOUND',
      }),
    }).catch(() => {});
    return;
  }

  if (sess.clientID !== from) {
    console.warn(`[Security] user_text rejected: client ${from} tried to access session ${sid} owned by ${sess.clientID}`);
    imClient.sendCustomMessage(from, 'error', {
      type: 'user_text', session_id: sid, message: 'Not your session',
    }).catch(() => {});
    return;
  }

  if (sess.projectMode === 'remote_workspace') {
    const payloadWorkspace = data.workspace_path === undefined
      ? ''
      : normalizeWorkspacePath(data.workspace_path);
    const workspacePathMismatch = data.workspace_path !== undefined
      && (!payloadWorkspace || payloadWorkspace !== sess.workspacePath);
    const workspaceIDMismatch = data.workspace_id !== undefined
      && data.workspace_id !== sess.workspaceID;
    const projectModeMismatch = data.project_mode !== undefined
      && data.project_mode !== 'remote_workspace';
    if (workspacePathMismatch || workspaceIDMismatch || projectModeMismatch) {
      console.error(`[Security] user_text rejected: remote workspace mismatch session=${sid}`);
      await sendUserTextFinalError({
        from,
        data,
        imClient,
        runtimeID: getSessionRuntime(sess) || runtime?.id,
        traceID,
        code: 'SESSION_WORKSPACE_MISMATCH',
        message: '会话工作区校验失败：客户端项目绑定与 Agent 记录不一致，请重新创建会话后再试。',
        retryable: false,
      });
      return;
    }
  } else if (data.workspace_path) {
    const payloadWorkspace = resolveHomePath(data.workspace_path);
    if (payloadWorkspace && payloadWorkspace !== sess.workspacePath) {
      console.error(`[Security] user_text rejected: workspace mismatch session=${sid} stored=${sess.workspacePath} payload=${payloadWorkspace}`);
      await imClient.sendCustomMessage(from, 'stream_end', {
        msg_id: data.msg_id || data.request_id || sid,
        request_id: data.request_id || '',
        session_id: sid,
        ...agentStreamFinalErrorPayload({
          exit_code: 1,
          error: '会话工作区校验失败：客户端路径与 Agent 记录不一致，请重新进入会话后再试。',
          code: 'SESSION_WORKSPACE_MISMATCH',
        }),
      }).catch(() => {});
      return;
    }
  }

  if (sess.projectMode === 'remote_workspace') {
    const liveContext = await validateRemoteExecutionContext({
      from,
      data,
      imClient,
      sessions,
      pairedClientIDs,
    });
    if (!liveContext.ok) {
      await sendUserTextFinalError({
        from,
        data,
        imClient,
        runtimeID: getSessionRuntime(sess) || runtime?.id,
        traceID,
        code: liveContext.code,
        message: liveContext.message,
        retryable: false,
      });
      return;
    }
    sess = liveContext.session;
  }

  const sessionRuntime = getSessionRuntime(sess) || runtime?.id;
  const initialAvailability = runtimeAvailability(bridge, sessionRuntime);
  if (!initialAvailability.ok) {
    await sendRuntimeFinalError({
      from,
      data,
      imClient,
      runtimeID: sessionRuntime,
      availability: initialAvailability,
      traceID,
    });
    return;
  }

  if (data.images !== undefined && !Array.isArray(data.images)) {
    const resolvedTraceID = traceID || data.trace_id || data.traceId || data.request_id || '';
    await sendImageNotice(imClient, from, {
      type: 'image_download',
      msg_id: data.msg_id || data.request_id || data.session_id || '',
      session_id: data.session_id || '',
      request_id: data.request_id || '',
      trace_id: resolvedTraceID,
      traceId: resolvedTraceID,
      message: '图片参数格式错误，请重新发送',
    });
    await sendUserTextFinalError({
      from,
      data,
      imClient,
      runtimeID: sessionRuntime,
      traceID,
      code: 'IMAGE_PAYLOAD_INVALID',
      message: '图片参数格式错误，请重新发送。',
      retryable: false,
    });
    return;
  }

  const runtimeSessionId = getRuntimeSessionId(sess);
  const imageUrls = Array.isArray(data.images)
    ? data.images
      .filter(u => typeof u === 'string' && u.length > 0 && u.length <= 4096)
      .slice(0, 5)
    : [];
  const clientHistory = Array.isArray(data.client_history) ? data.client_history : [];
  const requestPermissions = buildPermissions(data.permissions);

  sess.lastActiveAt = Date.now();
  sessions.set(sid, sess);

  const onRuntimeSessionId = (runtimeSessId) => {
    const current = sessions.get(sid);
    if (current?.clientID === from && runtimeSessId && getRuntimeSessionId(current) !== runtimeSessId) {
      setRuntimeSessionId(current, runtimeSessId);
      sessions.set(sid, current);
      console.log(`[Session] Stored runtimeSessionId=${runtimeSessId} for ${sid}`);
      logUploader.collect('INFO', '[ChatTrace] stored claude session id', {
        tag: 'ChatTrace',
        request_id: data.request_id || '',
        session_id: sid || '',
        has_claude_session: true,
      });
    }
  };

  const onResumeFailed = () => {
    const current = sessions.get(sid);
    if (current?.clientID === from && getRuntimeSessionId(current)) {
      console.log(`[Session] Resume failed, clearing runtimeSessionId for ${sid}`);
      clearRuntimeSessionId(current);
      sessions.set(sid, current);
    }
  };

  const onSessionTitle = (title) => {
    if (sessionsWithTitles.has(sid)) return;
    sessionsWithTitles.add(sid);
    console.log(`[Session] Title for ${sid}: ${title}`);
    imClient.sendCustomMessage(from, 'session_update', {
      session_id: sid,
      name: title,
    }).catch(e => console.error('[Session] Failed to send session_update:', e.message, e.stack));
  };

  const bridgeOpts = {
    onRuntimeSessionId,
    onResumeFailed,
    onSessionTitle,
    permissions: requestPermissions,
    clientHistory,
    requestId: data.request_id,
    traceId: traceID,
  };

  const invokeBridge = async (imagePaths, extraOptions = {}, cleanupAfterBridge = async () => {}) => {
    let executionSession = sessions.get(sid) || null;
    let canonicalWorkspace = executionSession?.workspacePath || '';
    if (sess.projectMode === 'remote_workspace') {
      const liveContext = await validateRemoteExecutionContext({
        from,
        data,
        imClient,
        sessions,
        pairedClientIDs,
      });
      if (!liveContext.ok) {
        await cleanupAfterBridge();
        await sendUserTextFinalError({
          from,
          data,
          imClient,
          runtimeID: getSessionRuntime(executionSession || sess) || runtime?.id,
          traceID,
          code: liveContext.code,
          message: liveContext.message,
          retryable: false,
        });
        return false;
      }
      executionSession = liveContext.session;
      canonicalWorkspace = liveContext.canonicalWorkspace;
    }
    const liveRuntime = getSessionRuntime(executionSession) || runtime?.id;
    const liveRuntimeSessionID = getRuntimeSessionId(executionSession);
    const availability = runtimeAvailability(bridge, liveRuntime);
    if (!availability.ok) {
      await cleanupAfterBridge();
      await sendRuntimeFinalError({
        from,
        data,
        imClient,
        runtimeID: liveRuntime,
        availability,
        traceID,
      });
      return false;
    }
    try {
      const bridgeCompletion = bridge.handleUserText(from, data.content, sid, {
        ...bridgeOpts,
        cwd: canonicalWorkspace,
        runtime: liveRuntime,
        runtimeSessionId: liveRuntimeSessionID,
        claudeSessionId: liveRuntimeSessionID,
        workspaceRestricted: executionSession?.workspaceRestricted === true,
        ...extraOptions,
        usageMetadata: {
          task_id: data.usage_metadata?.task_id,
          task_category: data.usage_metadata?.task_category,
        },
        imagePaths,
      });
      Promise.resolve(bridgeCompletion).then(
        () => cleanupAfterBridge(),
        (error) => {
          console.error(
            `[UserText] Runtime bridge rejected session_id=${sid}`,
            `request_id=${data.request_id || ''}`,
            `trace_id=${traceID || data.trace_id || data.traceId || data.request_id || ''}`,
            error?.message || String(error)
          );
          return cleanupAfterBridge();
        }
      ).catch((error) => {
        console.error(
          `[Image] Bridge completion cleanup failed session_id=${sid}`,
          `request_id=${data.request_id || ''}`,
          `trace_id=${traceID || data.trace_id || data.traceId || data.request_id || ''}`,
          error?.message || String(error)
        );
      });
      return true;
    } catch (error) {
      const current = runtimeAvailability(bridge, liveRuntime);
      await cleanupAfterBridge();
      if (!current.ok || /(?:Unsupported|unavailable) runtime/i.test(error.message || '')) {
        await sendRuntimeFinalError({
          from,
          data,
          imClient,
          runtimeID: liveRuntime,
          availability: current.ok ? {
            ok: false,
            pending: false,
            code: 'RUNTIME_INSTANCE_UNAVAILABLE',
            message: error.message || `Runtime instance unavailable: ${liveRuntime}`,
          } : current,
          traceID,
        });
        return false;
      }
      throw error;
    }
  };
  logUploader.collect('INFO', '[ChatTrace] context state before claude', {
    tag: 'ChatTrace',
    request_id: data.request_id || '',
    session_id: sid || '',
    has_claude_session: !!runtimeSessionId,
    runtime: sessionRuntime || '',
    client_history_count: clientHistory.length,
  });

  if (imageUrls.length === 0) {
    await invokeBridge([]);
    return;
  }

  const ownedFiles = new Set();
  const downloadTempFiles = trackedTempFiles(tempFiles, ownedFiles);
  const paths = await Promise.all(imageUrls.map(async (url) => {
    try {
      return await downloadImage(url, downloadTempFiles);
    } catch (error) {
      let host = 'invalid-url';
      try { host = new URL(url).hostname; } catch {}
      const urlHash = crypto.createHash('sha256').update(url).digest('hex').slice(0, 12);
      console.error('[Image] Download failed:', `host=${host}`, `urlHash=${urlHash}`, error.message, error.stack);
      return null;
    }
  }));
  const downloadedPaths = paths.filter(filePath => typeof filePath === 'string' && filePath.length > 0);
  for (const filePath of downloadedPaths) {
    ownedFiles.add(filePath);
    tempFiles.add(filePath);
  }
  const failed = paths.length - downloadedPaths.length;
  const cleanup = () => cleanupTempFiles(ownedFiles, tempFiles);

  if (downloadedPaths.length === 0) {
    console.warn(`[Image] All ${paths.length} image(s) failed to download in session ${sid}; notifying client`);
    await cleanup();
    await sendImageNotice(imClient, from, {
      type: 'image_download',
      session_id: sid,
      request_id: data.request_id || '',
      message: `图片加载失败（${failed}/${paths.length}），请重试或换一张图`,
    });
    await sendUserTextFinalError({
      from,
      data,
      imClient,
      runtimeID: sessionRuntime,
      traceID,
      code: 'IMAGE_DOWNLOAD_FAILED',
      message: '图片加载失败，请重试或换一张图。',
      retryable: true,
    });
    return;
  }

  if (failed > 0) {
    console.warn(`[Image] Partial failure: ${failed}/${paths.length} images dropped in session ${sid}`);
    await sendImageNotice(imClient, from, {
      type: 'image_download_partial',
      session_id: sid,
      request_id: data.request_id || '',
      message: `部分图片加载失败（${failed}/${paths.length}），已继续分析其余图片`,
    });
  }

  await invokeBridge(downloadedPaths, {
    onImagesConsumed: cleanup,
  }, cleanup);
}

module.exports = {
  agentStreamFinalErrorPayload,
  handleUserTextMessage,
  isTerminalUserTextGuardDrop,
  runtimeAvailability,
  sendDroppedUserTextFinalError,
  sendUserTextFinalError,
};
