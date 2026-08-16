const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  REMOTE_ERROR_CODES,
  RemoteProtocolError,
} = require('./remote-protocol');

function base64UrlDecode(value) {
  const text = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  const padding = text.length % 4 ? '='.repeat(4 - (text.length % 4)) : '';
  return Buffer.from(text + padding, 'base64');
}

function parseJsonBuffer(buffer, label) {
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch (error) {
    throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOKEN_INVALID, `Invalid token ${label}`, {
      reason: error.message,
    }, 401);
  }
}

function parseScopes(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value === 'string') return value.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
  return [];
}

function hasScope(principal, required) {
  if (!required) return true;
  const scopes = new Set(principal?.scopes || []);
  return scopes.has('*') || scopes.has('remote:*') || scopes.has(required);
}

function requireScope(principal, required) {
  if (hasScope(principal, required)) return true;
  throw new RemoteProtocolError(REMOTE_ERROR_CODES.SCOPE_DENIED, `Remote session token does not include scope: ${required}`, {
    required_scope: required,
    token_scopes: principal?.scopes || [],
  }, 403);
}

function readTokenFile(filePath) {
  if (!filePath) return '';
  try {
    return fs.readFileSync(path.resolve(filePath), 'utf8').trim();
  } catch {
    return '';
  }
}

function publicKeyFromOptions(options = {}) {
  if (options.publicKey) return options.publicKey;
  if (options.publicKeyFile) {
    try { return fs.readFileSync(path.resolve(options.publicKeyFile), 'utf8'); } catch {}
  }
  if (process.env.CHATCC_REMOTE_TOKEN_PUBLIC_KEY) return process.env.CHATCC_REMOTE_TOKEN_PUBLIC_KEY;
  if (process.env.CCLINK_STUDIO_REMOTE_TOKEN_PUBLIC_KEY) return process.env.CCLINK_STUDIO_REMOTE_TOKEN_PUBLIC_KEY;
  const keyFile = process.env.CHATCC_REMOTE_TOKEN_PUBLIC_KEY_FILE
    || process.env.CCLINK_STUDIO_REMOTE_TOKEN_PUBLIC_KEY_FILE;
  if (keyFile) {
    try { return fs.readFileSync(path.resolve(keyFile), 'utf8'); } catch {}
  }
  return '';
}

function secretFromOptions(options = {}) {
  return options.secret
    || process.env.CHATCC_REMOTE_TOKEN_SECRET
    || process.env.CCLINK_STUDIO_REMOTE_TOKEN_SECRET
    || '';
}

function verifyJwtSignature(alg, signingInput, signature, options = {}) {
  if (alg === 'none' && options.allowUnsignedToken === true) return true;
  if (alg === 'HS256') {
    const secret = secretFromOptions(options);
    if (!secret) return false;
    const expected = crypto.createHmac('sha256', secret).update(signingInput).digest();
    return expected.length === signature.length && crypto.timingSafeEqual(expected, signature);
  }
  if (alg === 'RS256' || alg === 'ES256') {
    const publicKey = publicKeyFromOptions(options);
    if (!publicKey) return false;
    const algorithm = alg === 'RS256' ? 'RSA-SHA256' : 'sha256';
    const verifier = crypto.createVerify(algorithm);
    verifier.update(signingInput);
    verifier.end();
    try {
      return verifier.verify(publicKey, signature);
    } catch {
      return false;
    }
  }
  return false;
}

