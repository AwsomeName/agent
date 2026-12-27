const fs = require('fs');
const os = require('os');
const path = require('path');
const { CLAUDE_CODE_RUNTIME_ID, knownRuntimeIDs } = require('./runtimes');
const { codexRuntimeIDs } = require('./runtimes/codex');

const MAX_METADATA_BYTES = 1024 * 1024;
const TIMEOUT_MS = 1000;
const CLAUDE_PLANS = ['free', 'pro', 'max', 'team', 'enterprise'];
const CODEX_PLANS = ['free', 'go', 'plus', 'pro', 'team', 'business', 'enterprise', 'edu'];

// Never forward arbitrary strings from an auth file, even from a plan field.
function planName(allowed, ...values) {
  for (const value of values) {
    if (typeof value !== 'string' || value.length > 32) continue;
    const plan = value.trim().toLowerCase();
    if (allowed.includes(plan)) return plan;
  }
  return null;
}

function present(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function unavailable(reason, status = 'unavailable') {
  return { status, queryable: false, auth_mode: null, plan: null, source: null, reason };
}

function apiKey(source) {
  return { ...unavailable('api_key_auth'), auth_mode: 'api_key', source };
}

function planMetadata(source, plan, authMode) {
  return {
    status: plan ? 'available' : 'unavailable', queryable: !!plan,
    auth_mode: authMode, source, plan, reason: plan ? null : 'plan_unknown',
  };
}

// Refuse special files and bound the actual read, even if the file grows.
async function readMetadata(file, signal) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let handle;
  try {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size > MAX_METADATA_BYTES || signal.aborted) return null;
    handle = await fs.promises.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const current = await handle.stat();
    if (!current.isFile() || current.size > MAX_METADATA_BYTES || signal.aborted) return null;
    const buffer = Buffer.alloc(current.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== buffer.length || signal.aborted) return null;
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    // Parse and filesystem exceptions can contain credentials or private paths.
    return null;
  } finally {
    await handle?.close();
  }
}

async function claudeMetadata({ env, home, read }, signal) {
  if (present(env.ANTHROPIC_API_KEY)) return apiKey('environment');
  if (present(env.CLAUDE_CODE_OAUTH_TOKEN)) return planMetadata('environment', null, 'oauth');
  const config = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const credentials = await read(path.join(config, '.credentials.json'), signal);
  const login = credentials?.claudeAiOauth;
  const plan = planName(CLAUDE_PLANS, login?.subscriptionType);
  if (plan) return planMetadata('claude_credentials', plan, 'oauth');
  if (signal.aborted) return unavailable('probe_timeout', 'timeout');

  const metadata = await read(path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'), signal);
  const account = metadata?.oauthAccount;
  if (account && typeof account === 'object' && !Array.isArray(account) && Object.keys(account).length) {
    return planMetadata('claude_account', planName(CLAUDE_PLANS, account.subscriptionType, account.plan), 'oauth');
  }
  if (present(login?.accessToken) || present(login?.refreshToken)) {
    return planMetadata('claude_credentials', null, 'oauth');
  }
  return unavailable('metadata_unavailable');
}

// A cached ID-token claim is only a local plan hint. It never grants access.
function codexClaimPlan(idToken) {
  if (typeof idToken !== 'string' || idToken.length > 65536) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return planName(CODEX_PLANS, claims?.['https://api.openai.com/auth']?.chatgpt_plan_type);
  } catch {
    return null;
  }
}

async function codexMetadata({ env, home, read }, signal) {
  const config = env.CODEX_HOME || path.join(home, '.codex');
  const auth = await read(path.join(config, 'auth.json'), signal);
  if (!auth) return unavailable('metadata_unavailable');
  if (auth.auth_mode === 'apikey' || auth.auth_mode === 'api_key'
      || (present(auth.OPENAI_API_KEY) && auth.auth_mode !== 'chatgpt')) return apiKey('codex_auth');
  const plan = planName(CODEX_PLANS, auth.plan, auth.plan_type, auth.planType, auth.chatgpt_plan_type,
    auth.account?.plan, auth.account?.plan_type, auth.account?.planType, auth.tokens?.chatgpt_plan_type)
    || codexClaimPlan(auth.tokens?.id_token);
  const oauth = auth.auth_mode === 'chatgpt' || present(auth.tokens?.id_token) || present(auth.tokens?.access_token);
  if (!plan && !oauth) return unavailable('metadata_unavailable');
  return planMetadata('codex_auth', plan, oauth ? 'oauth' : null);
}

async function boundedProbe(probe, context, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(unavailable('probe_timeout', 'timeout'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([probe(context, controller.signal), deadline]);
  } catch {
    return unavailable('metadata_unavailable');
  } finally {
    clearTimeout(timer);
  }
}

// Only the runtime selector comes from the caller. File locations, readers
// and deadlines are local Agent dependencies, never IM or HTTP parameters.
async function probeSubscriptions(runtime, options = {}) {
  const env = options.env || process.env;
  const context = { env, home: env.HOME || os.homedir(), read: options.read || readMetadata };
  const ids = knownRuntimeIDs();
  const selected = runtime === undefined ? ids : [ids.includes(runtime) || runtime === 'acp' ? runtime : null];
  const codexIDs = codexRuntimeIDs();
  const timeoutMs = Math.min(options.timeoutMs || TIMEOUT_MS, TIMEOUT_MS);
  let codex;
  const subscriptions = await Promise.all(selected.map(async id => {
    let result;
    if (id === CLAUDE_CODE_RUNTIME_ID) result = await boundedProbe(claudeMetadata, context, timeoutMs);
    else if (codexIDs.includes(id)) {
      codex ||= boundedProbe(codexMetadata, context, timeoutMs);
      result = await codex;
    } else result = unavailable('no_local_subscription_probe', 'unsupported');
    return { kind: 'subscription', runtime: id, ...result };
  }));
  return { version: 1, kind: 'subscription', subscriptions };
}

module.exports = { probeSubscriptions };
