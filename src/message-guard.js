const DEFAULT_MAX_REQUEST_AGE_MS = 10 * 60 * 1000;
const DEFAULT_STARTUP_REPLAY_GRACE_MS = 60 * 1000;
const DEFAULT_SEEN_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_SEEN = 5000;

function parseRequestTimestamp(requestID) {
  const match = String(requestID || '').match(/(?:^|[-_])(\d{13})(?=[-_]|$)/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function dedupeKey(data = {}) {
  const requestID = data.request_id || '';
  if (!requestID) return '';
  if (data.cc_type === 'user_text_chunk') {
    return `${data.cc_type}:${requestID}:${data.chunk_index ?? ''}`;
  }
  return `${data.cc_type || ''}:${requestID}`;
}

function createMessageGuard(options = {}) {
  const startedAt = options.startedAt || Date.now();
  const maxRequestAgeMs = options.maxRequestAgeMs ?? DEFAULT_MAX_REQUEST_AGE_MS;
  const startupReplayGraceMs = options.startupReplayGraceMs ?? DEFAULT_STARTUP_REPLAY_GRACE_MS;
  const seenTtlMs = options.seenTtlMs ?? DEFAULT_SEEN_TTL_MS;
  const maxSeen = options.maxSeen ?? DEFAULT_MAX_SEEN;
  const seen = new Map();

  function prune(now) {
    for (const [key, ts] of seen) {
      if (now - ts > seenTtlMs) seen.delete(key);
    }
    while (seen.size > maxSeen) {
      const oldest = seen.keys().next().value;
      if (oldest == null) break;
      seen.delete(oldest);
    }
  }

  function check(data = {}, now = Date.now()) {
    const requestID = data.request_id || '';
    const key = dedupeKey(data);
    const requestTs = parseRequestTimestamp(requestID);

    if (requestTs) {
      const ageMs = now - requestTs;
      const olderThanStartup = requestTs < startedAt - startupReplayGraceMs;
      if (ageMs > maxRequestAgeMs || olderThanStartup) {
        return {
          drop: true,
          reason: olderThanStartup ? 'startup_replay' : 'stale_request',
          requestTs,
          ageMs,
          key,
        };
      }
    }

    prune(now);
    if (key && seen.has(key)) {
      return { drop: true, reason: 'duplicate_request', requestTs, ageMs: requestTs ? now - requestTs : null, key };
    }
    if (key) seen.set(key, now);
    return { drop: false, requestTs, ageMs: requestTs ? now - requestTs : null, key };
  }

  return { check, _seen: seen };
}

module.exports = {
  createMessageGuard,
  parseRequestTimestamp,
  dedupeKey,
  DEFAULT_MAX_REQUEST_AGE_MS,
  DEFAULT_STARTUP_REPLAY_GRACE_MS,
};
