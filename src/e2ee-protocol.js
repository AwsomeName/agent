const crypto = require('crypto');

const E2EE_VERSION = 1;
const E2EE_CAPABILITY = 'e2ee_text_fields_v2';
const HKDF_SALT = Buffer.from('cclink-e2ee-v1/salt', 'utf8');
const MASTER_INFO = Buffer.from('cclink-e2ee-v1/master', 'utf8');
const APP_TO_AGENT_INFO = Buffer.from('cclink-e2ee-v1/app-to-agent', 'utf8');
const AGENT_TO_APP_INFO = Buffer.from('cclink-e2ee-v1/agent-to-app', 'utf8');
const KEY_ID_CONTEXT = Buffer.from('cclink-e2ee-v1/key-id\0', 'utf8');
const TEXT_AAD_CONTEXT = 'cclink-e2ee-text-v1';
const HANDSHAKE_MAC_CONTEXT = 'cclink-e2ee-handshake-mac-v1';
const APP_TO_AGENT_HANDSHAKE_INFO = Buffer.from('cclink-e2ee-v1/app-to-agent-handshake-mac', 'utf8');
const AGENT_TO_APP_HANDSHAKE_INFO = Buffer.from('cclink-e2ee-v1/agent-to-app-handshake-mac', 'utf8');
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_ID_BYTES = 16;
const HANDSHAKE_FIELDS = Object.freeze({
  e2ee_offer: Object.freeze([
    'cc_type', 'e2ee_v', 'capability', 'key_id', 'handshake_id',
    'agent_id', 'client_id', 'challenge_agent',
  ]),
  e2ee_ack: Object.freeze([
    'cc_type', 'e2ee_v', 'capability', 'key_id', 'handshake_id',
    'agent_id', 'client_id', 'challenge_agent', 'challenge_app',
  ]),
  e2ee_ready: Object.freeze([
    'cc_type', 'e2ee_v', 'capability', 'key_id', 'handshake_id',
    'agent_id', 'client_id', 'challenge_agent', 'challenge_app',
  ]),
});

function normalizeSetupCode(input) {
  const trimmed = String(input || '').trim();
  const code = (trimmed.includes('@') ? trimmed.slice(0, trimmed.indexOf('@')) : trimmed)
    .trim()
    .toUpperCase();
  if (!/^CC-[A-Z0-9-]{3,}$/.test(code)) {
    const error = new Error('Invalid Setup Code for E2EE key derivation');
    error.code = 'E2EE_SETUP_CODE_INVALID';
    throw error;
  }
  return code;
}

function hkdf(input, salt, info) {
  return Buffer.from(crypto.hkdfSync('sha256', input, salt, info, 32));
}

function deriveKeys(setupCode) {
  const normalizedSetupCode = normalizeSetupCode(setupCode);
  const setupSecret = Buffer.from(normalizedSetupCode, 'utf8');
  const masterKey = hkdf(setupSecret, HKDF_SALT, MASTER_INFO);
  const appToAgentKey = hkdf(masterKey, Buffer.alloc(0), APP_TO_AGENT_INFO);
  const agentToAppKey = hkdf(masterKey, Buffer.alloc(0), AGENT_TO_APP_INFO);
  const keyID = crypto.createHash('sha256')
    .update(KEY_ID_CONTEXT)
    .update(setupSecret)
    .digest()
    .subarray(0, KEY_ID_BYTES)
    .toString('hex');
  return {
    normalizedSetupCode,
    keyID,
    appToAgentKey,
    agentToAppKey,
  };
}

function assertKey(key) {
  const material = Buffer.from(key || []);
  if (material.length !== 32) {
    const error = new Error('Invalid E2EE key length');
    error.code = 'E2EE_KEY_INVALID';
    throw error;
  }
  return material;
}

function handshakeMACKey(key, direction) {
  if (direction !== 'app_to_agent' && direction !== 'agent_to_app') {
    const error = new Error('Invalid E2EE handshake direction');
    error.code = 'E2EE_HANDSHAKE_INVALID';
    throw error;
  }
  const info = direction === 'app_to_agent'
    ? APP_TO_AGENT_HANDSHAKE_INFO
    : AGENT_TO_APP_HANDSHAKE_INFO;
  return hkdf(assertKey(key), Buffer.alloc(0), info);
}