function normalizeClaims(claims = {}, options = {}) {
  const now = Math.floor(Date.now() / 1000);
  if (claims.exp !== undefined && Number(claims.exp) <= now) {
    throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOKEN_EXPIRED, 'Remote session token expired', {
      exp: Number(claims.exp),
      now,
    }, 401);
  }
  if (claims.nbf !== undefined && Number(claims.nbf) > now) {
    throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOKEN_INVALID, 'Remote session token is not active yet', {
      nbf: Number(claims.nbf),
      now,
    }, 401);
  }
  const configuredAudience = options.audience
    || process.env.CHATCC_REMOTE_TOKEN_AUDIENCE
    || process.env.CCLINK_STUDIO_REMOTE_TOKEN_AUDIENCE;
  const expectedAudiences = [String(configuredAudience || 'cclink-studio-remote')];
  if (claims.aud !== undefined) {
    const audiences = Array.isArray(claims.aud) ? claims.aud.map(String) : [String(claims.aud)];
    if (!expectedAudiences.some(expected => audiences.includes(expected))) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOKEN_INVALID, 'Remote session token audience mismatch', {
        expected_audiences: expectedAudiences,
      }, 401);
    }
  }
  const workspaceRoots = Array.isArray(claims.workspace_roots)
    ? claims.workspace_roots
    : Array.isArray(claims.roots)
      ? claims.roots
      : [];
  return {
    subject: String(claims.sub || claims.session_id || claims.client_id || 'remote-session'),
    clientId: String(claims.client_id || claims.sub || 'cclink-studio-client'),
    sessionId: String(claims.session_id || claims.sid || ''),
    scopes: parseScopes(claims.scope).concat(parseScopes(claims.scopes)),
    capabilities: parseScopes(claims.capabilities),
    workspaceRoots: workspaceRoots.map(String).filter(Boolean),
    expiresAt: claims.exp ? Number(claims.exp) * 1000 : null,
    issuer: String(claims.iss || ''),
    audience: claims.aud,
    claims,
    mock: false,
  };
}

function parseMockToken(token, options = {}) {
  const parts = String(token || '').split(':');
  const clientId = parts[1] || options.mockClientId || 'cclink-studio-dev';
  let scopePart = parts[2] || options.mockScopes || 'remote:*';
  let rootPart = '';
  if (parts.length > 3) {
    rootPart = parts[parts.length - 1] || '';
    scopePart = parts.slice(2, -1).join(':') || scopePart;
  }
  const scopes = parseScopes(scopePart);
  const workspaceRoots = rootPart ? rootPart.split('|').filter(Boolean) : (options.workspaceRoots || []);
  return {
    subject: clientId,
    clientId,
    sessionId: options.mockSessionId || 'mock-remote-session',
    scopes,
    capabilities: [],
    workspaceRoots,
    expiresAt: Date.now() + 60 * 60 * 1000,
    issuer: 'mock-private-serv',
    audience: 'cclink-studio-remote',
    claims: { sub: clientId, scope: scopes, workspace_roots: workspaceRoots },
    mock: true,
  };
}

function validateRemoteSessionToken(token, options = {}) {
  const rawToken = String(token || options.token || readTokenFile(options.devTokenFile) || '').trim();
  if (!rawToken) {
    throw new RemoteProtocolError(REMOTE_ERROR_CODES.AUTH_REQUIRED, 'Remote session token is required', {}, 401);
  }

  const allowMock = options.allowMockToken === true
    || process.env.CCLINK_STUDIO_REMOTE_ALLOW_MOCK_TOKEN === '1'
  if (rawToken.startsWith('mock:')) {
    if (!allowMock) {
      throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOKEN_INVALID, 'Mock remote token is disabled', {}, 401);
    }
    return parseMockToken(rawToken, options);
  }

  const segments = rawToken.split('.');
  if (segments.length !== 3) {
    throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOKEN_INVALID, 'Remote session token must be a JWT', {}, 401);
  }
  const header = parseJsonBuffer(base64UrlDecode(segments[0]), 'header');
  const claims = parseJsonBuffer(base64UrlDecode(segments[1]), 'payload');
  const signingInput = `${segments[0]}.${segments[1]}`;
  const signature = base64UrlDecode(segments[2]);
  if (!verifyJwtSignature(header.alg, signingInput, signature, options)) {
    throw new RemoteProtocolError(REMOTE_ERROR_CODES.TOKEN_INVALID, 'Remote session token signature verification failed', {
      alg: header.alg || '',
    }, 401);
  }
  return normalizeClaims(claims, options);
}

function tokenFromHttpRequest(req, options = {}) {
  const auth = req.headers?.authorization || req.headers?.Authorization || '';
  if (String(auth).startsWith('Bearer ')) return String(auth).slice(7).trim();
  if (req.headers?.['x-cclink-studio-remote-token']) return String(req.headers['x-cclink-studio-remote-token']).trim();
  return options.devTokenFile ? readTokenFile(options.devTokenFile) : '';
}

module.exports = {
  validateRemoteSessionToken,
  tokenFromHttpRequest,
  requireScope,
  hasScope,
  parseScopes,
  readTokenFile,
  __testing: {
    base64UrlDecode,
    normalizeClaims,
    verifyJwtSignature,
    parseMockToken,
  },
};
