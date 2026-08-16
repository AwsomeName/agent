async function cleanupSessionsForClients(options = {}) {
  const {
    sessions,
    sessionsWithTitles,
    workspacePtyManager,
    runtimeBridge,
    validClientIDs = new Set(),
    mode = 'exclude',
  } = options;
  if (!sessions) return true;

  if (mode === 'include') {
    for (const clientID of validClientIDs) {
      await workspacePtyManager?.closeByClient(clientID, 'client_unpaired');
    }
  }

  let allDeleted = true;
  for (const [sessionID, session] of Object.entries(sessions.getAll())) {
    const clientID = session?.clientID;
    const remove = mode === 'exclude'
      ? !!clientID && validClientIDs.size > 0 && !validClientIDs.has(clientID)
      : !!clientID && validClientIDs.has(clientID);
    if (!remove) continue;

    console.log(`[Session] Removing ${sessionID}: client ${mode === 'include' ? 'deleted' : 'mismatch'}`);
    try {
      await runtimeBridge?.closeSession?.({
        sessionID,
        runtimeID: session?.runtime || 'claude_code',
        from: clientID,
        reason: 'client_unpaired',
      });
      await workspacePtyManager?.closeBySession(sessionID, 'session_deleted');
      const deleted = await sessions.delete(sessionID);
      if (deleted) {
        sessionsWithTitles?.delete(sessionID);
      } else {
        allDeleted = false;
      }
    } catch (error) {
      allDeleted = false;
      console.error(
        `[Session] Removed-client cleanup failed session=${sessionID} client=${clientID} `
        + `code=${error.code || 'CLIENT_SESSION_CLEANUP_FAILED'} error=${error.message}`
      );
    }
  }

  return allDeleted;
}

module.exports = {
  cleanupSessionsForClients,
};
