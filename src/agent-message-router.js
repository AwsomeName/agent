const { ThreadProtocol } = require('./thread-protocol');
const { collectCapabilityProbe, collectServerMeta } = require('./server-info');
const {
  handleSessionCreate,
  handleSessionUpdateSettings,
  handleClaudeSessionList,
  handlePermissionGrant,
  handleSessionSync,
  handleSessionDelete,
} = require('./session-handler');
const { handleUserTextMessage } = require('./user-text-route');
const { getSessionRuntime, getRuntimeSessionId, clearRuntimeSessionId } = require('./runtime-session');
const { resolveSessionControlContext } = require('./session-control-route');
const { normalizeControlResult } = require('./control-result');
const { handleAgentProbeRequest } = require('./agent-probe');
const { handleWorkspaceListRequest } = require('./workspace-discovery');
const { handleFileRequest } = require('./file-request-route');
const { handleTerminalRequest } = require('./terminal-request-route');
const { handleClientList, handleClientRemove } = require('./client-handler');
const { probeSkill } = require('./skill-probe');
const { handleGlmProxyRequest } = require('./glm-proxy-route');
const { routeDefinitionFor } = require('./agent-message-catalog');
const logUploader = require('./log-uploader');
const trace = require('./trace');
const crypto = require('crypto');

const DEFAULT_CHUNK_TTL_MS = 60 * 1000;
const DEFAULT_MAX_CHUNKS = 128;
const DEFAULT_MAX_ASSEMBLED_BYTES = 512 * 1024;
const DEFAULT_QUESTION_ANSWER_RECEIPT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_QUESTION_ANSWER_RECEIPTS = 256;

