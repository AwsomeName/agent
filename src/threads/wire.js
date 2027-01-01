const { MAX_CUSTOM_DATA_BYTES } = require('../im-payload-budget');
const { redactCredentials } = require('../redact-credentials');

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const PART_BYTES = 6500;
const FRAME_BYTES = Math.min(MAX_CUSTOM_DATA_BYTES, 11 * 1024);
const TTL = 60000;
const messages = {
  HOST_UNAVAILABLE: 'CodexHost is unavailable',
  HOST_UNSUPPORTED: 'Update CodexHost to use this feature',
  ENCRYPTION_REQUIRED: 'Verify encryption before retrying',
  BAD_REQUEST: 'Invalid thread request',
  WORKSPACE_DENIED: 'Workspace access denied',
  THREAD_NOT_FOUND: 'Thread not found',
  THREAD_READ_ONLY: 'Thread is read-only',
  TAKEOVER_REQUIRED: 'Confirm takeover before sending',
  THREAD_BUSY: 'Thread is busy',
  TURN_CHANGED: 'The active turn has changed',
  TURN_ENDED: 'The turn has ended',
  INTERACTION_CLOSED: 'Interaction closed',
  OUTCOME_UNKNOWN: 'Reopen the thread to check the outcome',
  UNSUPPORTED: 'Operation not supported',
  SUBSCRIPTION_EXPIRED: 'Reopen the thread',
  INTERNAL: 'Thread operation failed',
};

function failure(code, data, retryable = false) {
  return Object.assign(new Error(messages[code]), { code, data, retryable });
}

function known(error) {
  return typeof error?.code === 'string' && Object.prototype.hasOwnProperty.call(messages, error.code);
}

// Only result identifiers may enter receipts. Never forward exception diagnostics.
function errorResult(error) {
  const code = known(error) ? error.code : 'INTERNAL';
  const info = error?.data || {};
  let data;
  if (code === 'HOST_UNAVAILABLE') {
    data = { state: ['not_installed', 'not_running'].includes(info.state) ? info.state : 'unreachable' };
  } else if (code === 'THREAD_READ_ONLY' && ['studio_local', 'host_read_only'].includes(info.reason)) {
    data = { reason: info.reason };
  } else if (['THREAD_BUSY', 'TURN_CHANGED'].includes(code) && typeof info.active_turn_id === 'string') {
    data = { active_turn_id: info.active_turn_id };
  }
  return { code, retryable: code !== 'OUTCOME_UNKNOWN' && error?.retryable === true, ...(data && { data }) };
}

function errorBody(error) {
  const info = errorResult(error);
  return { ok: false, error: { ...info, message: messages[info.code] } };
}

function serializeBody(body) {
  return JSON.stringify(body, (key, value) => typeof value === 'string'
    ? redactCredentials(value) : value);
}

function splitBody(body) {
  const chunks = trySplit(serializeBody(body), 32, body.seq);
  if (!chunks) throw failure('INTERNAL');
  return chunks;
}

function trySplit(text, limit = 32, seq) {
  if (Buffer.byteLength(text) > limit * PART_BYTES) return null;
  const chunks = [];
  let bytes = 0;
  let escaped = 0;
  let start = 0;
  let pos = 0;
  // The plain JSON envelope quotes the already serialized JSON a second time.
  const seqBytes = seq === undefined ? 0 : Buffer.byteLength(`,"seq":${seq}`);
  const budget = Math.max(64, FRAME_BYTES - 160 - seqBytes);
  for (const char of text) {
    const size = Buffer.byteLength(char);
    const wireSize = size + Number(char === '"' || char === '\\');
    if (bytes + size > PART_BYTES || escaped + wireSize > budget) {
      chunks.push(text.slice(start, pos));
      if (chunks.length >= limit) return null;
      start = pos;
      bytes = escaped = 0;
    }
    bytes += size;
    escaped += wireSize;
    pos += char.length;
  }
  chunks.push(text.slice(start));
  return chunks;
}

class Requests {
  constructor(now) {
    this.now = now;
    this.partial = new Map();
    this.finished = new Map();
  }

  close() {
    for (const group of this.partial.values()) clearTimeout(group.timer);
    this.partial.clear();
    this.finished.clear();
  }

  finish(id) {
    clearTimeout(this.partial.get(id)?.timer);
    this.partial.delete(id);
    this.finished.set(id, this.now() + TTL);
    if (this.finished.size > 4096) this.finished.delete(this.finished.keys().next().value);
  }

  seen(id) {
    return this.finished.get(id) > this.now();
  }

  accept(frame, transport, clientID) {
    const { request_id: id, cc_type: type, v, part, parts } = frame;
    if (v !== 1 || (frame.session_id !== undefined && frame.session_id !== '')
        || !Number.isInteger(parts) || parts < 1 || parts > 16
        || !Number.isInteger(part) || part < 0 || part >= parts
        || Buffer.byteLength(JSON.stringify(frame)) > 11 * 1024) throw failure('BAD_REQUEST');
    const encrypted = frame.body_e2ee !== undefined;
    let text;
    try {
      if (!transport && encrypted) throw failure('ENCRYPTION_REQUIRED');
      text = transport ? transport.readThreadBody(clientID, frame) : frame.body;
    } catch {
      throw failure('ENCRYPTION_REQUIRED');
    }
    if (typeof text !== 'string' || !text || Buffer.byteLength(text) > PART_BYTES
        || /[\ud800-\udfff]/u.test(text)) throw failure('BAD_REQUEST');
    let group = this.partial.get(id);
    if (group && (group.parts !== parts || group.type !== type || group.encrypted !== encrypted
        || group.until <= this.now())) throw failure('BAD_REQUEST');
    if (parts > 1) {
      if (!group) {
        if (this.partial.size >= 8) throw failure('BAD_REQUEST');
        const timer = setTimeout(() => this.finish(id), TTL);
        timer.unref?.();
        group = { parts, type, encrypted, timer, until: this.now() + TTL, chunks: [], count: 0 };
        this.partial.set(id, group);
      }
      if (group.chunks[part] !== undefined) return null;
      group.chunks[part] = text;
      if (++group.count < parts) return null;
      text = group.chunks.join('');
    }
    let body;
    try { body = JSON.parse(text); } catch { throw failure('BAD_REQUEST'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure('BAD_REQUEST');
    return body;
  }
}

module.exports = { UUID, failure, known, errorResult, errorBody, serializeBody, trySplit, splitBody, Requests };
