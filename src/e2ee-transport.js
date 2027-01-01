const crypto = require('crypto');
const {
  E2EE_VERSION,
  E2EE_CAPABILITY,
  HANDSHAKE_FIELDS,
  signHandshake,
  verifyHandshake,
  encryptText,
  validateTextEnvelope,
  decryptText,
} = require('./e2ee-protocol');

const STANDARD_ENVELOPE_FIELDS = Object.freeze([
  'cc_type', 'v', 'min_v', 'sender', 'seq', 'trace_id', 'traceId',
]);

const INBOUND_TEXT_FIELDS = Object.freeze({
  user_text: ['content'],
  user_text_chunk: ['content'],
});
const OUTBOUND_TEXT_FIELDS = Object.freeze({
  stream_chunk: ['delta'],
  agent_text: ['content'],
  stream_end: ['final_text'],
});

function threadBodyPath(frame) {
  const part = `${frame.part}/${frame.parts}`;
  return frame.cc_type === 'thread_event' ? `body:${frame.seq}:${part}` : `body:${part}`;
}

class E2EETransport {
  constructor(options = {}) {
    this.agentID = options.agentID || '';
    this.keyStore = options.keyStore;
    this.handshakeTimeoutMs = Math.max(1000, Number(options.handshakeTimeoutMs || 8000));
    this.handshakeTimers = new Map();
    this.forcedStandardClients = new Set();
    this.protectedThreadClients = new Set();
    this.unavailableNotifiedClients = new Set();
    // Persisted `verified` proves the v2 handshake record, but it does not prove
    // that this process has successfully sent e2ee_ready through IM. Keep that
    // final outbound-only condition in memory so restart/send failure stays plaintext.
    this.outboundReadyHandshakes = new Map();
    this.stateChangeHandler = null;
  }

  setStateChangeHandler(handler) {
    this.stateChangeHandler = typeof handler === 'function' ? handler : null;
  }

  forgetClient(clientID) {
    const active = this.handshakeTimers.get(clientID);
    if (active?.timer) clearTimeout(active.timer);
    else if (active) clearTimeout(active);
    this.handshakeTimers.delete(clientID);
    this.forcedStandardClients.delete(clientID);
    this.protectedThreadClients.delete(clientID);
    this.unavailableNotifiedClients.delete(clientID);
    this.outboundReadyHandshakes.delete(clientID);
  }

  unavailableNotificationFailed(clientID) {
    this.unavailableNotifiedClients.delete(clientID);
  }

  stateFor(clientID) {
    if (this.forcedStandardClients.has(clientID)) return 'unavailable';
    return this.keyStore?.stateFor(clientID) || 'legacy';
  }

  beginHandshake(clientID) {
    this.outboundReadyHandshakes.delete(clientID);
    const requiresFreshHandshake = this.forcedStandardClients.has(clientID);
    const started = this.keyStore?.beginHandshake(clientID);
    if (!started) return null;
    if (requiresFreshHandshake && started.mode === 'ready') return null;
    this.unavailableNotifiedClients.delete(clientID);
    const { record } = started;
    if (started.mode === 'ready') {
      return {
        mode: 'ready',
        payload: {
          cc_type: 'e2ee_ready',
          e2ee_v: E2EE_VERSION,
          key_id: record.key_id,
          handshake_id: record.handshake.handshake_id,
          challenge_app: record.handshake.challenge_app,
          challenge_agent: record.handshake.challenge_agent,
          agent_id: this.agentID,
          client_id: clientID,
          capability: E2EE_CAPABILITY,
        },
      };
    }
    const previousTimer = this.handshakeTimers.get(clientID);
    if (previousTimer?.timer) clearTimeout(previousTimer.timer);
    else if (previousTimer) clearTimeout(previousTimer);
    const handshakeID = record.handshake.handshake_id;
    const timer = setTimeout(() => {
      const active = this.handshakeTimers.get(clientID);
      if (active?.handshakeID !== handshakeID) return;
      this.handshakeTimers.delete(clientID);
      try {
        const changed = this.keyStore.fallbackUnverifiedNegotiation(clientID, handshakeID);
        if (changed) this.stateChangeHandler?.(clientID, this.stateFor(clientID));
      } catch {}
    }, this.handshakeTimeoutMs);
    timer.unref?.();
    this.handshakeTimers.set(clientID, { handshakeID, timer });
    return {
      mode: 'offer',
      payload: {
        cc_type: 'e2ee_offer',
        e2ee_v: E2EE_VERSION,
        key_id: record.key_id,
        handshake_id: record.handshake.handshake_id,
        challenge_agent: record.handshake.challenge_agent,
        agent_id: this.agentID,
        client_id: clientID,
        capability: E2EE_CAPABILITY,
      },
    };
  }