function stableJSON(value) {
  if (Array.isArray(value)) return `[${value.map(stableJSON).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJSON(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function answerFingerprint(answers) {
  return crypto.createHash('sha256').update(stableJSON(answers || {})).digest('hex');
}

function normalizeQuestionAnswers(answers) {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
  const normalized = {};
  for (const [rawQuestion, rawAnswer] of Object.entries(answers)) {
    const question = String(rawQuestion || '').trim();
    if (!question || question.length > 400) return null;
    if (typeof rawAnswer === 'string') {
      if (!rawAnswer.trim() || rawAnswer.length > 2000) return null;
      normalized[question] = rawAnswer;
      continue;
    }
    if (Array.isArray(rawAnswer)
        && rawAnswer.length > 0
        && rawAnswer.length <= 32
        && rawAnswer.every(value => typeof value === 'string' && value.trim() && value.length <= 2000)) {
      normalized[question] = [...rawAnswer];
      continue;
    }
    return null;
  }
  return Object.keys(normalized).length > 0 ? normalized : null;
}

function expiredQuestionFallbackContent(answers) {
  const lines = Object.entries(answers).map(([question, answer]) => {
    const display = Array.isArray(answer) ? answer.join('、') : answer;
    return `- ${question}\n  答案：${display}`;
  });
  return [
    '我来回答刚才已超时的选择题。请根据以下答案继续同一会话：',
    ...lines,
  ].join('\n');
}

function answersMatchExpiredQuestions(answers, questions) {
  if (!Array.isArray(questions) || questions.length === 0) return false;
  const expected = new Set(questions.map(item => String(item?.question || '').trim()).filter(Boolean));
  return expected.size > 0 && Object.keys(answers).every(question => expected.has(question));
}

function createAgentMessageRouter(options = {}) {
  const {
    imClient,
    bridge,
    sessions,
    runtime,
    fileService,
    termBridge,
    workspacePtyManager = null,
    fileMutationService = null,
    markdownFileService = null,
    config = {},
    sessionsWithTitles = new Set(),
    tempFiles = new Set(),
    restoreSessionFromClient = () => null,
    recentToolApprovals = null,
    chunkTtlMs = DEFAULT_CHUNK_TTL_MS,
    maxChunks = DEFAULT_MAX_CHUNKS,
    maxAssembledBytes = DEFAULT_MAX_ASSEMBLED_BYTES,
    workspaceDiscoveryOptions = {},
    runtimeRegistry = null,
    pairedClientIDs = new Set(),
    clientListHandler = handleClientList,
    clientRemoveHandler = handleClientRemove,
    clientRemoveOptions = {},
    pairingReconcileHandler = null,
    skillProbeHandler = probeSkill,
    subscriptionProbe = require('./subscription-probe').probeSubscriptions,
    getSkillInventory = null,
    getServerWorkspaceSnapshot = null,
    glmProxyService = null,
    maintenanceService = null,
    questionAnswerReceiptTtlMs = DEFAULT_QUESTION_ANSWER_RECEIPT_TTL_MS,
    maxQuestionAnswerReceipts = DEFAULT_MAX_QUESTION_ANSWER_RECEIPTS,
    now = Date.now,
  } = options;
  const userTextAssemblies = new Map();
  const questionAnswerReceipts = new Map();
  const questionFallbackReceipts = new Map();
  const routeHandlers = new Map();
  const usageStore = options.usageStore || require('./usage-store').getUsageStore();
  const register = (types, handler) => {
    for (const type of types) routeHandlers.set(type, handler);
  };

  const threads = new ThreadProtocol({
    imClient, pairedClientIDs, workspaceDiscoveryOptions, now,
    service: options.threadService,
    serviceFactory: options.threadServiceFactory,
    worker: options.workerSupervisor,
  });
  register([
    'thread_interrupt_request',
    'thread_respond_request',
    'thread_close_request',
    'thread_list_request',
    'thread_open_request',
    'thread_renew_request',
    'thread_history_request',
    'thread_item_request',
    'thread_options_request',
    'thread_send_request',
    'thread_rename_request',
  ], (from, data) => threads.handle(from, data));

  register(['usage_subscriptions_request'], async (from, data) => {
    const correlation = { request_id: data.request_id || '', trace_id: trace.getTraceId() || data.trace_id || '' };
    const send = async payload => imClient.sendCustomMessage(from, 'usage_subscriptions_response', { ...payload, ...correlation });
    let payload;
    try {
      payload = await subscriptionProbe(data.runtime);
    } catch {
      payload = { version: 1, ok: false, code: 'USAGE_SUBSCRIPTIONS_FAILED' };
    }
    try {
      await send(payload);
    } catch {
      try {
        await send({ version: 1, ok: false, code: 'USAGE_SUBSCRIPTIONS_DELIVERY_FAILED' });
      } catch {
        // Transport errors can include private data. Report only a fixed code.
        console.warn('[Usage] USAGE_SUBSCRIPTIONS_DELIVERY_FAILED');
      }
    }
    return true;
  });

  register(['usage_sync_request', 'usage_health_request'], async (from, data) => {
    const response = data.cc_type === 'usage_health_request' ? 'usage_health_response' : 'usage_sync_response';
    let payload;
    try {
      payload = response === 'usage_health_response'
        ? { version: 1, health: usageStore.health(), model_usage: usageStore.capability() }
        : usageStore.sync(data, { owner: require('./usage-store').hash(from) }, 4096);
    } catch (error) {
      payload = { version: 1, ok: false, code: error.code?.startsWith('USAGE_') ? error.code : 'USAGE_SYNC_FAILED' };
    }
    await imClient.sendCustomMessage(from, response, {
      ...payload, request_id: data.request_id || '', trace_id: trace.getTraceId() || data.trace_id || '',
    }).catch(async () => {
      usageStore.fault('USAGE_SYNC_DELIVERY_FAILED');
      await imClient.sendCustomMessage(from, response, {
        version: 1, ok: false, code: 'USAGE_SYNC_DELIVERY_FAILED', request_id: data.request_id || '',
      }).catch(() => {});
    });
    return true;
  });

  register(['restart_agent', 'upgrade_agent'], (from, data, context) => (
    maintenanceService.handle(from, data, context)
  ));
  register([
    'terminal_pty_open',
    'terminal_pty_input',
    'terminal_pty_resize',
    'terminal_pty_interrupt',
    'terminal_pty_close',
    'terminal_pty_keepalive',
    'terminal_pty_attach',
  ], (from, data) => {
    if (!workspacePtyManager) {
      throw new Error('Workspace PTY manager is unavailable');
    }
    return workspacePtyManager.handle(from, data);
  });
  register([
    'glm_proxy_status_request',
    'glm_proxy_configure_request',
    'glm_proxy_start_request',
    'glm_proxy_probe_request',
    'glm_proxy_stop_request',
    'glm_proxy_delete_request',
  ], (from, data) => handleGlmProxyRequest({ imClient, glmProxyService, from, data }));
  register(['terminal_command', 'terminal_input', 'terminal_cancel'], (from, data, context) => (
    handleTerminalRequest({
      imClient,
      termBridge,
      sessions,
      from,
      data,
      context,
      restoreSessionFromClient,
    })
  ));
  register([
    'file_tree_request',
    'file_read_request',
    'file_download_request',
    'file_search_request',
    'file_mkdir_request',
    'permission_response',
  ], (from, data) => handleFileRequest({
    imClient,
    fileService,
    markdownFileService,
    sessions,
    from,
    data,
  }));
  register([
    'file_write_request',
    'file_create_request',
    'file_rename_request',
    'file_delete_request',
    'file_mutation_begin_request',
    'file_mutation_chunk_request',
    'file_mutation_status_request',
    'file_mutation_commit_request',
    'file_mutation_abort_request',
  ], (from, data) => {
    if (!fileMutationService) {
      throw new Error('File mutation service is unavailable');
    }
    return fileMutationService.handle(from, data);
  });
  register([
    'file_markdown_open_v3_request',
    'file_markdown_save_v3_request',
    'file_markdown_open_v4_request',
  ], (from, data) => {
    if (!markdownFileService) {
      throw new Error('Markdown file service is unavailable');
    }
    return markdownFileService.handle(from, data);
  });
  register(['user_text_chunk'], (from, data, context) => handleUserTextChunk(from, data, context));
  register(['user_text'], async (from, data, context) => {
    await handleUserTextMessage({
      from,
      data,
      imClient,
      bridge,
      sessions,
      runtime,
      sessionsWithTitles,
      tempFiles,
      traceID: context.traceID || trace.getTraceId() || '',
      restoreSessionFromClient,
      pairedClientIDs,
    });
    return true;
  });
  register(['tool_approval_response'], async (from, data) => {
    await handleToolApprovalResponse(from, data);
    return true;
  });
  register(['question_answer'], async (from, data) => {
    await handleQuestionAnswer(from, data);
    return true;
  });
  register(['session_create'], async (from, data) => {
    await handleSessionCreate(imClient, from, data, sessions, {
      runtimeRegistry,
      workspaceDiscoveryOptions,
      agentID: imClient.userID || config.agentUserID,
    });
    return true;
  });
  register(['session_update_settings'], async (from, data) => {
    await handleSessionUpdateSettings(imClient, from, data, sessions);
    return true;
  });
  register(['claude_session_list_request'], async (from, data) => {
    await handleClaudeSessionList(imClient, from, data);
    return true;
  });
  register(['session_sync_request'], async (from, data) => {
    await handleSessionSync(imClient, from, data, sessions, {
      workspaceDiscoveryOptions,
      runtimeBridge: bridge,
    });
    return true;
  });
  register(['session_delete'], async (from, data) => {
    const deleted = await handleSessionDelete(imClient, from, data, sessions, {
      runtimeBridge: bridge,
    });
    if (deleted) await workspacePtyManager?.closeBySession(data.session_id, 'session_deleted');
    return true;
  });
  register(['client_list'], async (from, data) => {
    await clientListHandler(imClient, from, data, pairedClientIDs);
    return true;
  });
  register(['client_remove'], async (from, data) => {
    const originalOnClientRemoved = clientRemoveOptions.onClientRemoved;
    await clientRemoveHandler(imClient, from, data, pairedClientIDs, {
      ...clientRemoveOptions,
      onClientRemoved: async (clientID) => {
        threads.revoke(clientID);
        await workspacePtyManager?.closeByClient(clientID, 'client_unpaired');
        return originalOnClientRemoved ? originalOnClientRemoved(clientID) : true;
      },
    });
    return true;
  });
  register(['pairing_reconcile_request'], async (from, data, context = {}) => {
    const requestID = data.request_id || '';
    const traceID = data.trace_id || context.traceID || '';
    let result;
    try {
      result = pairingReconcileHandler
        ? await pairingReconcileHandler({ from, requestID, traceID })
        : { ok: false, code: 'PAIRING_RECONCILE_UNAVAILABLE' };
    } catch (error) {
      result = {
        ok: false,
        code: error.code || 'PAIRING_RECONCILE_FAILED',
        error: error.message,
      };
    }
    await imClient.sendCustomMessage(from, 'pairing_reconcile_response', {
      request_id: requestID,
      trace_id: traceID,
      status: result.ok ? 'ok' : 'error',
      code: result.ok ? 'OK' : (result.code || 'PAIRING_RECONCILE_FAILED'),
      removed_client_count: Number(result.removedClientCount || 0),
      ...(result.ok ? {} : {
        message: result.error || 'Agent 无法完成解除配对后的本地进程清理。',
      }),
    });
    return true;
  });
  register(['skill_probe_request'], async (from, data) => {
    const runtimeID = data.runtime || runtimeRegistry?.defaultRuntimeID || runtime?.id || '';
    const runtimeMeta = runtimeRegistry
      ? (runtimeRegistry.status(runtimeID) || { id: runtimeID, status: 'unavailable', capabilities: {} })
      : (runtime?.meta?.() || { id: runtimeID, capabilities: {} });
    let result;
    try {
      result = await skillProbeHandler({
        skillID: data.skill_id,
        trigger: data.trigger,
        runtimeMeta,
      });
    } catch (error) {
      result = {
        ok: false,
        status: 'unsupported',
        reason: 'runtime_probe_failed',
        error: error.message,
        skill_id: data.skill_id || '',
        trigger: data.trigger || '',
        probe_mode: 'metadata',
        runtime: data.runtime || '',
      };
    }
    const traceID = trace.getTraceId() || data.trace_id || data.traceId || data.request_id || '';
    await imClient.sendCustomMessage(from, 'skill_probe_response', {
      request_id: data.request_id,
      traceId: traceID,
      trace_id: traceID,
      status: result.ok ? 'ok' : 'error',
      ...result,
    }).catch(error => console.error('[SkillProbe] Reply failed:', error.message, error.stack));
    return true;
  });
  register(['permission_grant'], async (from, data) => {
    await handlePermissionGrant(imClient, from, data, fileService);
    return true;
  });
  register(['cancel_generation'], async (from, data) => {
    await handleCancelGeneration(from, data);
    return true;
  });
  register(['clear_request'], async (from, data) => {
    await handleClearRequest(from, data);
    return true;
  });
  register(['compact_request'], async (from, data) => {
    await handleCompactRequest(from, data);
    return true;
  });
  register(['ping'], (from, data) => {
    imClient.sendCustomMessage(from, 'pong', {
      agent_id: config.agentUserID,
      timestamp: Date.now(),
      request_id: data.request_id,
    }).catch(error => console.error('[Ping] Reply failed:', error.message, error.stack));
    return true;
  });
  register(['server_meta_request'], async (from, data) => {
    await workspacePtyManager?.ready?.();
    const runtimeSnapshot = runtimeRegistry?.refreshIfStale?.() || runtimeRegistry?.snapshot?.();
    const meta = collectServerMeta({
      agentID: imClient.userID || config.agentUserID,
      runtimeSnapshot,
      skillInventory: getSkillInventory?.(),
      workspaceSnapshot: getServerWorkspaceSnapshot?.(),
      workspacePtyCapability: workspacePtyManager?.capability?.(),
      fileMutationCapability: fileMutationService?.capability?.(),
      markdownFileCapability: markdownFileService?.capability?.(),
    });
    imClient.sendCustomMessage(from, 'server_meta', {
      ...meta,
      request_id: data.request_id,
      traceId: trace.getTraceId() || '',
    }).catch(error => console.error('[ServerMeta] Reply failed:', error.message, error.stack));
    return true;
  });
  register(['workspace_list_request'], async (from, data) => {
    await handleWorkspaceListRequest({
      imClient,
      from,
      data,
      sessions,
      agentID: imClient.userID || config.agentUserID,
      options: {
        ...workspaceDiscoveryOptions,
        threadWorkspaces: () => pairedClientIDs.has(from) ? threads.workspaces() : [],
      },
    });
    return true;
  });
  register(['capability_probe_request', 'capability_probe'], async (from, data) => {
    await workspacePtyManager?.ready?.();
    const runtimeSnapshot = runtimeRegistry?.refreshIfStale?.() || runtimeRegistry?.snapshot?.();
    const probe = collectCapabilityProbe({
      traceID: trace.getTraceId() || data.trace_id || data.traceId || data.request_id || '',
      runtimeSnapshot,
      workspacePtyCapability: workspacePtyManager?.capability?.(),
      fileMutationCapability: fileMutationService?.capability?.(),
      markdownFileCapability: markdownFileService?.capability?.(),
    });
    try {
      await imClient.sendCustomMessage(from, 'capability_probe_response', {
        ...probe,
        request_id: data.request_id || '',
        agent_id: config.agentUserID || '',
        client_id: from,
      });
    } catch (error) {
      console.error(
        '[CapabilityProbe] Reply failed'
        + ` client=${from}`
        + ` request_id=${error.request_id || data.request_id || ''}`
        + ` trace_id=${error.trace_id || probe.trace_id || ''}`
        + ` agent_version=${error.agent_version || probe.agentVersion || ''}`
        + ` protocol_version=${error.protocol_version || probe.protocolVersion || ''}`
        + ` code=${error.code || 'CAPABILITY_PROBE_SEND_FAILED'}`
        + ` minimum_bytes=${error.minimum_bytes || ''}`
        + ` max_bytes=${error.max_bytes || ''}`
        + ` message=${error.message || ''}`,
        error.stack
      );
    }
    return true;
  });
  register(['agent_probe_request'], async (from, data) => {
    await handleAgentProbeRequest({
      from,
      data,
      imClient,
      runtime,
      agentID: config.agentUserID,
      bridgeOptions: {
        maxConcurrency: 1,
        queueTimeout: 30000,
      },
    }).catch(error => {
      console.error('[AgentProbe] failed:', error.message, error.stack);
      imClient.sendCustomMessage(from, 'agent_probe_result', {
        probe_id: data.probe_id || data.request_id || '',
        request_id: data.request_id || '',
        trace: data.trace || data.trace_id || '',
        agent_id: config.agentUserID,
        client_id: from,
        success: false,
        stage: 'failed',
        status: 'error',
        last_stage: 'agent_received',
        error_code: 'PROBE_HANDLER_FAILED',
        message: error.message || '链路自检处理失败。',
      }).catch(() => {});
    });
    return true;
  });

  async function handle(from, data = {}, context = {}) {
    const requestedTraceID = context.traceID || data.trace_id || data.traceId || data.request_id || '';
    if (requestedTraceID && !trace.getTraceId()) {
      return trace.startTrace(requestedTraceID, () => handle(from, data, {
        ...context,
        traceID: requestedTraceID,
      }));
    }
    const routeDefinition = routeDefinitionFor(data.cc_type);
    if (!routeDefinition) {
      await imClient.sendCustomMessage(from, 'unknown_type_error', {
        request_id: data.request_id,
        original_type: data.cc_type,
        message: `Unknown cc_type: ${data.cc_type}`,
      }).catch(() => {});
      return true;
    }
    try {
      const routeHandler = routeHandlers.get(data.cc_type);
      if (!routeHandler) throw new Error(`Route catalog handler missing for ${routeDefinition.cc_type}`);
      return await routeHandler(from, data, context);
    } catch (error) {
      if (routeDefinition.handler === 'thread-protocol') {
        console.warn('[Threads] DISPATCH_FAILED');
        return true;
      }
      const traceID = trace.getTraceId() || data.trace_id || data.traceId || data.request_id || '';
      console.error(
        `[Router] handler failed cc_type=${data.cc_type} request=${data.request_id || ''} `
        + `trace=${traceID} handler=${routeDefinition.handler} error=${error.message}`
      );
      await imClient.sendCustomMessage(from, 'error', {
        request_id: data.request_id || '',
        session_id: data.session_id || '',
        traceId: traceID,
        trace_id: traceID,
        type: 'agent_handler_failed',
        code: 'AGENT_HANDLER_FAILED',
        route_handler: routeDefinition.handler,
        route_priority: routeDefinition.priority,
        message: 'Agent 处理请求失败，请稍后重试并查看 Agent 诊断日志。',
      }).catch(() => {});
      throw error;
    }
  }

  async function handleUserTextChunk(from, data, context) {
    const chunkID = typeof data.chunk_id === 'string' ? data.chunk_id : '';
    const chunkIndex = Number(data.chunk_index);
    const chunkCount = Number(data.chunk_count);
    const chunkContent = typeof data.content === 'string' ? data.content : null;
    if (!chunkID || chunkID.length > 128 || !Number.isInteger(chunkIndex)
        || !Number.isInteger(chunkCount) || chunkCount < 2 || chunkCount > maxChunks
        || chunkIndex < 0 || chunkIndex >= chunkCount || chunkContent === null) {
      console.warn('[Message] Invalid user_text_chunk metadata');
      return true;
    }

    const key = `${from}:${chunkID}`;
    let assembly = userTextAssemblies.get(key);
    if (!assembly) {
      const timer = setTimeout(() => {
        userTextAssemblies.delete(key);
        console.warn(`[Message] user_text_chunk expired id=${chunkID}`);
      }, chunkTtlMs);
      timer.unref?.();
      assembly = {
        count: chunkCount,
        parts: new Array(chunkCount),
        bytes: 0,
        timer,
      };
      userTextAssemblies.set(key, assembly);
    }
    if (assembly.count !== chunkCount) {
      clearTimeout(assembly.timer);
      userTextAssemblies.delete(key);
      console.warn(`[Message] user_text_chunk count mismatch id=${chunkID}`);
      return true;
    }

    if (assembly.parts[chunkIndex] === undefined) {
      assembly.parts[chunkIndex] = chunkContent;
      assembly.bytes += Buffer.byteLength(chunkContent, 'utf8');
    }
    if (assembly.bytes > maxAssembledBytes) {
      clearTimeout(assembly.timer);
      userTextAssemblies.delete(key);
      console.warn(`[Message] user_text_chunk too large id=${chunkID} bytes=${assembly.bytes}`);
      return true;
    }
    for (let index = 0; index < assembly.count; index += 1) {
      if (assembly.parts[index] === undefined) return true;
    }

    clearTimeout(assembly.timer);
    userTextAssemblies.delete(key);
    const mergedContent = assembly.parts.join('');
    console.log(`[Message] user_text_chunk assembled id=${chunkID} chunks=${chunkCount} bytes=${assembly.bytes}`);
    logUploader.collect('INFO', '[ChatTrace] assembled user_text_chunk', {
      tag: 'ChatTrace',
      cc_type: 'user_text_chunk',
      request_id: data.request_id || chunkID,
      session_id: data.session_id || '',
      chunk_count: chunkCount,
      assembled_bytes: assembly.bytes,
    });
    await handle(from, {
      ...data,
      cc_type: 'user_text',
      content: mergedContent,
    }, context);
    return true;
  }

  async function handleToolApprovalResponse(from, data) {
    const toolUseID = data.tool_use_id || data.msg_id || '';
    const route = resolveSessionControlContext({
      sessions,
      from,
      data,
      type: 'tool_approval',
      controlID: toolUseID,
    });
    const sessionID = route.context?.sessionID || route.sessionID || data.session_id || '';
    const approved = data.approved;
    const approvalFingerprint = { from, sessionID, toolUseID, approved };
    console.log(`[Approval] app_tool_use_id=${toolUseID} approved=${String(approved)} from=${from} session=${sessionID}`);
    if (!route.ok) {
      logControlRouteFailure(from, data, 'tool_approval', toolUseID, route);
      sendToolApprovalError(from, data, toolUseID, route.code, route.message);
      return;
    }
    if (!toolUseID) {
      sendToolApprovalError(
        from,
        data,
        toolUseID,
        'CONTROL_ID_REQUIRED',
        '工具审批请求缺少 tool_use_id。'
      );
      return;
    }
    if (typeof approved !== 'boolean') {
      sendToolApprovalError(
        from,
        data,
        toolUseID,
        'CONTROL_DECISION_REQUIRED',
        '工具审批的 approved 必须是 Boolean。',
        false
      );
      return;
    }
    const priorDecision = recentToolApprovals?.getDecision?.(approvalFingerprint);
    if (priorDecision?.found && priorDecision.terminal) {
      const terminal = normalizeControlResult(priorDecision.result, 'CONTROL_REQUEST_ENDED');
      sendToolApprovalError(
        from,
        data,
        toolUseID,
        terminal.code || 'CONTROL_REQUEST_ENDED',
        terminal.message || '该工具审批请求已经结束。',
        false
      );
      return;
    }
    if (priorDecision?.found && priorDecision.approved !== approved) {
      sendToolApprovalError(
        from,
        data,
        toolUseID,
        'CONTROL_ALREADY_RESOLVED',
        '该工具审批已经处理，不能用相反决定覆盖。'
      );
      return;
    }
    if (recentToolApprovals && toolUseID && recentToolApprovals.has(approvalFingerprint)) {
      console.log(`[Approval] duplicate_ignored tool_use_id=${toolUseID} approved=${approved} from=${from} session=${sessionID}`);
      await sendToolApprovalAck(from, data, toolUseID, approved);
      return;
    }
    if (!bridge) {
      sendToolApprovalError(
        from,
        data,
        toolUseID,
        'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
        'Agent 当前无法访问该会话的 runtime。'
      );
      return;
    }
    const result = normalizeControlResult(
      await bridge.resolveToolApproval(route.context, approved, {
        explicitUserDecision: data.explicit_user_decision === true,
      }),
      'CONTROL_NOT_PENDING'
    );
    if (result?.ok && result.delivered !== false) {
      recentToolApprovals?.mark?.({ ...approvalFingerprint, result });
      logControlRouteResult(route.context, bridge, true);
      await sendToolApprovalAck(from, data, toolUseID, approved, result);
      return;
    }
    const code = result?.code || 'CONTROL_NOT_PENDING';
    logControlRouteResult(route.context, bridge, false, code);
    sendToolApprovalError(
      from,
      data,
      toolUseID,
      code,
      result?.message || 'Agent 未能把该审批决定提交给 runtime，请重试或停止当前任务。',
      result?.retryable
    );
  }

  async function sendToolApprovalAck(to, data, toolUseID, approved, result = null) {
    const traceID = data.trace_id || data.traceId || '';
    await imClient.sendCustomMessage(to, 'tool_approval_ack', {
      session_id: data.session_id || '',
      request_id: data.request_id || '',
      trace_id: traceID,
      traceId: traceID,
      tool_use_id: toolUseID,
      approved,
      status: 'accepted',
      runtime_option_id: result?.runtime_option_id || '',
    }).catch(() => {});
  }

  function sendToolApprovalError(to, data, toolUseID, code, message, retryable = null) {
    const traceID = data.trace_id || data.traceId || '';
    imClient.sendCustomMessage(to, 'error', {
      session_id: data.session_id || '',
      request_id: data.request_id || '',
      trace_id: traceID,
      traceId: traceID,
      tool_use_id: toolUseID,
      type: 'tool_approval_failed',
      code,
      retryable: retryable ?? code !== 'CONTROL_ALREADY_RESOLVED',
      message,
    }).catch(() => {});
  }

  async function handleQuestionAnswer(from, data) {
    const sessionID = data.session_id || '';
    const requestID = data.request_id || '';
    const traceID = data.trace_id || data.traceId || '';
    const toolUseID = data.tool_use_id || '';
    console.log(`[Question] tool_use_id=${toolUseID} from=${from} session=${sessionID} request=${requestID}`);
    const route = resolveSessionControlContext({
      sessions,
      from,
      data,
      type: 'question_answer',
      controlID: toolUseID,
    });
    if (!route.ok) {
      logControlRouteFailure(from, data, 'question_answer', toolUseID, route);
      await imClient.sendCustomMessage(from, 'error', {
        session_id: sessionID,
        request_id: requestID,
        trace_id: traceID,
        traceId: traceID,
        tool_use_id: toolUseID,
        type: 'question_answer_failed',
        code: 'QUESTION_ANSWER_NOT_AUTHORIZED',
        control_code: route.code,
        retryable: true,
        message: `Agent 未接受该选择：${route.message}`,
      }).catch(() => {});
      return;
    }
    if (!bridge) {
      await sendQuestionAnswerError(from, {
        sessionID, requestID, traceID, toolUseID,
        code: 'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
        message: 'Agent 当前无法访问该会话的 runtime。',
      });
      return;
    }
    const hasQuestionRoute = typeof bridge.hasQuestionAnswerRoute === 'function'
      ? bridge.hasQuestionAnswerRoute(route.context)
      : (typeof bridge.hasControlRoute !== 'function' || bridge.hasControlRoute(route.context));
    if (!hasQuestionRoute) {
      logControlRouteFailure(from, data, 'question_answer', toolUseID, {
        ...route,
        code: 'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
      });
      await sendQuestionAnswerError(from, {
        sessionID, requestID, traceID, toolUseID,
        code: 'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
        message: 'Agent 当前没有该会话对应的活动 runtime Bridge。',
      });
      return;
    }
    if (!requestID || !toolUseID) {
      await sendQuestionAnswerError(from, {
        sessionID,
        requestID,
        traceID,
        toolUseID,
        code: 'QUESTION_ANSWER_IDEMPOTENCY_KEY_REQUIRED',
        message: 'Agent 未接受该选择：缺少 request_id 或 tool_use_id。',
      });
      return;
    }
    const normalizedAnswers = normalizeQuestionAnswers(data.answers);
    if (!normalizedAnswers) {
      await sendQuestionAnswerError(from, {
        sessionID, requestID, traceID, toolUseID,
        code: 'QUESTION_ANSWER_INVALID',
        message: 'Agent 未接受该选择：answers 必须是非空的问题到答案映射。',
        retryable: false,
      });
      return;
    }
    pruneQuestionAnswerReceipts();
    const receiptKey = JSON.stringify([from, sessionID, toolUseID, requestID]);
    const fingerprint = answerFingerprint(normalizedAnswers);
    const receipt = questionAnswerReceipts.get(receiptKey);
    if (receipt) {
      if (receipt.answerFingerprint !== fingerprint) {
        await sendQuestionAnswerError(from, {
          sessionID, requestID, traceID, toolUseID,
          code: 'QUESTION_ANSWER_IDEMPOTENCY_CONFLICT',
          message: 'Agent 已用相同 request_id 接受过不同的选择，已拒绝覆盖。',
        });
        return;
      }
      await sendQuestionAnswerAck(from, {
        sessionID, requestID, traceID, toolUseID,
        status: receipt.status,
        resolution: receipt.resolution,
        newTurnRequestID: receipt.newTurnRequestID,
      });
      return;
    }
    const result = normalizeControlResult(
      await bridge.resolveQuestionAnswer(route.context, normalizedAnswers),
      'QUESTION_ANSWER_NOT_PENDING'
    );
    if (result?.ok && result.delivered !== false) {
      questionAnswerReceipts.set(receiptKey, {
        answerFingerprint: fingerprint,
        status: 'accepted',
        resolution: 'original_turn',
        expiresAt: now() + questionAnswerReceiptTtlMs,
      });
      pruneQuestionAnswerReceipts();
      logControlRouteResult(route.context, bridge, true);
      await sendQuestionAnswerAck(from, {
        sessionID, requestID, traceID, toolUseID,
        status: 'accepted',
        resolution: 'original_turn',
      });
      return;
    }
    const code = result?.code || 'QUESTION_ANSWER_NOT_PENDING';
    logControlRouteResult(route.context, bridge, false, code);
    if (code === 'QUESTION_ANSWER_EXPIRED'
        && result?.fallback_action === 'start_new_turn'
        && result?.expired_question) {
      if (!answersMatchExpiredQuestions(normalizedAnswers, result.expired_question.questions)) {
        await sendQuestionAnswerError(from, {
          sessionID, requestID, traceID, toolUseID,
          code: 'QUESTION_ANSWER_INVALID',
          message: 'Agent 未接受该选择：答案与已过期问题不匹配。',
          retryable: false,
        });
        return;
      }
      const fallbackKey = JSON.stringify([from, sessionID, toolUseID]);
      const existingFallback = questionFallbackReceipts.get(fallbackKey);
      if (existingFallback) {
        if (existingFallback.answerFingerprint !== fingerprint) {
          await sendQuestionAnswerError(from, {
            sessionID, requestID, traceID, toolUseID,
            code: 'QUESTION_ANSWER_IDEMPOTENCY_CONFLICT',
            message: 'Agent 已把该过期问题的另一个答案降级为新消息，已拒绝重复启动。',
            retryable: false,
          });
          return;
        }
        questionAnswerReceipts.set(receiptKey, {
          answerFingerprint: fingerprint,
          status: 'accepted_as_new_turn',
          resolution: 'new_turn',
          newTurnRequestID: existingFallback.newTurnRequestID,
          expiresAt: now() + questionAnswerReceiptTtlMs,
        });
        await sendQuestionAnswerAck(from, {
          sessionID, requestID, traceID, toolUseID,
          status: 'accepted_as_new_turn',
          resolution: 'new_turn',
          newTurnRequestID: existingFallback.newTurnRequestID,
        });
        return;
      }

      const newTurnRequestID = `question-fallback-${requestID}`;
      questionFallbackReceipts.set(fallbackKey, {
        answerFingerprint: fingerprint,
        newTurnRequestID,
        expiresAt: now() + Math.max(questionAnswerReceiptTtlMs, 24 * 60 * 60 * 1000),
      });
      questionAnswerReceipts.set(receiptKey, {
        answerFingerprint: fingerprint,
        status: 'accepted_as_new_turn',
        resolution: 'new_turn',
        newTurnRequestID,
        expiresAt: now() + questionAnswerReceiptTtlMs,
      });
      try {
        await handleUserTextMessage({
          from,
          data: {
            cc_type: 'user_text',
            session_id: sessionID,
            request_id: newTurnRequestID,
            msg_id: newTurnRequestID,
            trace_id: traceID,
            content: expiredQuestionFallbackContent(normalizedAnswers),
            permissions: result.expired_question.permissions || undefined,
            source_question_tool_use_id: toolUseID,
            source_question_request_id: result.expired_question.source_request_id || '',
          },
          imClient,
          bridge,
          sessions,
          runtime,
          sessionsWithTitles,
          tempFiles,
          traceID,
          restoreSessionFromClient,
          pairedClientIDs,
        });
      } catch (error) {
        questionFallbackReceipts.delete(fallbackKey);
        questionAnswerReceipts.delete(receiptKey);
        await sendQuestionAnswerError(from, {
          sessionID, requestID, traceID, toolUseID,
          code: 'QUESTION_ANSWER_FALLBACK_FAILED',
          message: `Agent 未能启动过期答案的新回合：${error.message}`,
          retryable: true,
        });
        return;
      }
      await imClient.sendCustomMessage(from, 'question_status', {
        session_id: sessionID,
        request_id: result.expired_question.source_request_id || '',
        answer_request_id: requestID,
        tool_use_id: toolUseID,
        status: 'resolved',
        reason_code: 'QUESTION_ANSWER_FALLBACK_STARTED',
        resolution: 'new_turn',
        new_turn_request_id: newTurnRequestID,
      }).catch(() => {});
      await sendQuestionAnswerAck(from, {
        sessionID, requestID, traceID, toolUseID,
        status: 'accepted_as_new_turn',
        resolution: 'new_turn',
        newTurnRequestID,
      });
      return;
    }
    await sendQuestionAnswerError(from, {
      sessionID, requestID, traceID, toolUseID,
      code,
      message: result?.message || 'Agent 尚未建立、已经结束或无法提交该选择请求。',
      retryable: result?.retryable,
    });
  }

  function pruneQuestionAnswerReceipts() {
    const currentTime = now();
    for (const [key, receipt] of questionAnswerReceipts) {
      if (receipt.expiresAt <= currentTime) questionAnswerReceipts.delete(key);
    }
    while (questionAnswerReceipts.size > maxQuestionAnswerReceipts) {
      questionAnswerReceipts.delete(questionAnswerReceipts.keys().next().value);
    }
    for (const [key, receipt] of questionFallbackReceipts) {
      if (receipt.expiresAt <= currentTime) questionFallbackReceipts.delete(key);
    }
    while (questionFallbackReceipts.size > maxQuestionAnswerReceipts) {
      questionFallbackReceipts.delete(questionFallbackReceipts.keys().next().value);
    }
  }

  async function sendQuestionAnswerAck(to, {
    sessionID, requestID, traceID, toolUseID,
    status = 'accepted', resolution = 'original_turn', newTurnRequestID = '',
  }) {
    await imClient.sendCustomMessage(to, 'question_answer_ack', {
      session_id: sessionID,
      request_id: requestID,
      trace_id: traceID,
      traceId: traceID,
      tool_use_id: toolUseID,
      status,
      resolution,
      new_turn_request_id: newTurnRequestID,
    }).catch(() => {});
  }

  async function sendQuestionAnswerError(to, {
    sessionID, requestID, traceID, toolUseID, code, message, retryable = true,
  }) {
    await imClient.sendCustomMessage(to, 'error', {
      session_id: sessionID,
      request_id: requestID,
      trace_id: traceID,
      traceId: traceID,
      tool_use_id: toolUseID,
      type: 'question_answer_failed',
      code,
      retryable,
      message,
    }).catch(() => {});
  }

  async function handleCancelGeneration(from, data) {
    if (!String(data.target_request_id || '').trim()) {
      console.warn(
        `[Cancel] legacy_missing_target_request_id from=${from} session=${data.session_id || ''} `
        + `request=${data.request_id || ''}`
      );
    }
    const route = resolveSessionControlContext({
      sessions,
      from,
      data,
      type: 'cancel',
    });
    const sid = route.context?.sessionID || route.sessionID || data.session_id || '';
    if (!route.ok) {
      console.warn(`[Security] cancel_generation rejected: ${route.code} from=${from} session=${sid}`);
      logControlRouteFailure(from, data, 'cancel', '', route);
      sendCancelError(from, data, route.code, route.message);
      return;
    }
    logUploader.collect('INFO', '[ChatTrace] received cancel_generation', {
      tag: 'ChatTrace',
      from,
      request_id: data.request_id || '',
      target_request_id: data.target_request_id || '',
      session_id: sid || '',
      traceId: trace.getTraceId() || '',
    });
    if (!bridge) {
      sendCancelError(
        from,
        data,
        'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
        'Agent 当前无法访问该会话的 runtime。'
      );
      return;
    }
    if (typeof bridge.hasControlRoute === 'function' && !bridge.hasControlRoute(route.context)) {
      logControlRouteFailure(from, data, 'cancel', '', {
        ...route,
        code: 'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
      });
      sendCancelError(
        from,
        data,
        'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
        'Agent 当前没有该会话对应的活动 runtime Bridge。'
      );
      return;
    }
    const result = normalizeControlResult(
      await bridge.cancelGeneration(route.context),
      'CONTROL_NOT_PENDING'
    );
    const cancelled = result?.ok === true;
    logControlRouteResult(
      route.context,
      bridge,
      cancelled,
      cancelled ? '' : (result?.code || 'CONTROL_NOT_PENDING')
    );
    logUploader.collect(cancelled ? 'INFO' : 'WARN', '[ChatTrace] cancel_generation handled', {
      tag: 'ChatTrace',
      from,
      request_id: data.request_id || '',
      session_id: sid || '',
      cancelled,
    });
    if (!cancelled) {
      sendCancelError(
        from,
        data,
        result?.code || 'CONTROL_NOT_PENDING',
        result?.message || '该会话当前没有可停止的运行中任务。'
      );
      return;
    }
    await sendCancelAck(from, data, route.context, result);
  }

  async function sendCancelAck(to, data, controlContext, result) {
    try {
      await imClient.sendCustomMessage(to, 'cancel_generation_ack', {
        session_id: controlContext.sessionID || data.session_id || '',
        request_id: data.request_id || '',
        target_request_id: data.target_request_id || result?.target_request_id || '',
        runtime_session_id: controlContext.runtimeSessionID || '',
        status: result?.status || 'accepted',
        forced_termination: result?.forced_termination === true,
      });
    } catch (error) {
      console.error(
        `[Cancel] ack send failed session=${controlContext.sessionID || ''} `
        + `request=${data.request_id || ''} target=${data.target_request_id || ''}: ${error.message}`
      );
    }
  }

  function sendCancelError(to, data, code, message) {
    imClient.sendCustomMessage(to, 'error', {
      session_id: data.session_id || '',
      request_id: data.request_id || '',
      target_request_id: data.target_request_id || '',
      type: 'cancel_generation_failed',
      code,
      retryable: code !== 'CONTROL_SESSION_OWNER_MISMATCH',
      message,
    }).catch(() => {});
  }

  function logControlRouteFailure(from, data, type, controlID, route) {
    logUploader.collect('WARN', '[ControlRoute] rejected runtime control', {
      tag: 'ControlRoute',
      control_type: type,
      code: route.code || 'CONTROL_ROUTE_REJECTED',
      from,
      session_id: route.context?.sessionID || route.sessionID || data.session_id || '',
      runtime_id: route.context?.runtimeID || '',
      runtime_session_id: route.context?.runtimeSessionID || '',
      request_id: data.request_id || '',
      trace_id: data.trace_id || data.traceId || trace.getTraceId() || '',
      control_id: controlID || '',
    });
  }

  function logControlRouteResult(controlContext, selectedBridge, accepted, code = '') {
    const routeInfo = selectedBridge.controlRouteInfo?.(controlContext) || {};
    logUploader.collect(accepted ? 'INFO' : 'WARN', '[ControlRoute] runtime control handled', {
      tag: 'ControlRoute',
      control_type: controlContext.type,
      code: code || 'CONTROL_ACCEPTED',
      from: controlContext.from,
      session_id: controlContext.sessionID,
      runtime_id: controlContext.runtimeID,
      runtime_session_id: controlContext.runtimeSessionID || '',
      request_id: controlContext.requestID || '',
      trace_id: controlContext.traceID || '',
      control_id: controlContext.controlID || '',
      route_result: accepted ? 'accepted' : 'rejected',
      bridge_id: routeInfo.bridgeID || controlContext.runtimeID,
    });
  }

  async function handleClearRequest(from, data) {
    const sid = data.session_id;
    const sess = sessions.get(sid) || null;
    if (!sess || sess.clientID !== from) {
      await imClient.sendCustomMessage(from, 'clear_response', {
        request_id: data.request_id, success: false, error: '会话不存在或无权限',
      }).catch(() => {});
      return;
    }
    clearRuntimeSessionId(sess);
    sess.lastActiveAt = Date.now();
    sessions.set(sid, sess);
    console.log(`[Session] Clear context for ${sid}, runtimeSessionId reset`);
    await imClient.sendCustomMessage(from, 'clear_response', {
      request_id: data.request_id, success: true,
    }).catch(e => console.error('[Clear] Reply failed:', e.message, e.stack));
  }

  async function handleCompactRequest(from, data) {
    const sid = data.session_id;
    const sess = sessions.get(sid) || null;
    if (!sess || sess.clientID !== from) {
      await imClient.sendCustomMessage(from, 'compact_response', {
        request_id: data.request_id, success: false, error: '会话不存在或无权限',
      }).catch(() => {});
      return;
    }
    const traceID = trace.getTraceId() || data.trace_id || data.traceId || data.request_id || '';
    try {
      await bridge.handleCompact(from, sid, {
        cwd: sess.workspacePath,
        runtime: getSessionRuntime(sess),
        runtimeSessionId: getRuntimeSessionId(sess),
        claudeSessionId: getRuntimeSessionId(sess),
        workspaceRestricted: !!sess.workspaceRestricted,
        permissions: null,
        requestId: data.request_id,
        traceId: traceID,
      });
    } catch (error) {
      console.error(
        `[Compact] Bridge failed session=${sid} request=${data.request_id || ''} trace=${traceID}: ${error.message}`
      );
      try {
        await imClient.sendCustomMessage(from, 'compact_response', {
          request_id: data.request_id || '',
          trace_id: traceID,
          traceId: traceID,
          session_id: sid,
          success: false,
          code: 'COMPACT_BRIDGE_FAILED',
          error: error.message || 'Compact bridge failed',
        });
      } catch (replyError) {
        console.error(
          `[Compact] Failed to report bridge error session=${sid} request=${data.request_id || ''} `
          + `trace=${traceID}: ${replyError.message}`
        );
      }
    }
  }

  return {
    handle,
    prefetchThreadWorkspaces: () => threads.prefetchWorkspaces(),
    shutdown: () => threads.shutdown(),
  };
}

module.exports = { createAgentMessageRouter };
