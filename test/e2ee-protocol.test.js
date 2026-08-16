const fs = require('fs');
const path = require('path');
const {
  normalizeSetupCode,
  deriveKeys,
  signHandshake,
  verifyHandshake,
  encryptText,
  validateTextEnvelope,
  decryptText,
} = require('../src/e2ee-protocol');

const fixture = JSON.parse(fs.readFileSync(
  path.join(__dirname, 'vectors/e2ee-v1-vectors.json'),
  'utf8'
)).vectors[0];

describe('E2EE v1 protocol', () => {
  test('normalizes only the CC code portion', () => {
    expect(normalizeSetupCode('  cc-vector-001@test-env  ')).toBe('CC-VECTOR-001');
    expect(() => normalizeSetupCode('not-a-code')).toThrow(expect.objectContaining({
      code: 'E2EE_SETUP_CODE_INVALID',
    }));
  });

  test('matches the frozen KDF and plaintext handshake MAC vectors', () => {
    const derived = deriveKeys(fixture.setup_code);
    expect(derived.normalizedSetupCode).toBe(fixture.normalized_setup_code);
    expect(derived.keyID).toBe(fixture.key_id);
    expect(derived.appToAgentKey.toString('hex')).toBe(fixture.app_to_agent_key_hex);
    expect(derived.agentToAppKey.toString('hex')).toBe(fixture.agent_to_app_key_hex);

    for (const [name, direction, key] of [
      ['offer', 'agent_to_app', derived.agentToAppKey],
      ['ack', 'app_to_agent', derived.appToAgentKey],
      ['ready', 'agent_to_app', derived.agentToAppKey],
    ]) {
      const expected = fixture.handshake[name];
      const { mac, ...payload } = expected;
      expect(signHandshake(payload, { key, direction })).toEqual(expected);
      expect(verifyHandshake(expected, { key, direction })).toBe(true);
    }
  });

  test('handshake MAC binds direction, type, identities and challenges', () => {
    const derived = deriveKeys(fixture.setup_code);
    const ack = fixture.handshake.ack;
    expect(() => verifyHandshake(ack, {
      key: derived.agentToAppKey, direction: 'agent_to_app',
    })).toThrow(expect.objectContaining({ code: 'E2EE_HANDSHAKE_AUTH_FAILED' }));
    expect(() => verifyHandshake({ ...ack, client_id: 'another-client' }, {
      key: derived.appToAgentKey, direction: 'app_to_agent',
    })).toThrow(expect.objectContaining({ code: 'E2EE_HANDSHAKE_AUTH_FAILED' }));
    expect(() => verifyHandshake({ ...ack, challenge_app: 'another-challenge' }, {
      key: derived.appToAgentKey, direction: 'app_to_agent',
    })).toThrow(expect.objectContaining({
      code: 'E2EE_HANDSHAKE_AUTH_FAILED',
    }));
  });

  test('matches the frozen text-field vector and binds its field context', () => {
    const derived = deriveKeys(fixture.setup_code);
    const textField = fixture.text_field;
    const envelope = encryptText(textField.plaintext, {
      key: derived.appToAgentKey,
      keyID: derived.keyID,
      sender: fixture.sender,
      recipient: fixture.recipient,
      fieldContext: textField.field_context,
      messageID: textField.message_id,
      nonce: Buffer.from(textField.nonce_hex, 'hex'),
    });
    expect(envelope).toEqual(textField.envelope);
    expect(validateTextEnvelope(envelope)).toBe(derived.keyID);
    expect(() => validateTextEnvelope({ ...envelope, unexpected: 'field' }))
      .toThrow(expect.objectContaining({ code: 'E2EE_ENVELOPE_INVALID' }));
    expect(() => validateTextEnvelope({ ...envelope, nonce: 'not base64' }))
      .toThrow(expect.objectContaining({ code: 'E2EE_CIPHERTEXT_INVALID' }));
    expect(decryptText(envelope, {
      key: derived.appToAgentKey,
      sender: fixture.sender,
      recipient: fixture.recipient,
      fieldContext: textField.field_context,
    })).toBe(textField.plaintext);
    expect(() => decryptText(envelope, {
      key: derived.appToAgentKey,
      sender: fixture.sender,
      recipient: fixture.recipient,
      fieldContext: 'user_text\u001freq-1\u001f\u001fanother_field',
    })).toThrow(expect.objectContaining({ code: 'E2EE_AUTH_FAILED' }));
  });
});