  _markUnavailable(clientID, reason) {
    this.outboundReadyHandshakes.delete(clientID);
    this.forcedStandardClients.add(clientID);
    const shouldNotify = !this.unavailableNotifiedClients.has(clientID);
    this.unavailableNotifiedClients.add(clientID);
    try {
      if (this.keyStore?.markUnavailable) this.keyStore.markUnavailable(clientID, reason);
    } catch {}
    if (shouldNotify) {
      this.stateChangeHandler?.(clientID, 'unavailable');
      return true;
    }
    return false;
  }

  _fieldContext(message, path) {
    return [
      String(message?.cc_type || ''),
      String(message?.request_id || ''),
      String(message?.session_id || ''),
      path,
    ].join('\u001f');
  }

  _decryptField(clientID, message, path, envelope, key) {
    const text = decryptText(envelope, {
      key,
      sender: clientID,
      recipient: this.agentID,
      fieldContext: this._fieldContext(message, path),
    });
    return text;
  }

  _transformIncomingText(clientID, message) {
    const fields = INBOUND_TEXT_FIELDS[message?.cc_type];
    if (!fields) return { changed: false, data: message };
    const hasEncryptedField = fields.some(field => message?.[`${field}_e2ee`] != null);
    const hasEncryptedHistory = message?.cc_type === 'user_text'
      && Array.isArray(message.client_history)
      && message.client_history.some(item => item?.content_e2ee != null);
    if (!hasEncryptedField && !hasEncryptedHistory) return { changed: false, data: message };
    if (this.forcedStandardClients.has(clientID)) {
      const error = new Error('E2EE text is disabled for this client');
      error.code = 'E2EE_NOT_VERIFIED';
      throw error;
    }
    const record = this.keyStore?.get(clientID);
    if (!record || record.state !== 'verified' || record.capability !== E2EE_CAPABILITY) {
      const error = new Error('E2EE text arrived before v2 verification');
      error.code = 'E2EE_NOT_VERIFIED';
      throw error;
    }
    const encrypted = [];
    for (const field of fields) {
      const encryptedKey = `${field}_e2ee`;
      if (message[encryptedKey] == null) continue;
      encrypted.push({ path: field, envelope: message[encryptedKey], target: 'outer', field });
    }
    if (message?.cc_type === 'user_text' && Array.isArray(message.client_history)) {
      message.client_history.forEach((item, index) => {
        if (!item || typeof item !== 'object' || item.content_e2ee == null) return;
        encrypted.push({
          path: `client_history[${index}].content`, envelope: item.content_e2ee,
          target: 'history', index,
        });
      });
    }
    for (const item of encrypted) {
      const keyID = validateTextEnvelope(item.envelope);
      if (keyID !== record.key_id) {
        const error = new Error('E2EE text key is unavailable');
        error.code = 'E2EE_KEY_NOT_FOUND';
        throw error;
      }
    }
    const key = this.keyStore.keyMaterial(record, 'app_to_agent');
    const plaintexts = encrypted.map(item => this._decryptField(
      clientID, message, item.path, item.envelope, key
    ));
    const next = { ...message };
    let history = null;
    encrypted.forEach((item, index) => {
      if (item.target === 'outer') {
        next[item.field] = plaintexts[index];
        delete next[`${item.field}_e2ee`];
        return;
      }
      if (!history) history = message.client_history.map(entry => (
        entry && typeof entry === 'object' ? { ...entry } : entry
      ));
      history[item.index].content = plaintexts[index];
      delete history[item.index].content_e2ee;
    });
    if (history) next.client_history = history;
    return { changed: encrypted.length > 0, data: next };
  }

  unwrapIncoming(clientID, envelope) {
    if (envelope?.cc_type === 'e2ee_enable_request') {
      try {
        this._assertOnlyFields(
          envelope,
          new Set([...STANDARD_ENVELOPE_FIELDS, 'generation_id'])
        );
        const generationID = String(envelope.generation_id || '');
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(generationID)) {
          const error = new Error('Invalid E2EE bootstrap generation');
          error.code = 'E2EE_PLAINTEXT_SCHEMA_INVALID';
          throw error;
        }
        return { action: 'enable_requested', generationID };
      } catch (error) {
        return { action: 'reject', code: error.code || 'E2EE_PLAINTEXT_SCHEMA_INVALID' };
      }
    }

