const fs = require('fs');
const os = require('os');
const path = require('path');
const { probeSubscriptions } = require('../src/subscription-probe');
const { knownRuntimeIDs } = require('../src/runtimes');
const { acpRuntimeIDs } = require('../src/runtimes/acp-catalog');
const { codexRuntimeIDs } = require('../src/runtimes/codex');

const privateFields = {
  accessToken: 'sk-private-access', refreshToken: 'private-refresh', email: 'private@example.test',
  cookie: 'session=private-cookie', accountUuid: 'private-account', apiKey: 'private-key',
};

function idToken(plan) {
  const claims = { ...privateFields, 'https://api.openai.com/auth': { chatgpt_plan_type: plan } };
  return 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
}

describe('local subscription metadata', () => {
  let env;
  beforeEach(() => {
    env = { HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'subscription-')) };
  });
  afterEach(() => fs.rmSync(env.HOME, { recursive: true, force: true }));

  function fixture(name, data) {
    const file = path.join(env.HOME, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return file;
  }

  async function one(runtime, options = {}) {
    const result = await probeSubscriptions(runtime, { env, ...options });
    expect(result).toMatchObject({ version: 1, kind: 'subscription' });
    expect(result.subscriptions).toHaveLength(1);
    const json = JSON.stringify(result);
    for (const secret of [...Object.values(privateFields), env.HOME, 'header.', '.signature']) {
      expect(json).not.toContain(secret);
    }
    expect(json).not.toMatch(/accessToken|refreshToken|id_token|cookie|email|tokens|model_usage|records|cost|quota/);
    return result.subscriptions[0];
  }

  test('Claude OAuth credentials expose only an allowlisted plan and leave the file unchanged', async () => {
    env.CLAUDE_CONFIG_DIR = path.join(env.HOME, 'custom');
    const file = fixture('custom/.credentials.json', { claudeAiOauth: { ...privateFields, subscriptionType: 'Max' } });
    const before = fs.readFileSync(file, 'utf8');
    expect(await one('claude_code')).toEqual({
      kind: 'subscription', runtime: 'claude_code', status: 'available', queryable: true,
      auth_mode: 'oauth', plan: 'max', source: 'claude_credentials', reason: null,
    });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  test('Claude account metadata can identify login without asserting a plan', async () => {
    fixture('.claude.json', { oauthAccount: privateFields });
    expect(await one('claude_code')).toMatchObject({
      auth_mode: 'oauth', source: 'claude_account', plan: null, reason: 'plan_unknown', queryable: false,
    });
    fixture('.claude/.credentials.json', { claudeAiOauth: { accessToken: privateFields.accessToken } });
    fixture('.claude.json', { oauthAccount: { ...privateFields, subscriptionType: 'pro' } });
    expect(await one('claude_code')).toMatchObject({ auth_mode: 'oauth', plan: 'pro' });
  });

  test('Claude environment credentials never trigger disk reads or imply a paid plan', async () => {
    const read = jest.fn();
    env.ANTHROPIC_API_KEY = privateFields.apiKey;
    expect(await one('claude_code', { read })).toMatchObject({
      status: 'unavailable', auth_mode: 'api_key', source: 'environment', queryable: false, plan: null,
    });
    delete env.ANTHROPIC_API_KEY;
    env.CLAUDE_CODE_OAUTH_TOKEN = privateFields.accessToken;
    expect(await one('claude_code', { read })).toMatchObject({ auth_mode: 'oauth', plan: null });
    expect(read).not.toHaveBeenCalled();
  });

  test('a plan alone does not identify the Codex login method', async () => {
    fixture('.codex/auth.json', { planType: 'free' });
    expect(await one('codex')).toMatchObject({ plan: 'free', auth_mode: null, queryable: true });
    fixture('.codex/auth.json', { tokens: { id_token: 'header.invalid.signature' } });
    expect(await one('codex')).toMatchObject({ plan: null, auth_mode: 'oauth', queryable: false });
  });

  test('Codex uses explicit plan metadata or an isolated ID-token claim, never the token itself', async () => {
    env.CODEX_HOME = path.join(env.HOME, 'custom');
    const tokens = { id_token: idToken('plus'), access_token: privateFields.accessToken, refresh_token: privateFields.refreshToken };
    fixture('custom/auth.json', { auth_mode: 'chatgpt', tokens, account: { ...privateFields, plan_type: 'team' } });
    expect(await one('codex')).toMatchObject({ auth_mode: 'oauth', source: 'codex_auth', plan: 'team' });
    fixture('custom/auth.json', { tokens });
    expect(await one('codex_cli_direct')).toMatchObject({ auth_mode: 'oauth', plan: 'plus' });
    fixture('custom/auth.json', { OPENAI_API_KEY: privateFields.apiKey, tokens, plan: 'pro' });
    expect(await one('codex')).toMatchObject({ auth_mode: 'api_key', plan: null, queryable: false });
  });

  test.each([...Object.values(privateFields), idToken('pro'), 0, ['plus'], { plan: 'pro' }])(
    'rejects non-plan values in otherwise trusted fields (%#)', async value => {
      fixture('.claude/.credentials.json', { claudeAiOauth: { ...privateFields, subscriptionType: value } });
      fixture('.codex/auth.json', { auth_mode: 'chatgpt', plan: value, tokens: { id_token: idToken(value) } });
      for (const id of ['claude_code', 'codex']) {
        expect(await one(id)).toMatchObject({ status: 'unavailable', auth_mode: 'oauth', plan: null, queryable: false });
      }
    }
  );

  test('all registered IDs are covered, Codex reads once, and ACP does not probe', async () => {
    const read = jest.fn(async file => file.endsWith('auth.json')
      ? { plan_type: 'business' } : { claudeAiOauth: { subscriptionType: 'team' } });
    const { subscriptions } = await probeSubscriptions(undefined, { env, read });
    expect(subscriptions.map(row => row.runtime)).toEqual(knownRuntimeIDs());
    expect(read).toHaveBeenCalledTimes(2);
    for (const runtime of codexRuntimeIDs()) {
      expect(subscriptions).toContainEqual(expect.objectContaining({ runtime, plan: 'business', queryable: true }));
    }
    for (const runtime of acpRuntimeIDs()) {
      expect(subscriptions).toContainEqual(expect.objectContaining({
        runtime, status: 'unsupported', queryable: false, plan: null, reason: 'no_local_subscription_probe',
      }));
    }
    expect(Buffer.byteLength(JSON.stringify(subscriptions))).toBeLessThan(4096);
    read.mockClear();
    for (const runtime of ['acp', 'other', privateFields.email, null, { env }]) {
      expect(await one(runtime, { read })).toMatchObject({ status: 'unsupported', plan: null, queryable: false });
    }
    expect(read).not.toHaveBeenCalled();
  });

  test('missing, malformed, oversized and linked files fail closed', async () => {
    const missing = { status: 'unavailable', reason: 'metadata_unavailable', auth_mode: null, plan: null };
    expect(await one('claude_code')).toMatchObject(missing);
    expect(await one('codex')).toMatchObject(missing);
    fixture('.codex/auth.json', '{invalid ' + privateFields.accessToken);
    expect(await one('codex')).toMatchObject(missing);
    fixture('.codex/auth.json', { plan: 'pro', data: 'x'.repeat(1024 * 1024) });
    expect(await one('codex')).toMatchObject(missing);
    const target = fixture('other.json', { oauthAccount: { plan: 'pro' } });
    fs.symlinkSync(target, path.join(env.HOME, '.claude.json'));
    expect(await one('claude_code')).toMatchObject(missing);
  });

  test('a stalled read times out independently and a thrown error never becomes wire data', async () => {
    let signal;
    const read = async (file, abortSignal) => {
      if (file.endsWith('auth.json')) return { plan: 'plus' };
      signal = abortSignal;
      return new Promise(() => {});
    };
    const { subscriptions } = await probeSubscriptions(undefined, { env, read, timeoutMs: 20 });
    expect(signal.aborted).toBe(true);
    expect(subscriptions.find(row => row.runtime === 'claude_code')).toMatchObject({
      status: 'timeout', queryable: false, plan: null, reason: 'probe_timeout',
    });
    expect(subscriptions.find(row => row.runtime === 'codex')).toMatchObject({ status: 'available', plan: 'plus' });
    expect(await one('codex', { read: async () => { throw new Error(privateFields.email); } }))
      .toMatchObject({ status: 'unavailable', plan: null });
  });
});
