const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const { UsageStore } = require('../src/usage-store');
const { probeSubscriptions } = require('../src/subscription-probe');
const { UsageRun } = require('../src/usage-collector');
const { ClaudeBridge } = require('../src/claude-bridge');
const { ClaudeSdkBridge } = require('../src/claude-sdk-bridge');
const { CodexBridge } = require('../src/codex-bridge');
const { createAgentMessageRouter } = require('../src/agent-message-router');
const { CCLinkStudioRemoteRuntime, createCCLinkStudioRemoteServer, __testing: { routeToAction } } = require('../src/cclink-studio-remote');
const { PERMISSION_MODES } = require('../src/constants');

function facts(store) {
  const all = new Map();
  let cursor = null, page;
  do {
    page = store.sync({ version: 1, limit: 100, cursor });
    page.records.forEach(r => all.set(r.record_id, r));
    cursor = page.next_cursor;
  } while (page.has_more);
  return [...all.values()];
}
describe('usage through production bridges and sync routes', () => {
  let dir, store, previousBin;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.homedir(), '.usage-integration-'));
    store = new UsageStore({ dir: path.join(dir, 'usage'), logger: { warn() {} } });
    previousBin = process.env.CLAUDE_CODE_BIN;
    const fixture = path.join(dir, 'claude');
    fs.copyFileSync(path.join(__dirname, 'fixtures/usage-claude-fixture.js'), fixture);
    fs.chmodSync(fixture, 0o755);
    process.env.CLAUDE_CODE_BIN = fixture;
  });
  afterEach(() => {
    if (previousBin === undefined) delete process.env.CLAUDE_CODE_BIN;
    else process.env.CLAUDE_CODE_BIN = previousBin;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('CLI stdin → control response → final stream usage → durable pull survives absent UI consumer', async () => {
    let bridge;
    const im = { sendCustomMessage: jest.fn(async (to, type, body) => {
      if (type === 'agent_tool' && body.requires_approval) {
        await bridge.resolveToolApproval(body.tool_use_id, true, 'client-a', body.session_id);
      }
    }) };
    bridge = new ClaudeBridge(im, { usageStore: store });
    await bridge.handleUserText('client-a', 'offline fixture', 'session-a', {
      cwd: dir, requestId: 'turn-cli', permissions: { defaultMode: PERMISSION_MODES.ASK_ALL },
    });
    const calls = facts(new UsageStore({ dir: store.dir })).filter(r => r.granularity === 'model_call');
    expect(calls).toHaveLength(3);
    expect(calls.reduce((n, r) => n + r.tokens.output, 0)).toBe(35);
    expect(im.sendCustomMessage.mock.calls.filter(c => c[1] === 'stream_end')).toHaveLength(1);
  });

  test('installed CLI dispatch supports health, bounded backfill and disabled history reads', () => {
    const transcript = path.join(dir, 'retained.jsonl');
    fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', timestamp: '2026-11-07T00:00:00+08:00',
      message: { id: 'cli-history', usage: { input_tokens: 6, output_tokens: 1 }, content: [{ text: 'DO_NOT_COPY' }] } }) + '\n');
    const cli = (args, enabled = '1') => {
      const result = spawnSync(process.execPath, [path.join(__dirname, '../src/cli.js'), 'usage', ...args], {
        env: { ...process.env, CHATCC_USAGE_DIR: store.dir, CHATCC_USAGE_ENABLED: enabled }, encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('DO_NOT_COPY');
      return JSON.parse(result.stdout);
    };
    expect(cli(['health']).collection_enabled).toBe(true);
    expect(cli(['backfill', '--file', transcript, '--cwd', dir]).imported).toBe(1);
    expect(cli(['backfill', '--file', transcript, '--cwd', dir], '0').disabled).toBe(true);
    const page = cli(['sync', '--limit', '1'], '0');
    expect(page.records).toHaveLength(1);
    expect(page.health.collection_enabled).toBe(false);
    expect(page.records[0].tokens).toMatchObject({ input: 6, output: null });
  });

  test('installed CLI exposes subscriptions independently of collection, with optional runtime filtering', () => {
    fs.mkdirSync(path.join(dir, '.codex'));
    fs.writeFileSync(path.join(dir, '.codex/auth.json'), JSON.stringify({
      plan_type: 'plus', email: 'private@example.test', tokens: { access_token: 'private-token' },
    }));
    const cli = (...args) => spawnSync(process.execPath, [
      path.join(__dirname, '../src/cli.js'), 'usage', 'subscriptions', ...args,
    ], {
      env: { HOME: dir, CHATCC_USAGE_DIR: store.dir, CHATCC_USAGE_ENABLED: '0', ANTHROPIC_API_KEY: 'private-key' },
      encoding: 'utf8',
    });
    const all = cli('--json');
    expect(all.status).toBe(0);
    expect(all.stdout + all.stderr).not.toMatch(/private|records|tokens|model_usage/);
    expect(JSON.parse(all.stdout)).toMatchObject({
      version: 1, kind: 'subscription', subscriptions: expect.arrayContaining([
        expect.objectContaining({ runtime: 'claude_code', auth_mode: 'api_key', plan: null }),
        expect.objectContaining({ runtime: 'codex', plan: 'plus' }),
        expect.objectContaining({ runtime: 'gemini_cli', status: 'unsupported' }),
      ]),
    });
    expect(JSON.parse(cli('--runtime', 'codex').stdout).subscriptions)
      .toEqual([expect.objectContaining({ runtime: 'codex', plan: 'plus' })]);
    const invalid = cli('--runtime', '--json');
    expect(invalid.status).toBe(1);
    expect(invalid.stderr.trim()).toBe('USAGE_SUBSCRIPTIONS_ARGUMENTS_INVALID');
    expect(fs.existsSync(store.dir)).toBe(false);
  });

  test('SDK query enables final stream usage and never mistakes assistant output for final', async () => {
    const sdkQuery = jest.fn(({ options }) => (async function* () {
      expect(options.includePartialMessages).toBe(true);
      yield { type: 'system', subtype: 'init', session_id: 'sdk-session' };
      yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'sdk-call', usage: { input_tokens: 8, output_tokens: 1 }, model: 'glm-5.1' } } };
      yield { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 15 } } };
      yield { type: 'stream_event', event: { type: 'message_stop' } };
      yield { type: 'assistant', message: { id: 'sdk-call', usage: { output_tokens: 1 }, content: [{ type: 'text', text: 'OK' }] } };
      yield { type: 'result', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 8, output_tokens: 15 } };
    })());
    const bridge = new ClaudeSdkBridge({ sendCustomMessage: jest.fn(async () => {}) }, { usageStore: store, sdkQuery });
    await bridge.handleUserText('a', 'test', 'sdk-studio', { cwd: dir, requestId: 'sdk-turn' });
    expect(facts(store).find(r => r.granularity === 'model_call').tokens.output).toBe(15);
  });

  test('Codex production parser observes turn usage before stream delivery', async () => {
    const bridge = new CodexBridge({ sendCustomMessage: jest.fn(async () => {}) }, {
      usageStore: store,
      codexRunner: async ({ emitLine }) => {
        for (const e of [{ type: 'thread.started', thread_id: 'codex-thread' },
          { type: 'item.completed', item: { type: 'agent_message', text: 'OK' } },
          { type: 'turn.completed', usage: { input_tokens: 18, output_tokens: 7 } }]) await emitLine(JSON.stringify(e));
        return { exitCode: 0 };
      },
    });
    await bridge.handleUserText('a', 'test', 'codex-studio', { cwd: dir, requestId: 'codex-turn' });
    expect(facts(store).find(r => r.granularity === 'turn_summary').tokens.output).toBe(7);
  });

  test('IM sync restricts owner, propagates cursor errors and keeps request correlation', async () => {
    for (const owner of ['a', 'b']) new UsageRun(store, { owner, cwd: dir, historical: true }).observe({ type: 'assistant', message: { id: `call-${owner}`, usage: { input_tokens: 1 } } });
    const im = { sendCustomMessage: jest.fn(async () => {}) };
    const router = createAgentMessageRouter({ imClient: im, usageStore: store });
    await router.handle('a', { cc_type: 'usage_sync_request', version: 1, request_id: 'pull', limit: 100 });
    const payload = im.sendCustomMessage.mock.calls.at(-1)[2];
    expect(payload.records).toHaveLength(1);
    expect(payload.request_id).toBe('pull');
    await router.handle('b', { cc_type: 'usage_sync_request', version: 1, cursor: payload.next_cursor });
    expect(im.sendCustomMessage.mock.calls.at(-1)[2].code).toBe('USAGE_CURSOR_INVALID');
    await router.handle('a', { cc_type: 'usage_health_request' });
    expect(im.sendCustomMessage.mock.calls.at(-1)[1]).toBe('usage_health_response');
  });

  test('IM subscriptions preserve correlation, isolate Agent settings and keep failures off the ledger', async () => {
    const im = { sendCustomMessage: jest.fn(async () => {}) };
    const subscriptionProbe = jest.fn(runtime => probeSubscriptions(runtime, { env: { HOME: dir } }));
    const router = createAgentMessageRouter({ imClient: im, usageStore: store, subscriptionProbe });
    const request = {
      cc_type: 'usage_subscriptions_request', request_id: 'plan', trace_id: 'trace-plan',
      runtime: 'claude_code', env: { ANTHROPIC_API_KEY: 'private-key' }, timeoutMs: 1,
    };
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({
      oauthAccount: { subscriptionType: 'pro', email: 'private@example.test', cookie: 'private-cookie' },
    }));
    await router.handle('a', request);
    expect(subscriptionProbe).toHaveBeenCalledWith('claude_code');
    const correlation = { request_id: 'plan', trace_id: 'trace-plan' };
    expect(im.sendCustomMessage).toHaveBeenCalledWith('a', 'usage_subscriptions_response', expect.objectContaining({
      ...correlation, version: 1, kind: 'subscription',
      subscriptions: [expect.objectContaining({ runtime: 'claude_code', plan: 'pro', auth_mode: 'oauth' })],
    }));
    subscriptionProbe.mockRejectedValueOnce(new Error('private-key'));
    await router.handle('a', request);
    expect(im.sendCustomMessage.mock.calls.at(-1)[2]).toMatchObject({
      ...correlation, ok: false, code: 'USAGE_SUBSCRIPTIONS_FAILED',
    });
    im.sendCustomMessage.mockImplementationOnce(() => {
      throw new Error('private-delivery');
    });
    await router.handle('a', request);
    expect(im.sendCustomMessage.mock.calls.at(-1)[2]).toMatchObject({
      ...correlation, ok: false, code: 'USAGE_SUBSCRIPTIONS_DELIVERY_FAILED',
    });
    expect(JSON.stringify(im.sendCustomMessage.mock.calls)).not.toMatch(/private|model_usage|records|tokens/);
    expect(store.failures).toBe(0);
    expect(fs.existsSync(store.dir)).toBe(false);
  });

  test('HTTP sync requires usage scope and exact authorized project; independent consumers see stable IDs', async () => {
    expect(routeToAction('POST', '/cclink-studio/v1/usage/sync')).toBe('usage.sync');
    expect(routeToAction('GET', '/cclink-studio/v1/usage/health')).toBe('usage.health');
    // The path policy permits only real workspace paths (the same policy used by runtime/session).
    const runtime = new CCLinkStudioRemoteRuntime({
      workspaceRoot: dir, usageStore: store, autoRefresh: false,
      // capabilityProbe refreshes stale runtime metadata even with autoRefresh off.
      utilityWorkerSupervisor: { run: async () => [] },
    });
    const principal = { clientId: 'client-a', scopes: ['usage:read', 'server:meta'], workspaceRoots: [dir] };
    new UsageRun(store, { owner: 'other-client', cwd: dir, historical: true }).observe({ type: 'assistant', message: { id: 'http-call', usage: { input_tokens: 4 } } });
    const first = await runtime.handleAction('usage.sync', { version: 1, cwd: dir }, principal, 'trace-a');
    expect(first.records).toHaveLength(1);
    const other = await runtime.handleAction('usage.sync', { version: 1, cwd: dir }, { ...principal, clientId: 'client-b' }, 'trace-b');
    expect(other.records).toEqual(first.records);
    await expect(runtime.handleAction('usage.sync', { version: 1 }, { ...principal, scopes: ['runtime:run'] }, 'denied')).rejects.toMatchObject({ code: 'REMOTE_SCOPE_DENIED' });
    await expect(runtime.handleAction('usage.sync', { version: 1, cwd: os.homedir() }, principal, 'denied')).rejects.toMatchObject({ code: 'REMOTE_PATH_DENIED' });
    expect(runtime.capabilityProbe(principal, 'cap').model_usage.status).toBe('partial');
  });

  test('disconnect actual SSE, finish runtime, restart store, and pull identical revisions twice over HTTP', async () => {
    let release, finished;
    const disconnected = new Promise(resolve => { release = resolve; });
    const completed = new Promise(resolve => { finished = resolve; });
    const modelRuntime = { id: 'claude_code', createBridge: (sink, options) => new ClaudeSdkBridge(sink, {
      ...options, sdkQuery: () => (async function* () {
        await disconnected;
        yield { type: 'system', subtype: 'init', session_id: 'offline-session' };
        yield { type: 'stream_event', event: { type: 'message_start', message: { id: 'offline-call', model: 'glm-5.1', usage: { input_tokens: 14 } } } };
        yield { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 9 } } };
        yield { type: 'stream_event', event: { type: 'message_stop' } };
        yield { type: 'assistant', message: { id: 'offline-call', content: [{ type: 'text', text: 'OK' }] } };
        yield { type: 'result', subtype: 'success', is_error: false, result: 'OK', usage: { input_tokens: 14, output_tokens: 9 } };
      })(),
    }) };
    const registry = { defaultRuntimeID: 'claude_code', get: () => modelRuntime,
      snapshot: () => ({ availableRuntimes: [], diagnostics: [] }), availability: () => ({ ok: true }) };
    const runtime = new CCLinkStudioRemoteRuntime({ workspaceRoot: dir, usageStore: store, runtimeRegistry: registry, autoRefresh: false, allowMockToken: true });
    const run = runtime.runRuntimeSession.bind(runtime);
    runtime.runRuntimeSession = async (...args) => { try { return await run(...args); } finally { finished(); } };
    const { server } = createCCLinkStudioRemoteServer({ runtime });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const send = (route, body, cut = false) => new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, method: 'POST', path: route,
        headers: { authorization: `Bearer mock:studio:*:${dir}`, 'content-type': 'application/json', accept: cut ? 'text/event-stream' : 'application/json' } }, res => {
        let data = '';
        res.on('data', chunk => {
          if (cut) { res.destroy(); release(); resolve(); }
          else data += chunk;
        });
        if (!cut) res.on('end', () => resolve(JSON.parse(data)));
      });
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
    try {
      await send('/cclink-studio/v1/runtime/session', { cwd: dir, prompt: 'offline', session_id: 'studio-offline', request_id: 'req-offline' }, true);
      await completed;
      runtime.usageStore = new UsageStore({ dir: store.dir });
      const a = await send('/cclink-studio/v1/usage/sync', { version: 1, cwd: dir, limit: 100 });
      const b = await send('/cclink-studio/v1/usage/sync', { version: 1, cwd: dir, limit: 100 });
      expect(a.records).toEqual(b.records);
      expect(a.records.filter(r => r.granularity === 'model_call').at(-1).tokens.output).toBe(9);
      const empty = await send('/cclink-studio/v1/usage/sync', { version: 1, cwd: dir, cursor: a.next_cursor });
      expect(empty.records).toEqual([]);
    } finally {
      release();
      await new Promise(resolve => server.close(resolve));
    }
  });
});