    if (envelope?.cc_type === 'e2ee_unavailable') {
      try {
        this._assertOnlyFields(envelope, new Set(['cc_type', 'code']));
      } catch (error) {
        return { action: 'reject', code: error.code || 'E2EE_PLAINTEXT_SCHEMA_INVALID' };
      }
      this._markUnavailable(clientID, String(envelope.code || 'peer_unavailable'));
      return { action: 'consumed' };
    }

    if (envelope?.cc_type === 'e2ee') {
      return {
        action: 'reject',
        code: 'E2EE_WHOLE_ENVELOPE_FORBIDDEN',
        notifyPeer: this._markUnavailable(clientID, 'whole_envelope_forbidden'),
      };
    }

    if (envelope?.cc_type === 'e2ee_offer' || envelope?.cc_type === 'e2ee_ready') {
      return { action: 'reject', code: 'E2EE_HANDSHAKE_DIRECTION_INVALID' };
    }

    if (envelope?.cc_type === 'e2ee_ack') {
      try {
        this._assertHandshakeFields(envelope, 'e2ee_ack');
        const record = this.keyStore?.get(clientID);
        if (!record || record.key_id !== envelope.key_id
            || envelope.agent_id !== this.agentID || envelope.client_id !== clientID
            || envelope.e2ee_v !== E2EE_VERSION
            || envelope.capability !== E2EE_CAPABILITY
            || (this.forcedStandardClients.has(clientID) && record.state !== 'negotiating')) {
          const error = new Error('E2EE handshake key is unavailable');
          error.code = 'E2EE_KEY_NOT_FOUND';
          throw error;
        }
        verifyHandshake(envelope, {
          key: this.keyStore.keyMaterial(record, 'app_to_agent'),
          direction: 'app_to_agent',
        });
        const alreadyVerified = record.state === 'verified'
          && record.handshake?.handshake_id === envelope.handshake_id
          && record.handshake?.challenge_agent === envelope.challenge_agent
          && record.handshake?.challenge_app === envelope.challenge_app;
        const verified = alreadyVerified ? record : this.keyStore.verifyAck(clientID, envelope);
        if (this.outboundReadyHandshakes.get(clientID) !== envelope.handshake_id) {
          this.outboundReadyHandshakes.delete(clientID);
        }
        this.forcedStandardClients.delete(clientID);
        this.unavailableNotifiedClients.delete(clientID);
        const active = this.handshakeTimers.get(clientID);
        if (active?.handshakeID === envelope.handshake_id) {
          clearTimeout(active.timer);
          this.handshakeTimers.delete(clientID);
        }
        return {
          action: 'ready',
          data: {
            cc_type: 'e2ee_ready',
            e2ee_v: E2EE_VERSION,
            key_id: verified.key_id,
            handshake_id: verified.handshake.handshake_id,
            challenge_agent: verified.handshake.challenge_agent,
            challenge_app: verified.handshake.challenge_app,
            agent_id: this.agentID,
            client_id: clientID,
            capability: E2EE_CAPABILITY,
          },
        };
      } catch (error) {
        const notifyPeer = this._markUnavailable(clientID, error.code || 'handshake_auth_failed');
        return {
          action: 'e2ee_unavailable',
          code: error.code || 'E2EE_AUTH_FAILED',
          notifyPeer,
        };
      }
    }

