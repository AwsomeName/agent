const {
  readPairedClients,
  removePairedClient,
  revokePairedClientFromCloud,
} = require('./config');

function replaceSetContents(target, values = []) {
  target.clear();
  for (const value of values) {
    if (value) target.add(value);
  }
  return target;
}

function correlationFields(data = {}) {
  const traceID = data.trace_id || data.traceId || '';
  return {
    request_id: data.request_id || '',
    traceId: traceID,
    trace_id: traceID,
  };
}

async function removeLocalPairingWithRetry(clientID, options = {}) {
  const removeLocal = options.removeLocal || removePairedClient;
  const attempts = Math.max(1, Number(options.attempts || 2));
  const retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? 25));
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return { ok: true, clients: removeLocal(clientID), attempts: attempt };
    } catch (error) {
      lastError = error;
      if (attempt < attempts && retryDelayMs > 0) await sleep(retryDelayMs);
    }
  }
  return { ok: false, clients: null, attempts, error: lastError };
}

async function revokeCanonicalPairing(clientID, pairedClientIDs, options = {}) {
  const revokeFromCloud = options.revokeFromCloud || revokePairedClientFromCloud;
  try {
    const revoked = await revokeFromCloud(clientID);
    if (!revoked) throw new Error('Cloud pairing revocation is unavailable');
  } catch (error) {
    return { ok: false, stage: 'cloud', error };
  }

  pairedClientIDs.delete(clientID);
  let sessionCleanupOK = true;
  try {
    if (options.onClientRemoved) {
      sessionCleanupOK = await options.onClientRemoved(clientID) !== false;
    }
  } catch (error) {
    sessionCleanupOK = false;
    console.error(`[ClientRemove] Session cleanup failed client=${clientID}: ${error.message}`);
  }
  const localCleanup = await removeLocalPairingWithRetry(clientID, {
    removeLocal: options.removeLocal,
    attempts: options.localCleanupAttempts,
    retryDelayMs: options.localCleanupRetryDelayMs,
    sleep: options.sleep,
  });
  return { ok: true, sessionCleanupOK, localCleanup };
}

async function handleClientList(imClient, from, data = {}, pairedClientIDs = null) {
  const correlation = correlationFields(data);
  const clients = readPairedClients();
  const isPaired = pairedClientIDs ? pairedClientIDs.has(from) : clients.some(c => c.client_id === from);
  if (!isPaired) {
    await imClient.sendCustomMessage(from, 'client_list_response', {
      ...correlation,
      status: 'error', message: 'Only paired clients can list clients',
    }).catch(() => {});
    return;
  }
  await imClient.sendCustomMessage(from, 'client_list_response', {
    ...correlation,
    status: 'ok',
    clients: clients.map(c => ({ client_id: c.client_id, role: c.role, paired_at: c.paired_at })),
  }).catch((e) => console.error('[ClientList] Reply failed:', e.message, e.stack));
}

async function handleClientRemove(imClient, from, data, pairedClientIDs, options = {}) {
  const correlation = correlationFields(data);
  const isPaired = pairedClientIDs.has(from);
  if (!isPaired) {
    await imClient.sendCustomMessage(from, 'client_remove_response', {
      ...correlation,
      status: 'error', message: 'Only paired clients can remove clients',
    }).catch(() => {});
    return;
  }
  const targetID = data.client_id;
  if (!targetID) {
    await imClient.sendCustomMessage(from, 'client_remove_response', {
      ...correlation,
      status: 'error', message: 'client_id is required',
    }).catch(() => {});
    return;
  }
  if (!pairedClientIDs.has(targetID)) {
    await imClient.sendCustomMessage(from, 'client_remove_response', {
      ...correlation,
      status: 'error', message: 'Client not found',
    }).catch(() => {});
    return;
  }
  const revocation = await revokeCanonicalPairing(targetID, pairedClientIDs, options);
  if (!revocation.ok) {
    await imClient.sendCustomMessage(from, 'client_remove_response', {
      ...correlation,
      status: 'error',
      code: 'CLIENT_REMOVE_CLOUD_FAILED',
      message: '无法从云端撤销该客户端，请检查网络后重试',
    }).catch(() => {});
    return;
  }
  const { sessionCleanupOK, localCleanup } = revocation;
  await imClient.sendCustomMessage(from, 'client_remove_response', {
    ...correlation,
    status: 'ok',
    client_id: targetID,
    ...(!localCleanup.ok ? {
      code: 'CLIENT_REMOVE_LOCAL_CLEANUP_PENDING',
      local_cleanup_pending: true,
      message: '云端授权已撤销，本地缓存清理失败；该客户端已立即失去当前进程访问权',
    } : !sessionCleanupOK ? {
      code: 'CLIENT_REMOVE_SESSION_CLEANUP_PENDING',
      session_cleanup_pending: true,
      message: '云端授权已撤销，会话缓存尚未完全持久化清理；该客户端已立即失去当前进程访问权',
    } : {}),
  }).catch((e) => console.error('[ClientRemove] Reply failed:', e.message, e.stack));
  console.log(
    `[Client] Removed ${targetID}, remaining=${pairedClientIDs.size} `
    + `local_cleanup=${localCleanup.ok ? 'ok' : 'pending'} attempts=${localCleanup.attempts} `
    + `session_cleanup=${sessionCleanupOK ? 'ok' : 'pending'}`
  );
}

module.exports = {
  correlationFields,
  handleClientList,
  handleClientRemove,
  revokeCanonicalPairing,
  removeLocalPairingWithRetry,
  replaceSetContents,
};