function appendLengthPrefixed(chunks, value) {
  const bytes = Buffer.from(value, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  chunks.push(length, bytes);
}

function handshakeMACBytes(payload) {
  const fields = HANDSHAKE_FIELDS[payload?.cc_type];
  if (!fields) {
    const error = new Error('Unsupported E2EE handshake type');
    error.code = 'E2EE_HANDSHAKE_INVALID';
    throw error;
  }
  const chunks = [];
  appendLengthPrefixed(chunks, HANDSHAKE_MAC_CONTEXT);
  for (const field of fields) {
    const raw = field === 'e2ee_v' ? String(payload[field]) : payload[field];
    if (typeof raw !== 'string' || raw.length === 0) {
      const error = new Error(`Incomplete E2EE handshake field: ${field}`);
      error.code = 'E2EE_HANDSHAKE_INVALID';
      throw error;
    }
    appendLengthPrefixed(chunks, raw);
  }
  return Buffer.concat(chunks);
}

function signHandshake(payload, options) {
  const key = handshakeMACKey(options.key, options.direction);
  return {
    ...payload,
    mac: crypto.createHmac('sha256', key).update(handshakeMACBytes(payload)).digest('base64'),
  };
}

function verifyHandshake(payload, options) {
  const supplied = Buffer.from(String(payload?.mac || ''), 'base64');
  if (supplied.length !== 32) {
    const error = new Error('Invalid E2EE handshake MAC');
    error.code = 'E2EE_HANDSHAKE_AUTH_FAILED';
    throw error;
  }
  const key = handshakeMACKey(options.key, options.direction);
  const expected = crypto.createHmac('sha256', key).update(handshakeMACBytes(payload)).digest();
  if (!crypto.timingSafeEqual(supplied, expected)) {
    const error = new Error('E2EE handshake authentication failed');
    error.code = 'E2EE_HANDSHAKE_AUTH_FAILED';
    throw error;
  }
  return true;
}

function textAADBytes({ e2eeV = E2EE_VERSION, keyID, messageID, sender, recipient, fieldContext }) {
  const fields = [
    TEXT_AAD_CONTEXT,
    String(e2eeV),
    keyID,
    messageID,
    sender,
    recipient,
    fieldContext,
  ];
  if (fields.some(value => typeof value !== 'string' || value.length === 0)) {
    const error = new Error('Incomplete E2EE text-field AAD');
    error.code = 'E2EE_AAD_INVALID';
    throw error;
  }
  return Buffer.from(fields.join('\0'), 'utf8');
}

function encryptText(text, options) {
  if (typeof text !== 'string') {
    const error = new Error('E2EE text field must be a string');
    error.code = 'E2EE_TEXT_INVALID';
    throw error;
  }
  const key = assertKey(options.key);
  const nonce = options.nonce ? Buffer.from(options.nonce) : crypto.randomBytes(NONCE_BYTES);
  if (nonce.length !== NONCE_BYTES) {
    const error = new Error('Invalid E2EE nonce length');
    error.code = 'E2EE_NONCE_INVALID';
    throw error;
  }
  const messageID = options.messageID || crypto.randomUUID();
  const aad = textAADBytes({
    keyID: options.keyID,
    messageID,
    sender: options.sender,
    recipient: options.recipient,
    fieldContext: options.fieldContext,
  });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(text, 'utf8')), cipher.final()]);
  return {
    e2ee_v: E2EE_VERSION,
    key_id: options.keyID,
    message_id: messageID,
    nonce: nonce.toString('base64'),
    ciphertext: Buffer.concat([ciphertext, cipher.getAuthTag()]).toString('base64'),
  };
}

function validateTextEnvelope(envelope) {
  const expected = ['e2ee_v', 'key_id', 'message_id', 'nonce', 'ciphertext'];
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)
      || Object.keys(envelope).length !== expected.length
      || expected.some(field => !Object.prototype.hasOwnProperty.call(envelope, field))
      || envelope.e2ee_v !== E2EE_VERSION
      || typeof envelope.key_id !== 'string' || envelope.key_id.length === 0
      || typeof envelope.message_id !== 'string' || envelope.message_id.length === 0
      || typeof envelope.nonce !== 'string' || envelope.nonce.length === 0
      || typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length === 0) {
    const error = new Error('Malformed E2EE text envelope');
    error.code = 'E2EE_ENVELOPE_INVALID';
    throw error;
  }
  const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  if (!base64Pattern.test(envelope.nonce) || !base64Pattern.test(envelope.ciphertext)) {
    const error = new Error('Malformed E2EE text ciphertext encoding');
    error.code = 'E2EE_CIPHERTEXT_INVALID';
    throw error;
  }
  const nonce = Buffer.from(envelope.nonce, 'base64');
  const combined = Buffer.from(envelope.ciphertext, 'base64');
  if (nonce.length !== NONCE_BYTES || combined.length <= TAG_BYTES) {
    const error = new Error('Malformed E2EE text ciphertext');
    error.code = 'E2EE_CIPHERTEXT_INVALID';
    throw error;
  }
  return envelope.key_id;
}

function decryptText(envelope, options) {
  validateTextEnvelope(envelope);
  const key = assertKey(options.key);
  const nonce = Buffer.from(String(envelope.nonce || ''), 'base64');
  const combined = Buffer.from(String(envelope.ciphertext || ''), 'base64');
  const aad = textAADBytes({
    e2eeV: envelope.e2ee_v,
    keyID: envelope.key_id,
    messageID: envelope.message_id,
    sender: options.sender,
    recipient: options.recipient,
    fieldContext: options.fieldContext,
  });
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(combined.subarray(combined.length - TAG_BYTES));
    return Buffer.concat([
      decipher.update(combined.subarray(0, combined.length - TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  } catch (cause) {
    const error = new Error('E2EE text authentication failed');
    error.code = 'E2EE_AUTH_FAILED';
    error.cause = cause;
    throw error;
  }
}

module.exports = {
  E2EE_VERSION,
  E2EE_CAPABILITY,
  HANDSHAKE_FIELDS,
  normalizeSetupCode,
  deriveKeys,
  handshakeMACKey,
  handshakeMACBytes,
  signHandshake,
  verifyHandshake,
  textAADBytes,
  encryptText,
  validateTextEnvelope,
  decryptText,
};
