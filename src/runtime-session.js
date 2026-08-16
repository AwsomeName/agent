const { CLAUDE_CODE_RUNTIME_ID } = require('./runtimes');

function normalizeRuntimeID(value) {
  const runtime = String(value || '').trim();
  return runtime || CLAUDE_CODE_RUNTIME_ID;
}

function normalizeRuntimeSessionID(data = {}) {
  return data.runtime_session_id || data.runtimeSessionId || data.claude_session_id || data.claudeSessionId || null;
}

function hydrateSessionRuntime(session = {}) {
  const runtime = normalizeRuntimeID(session.runtime);
  const runtimeSessionId = normalizeRuntimeSessionID(session);
  const next = {
    ...session,
    runtime,
    runtimeSessionId,
  };
  if (runtime === CLAUDE_CODE_RUNTIME_ID) {
    next.claudeSessionId = runtimeSessionId || null;
  }
  return next;
}

function getSessionRuntime(session = {}) {
  return normalizeRuntimeID(session.runtime);
}

function getRuntimeSessionId(session = {}) {
  return normalizeRuntimeSessionID(session);
}

function setRuntimeSessionId(session, runtimeSessionId) {
  if (!session) return session;
  const runtime = getSessionRuntime(session);
  session.runtime = runtime;
  session.runtimeSessionId = runtimeSessionId || null;
  if (runtime === CLAUDE_CODE_RUNTIME_ID) {
    session.claudeSessionId = runtimeSessionId || null;
  }
  return session;
}

function clearRuntimeSessionId(session) {
  return setRuntimeSessionId(session, null);
}

function serializeSessionRuntime(session = {}) {
  const runtime = getSessionRuntime(session);
  const runtimeSessionId = getRuntimeSessionId(session);
  return {
    runtime,
    runtime_session_id: runtimeSessionId || null,
    // Backward compatibility for existing iOS builds.
    claude_session_id: runtime === CLAUDE_CODE_RUNTIME_ID ? (runtimeSessionId || null) : null,
  };
}

module.exports = {
  normalizeRuntimeID,
  hydrateSessionRuntime,
  getSessionRuntime,
  getRuntimeSessionId,
  setRuntimeSessionId,
  clearRuntimeSessionId,
  serializeSessionRuntime,
};
