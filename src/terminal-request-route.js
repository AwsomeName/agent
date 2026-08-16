const { resolveHomePath, summarizeTerminalCommand } = require('./security');
const logUploader = require('./log-uploader');
const trace = require('./trace');

const TERMINAL_TYPES = new Set([
  'terminal_command',
  'terminal_input',
  'terminal_cancel',
]);

async function sendTerminalError(imClient, from, data, options = {}) {
  await imClient.sendCustomMessage(from, 'terminal_output', {
    msg_id: data.msg_id || data.request_id || options.fallbackID || 'terminal-error',
    request_id: data.request_id || '',
    session_id: options.sessionID || '',
    content: options.message,
    exit_code: -1,
    code: options.code,
  }).catch(() => {});
}

async function handleTerminalRequest(options = {}) {
  const {
    imClient,
    termBridge,
    sessions,
    from,
    data = {},
    context = {},
    restoreSessionFromClient = () => null,
    processCwd = process.cwd,
  } = options;
  if (!TERMINAL_TYPES.has(data.cc_type)) return false;

  const sessionID = data.session_id;
  const requestID = data.request_id || '';
  const traceID = context.traceID || trace.getTraceId() || '';

  if (data.cc_type === 'terminal_input') {
    logUploader.collect('INFO', '[TerminalTrace] received terminal_input', {
      tag: 'TerminalTrace',
      from,
      request_id: requestID,
      session_id: sessionID || '',
      bytes: Buffer.byteLength(String(data.content || ''), 'utf8'),
    });
    termBridge.handleInput(from, data.content || '', sessionID, {
      requestId: requestID,
      traceId: traceID,
    }).catch(error => {
      console.error('[Terminal] handleInput failed:', error.message, error.stack);
      logUploader.collect('ERROR', '[TerminalTrace] handle_input_failed', {
        tag: 'TerminalTrace',
        request_id: requestID,
        session_id: sessionID || '',
        error: error.message,
      });
    });
    return true;
  }

  if (data.cc_type === 'terminal_cancel') {
    logUploader.collect('WARN', '[TerminalTrace] received terminal_cancel', {
      tag: 'TerminalTrace',
      from,
      request_id: requestID,
      session_id: sessionID || '',
    });
    termBridge.handleCancel(from, sessionID, {
      requestId: requestID,
      traceId: traceID,
    }).catch(error => {
      console.error('[Terminal] handleCancel failed:', error.message, error.stack);
      logUploader.collect('ERROR', '[TerminalTrace] handle_cancel_failed', {
        tag: 'TerminalTrace',
        request_id: requestID,
        session_id: sessionID || '',
        error: error.message,
      });
    });
    return true;
  }

  const isServerTerminal = data.terminal_scope === 'server'
    || (typeof sessionID === 'string' && sessionID.startsWith('server-terminal:'));
  let session = sessions.get(sessionID) || null;
  if (!isServerTerminal && !sessionID) {
    console.warn(`[Session] terminal_command rejected: missing session_id from ${from}`);
    await sendTerminalError(imClient, from, data, {
      code: 'SESSION_ID_MISSING',
      message: '终端命令缺少 session_id，Agent 已拒绝执行以避免串会话。',
    });
    return true;
  }
  if (!isServerTerminal && !session) {
    session = await restoreSessionFromClient(from, data);
  }
  if (!isServerTerminal && !session) {
    console.warn(`[Session] terminal_command rejected: unknown session ${sessionID} from ${from}`);
    await sendTerminalError(imClient, from, data, {
      sessionID,
      fallbackID: sessionID,
      code: 'SESSION_NOT_FOUND',
      message: 'Agent 丢失了该会话的工作区映射，终端命令已拒绝执行。请重新进入会话或重新创建会话后再试。',
    });
    return true;
  }
  if (session && session.clientID !== from) {
    console.warn(`[Security] terminal_command rejected: client ${from} tried to access session ${sessionID} owned by ${session.clientID}`);
    await sendTerminalError(imClient, from, data, {
      sessionID,
      fallbackID: sessionID,
      code: 'SESSION_FORBIDDEN',
      message: '终端命令无权访问该会话。',
    });
    return true;
  }
  if (!isServerTerminal && session && data.workspace_path) {
    const payloadWorkspace = resolveHomePath(data.workspace_path);
    if (payloadWorkspace && payloadWorkspace !== session.workspacePath) {
      console.error(`[Security] terminal_command rejected: workspace mismatch session=${sessionID} stored=${session.workspacePath} payload=${payloadWorkspace}`);
      await sendTerminalError(imClient, from, data, {
        sessionID,
        fallbackID: sessionID,
        code: 'SESSION_WORKSPACE_MISMATCH',
        message: '终端命令工作区校验失败：客户端路径与 Agent 记录不一致，请重新进入会话后再试。',
      });
      return true;
    }
  }

  const cwd = session ? session.workspacePath : processCwd();
  if (session) {
    session.lastActiveAt = Date.now();
    sessions.set(sessionID, session);
  }
  logUploader.collect('INFO', '[TerminalTrace] received terminal_command', {
    tag: 'TerminalTrace',
    from,
    request_id: requestID,
    session_id: sessionID || '',
    traceId: traceID,
    command_summary: summarizeTerminalCommand(data.content || ''),
  });
  termBridge.handleCommand(from, data.content, sessionID, {
    cwd,
    requestId: requestID,
    traceId: traceID,
    advancedMode: data.advanced_mode === true,
  }).catch(error => {
    console.error('[Terminal] handleCommand failed:', error.message, error.stack);
    logUploader.collect('ERROR', '[TerminalTrace] handle_command_failed', {
      tag: 'TerminalTrace',
      request_id: requestID,
      session_id: sessionID || '',
      error: error.message,
    });
  });
  return true;
}

module.exports = {
  TERMINAL_TYPES,
  handleTerminalRequest,
};
