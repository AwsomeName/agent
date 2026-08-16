const { getSessionRuntime, getRuntimeSessionId } = require('./runtime-session');

function resolveSessionControlContext({ sessions, from, data = {}, type, controlID = '' }) {
  const sessionID = String(data.session_id || '').trim();
  if (!sessionID) {
    return {
      ok: false,
      code: 'CONTROL_SESSION_ID_REQUIRED',
      message: '控制请求缺少 session_id。',
    };
  }

  const session = sessions?.get?.(sessionID) || null;
  if (!session) {
    return {
      ok: false,
      code: 'CONTROL_SESSION_NOT_FOUND',
      message: '控制请求对应的会话不存在。',
      sessionID,
    };
  }

  if (session.clientID !== from) {
    return {
      ok: false,
      code: 'CONTROL_SESSION_OWNER_MISMATCH',
      message: '当前客户端不是该会话的所有者。',
      sessionID,
    };
  }

  return {
    ok: true,
    context: {
      type,
      sessionID,
      runtimeID: getSessionRuntime(session),
      runtimeSessionID: getRuntimeSessionId(session),
      from,
      requestID: data.request_id || '',
      targetRequestID: data.target_request_id || '',
      requestedRuntimeSessionID: data.runtime_session_id || '',
      traceID: data.trace_id || data.traceId || '',
      controlID: String(controlID || '').trim(),
    },
  };
}

module.exports = { resolveSessionControlContext };
