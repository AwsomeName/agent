const fs = require('fs');
const os = require('os');
const path = require('path');
const { E2EEKeyStore } = require('../src/e2ee-key-store');
const {
  E2EE_CAPABILITY,
  signHandshake,
  verifyHandshake,
  encryptText,
  decryptText,
} = require('../src/e2ee-protocol');
const { E2EETransport } = require('../src/e2ee-transport');

describe('Agent text-field E2EE transport', () => {
  let dir;
  let store;
  let transport;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-e2ee-transport-'));
    store = new E2EEKeyStore(path.join(dir, 'e2ee-keys.json'), {
      randomUUID: () => 'handshake-1',
      randomBytes: () => Buffer.alloc(32, 1),
    });
    store.stagePairing('client-a', 'CC-CLIENT-A');
    transport = new E2EETransport({ agentID: 'agent-a', keyStore: store });
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function context(message, field) {
    return [message.cc_type || '', message.request_id || '', message.session_id || '', field]
      .join('\u001f');
  }

  function signedAck(offer) {
    const record = store.get('client-a');
    return signHandshake({
      cc_type: 'e2ee_ack',
      e2ee_v: 1,
      key_id: record.key_id,
      handshake_id: offer.payload.handshake_id,
      challenge_agent: offer.payload.challenge_agent,
      challenge_app: Buffer.alloc(32, 2).toString('base64'),
      agent_id: 'agent-a',
      client_id: 'client-a',
      capability: E2EE_CAPABILITY,
    }, {
      key: store.keyMaterial(record, 'app_to_agent'),
      direction: 'app_to_agent',
    });
  }

  function verify({ readySent = true } = {}) {
    const offer = transport.beginHandshake('client-a');
    expect(offer.payload.capability).toBe(E2EE_CAPABILITY);
    const ready = transport.unwrapIncoming('client-a', signedAck(offer));
    expect(ready.action).toBe('ready');
    expect(store.stateFor('client-a')).toBe('verified');
    if (readySent) {
      expect(transport.readySendSucceeded('client-a', ready.data.handshake_id)).toBe(true);
    }
    return ready;
  }

  test('accepts only a strict plaintext one-click enable notification', () => {
    const generationID = '123e4567-e89b-42d3-a456-426614174000';
    expect(transport.unwrapIncoming('client-a', {
      cc_type: 'e2ee_enable_request', generation_id: generationID,
    })).toEqual({ action: 'enable_requested', generationID });
    expect(transport.unwrapIncoming('client-a', {
      cc_type: 'e2ee_enable_request', generation_id: generationID, content: 'must-not-pass',
    })).toMatchObject({ action: 'reject', code: 'E2EE_PLAINTEXT_SCHEMA_INVALID' });
    expect(transport.unwrapIncoming('client-a', {
      cc_type: 'e2ee_enable_request', generation_id: 'not-a-uuid',
    })).toMatchObject({ action: 'reject', code: 'E2EE_PLAINTEXT_SCHEMA_INVALID' });
  });

  test('keeps outbound text standard until the matching ready send succeeds', () => {
    const ready = verify({ readySent: false });
    const reply = {
      cc_type: 'agent_text', request_id: 'ready-window', session_id: 'session-1', content: 'plain',
    };

    expect(transport.wrapOutgoing('client-a', reply)).toBe(reply);
    expect(transport.readySendSucceeded('client-a', 'stale-handshake')).toBe(false);
    expect(transport.wrapOutgoing('client-a', reply)).toBe(reply);

    expect(transport.readySendSucceeded('client-a', ready.data.handshake_id)).toBe(true);
    expect(transport.wrapOutgoing('client-a', reply)).toMatchObject({
      cc_type: 'agent_text', request_id: 'ready-window', content_e2ee: expect.any(Object),
    });
  });

  test('restart closes outbound encryption until ready is sent again', () => {
    verify();
    const restarted = new E2EETransport({ agentID: 'agent-a', keyStore: store });
    const reply = { cc_type: 'agent_text', request_id: 'restart-window', content: 'plain' };

    expect(restarted.wrapOutgoing('client-a', reply)).toBe(reply);
    const recovery = restarted.beginHandshake('client-a');
    expect(recovery.mode).toBe('ready');
    expect(restarted.wrapOutgoing('client-a', reply)).toBe(reply);
    expect(restarted.readySendSucceeded('client-a', recovery.payload.handshake_id)).toBe(true);
    expect(restarted.wrapOutgoing('client-a', reply).content_e2ee).toBeDefined();
  });

  test('handshake declares the text-fields capability and protects only text fields', () => {
    const ready = verify();
    const readyWire = transport.wrapOutgoing('client-a', ready.data);
    expect(readyWire.cc_type).toBe('e2ee_ready');
    expect(readyWire).not.toHaveProperty('ciphertext');
    expect(readyWire).not.toHaveProperty('nonce');
    const record = store.get('client-a');
    expect(verifyHandshake(readyWire, {
      key: store.keyMaterial(record, 'agent_to_app'),
      direction: 'agent_to_app',
    })).toBe(true);
    expect(readyWire).toMatchObject({
      cc_type: 'e2ee_ready', capability: E2EE_CAPABILITY,
      agent_id: 'agent-a', client_id: 'client-a',
    });

    const incoming = {
      cc_type: 'user_text', request_id: 'req-1', session_id: 'session-1', workspace_path: '/tmp',
    };
    incoming.content_e2ee = encryptText('hello', {
      key: store.keyMaterial(record, 'app_to_agent'),
      keyID: record.key_id,
      sender: 'client-a',
      recipient: 'agent-a',
      fieldContext: context(incoming, 'content'),
    });
    expect(transport.unwrapIncoming('client-a', incoming)).toEqual({
      action: 'dispatch',
      data: {
        cc_type: 'user_text', request_id: 'req-1', session_id: 'session-1',
        workspace_path: '/tmp', content: 'hello',
      },
    });

    const reply = {
      cc_type: 'agent_text', request_id: 'req-1', session_id: 'session-1', content: 'world',
    };
    const wire = transport.wrapOutgoing('client-a', reply);
    expect(wire).toMatchObject({
      cc_type: 'agent_text', request_id: 'req-1', session_id: 'session-1',
    });
    expect(wire.content).toBeUndefined();
    expect(decryptText(wire.content_e2ee, {
      key: store.keyMaterial(record, 'agent_to_app'),
      sender: 'agent-a',
      recipient: 'client-a',
      fieldContext: context(reply, 'content'),
    })).toBe('world');
  });

  test('a duplicate handshake acknowledgement is idempotent', () => {
    const offer = transport.beginHandshake('client-a');
    const ack = signedAck(offer);
    expect(transport.unwrapIncoming('client-a', ack).action).toBe('ready');
    expect(transport.unwrapIncoming('client-a', ack).action).toBe('ready');
    expect(store.stateFor('client-a')).toBe('verified');
  });

  test('handshake controls reject extra fields before authentication or state changes', () => {
    const offer = transport.beginHandshake('client-a');
    const ack = { ...signedAck(offer), content: 'must not be accepted' };
    const get = jest.spyOn(store, 'get');

    expect(transport.unwrapIncoming('client-a', ack)).toEqual({
      action: 'e2ee_unavailable',
      code: 'E2EE_PLAINTEXT_SCHEMA_INVALID',
      notifyPeer: true,
    });
    expect(get).not.toHaveBeenCalled();
    expect(store.stateFor('client-a')).toBe('unavailable');
  });

  test('decrypts client history text without changing its roles or outer request', () => {
    verify();
    const record = store.get('client-a');
    const incoming = {
      cc_type: 'user_text', request_id: 'history-1', session_id: 'session-1',
      client_history: [{ role: 'user' }, { role: 'assistant' }],
    };
    incoming.client_history[0].content_e2ee = encryptText('first', {
      key: store.keyMaterial(record, 'app_to_agent'), keyID: record.key_id,
      sender: 'client-a', recipient: 'agent-a',
      fieldContext: context(incoming, 'client_history[0].content'),
    });
    incoming.client_history[1].content_e2ee = encryptText('second', {
      key: store.keyMaterial(record, 'app_to_agent'), keyID: record.key_id,
      sender: 'client-a', recipient: 'agent-a',
      fieldContext: context(incoming, 'client_history[1].content'),
    });
    expect(transport.unwrapIncoming('client-a', incoming).data).toMatchObject({
      cc_type: 'user_text',
      request_id: 'history-1',
      client_history: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'second' },
      ],
    });
  });

  test('never decrypts any field when a historical verified record has not verified v2', () => {
    verify();
    const record = store.get('client-a');
    const message = { cc_type: 'user_text', request_id: 'legacy-v1', session_id: 'session-1' };
    message.content_e2ee = encryptText('must stay encrypted', {
      key: store.keyMaterial(record, 'app_to_agent'), keyID: record.key_id,
      sender: 'client-a', recipient: 'agent-a', fieldContext: context(message, 'content'),
    });
    jest.spyOn(store, 'get').mockReturnValue({
      ...record, state: 'verified', capability: 'e2ee_text_fields_v1',
    });
    const decrypt = jest.spyOn(transport, '_decryptField');
    const keyMaterial = jest.spyOn(store, 'keyMaterial');
    keyMaterial.mockClear();

    expect(transport.unwrapIncoming('client-a', message)).toEqual({
      action: 'text_decrypt_failed', code: 'E2EE_NOT_VERIFIED', notifyPeer: true,
    });
    expect(decrypt).not.toHaveBeenCalled();
    expect(keyMaterial).not.toHaveBeenCalled();
  });

  test('preflights every encrypted field before decrypting the first one', () => {
    verify();
    const record = store.get('client-a');
    const message = {
      cc_type: 'user_text', request_id: 'preflight-all', session_id: 'session-1',
      client_history: [{ role: 'user' }, { role: 'assistant' }],
    };
    message.content_e2ee = encryptText('outer', {
      key: store.keyMaterial(record, 'app_to_agent'), keyID: record.key_id,
      sender: 'client-a', recipient: 'agent-a', fieldContext: context(message, 'content'),
    });
    message.client_history.forEach((item, index) => {
      item.content_e2ee = encryptText(`history-${index}`, {
        key: store.keyMaterial(record, 'app_to_agent'), keyID: record.key_id,
        sender: 'client-a', recipient: 'agent-a',
        fieldContext: context(message, `client_history[${index}].content`),
      });
    });
    message.client_history[1].content_e2ee.key_id = 'wrong-final-key';
    const decrypt = jest.spyOn(transport, '_decryptField');
    const keyMaterial = jest.spyOn(store, 'keyMaterial');
    keyMaterial.mockClear();

    expect(transport.unwrapIncoming('client-a', message)).toEqual({
      action: 'text_decrypt_failed', code: 'E2EE_KEY_NOT_FOUND', notifyPeer: true,
    });
    expect(decrypt).not.toHaveBeenCalled();
    expect(keyMaterial).not.toHaveBeenCalled();
  });

  test('never treats client history on user_text_chunk as an encrypted field', () => {
    verify();
    const message = {
      cc_type: 'user_text_chunk', request_id: 'chunk-history', session_id: 'session-1',
      content: 'chunk', client_history: [{ role: 'user', content_e2ee: { ciphertext: 'foreign' } }],
    };
    expect(transport.unwrapIncoming('client-a', message)).toEqual({
      action: 'dispatch', data: message, standardFallback: true,
    });
    expect(message.client_history[0].content_e2ee).toEqual({ ciphertext: 'foreign' });
  });

  test('rejects the removed whole-envelope format without inspecting or decrypting it', () => {
    const record = store.get('client-a');
    const forbidden = {
      cc_type: 'e2ee', e2ee_v: 1, key_id: record.key_id,
      message_id: 'removed-envelope', nonce: 'AAECAwQFBgcICQoL',
    };
    Object.defineProperty(forbidden, 'ciphertext', {
      enumerable: true,
      get: () => { throw new Error('ciphertext must never be inspected'); },
    });
    expect(transport.unwrapIncoming('client-a', forbidden)).toEqual({
      action: 'reject', code: 'E2EE_WHOLE_ENVELOPE_FORBIDDEN',
      notifyPeer: true,
    });
    expect(transport.stateFor('client-a')).toBe('unavailable');
    expect(transport.unwrapIncoming('client-a', forbidden)).toEqual({
      action: 'reject', code: 'E2EE_WHOLE_ENVELOPE_FORBIDDEN',
      notifyPeer: false,
    });
  });

  test.each([
    'server_meta', 'agent_tool', 'user_question', 'tool_approval_ack',
    'terminal_output', 'file_tree_response', 'upgrade_response', 'future_message_type',
  ])('leaves non-text outbound %s byte-for-byte at the transport boundary', ccType => {
    verify();
    const message = { cc_type: ccType, request_id: 'same', content: 'not a chat text field' };
    expect(transport.wrapOutgoing('client-a', message)).toBe(message);
  });

  test.each([
    'session_create', 'cancel_generation', 'tool_approval_response', 'question_answer',
    'terminal_command', 'file_tree_request', 'upgrade_agent', 'future_message_type',
  ])('dispatches non-text inbound %s without E2EE classification', ccType => {
    verify();
    const message = { cc_type: ccType, request_id: 'same', content: 'business-owned' };
    expect(transport.unwrapIncoming('client-a', message)).toEqual({
      action: 'dispatch', data: message, standardFallback: false,
    });
  });

  test('bad ciphertext fails once, never dispatches text, and only marks E2EE unavailable', () => {
    verify();
    const record = store.get('client-a');
    const message = { cc_type: 'user_text', request_id: 'bad-1', session_id: 'session-1' };
    message.content_e2ee = encryptText('must not execute', {
      key: store.keyMaterial(record, 'app_to_agent'), keyID: record.key_id,
      sender: 'client-a', recipient: 'agent-a', fieldContext: context(message, 'content'),
    });
    message.content_e2ee.ciphertext = `${message.content_e2ee.ciphertext.slice(0, -2)}AA`;
    expect(transport.unwrapIncoming('client-a', message)).toEqual({
      action: 'text_decrypt_failed',
      code: 'E2EE_AUTH_FAILED',
      notifyPeer: true,
    });
    expect(store.stateFor('client-a')).toBe('unavailable');
    expect(transport.unwrapIncoming('client-a', message)).toEqual({
      action: 'text_decrypt_failed',
      code: 'E2EE_NOT_VERIFIED',
      notifyPeer: false,
    });
  });

  test('store write failure cannot re-enable encryption and notification failure only rearms notification', () => {
    const failingStore = {
      stateFor: jest.fn(() => 'verified'),
      get: jest.fn(() => ({
        state: 'verified', capability: E2EE_CAPABILITY, key_id: 'still-verified-on-disk',
      })),
      markUnavailable: jest.fn(() => { throw new Error('disk write failed'); }),
      keyMaterial: jest.fn(() => { throw new Error('must not read an encryption key'); }),
    };
    const failingTransport = new E2EETransport({ agentID: 'agent-a', keyStore: failingStore });
    expect(failingTransport.unwrapIncoming('client-a', { cc_type: 'e2ee' })).toEqual({
      action: 'reject', code: 'E2EE_WHOLE_ENVELOPE_FORBIDDEN', notifyPeer: true,
    });
    expect(failingTransport.stateFor('client-a')).toBe('unavailable');
    const reply = { cc_type: 'agent_text', request_id: 'after-failure', content: 'standard' };
    expect(failingTransport.wrapOutgoing('client-a', reply)).toBe(reply);
    expect(failingStore.keyMaterial).not.toHaveBeenCalled();

    failingTransport.unavailableNotificationFailed('client-a');
    expect(failingTransport.stateFor('client-a')).toBe('unavailable');
    expect(failingTransport.unwrapIncoming('client-a', { cc_type: 'e2ee' }).notifyPeer).toBe(true);
    expect(failingTransport.wrapOutgoing('client-a', reply)).toBe(reply);

    failingStore.get.mockClear();
    failingStore.keyMaterial.mockClear();
    const laterCiphertext = {
      cc_type: 'user_text', request_id: 'still-blocked',
      content_e2ee: { e2ee_v: 1, key_id: 'still-verified-on-disk' },
    };
    expect(failingTransport.unwrapIncoming('client-a', laterCiphertext)).toEqual({
      action: 'text_decrypt_failed', code: 'E2EE_NOT_VERIFIED', notifyPeer: false,
    });
    expect(failingStore.get).not.toHaveBeenCalled();
    expect(failingStore.keyMaterial).not.toHaveBeenCalled();
  });

  test('only a newly verified v2 handshake clears forced standard mode', () => {
    const originalOffer = transport.beginHandshake('client-a');
    const originalAck = signedAck(originalOffer);
    expect(transport.unwrapIncoming('client-a', originalAck).action).toBe('ready');
    expect(transport.unwrapIncoming('client-a', { cc_type: 'e2ee' }).notifyPeer).toBe(true);
    expect(transport.stateFor('client-a')).toBe('unavailable');
    const plainReply = { cc_type: 'agent_text', request_id: 'before-reverify', content: 'plain' };
    expect(transport.wrapOutgoing('client-a', plainReply)).toBe(plainReply);
    expect(transport.unwrapIncoming('client-a', originalAck).action).toBe('e2ee_unavailable');
    expect(transport.stateFor('client-a')).toBe('unavailable');
    expect(transport.beginHandshake('client-a')).toBeNull();

    store.stagePairing('client-a', 'CC-CLIENT-A');
    const offer = transport.beginHandshake('client-a');
    expect(transport.stateFor('client-a')).toBe('unavailable');
    expect(transport.unwrapIncoming('client-a', signedAck(offer)).action).toBe('ready');
    expect(transport.stateFor('client-a')).toBe('verified');
    expect(transport.readySendSucceeded('client-a', offer.payload.handshake_id)).toBe(true);
    const encryptedReply = transport.wrapOutgoing('client-a', {
      cc_type: 'agent_text', request_id: 'after-reverify', content: 'encrypted',
    });
    expect(encryptedReply.content).toBeUndefined();
    expect(encryptedReply.content_e2ee).toBeDefined();
  });

  test('a corrupt key store still notifies the peer once and then accepts standard text', () => {
    const corruptStore = {
      get: jest.fn(() => { throw Object.assign(new Error('corrupt'), { code: 'E2EE_KEY_STORE_CORRUPT' }); }),
      stateFor: jest.fn(() => 'unavailable'),
      markUnavailable: jest.fn(() => { throw Object.assign(new Error('corrupt'), { code: 'E2EE_KEY_STORE_CORRUPT' }); }),
    };
    const corruptTransport = new E2EETransport({ agentID: 'agent-a', keyStore: corruptStore });
    const encrypted = {
      cc_type: 'user_text', request_id: 'corrupt-1', session_id: 'session-1',
      content_e2ee: { key_id: 'missing', ciphertext: 'bad' },
    };

    expect(corruptTransport.unwrapIncoming('client-a', encrypted)).toEqual({
      action: 'text_decrypt_failed', code: 'E2EE_KEY_STORE_CORRUPT', notifyPeer: true,
    });
    expect(corruptTransport.unwrapIncoming('client-a', encrypted)).toEqual({
      action: 'text_decrypt_failed', code: 'E2EE_NOT_VERIFIED', notifyPeer: false,
    });

    corruptTransport.unavailableNotificationFailed('client-a');
    expect(corruptTransport.unwrapIncoming('client-a', encrypted)).toEqual({
      action: 'text_decrypt_failed', code: 'E2EE_NOT_VERIFIED', notifyPeer: true,
    });

    const standard = {
      cc_type: 'user_text', request_id: 'standard-1', session_id: 'session-1', content: 'standard',
    };
    expect(corruptTransport.unwrapIncoming('client-a', standard)).toEqual({
      action: 'dispatch', data: standard, standardFallback: true,
    });
  });

  test('does not take ownership of business duplicate delivery', () => {
    verify();
    const record = store.get('client-a');
    const message = { cc_type: 'user_text', request_id: 'replay-1', session_id: 'session-1' };
    message.content_e2ee = encryptText('once', {
      key: store.keyMaterial(record, 'app_to_agent'), keyID: record.key_id,
      sender: 'client-a', recipient: 'agent-a', fieldContext: context(message, 'content'),
      messageID: 'fixed-field-message',
    });
    expect(transport.unwrapIncoming('client-a', message).action).toBe('dispatch');
    expect(transport.unwrapIncoming('client-a', message).action).toBe('dispatch');
    expect(store.stateFor('client-a')).toBe('verified');
  });

  test('plaintext user text degrades only E2EE and still dispatches normally', () => {
    verify();
    const message = { cc_type: 'user_text', request_id: 'plain-1', content: 'standard' };
    expect(transport.unwrapIncoming('client-a', message)).toEqual({
      action: 'dispatch', data: message, standardFallback: true,
    });
    expect(store.stateFor('client-a')).toBe('unavailable');
  });

  test('encrypted size growth falls back within the same send and creates no retry', () => {
    verify();
    const message = {
      cc_type: 'agent_text', request_id: 'large-1', content: 'x'.repeat(9000),
    };
    expect(transport.wrapOutgoing('client-a', message, { maxBytes: 10000 })).toBe(message);
    expect(store.stateFor('client-a')).toBe('unavailable');
  });

  test('handshake timeout never queues or blocks ordinary messages', async () => {
    jest.useFakeTimers();
    try {
      const timed = new E2EETransport({ agentID: 'agent-a', keyStore: store, handshakeTimeoutMs: 1000 });
      timed.beginHandshake('client-a');
      const ordinary = { cc_type: 'server_meta', request_id: 'meta-1' };
      expect(timed.wrapOutgoing('client-a', ordinary)).toBe(ordinary);
      await jest.advanceTimersByTimeAsync(1001);
      expect(store.stateFor('client-a')).toBe('unavailable');
    } finally {
      jest.useRealTimers();
    }
  });

  test('plaintext E2EE status has a strict schema', () => {
    expect(() => transport.wrapOutgoing('client-a', {
      cc_type: 'e2ee_unavailable', code: 'E2EE_TEXT_DECRYPT_FAILED', content: 'must not leak',
    })).toThrow(expect.objectContaining({ code: 'E2EE_PLAINTEXT_SCHEMA_INVALID' }));
    expect(transport.wrapOutgoing('client-a', {
      cc_type: 'e2ee_unavailable', code: 'E2EE_TEXT_DECRYPT_FAILED',
    })).toEqual({ cc_type: 'e2ee_unavailable', code: 'E2EE_TEXT_DECRYPT_FAILED' });
  });
});
