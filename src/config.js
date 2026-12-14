const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { runtimeManifest, capabilityMap, AGENT_CAPABILITIES } = require('./runtime-manifest');
const { getDefaultRuntime } = require('./runtimes');
const { SeqStore } = require('./seq-store');
const { withStateFileLock } = require('./state-file-lock');

const CHATCC_DIR = path.join(os.homedir(), '.chatcc');
const PAIRED_CLIENTS_LOCK_DIR = path.join(CHATCC_DIR, '.paired-clients-state-lock');
const CREDENTIALS_FILE = path.join(CHATCC_DIR, 'credentials.json');
const PAIRED_CLIENT_FILE = path.join(CHATCC_DIR, 'paired-client.json');
const PAIRED_CLIENTS_FILE = path.join(CHATCC_DIR, 'paired-clients.json');
const SEQ_FILE = path.join(CHATCC_DIR, 'seq.json');
const LEGACY_PROVISION_FILE = path.join(CHATCC_DIR, 'pair-provision.json');
const LEGACY_PROVISION_STAGING_DIR = path.join(CHATCC_DIR, 'pair-provision-staging');
const E2EE_KEYS_FILE = path.join(CHATCC_DIR, 'e2ee-keys.json');
const E2EE_SECURITY_FILE = path.join(CHATCC_DIR, 'e2ee-security.json');
function buildHttpTrigger(env) {
  return env ? `https://${env}.service.tcloudbase.com` : '';
}

function getHostname() {
  return os.hostname();
}

function agentRuntimePayload() {
  const runtime = getDefaultRuntime();
  const capabilities = runtime.capabilities?.() || {};
  const manifest = runtimeManifest(capabilities);
  return {
    agent_version: manifest.version,
    protocol_version: manifest.protocol_version,
    min_protocol_version: manifest.min_protocol_version,
    capabilities: capabilityMap(capabilities),
    capability_list: AGENT_CAPABILITIES,
    manifest,
  };
}

function readCachedCredentials() {
  if (!fs.existsSync(CREDENTIALS_FILE)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf-8'));
    if (data.provision_transaction_id) return null;
    if (data.expires_at && Date.now() < new Date(data.expires_at).getTime() - 86400000) {
      return data;
    }
  } catch (e) {}
  return null;
}