    try {
      const transformed = this._transformIncomingText(clientID, envelope);
      if (transformed.changed) {
        return { action: 'dispatch', data: transformed.data };
      }
      const fields = INBOUND_TEXT_FIELDS[envelope?.cc_type];
      const hasPlainText = fields?.some(field => typeof envelope?.[field] === 'string') === true;
      if (hasPlainText && this.stateFor(clientID) === 'verified') {
        this._markUnavailable(clientID, 'plaintext_fallback');
      }
      return { action: 'dispatch', data: envelope, standardFallback: hasPlainText };
    } catch (error) {
      const notifyPeer = this._markUnavailable(clientID, error.code || 'text_decrypt_failed');
      return {
        action: 'text_decrypt_failed',
        code: error.code || 'E2EE_AUTH_FAILED',
        notifyPeer,
      };
    }
  }

  _encryptField(clientID, message, path, text, record) {
    return encryptText(text, {
      key: this.keyStore.keyMaterial(record, 'agent_to_app'),
      keyID: record.key_id,
      sender: this.agentID,
      recipient: clientID,
      fieldContext: this._fieldContext(message, path),
      messageID: crypto.randomUUID(),
    });
  }

  _transformOutgoingText(clientID, message) {
    const fields = OUTBOUND_TEXT_FIELDS[message?.cc_type];
    if (!fields) return message;
    const record = this.keyStore?.get(clientID);
    if (!record || record.state !== 'verified' || record.capability !== E2EE_CAPABILITY
        || this.outboundReadyHandshakes.get(clientID) !== record.handshake?.handshake_id) {
      return message;
    }
    const next = { ...message };
    let changed = false;
    for (const field of fields) {
      if (typeof next[field] !== 'string') continue;
      next[`${field}_e2ee`] = this._encryptField(clientID, message, field, next[field], record);
      delete next[field];
      changed = true;
    }
    return changed ? next : message;
  }

  // A failure in a legacy text field must never downgrade an existing watch.
  _threadKey(clientID) {
    const record = this.keyStore?.get(clientID);
    if (record?.ever_verified || record?.state === 'verified' || record?.verified_at) {
      this.protectedThreadClients.add(clientID);
    }
    if (!this.protectedThreadClients.has(clientID)) return null;
    if (record?.state !== 'verified' || record.capability !== E2EE_CAPABILITY
        || this.forcedStandardClients.has(clientID)
        || !record.handshake?.handshake_id
        || this.outboundReadyHandshakes.get(clientID) !== record.handshake.handshake_id) {
      throw new Error('Thread encryption unavailable');
    }
    return record;
  }

  readThreadBody(clientID, frame) {
    const record = this._threadKey(clientID);
    if (!record && frame.body_e2ee === undefined) return frame.body;
    if (!record || frame.body !== undefined || validateTextEnvelope(frame.body_e2ee) !== record.key_id) {
      throw new Error('Thread encryption required');
    }
    return this._decryptField(clientID, frame, threadBodyPath(frame),
      frame.body_e2ee, this.keyStore.keyMaterial(record, 'app_to_agent'));
  }

  wrapOutgoing(clientID, inner, options = {}) {
    if (inner?.cc_type === 'thread_event' || inner?.cc_type === 'thread_response') {
      const record = this._threadKey(clientID);
      const { body, ...outer } = inner;
      const frame = record ? {
        ...outer,
        body_e2ee: this._encryptField(clientID, inner, threadBodyPath(inner), body, record),
      } : inner;
      if (Buffer.byteLength(JSON.stringify(frame)) > Math.min(options.maxBytes || Infinity, 11 * 1024)) {
        throw new Error('Thread frame exceeds IM budget');
      }
      return frame;
    }
    if (inner?.cc_type === 'e2ee_offer') return this._plaintextOffer(clientID, inner);
    if (inner?.cc_type === 'e2ee_ready') return this._plaintextReady(clientID, inner);
    if (inner?.cc_type === 'e2ee_unavailable') return this._plaintextUnavailable(inner);
    const state = this.stateFor(clientID);
    if (state !== 'verified') return inner;
    if (!this.outboundReadyHandshakes.has(clientID)) return inner;
    try {
      const transformed = this._transformOutgoingText(clientID, inner);
      const maxBytes = Number(options.maxBytes || 0);
      if (transformed !== inner && maxBytes > 0
          && Buffer.byteLength(JSON.stringify(transformed), 'utf8') > maxBytes) {
        const error = new Error('Encrypted text exceeds the standard IM payload budget');
        error.code = 'E2EE_TEXT_PAYLOAD_TOO_LARGE';
        throw error;
      }
      return transformed;
    } catch (error) {
      this._markUnavailable(clientID, error.code || 'outbound_encryption_failed');
      return inner;
    }
  }

  handshakeMatches(clientID, handshakeID, requiredState) {
    return this.keyStore?.handshakeMatches(clientID, handshakeID, requiredState) === true;
  }

  readySendSucceeded(clientID, handshakeID) {
    try {
      if (!handshakeID || this.stateFor(clientID) !== 'verified'
          || this.keyStore?.handshakeMatches(clientID, handshakeID, 'verified') !== true) {
        return false;
      }
    } catch {
      return false;
    }
    this.protectedThreadClients.add(clientID);
    this.outboundReadyHandshakes.set(clientID, handshakeID);
    return true;
  }

  _assertOnlyFields(payload, allowed) {
    const extras = Object.keys(payload || {}).filter(key => !allowed.has(key));
    if (extras.length > 0) {
      const error = new Error(`Unexpected plaintext E2EE control fields: ${extras.join(',')}`);
      error.code = 'E2EE_PLAINTEXT_SCHEMA_INVALID';
      throw error;
    }
  }

  _assertHandshakeFields(payload, type, requireMAC = true, allowStandard = false) {
    const fields = HANDSHAKE_FIELDS[type] || [];
    const standard = allowStandard ? STANDARD_ENVELOPE_FIELDS : [];
    this._assertOnlyFields(payload, new Set([...standard, ...fields, 'mac']));
    for (const field of fields) {
      const valid = field === 'e2ee_v'
        ? payload[field] === E2EE_VERSION
        : typeof payload[field] === 'string' && payload[field].length > 0;
      if (!valid) {
        const error = new Error(`Missing or invalid E2EE handshake field: ${field}`);
        error.code = 'E2EE_PLAINTEXT_SCHEMA_INVALID';
        throw error;
      }
    }
    if (requireMAC && (typeof payload.mac !== 'string' || payload.mac.length === 0)) {
      const error = new Error('Missing E2EE handshake MAC');
      error.code = 'E2EE_PLAINTEXT_SCHEMA_INVALID';
      throw error;
    }
  }

  _plaintextOffer(clientID, inner) {
    const fields = HANDSHAKE_FIELDS.e2ee_offer.slice(1);
    this._assertHandshakeFields(inner, 'e2ee_offer', false, true);
    if (inner.e2ee_v !== E2EE_VERSION || !inner.key_id || !inner.handshake_id
        || !inner.challenge_agent || inner.agent_id !== this.agentID
        || inner.client_id !== clientID || inner.capability !== E2EE_CAPABILITY) {
      const error = new Error('Incomplete plaintext E2EE offer');
      error.code = 'E2EE_PLAINTEXT_SCHEMA_INVALID';
      throw error;
    }
    const record = this.keyStore?.get(clientID);
    if (!record || record.key_id !== inner.key_id) {
      const error = new Error('E2EE offer key is unavailable');
      error.code = 'E2EE_KEY_NOT_FOUND';
      throw error;
    }
    return signHandshake(
      Object.fromEntries(['cc_type', ...fields].map(key => [key, inner[key]])),
      { key: this.keyStore.keyMaterial(record, 'agent_to_app'), direction: 'agent_to_app' }
    );
  }

  _plaintextReady(clientID, inner) {
    const fields = HANDSHAKE_FIELDS.e2ee_ready.slice(1);
    this._assertHandshakeFields(inner, 'e2ee_ready', false, true);
    const record = this.keyStore?.get(clientID);
    if (!record || record.state !== 'verified' || record.key_id !== inner.key_id
        || inner.e2ee_v !== E2EE_VERSION || inner.capability !== E2EE_CAPABILITY
        || inner.agent_id !== this.agentID || inner.client_id !== clientID
        || inner.handshake_id !== record.handshake?.handshake_id
        || inner.challenge_agent !== record.handshake?.challenge_agent
        || inner.challenge_app !== record.handshake?.challenge_app) {
      const error = new Error('Incomplete plaintext E2EE ready');
      error.code = 'E2EE_PLAINTEXT_SCHEMA_INVALID';
      throw error;
    }
    return signHandshake(
      Object.fromEntries(['cc_type', ...fields].map(key => [key, inner[key]])),
      { key: this.keyStore.keyMaterial(record, 'agent_to_app'), direction: 'agent_to_app' }
    );
  }

  _plaintextUnavailable(inner) {
    this._assertOnlyFields(inner, new Set([...STANDARD_ENVELOPE_FIELDS, 'code']));
    return {
      cc_type: 'e2ee_unavailable',
      code: typeof inner.code === 'string' && inner.code ? inner.code : 'E2EE_TEXT_UNAVAILABLE',
    };
  }
}

module.exports = {
  E2EETransport,
  INBOUND_TEXT_FIELDS,
  OUTBOUND_TEXT_FIELDS,
};