function readRawCredentials() {
  if (!fs.existsSync(CREDENTIALS_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf-8'));
  } catch {
    return null;
  }
}

function saveSecure(filePath, data) {
  if (!fs.existsSync(CHATCC_DIR)) fs.mkdirSync(CHATCC_DIR, { recursive: true, mode: 0o700 });
  const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  const fd = fs.openSync(filePath, 'w', 0o600);
  fs.writeFileSync(fd, content, 'utf-8');
  fs.closeSync(fd);
}

function saveCredentials(data) {
  const current = readRawCredentials();
  saveSecure(CREDENTIALS_FILE, {
    ...data,
    ...(current?.seq_domain_id && !data.seq_domain_id
      ? { seq_domain_id: current.seq_domain_id }
      : {}),
  });
}

function syncDirectory(io, dir) {
  let fd = null;
  try {
    fd = io.openSync(dir, 'r');
    io.fsyncSync(fd);
  } catch (error) {
    if (!['EINVAL', 'EISDIR', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error;
  } finally {
    if (fd !== null) {
      try { io.closeSync(fd); } catch {}
    }
  }
}

function writeSecureAtomic(filePath, data, io = fs) {
  const dir = path.dirname(filePath);
  if (!io.existsSync(dir)) {
    io.mkdirSync(dir, { recursive: true, mode: 0o700 });
    syncDirectory(io, dir);
    syncDirectory(io, path.dirname(dir));
  }
  const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  const tmp = filePath + '.tmp';
  let fd = null;
  try {
    fd = io.openSync(tmp, 'w', 0o600);
    io.writeFileSync(fd, content, 'utf-8');
    io.fsyncSync(fd);
    io.closeSync(fd);
    fd = null;
    io.renameSync(tmp, filePath);
    syncDirectory(io, dir);
  } catch (error) {
    if (fd !== null) {
      try { io.closeSync(fd); } catch {}
    }
    try { io.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function readCredentialsFile(filePath, io = fs) {
  if (!io.existsSync(filePath)) return null;
  try {
    return JSON.parse(io.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function localIdentityContext(credentialsFile, io = fs, evidenceFiles = null) {
  const credentialsExist = io.existsSync(credentialsFile);
  const current = readCredentialsFile(credentialsFile, io);
  if (credentialsExist && !current) {
    const error = new Error(
      'Existing Agent credentials are unreadable; reset and re-pair before provisioning sequence state'
    );
    error.code = 'AGENT_IDENTITY_STATE_CORRUPT';
    throw error;
  }
  if (current?.provision_transaction_id) {
    const error = new Error(
      'Legacy provisional Agent credentials cannot be activated. Reset and pair again.'
    );
    error.code = 'AGENT_IDENTITY_REPAIR_REQUIRED';
    throw error;
  }

  const stateDir = path.dirname(credentialsFile);
  const activationEvidenceFiles = evidenceFiles || [
    path.join(stateDir, 'paired-clients.json'),
    path.join(stateDir, 'paired-client.json'),
    path.join(stateDir, 'sessions.json'),
  ];
  if (!credentialsExist && activationEvidenceFiles.some(file => io.existsSync(file))) {
    const error = new Error(
      'Existing Agent pairing or session state has no readable identity; reset and re-pair before provisioning sequence state'
    );
    error.code = 'AGENT_IDENTITY_STATE_CORRUPT';
    throw error;
  }
  return { current, credentialsExist };
}

function assertActiveSequenceState(options = {}) {
  const credentialsFile = options.credentialsFile || CREDENTIALS_FILE;
  const seqFilePath = options.seqFilePath || path.join(path.dirname(credentialsFile), 'seq.json');
  const io = options.fs || fs;
  const { current } = localIdentityContext(
    credentialsFile,
    io,
    options.activationEvidenceFiles
  );
  const activeIdentity = typeof current?.agent_im_user_id === 'string'
    ? current.agent_im_user_id.trim()
    : '';
  if (!activeIdentity) return true;
  if (SeqStore.inspect(seqFilePath, activeIdentity, { fs: io }).recoverable) {
    return true;
  }
  const error = new Error(
    'Sequence state for this Agent identity is missing or corrupt. '
    + 'Delete the old server in the App, then run "chatcc reset --yes" and "chatcc pair".'
  );
  error.code = 'AGENT_IDENTITY_REPAIR_REQUIRED';
  throw error;
}

function provisionCredentials(data, options = {}) {
  const credentialsFile = options.credentialsFile || CREDENTIALS_FILE;
  const seqFilePath = options.seqFilePath || path.join(path.dirname(credentialsFile), 'seq.json');
  const io = options.fs || fs;
  const identity = typeof data?.agent_im_user_id === 'string'
    ? data.agent_im_user_id.trim()
    : '';
  if (!identity) {
    const error = new Error('Pairing response did not include agent_im_user_id');
    error.code = 'AGENT_IDENTITY_PROVISION_FAILED';
    throw error;
  }

  const current = localIdentityContext(
    credentialsFile,
    io,
    options.activationEvidenceFiles
  ).current;
  const currentIdentity = typeof current?.agent_im_user_id === 'string'
    ? current.agent_im_user_id.trim()
    : '';
  if (currentIdentity && currentIdentity !== identity) {
    const error = new Error(
      'Refusing to replace an existing Agent identity automatically. '
      + 'Delete the old server in the App, then run "chatcc reset --yes" before pairing again.'
    );
    error.code = 'AGENT_IDENTITY_REPAIR_REQUIRED';
    throw error;
  }
  const seqResult = SeqStore.provision(seqFilePath, identity, {
    fs: io,
    blockSize: options.blockSize,
    activeIdentity: currentIdentity,
  });

  try {
    writeSecureAtomic(credentialsFile, {
      ...data,
      seq_domain_id: identity,
    }, io);
  } catch (cause) {
    const error = new Error(`Unable to commit Agent identity: ${cause.message}`);
    error.code = 'AGENT_IDENTITY_PROVISION_FAILED';
    error.cause = cause;
    throw error;
  }

  return {
    identity,
    seq_status: seqResult.status,
  };
}

function removeLegacyProvisionArtifacts(options = {}) {
  const io = options.fs || fs;
  const pendingFile = options.pendingFile || LEGACY_PROVISION_FILE;
  const stagingDir = options.stagingDir || LEGACY_PROVISION_STAGING_DIR;
  try {
    if (io.existsSync(pendingFile)) io.unlinkSync(pendingFile);
  } catch {}
  try {
    if (io.existsSync(stagingDir)) io.rmSync(stagingDir, { recursive: true, force: true });
  } catch {}
}

async function pairWithSetupCode(input, dependencies = {}, options = {}) {
  // validateSetupCode consumes the code and creates a fresh cloud identity.
  // Expired credentials still own a local identity; reject before that commit.
  const provisionOptions = options.provisionOptions || {};
  const credentialsFile = provisionOptions.credentialsFile || CREDENTIALS_FILE;
  const { credentialsExist } = localIdentityContext(
    credentialsFile,
    provisionOptions.fs || fs,
    provisionOptions.activationEvidenceFiles
  );
  if (credentialsExist) {
    const error = new Error(
      'Existing Agent credentials were found. Run "chatcc pair" to add a client to this identity. '
      + 'To replace it, delete the old server in the App, then run "chatcc reset --yes" and "chatcc pair".'
    );
    error.code = 'AGENT_IDENTITY_REPAIR_REQUIRED';
    throw error;
  }
  const call = dependencies.callCloudFunction || callCloudFunction;
  const commitCredentials = dependencies.provisionCredentials || provisionCredentials;
  const rememberClient = dependencies.addPairedClient || addPairedClient;
  const stageE2EEPairing = dependencies.stageE2EEPairing
    || ((clientID, setupCode) => {
      const { E2EEKeyStore } = require('./e2ee-key-store');
      const credentialsFile = options.provisionOptions?.credentialsFile || CREDENTIALS_FILE;
      const keyStoreFile = options.e2eeKeysFile
        || path.join(path.dirname(credentialsFile), 'e2ee-keys.json');
      return new E2EEKeyStore(keyStoreFile).stagePairing(clientID, setupCode);
    });
  const result = await call('validateSetupCode', {
    setup_code: input.setupCode,
    agent_hostname: input.agentHostname || getHostname(),
    agent_os: input.agentOS || `${os.type()} ${os.release()}`,
    // A new Setup Code creates a new IM identity and therefore a fresh Seq
    // domain. This is normal first-time pairing, not identity replacement.
    seq_identity_mode: 'fresh',
  }, input.tcbEnv);

  if (result?.code !== 'OK') {
    const error = new Error(result?.message || result?.code || 'Setup Code validation failed');
    error.code = result?.code || 'PAIRING_FAILED';
    error.response = result;
    throw error;
  }

  const data = result.data || {};
  try {
    commitCredentials({
      agent_im_user_id: data.agent_im_user_id,
      agent_im_user_sig: data.agent_im_user_sig,
      sdk_app_id: data.sdk_app_id,
      tcb_env: input.tcbEnv,
      renew_token: data.renew_token,
      expires_at: data.expires_at,
    }, options.provisionOptions || {});
    rememberClient(data.paired_client_id, 'owner', data.paired_client_info || {});
  } catch (cause) {
    const error = new Error(
      'Cloud pairing succeeded, but the Agent could not save its local state. '
      + 'Delete the server that appeared in the App, then run "chatcc reset --yes" '
      + 'and "chatcc pair" with a new Setup Code. '
      + `Local error code: ${cause?.code || 'UNKNOWN'}.`
    );
    error.code = cause?.code === 'AGENT_IDENTITY_REPAIR_REQUIRED'
      ? cause.code
      : 'PAIR_LOCAL_COMMIT_FAILED';
    error.cause = cause;
    error.cloudCommitted = true;
    throw error;
  }
  try {
    stageE2EEPairing(data.paired_client_id, input.setupCode);
  } catch (cause) {
    console.warn(
      `[E2EE] Pairing completed without text encryption client=${data.paired_client_id} `
      + `code=${cause.code || cause.message}`
    );
  }
  removeLegacyProvisionArtifacts(options.legacyProvisionOptions || {});

  return {
    sdkAppID: data.sdk_app_id,
    agentUserID: data.agent_im_user_id,
    userSig: data.agent_im_user_sig,
    pairedClientID: data.paired_client_id,
    mode: 'setup',
  };
}

async function claimE2EEKey(generationID, clientID, dependencies = {}) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(generationID || ''))
      || !String(clientID || '').trim()) {
    const error = new Error('Valid E2EE generation and paired client are required');
    error.code = 'E2EE_BOOTSTRAP_REQUEST_INVALID';
    throw error;
  }
  const credentials = dependencies.credentials || readRawCredentials();
  const call = dependencies.callCloudFunction || callCloudFunction;
  if (!credentials?.agent_im_user_id || !credentials?.renew_token || !credentials?.tcb_env) {
    const error = new Error('Active Agent credentials are required to claim an E2EE key');
    error.code = 'E2EE_AGENT_CREDENTIALS_MISSING';
    throw error;
  }
  const result = await call('claimE2EEKey', {
    agent_im_user_id: credentials.agent_im_user_id,
    renew_token: credentials.renew_token,
    generation_id: generationID,
    client_id: clientID,
  }, credentials.tcb_env);
  if (result?.code !== 'OK'
      || !/^CC-[A-Z2-9]{32}$/.test(result?.data?.key_seed || '')
      || result.data.generation_id !== generationID
      || !result.data.expires_at
      || new Date(result.data.expires_at).getTime() <= Date.now()) {
    const error = new Error('E2EE key claim failed');
    error.code = result?.code && result.code !== 'OK'
      ? result.code
      : 'E2EE_BOOTSTRAP_INVALID_RESPONSE';
    throw error;
  }
  return {
    generationID,
    keySeed: result.data.key_seed,
    expiresAt: result.data.expires_at || null,
  };
}

function callCloudFunction(action, params, env) {
  return new Promise((resolve, reject) => {
    if (!env) {
      return reject(new Error('Cloud environment not specified. Setup Code should contain @tcb_env.'));
    }
    const httpTrigger = buildHttpTrigger(env);

    const postData = JSON.stringify({ type: action, ...params });
    const url = new URL(httpTrigger + '/index');

    // traceId 贯穿到云函数：有当前请求上下文就带 X-Trace-Id 头，便于跨层关联
    const traceId = require('./trace').getTraceId();
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(postData),
    };
    if (traceId) headers['X-Trace-Id'] = traceId;

    const options = {
      hostname: url.hostname,
      port: 443,
      path: url.pathname,
      method: 'POST',
      headers,
    };

    const req = require('https').request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          const result = JSON.parse(body);
          resolve(result);
        } catch (e) {
          const error = new Error('Invalid cloud response');
          error.code = 'CLOUD_RESPONSE_INVALID';
          error.httpStatus = Number(res.statusCode || 0);
          error.responseBytes = Buffer.byteLength(body);
          reject(error);
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(10000, () => { req.destroy(); reject(new Error('Request timeout')); });
    req.write(postData);
    req.end();
  });
}

function promptInput(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let settled = false;
    rl.question(question, (answer) => {
      settled = true;
      rl.close();
      resolve(answer.trim());
    });
    rl.on('close', () => {
      if (!settled) resolve(null);
    });
  });
}

async function promptSetupCode() {
  console.log('');
  console.log('  请先在 CCLink App 中获取 Setup Code。');
  console.log('  App → 服务器 → 添加服务器 → 生成 Setup Code');
  console.log('');

  for (let i = 0; i < 3; i++) {
    const input = await promptInput('  Enter Setup Code: ');
    if (input === null) return null;
    if (!input) continue;

    if (!input.startsWith('CC-') || input.length < 6) {
      console.log('  ✗ 无效格式，Setup Code 应以 CC- 开头');
      continue;
    }

    // Parse CC-XXXX@tcb_env — tcb_env tells agent which cloud function to call
    const atIdx = input.indexOf('@');
    if (atIdx === -1) {
      console.log('  ✗ 无效格式，Setup Code 应包含环境信息（CC-XXXX@tcb_env）');
      continue;
    }
    const setupCode = input.slice(0, atIdx);
    const tcbEnv = input.slice(atIdx + 1);

    // L3: validate cloud env id before building the trigger URL
    if (!/^[a-z0-9-]+$/.test(tcbEnv)) {
      console.log('  ✗ 无效格式，环境信息只能包含小写字母、数字和连字符');
      continue;
    }

    console.log('  验证中...');
    try {
      const result = await pairWithSetupCode({
        setupCode,
        tcbEnv,
        agentHostname: getHostname(),
        agentOS: os.type() + ' ' + os.release(),
      });
      console.log('  ✓ 验证成功！');
      return result;
    } catch (e) {
      console.log('  ✗ ' + e.message);
    }
  }

  return null;
}

async function loadConfig() {
  if (readRawCredentials()?.provision_transaction_id) {
    const error = new Error(
      'Legacy two-stage pairing state was found. '
      + 'Delete the old server in the App, then run "chatcc reset --yes" and "chatcc pair".'
    );
    error.code = 'AGENT_IDENTITY_REPAIR_REQUIRED';
    throw error;
  }

  // `chatcc pair` runs index.js with --setup. In this mode the user's explicit
  // intent is to enter a fresh Setup Code, even if old Agent credentials still
  // exist locally. Never satisfy --setup from cached credentials, otherwise the
  // CLI prints a false "Pairing saved" while paired-clients.json remains empty.
  if (process.argv.includes('--setup')) {
    const setupConfig = await promptSetupCode();
    if (setupConfig) return setupConfig;
    throw new Error('Pairing failed. Please run "chatcc pair" again with a fresh Setup Code.');
  }

  // 1. Cached credentials from previous pairing/setup
  const cached = readCachedCredentials();
  if (cached) {
    const pairedClientIDs = await syncPairedClientsFromCloud(cached.agent_im_user_id, cached);
    return {
      sdkAppID: cached.sdk_app_id,
      agentUserID: cached.agent_im_user_id,
      userSig: cached.agent_im_user_sig,
      pairedClientIDs,
      mode: 'paired',
      tcbEnv: cached.tcb_env,
    };
  }

  // 2. Prompt for Setup Code (interactive only)
  if (!process.argv.includes('--daemon')) {
    const setupConfig = await promptSetupCode();
    if (setupConfig) return setupConfig;
  }

  if (process.argv.includes('--daemon')) {
    throw new Error('No credentials found. Run "chatcc pair" first to enter Setup Code.');
  }
  throw new Error('No credentials found.');
}

function savePairedClientsUnlocked(clients) {
  writeSecureAtomic(PAIRED_CLIENTS_FILE, { clients });
}

function savePairedClients(clients) {
  return withStateFileLock(PAIRED_CLIENTS_LOCK_DIR, () => savePairedClientsUnlocked(clients));
}

function normalizePairedClientFromCloud(client) {
  return {
    client_id: client.client_id,
    paired_at: client.paired_at || new Date().toISOString(),
    role: client.role || 'owner',
    user_id: client.user_id || '',
    device_id: client.device_id || '',
    device_name: client.device_name || '',
    platform: client.platform || '',
    os: client.os || '',
  };
}

function readPairedClients() {
  // 1. Try new format
  if (fs.existsSync(PAIRED_CLIENTS_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(PAIRED_CLIENTS_FILE, 'utf-8'));
      if (Array.isArray(data.clients)) return data.clients;
    } catch {}
  }

  // 2. Migrate from old single-client format
  if (fs.existsSync(PAIRED_CLIENT_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(PAIRED_CLIENT_FILE, 'utf-8'));
      if (data.client_id) {
        const clients = [{ client_id: data.client_id, paired_at: data.paired_at || new Date().toISOString(), role: 'owner' }];
        savePairedClients(clients);
        console.log(`[Config] Migrated paired-client.json → paired-clients.json (${data.client_id})`);
        return clients;
      }
    } catch {}
  }

  return [];
}

function addPairedClient(clientID, role = 'owner', info = {}) {
  return withStateFileLock(PAIRED_CLIENTS_LOCK_DIR, () => {
    const clients = readPairedClients();
    const existingIndex = clients.findIndex(c => c.client_id === clientID);
    const cleanInfo = {
      user_id: info.user_id || '',
      device_id: info.device_id || '',
      device_name: info.device_name || '',
      platform: info.platform || '',
      os: info.os || '',
    };
    if (existingIndex !== -1) {
      const { e2ee_policy: _oldPolicy, e2ee_ever_verified: _oldVerified, ...existing } = clients[existingIndex];
      clients[existingIndex] = {
        ...existing,
        role: 'owner',
        ...Object.fromEntries(Object.entries(cleanInfo).filter(([, value]) => value)),
      };
      savePairedClientsUnlocked(clients);
      return clients;
    }
    const entry = { client_id: clientID, paired_at: new Date().toISOString(), role: 'owner', ...cleanInfo };
    clients.push(entry);
    savePairedClientsUnlocked(clients);
    return clients;
  });
}

function removePairedClient(clientID, options = {}) {
  const filtered = withStateFileLock(PAIRED_CLIENTS_LOCK_DIR, () => {
    const clients = readPairedClients();
    const filtered = clients.filter(c => c.client_id !== clientID);
    if (filtered.length !== clients.length) savePairedClientsUnlocked(filtered);
    return filtered;
  });
  const removeE2EEClient = options.removeE2EEClient
    || (id => require('./e2ee-key-store').getDefaultE2EEKeyStore().removeClient(id));
  try { removeE2EEClient(clientID); } catch (cause) {
    console.warn(`[E2EE] Client key cleanup failed after canonical revocation client=${clientID} code=${cause.code || cause.message}`);
  }
  return filtered;
}

async function revokePairedClientFromCloud(clientID, deps = {}) {
  const call = deps.callCloudFunction || callCloudFunction;
  const readCredentials = deps.readCachedCredentials || readCachedCredentials;
  if (!clientID) return false;
  const credentials = readCredentials();
  if (!credentials?.agent_im_user_id || !credentials?.renew_token || !credentials?.tcb_env) return false;

  const result = await call('agentUnpairClient', {
    agent_im_user_id: credentials.agent_im_user_id,
    renew_token: credentials.renew_token,
    target_client_id: clientID,
    all_clients: false,
  }, credentials.tcb_env);

  if (result.code === 'OK') return true;
  if (result.code === 'CLIENT_NOT_FOUND') return true;
  throw new Error(result.message || result.code || 'agentUnpairClient failed');
}

async function syncPairedClientsFromCloud(agentUserID, credentials, deps = {}) {
  const call = deps.callCloudFunction || callCloudFunction;
  const save = deps.savePairedClients || savePairedClients;
  const readLocal = deps.readPairedClients || readPairedClients;
  const keyStore = deps.e2eeKeyStore || require('./e2ee-key-store').getDefaultE2EEKeyStore();
  if (!agentUserID || !credentials?.renew_token || !credentials?.tcb_env) return [];

  try {
    const result = await call('agentPairings', {
      agent_im_user_id: agentUserID,
      renew_token: credentials.renew_token,
    }, credentials.tcb_env);
    if (result.code !== 'OK' || !Array.isArray(result.data?.clients)) {
      console.log(`[PairingSync] Canonical sync rejected code=${result.code || 'INVALID_RESPONSE'}`);
      return [];
    }
    return withStateFileLock(PAIRED_CLIENTS_LOCK_DIR, () => {
      const previous = readLocal();
      const clients = result.data.clients
        .filter(client => client && client.client_id)
        .map(normalizePairedClientFromCloud);
      const nextIDs = new Set(clients.map(client => client.client_id));
      const removed = previous.filter(client => !nextIDs.has(client.client_id));
      try {
        save(clients);
      } catch (error) {
        console.log(`[PairingSync] Canonical clients loaded but local cache save failed: ${error.message}`);
      }
      const cleanupErrors = [];
      for (const client of removed) {
        try { keyStore.removeClient(client.client_id); } catch (error) {
          cleanupErrors.push(`${client.client_id}:${error.code || error.message}`);
        }
      }
      if (cleanupErrors.length > 0) {
        console.log(`[PairingSync] E2EE cleanup pending: ${cleanupErrors.join(', ')}`);
      }
      return clients;
    });
  } catch (e) {
    console.log('[PairingSync] Canonical sync failed; refusing local-cache authorization:', e.message);
    return [];
  }
}

async function sendAgentPresence(agentUserID, status = 'online', deps = {}) {
  const call = deps.callCloudFunction || callCloudFunction;
  const readCredentials = deps.readCachedCredentials || readCachedCredentials;
  const credentials = deps.credentials || readCredentials();
  if (!agentUserID || !credentials?.renew_token || !credentials?.tcb_env) return false;

  const result = await call('agentPresence', {
    agent_im_user_id: agentUserID,
    renew_token: credentials.renew_token,
    status,
    ...agentRuntimePayload(),
  }, credentials.tcb_env);

  if (result.code === 'OK') return true;
  throw new Error(result.message || result.code || 'agentPresence failed');
}

async function renewAgentNow(agentUserID) {
  const cached = readCachedCredentials();
  if (!cached) throw new Error('No cached credentials');

  const result = await callCloudFunction('renewAgent', {
    agent_im_user_id: agentUserID,
    renew_token: cached.renew_token,
    ...agentRuntimePayload(),
  }, cached.tcb_env);

  if (result.code === 'OK') {
    saveCredentials({
      agent_im_user_id: agentUserID,
      agent_im_user_sig: result.data.agent_user_sig,
      sdk_app_id: cached.sdk_app_id,
      tcb_env: cached.tcb_env,
      renew_token: result.data.renew_token || cached.renew_token,
      expires_at: result.data.expires_at,
    });
    return true;
  }
  throw new Error(result.message || result.code);
}

// Try to renew credentials from raw file (bypasses the 1-day threshold check).
// Used by daemon start to attempt renewal before asking user to re-pair.
// Validate agent existence against cloud function.
// Returns true if agent is still valid, false if deleted/invalid.
async function validateAgentExists() {
  if (!fs.existsSync(CREDENTIALS_FILE)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf-8'));
    if (!data.agent_im_user_id || !data.tcb_env) return false;

    const result = await callCloudFunction('renewAgent', {
      agent_im_user_id: data.agent_im_user_id,
      renew_token: data.renew_token,
      ...agentRuntimePayload(),
    }, data.tcb_env);

    if (result.code === 'OK') {
      // Agent is valid, also refresh credentials
      saveCredentials({
        agent_im_user_id: data.agent_im_user_id,
        agent_im_user_sig: result.data.agent_user_sig,
        sdk_app_id: data.sdk_app_id,
        tcb_env: data.tcb_env,
        renew_token: result.data.renew_token || data.renew_token,
        expires_at: result.data.expires_at,
      });
      return true;
    }

    // Agent deleted or invalid on server
    return false;
  } catch {}
  return false;
}

function clearLocalState() {
  const files = [
    CREDENTIALS_FILE,
    PAIRED_CLIENTS_FILE,
    PAIRED_CLIENT_FILE,
    path.join(CHATCC_DIR, 'sessions.json'),
    SEQ_FILE,
    `${SEQ_FILE}.bak`,
    `${SEQ_FILE}.guard`,
    LEGACY_PROVISION_FILE,
    E2EE_KEYS_FILE,
    E2EE_SECURITY_FILE,
  ];
  for (const f of files) {
    try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
  }
  try {
    if (fs.existsSync(LEGACY_PROVISION_STAGING_DIR)) {
      fs.rmSync(LEGACY_PROVISION_STAGING_DIR, { recursive: true, force: true });
    }
  } catch {}
}

async function tryRenewFromRaw() {
  if (!fs.existsSync(CREDENTIALS_FILE)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf-8'));
    if (!data.agent_im_user_id || !data.tcb_env) return false;

    const result = await callCloudFunction('renewAgent', {
      agent_im_user_id: data.agent_im_user_id,
      renew_token: data.renew_token,
      ...agentRuntimePayload(),
    }, data.tcb_env);

    if (result.code === 'OK') {
      saveCredentials({
        agent_im_user_id: data.agent_im_user_id,
        agent_im_user_sig: result.data.agent_user_sig,
        sdk_app_id: data.sdk_app_id,
        tcb_env: data.tcb_env,
        renew_token: result.data.renew_token || data.renew_token,
        expires_at: result.data.expires_at,
      });
      return true;
    }
  } catch {}
  return false;
}

function startRenewalTimer(agentUserID) {
  const RENEWAL_CHECK_INTERVAL = 24 * 60 * 60 * 1000;
  const RENEWAL_THRESHOLD_DAYS = 7;

  async function tryRenew() {
    const cached = readCachedCredentials();
    if (!cached) return;

    const expiresAt = new Date(cached.expires_at).getTime();
    const daysLeft = (expiresAt - Date.now()) / 86400000;

    if (daysLeft > RENEWAL_THRESHOLD_DAYS) {
      console.log(`[Renewal] Credentials OK, ${Math.ceil(daysLeft)}d remaining`);
      return;
    }

    console.log(`[Renewal] Credentials expiring in ${Math.ceil(daysLeft)}d, renewing...`);

    try {
      await renewAgentNow(agentUserID);
      console.log('[Renewal] Credentials renewed successfully');
      try {
        const matrix = await fetchVersionMatrix(cached.tcb_env);
        const protocol = matrix?.protocol || {};
        const agent = matrix?.agent || {};
        console.log('[Renewal] Version matrix',
          `agent_min=${agent.min_version || matrix?.min_agent_version || ''}`,
          `agent_latest=${agent.latest_version || matrix?.latest_agent_version || ''}`,
          `im=${protocol.im_current || agent.im_protocol_version || ''}/${protocol.im_min || agent.min_im_protocol_version || ''}`);
      } catch (e) {
        console.log('[Renewal] Version matrix check failed:', e.message);
      }
    } catch (e) {
      console.log('[Renewal] Error:', e.message);
    }
  }

  tryRenew();
  setInterval(tryRenew, RENEWAL_CHECK_INTERVAL);
}

async function validatePairedClients(
  pairedClientIDs,
  tcbEnv,
  onClientRemoved,
  agentUserID = '',
  deps = {}
) {
  if (pairedClientIDs.size === 0) return { ok: true, invalid: [] };

  let invalid = [];
  try {
    const readCredentials = deps.readCachedCredentials || readCachedCredentials;
    const call = deps.callCloudFunction || callCloudFunction;
    const removeLocalClient = deps.removePairedClient || removePairedClient;
    const credentials = readCredentials();
    if (!agentUserID || !credentials?.renew_token) {
      console.log('[Validation] Agent credentials unavailable; skipping remote validation');
      return { ok: false, invalid: [], code: 'AGENT_CREDENTIALS_UNAVAILABLE' };
    }
    const result = await call('validateClients', {
      client_ids: [...pairedClientIDs],
      agent_im_user_id: agentUserID,
      renew_token: credentials.renew_token,
    }, tcbEnv);

    if (result.code !== 'OK' || !result.data) {
      return {
        ok: false,
        invalid: [],
        code: result.code || 'INVALID_VALIDATION_RESPONSE',
      };
    }

    invalid = [...new Set(result.data.invalid || [])]
      .filter(clientID => pairedClientIDs.has(clientID));
    if (invalid.length === 0) return { ok: true, invalid: [] };

    console.log(`[Validation] Removing unpaired/deleted clients: ${invalid.join(', ')}`);
    for (const id of invalid) {
      pairedClientIDs.delete(id);
      try { removeLocalClient(id); } catch (error) {
        console.log(`[Validation] Local cache cleanup failed client=${id}: ${error.message}`);
      }
    }

    if (onClientRemoved) await onClientRemoved(invalid);
    return { ok: true, invalid };
  } catch (e) {
    console.log('[Validation] Error:', e.message);
    return {
      ok: false,
      invalid,
      code: e.code || 'CLIENT_VALIDATION_FAILED',
      error: e.message,
    };
  }
}

async function fetchVersionMatrix(tcbEnv) {
  if (!tcbEnv) return null;
  const result = await callCloudFunction('getVersion', {}, tcbEnv);
  if (result.code !== 'OK') {
    throw new Error(result.message || result.code || 'getVersion failed');
  }
  return result.data || null;
}

function startClientValidationTimer(pairedClientIDs, tcbEnv, onClientRemoved, agentUserID = '') {
  const parsedInterval = Number(process.env.CHATCC_CLIENT_VALIDATION_INTERVAL_MS || '');
  const VALIDATION_INTERVAL = Number.isFinite(parsedInterval) && parsedInterval >= 60000
    ? parsedInterval
    : 24 * 60 * 60 * 1000;

  // Startup already validates once immediately in index.js. Afterwards, daily
  // reconciliation is enough; users can restart Agent when they need an App
  // deletion to take effect immediately.
  setInterval(() => validatePairedClients(pairedClientIDs, tcbEnv, onClientRemoved, agentUserID), VALIDATION_INTERVAL);
}

module.exports = {
  loadConfig, getHostname, saveCredentials, provisionCredentials, assertActiveSequenceState,
  pairWithSetupCode, removeLegacyProvisionArtifacts, claimE2EEKey,
  callCloudFunction,
  CREDENTIALS_FILE, E2EE_KEYS_FILE, E2EE_SECURITY_FILE, startRenewalTimer, renewAgentNow,
  readPairedClients, addPairedClient, removePairedClient,
  revokePairedClientFromCloud,
  syncPairedClientsFromCloud,
  sendAgentPresence,
  tryRenewFromRaw, startClientValidationTimer, validatePairedClients,
  validateAgentExists, clearLocalState, readCachedCredentials,
  readRawCredentials, fetchVersionMatrix,
};
