const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { UsageStore, hash } = require('../src/usage-store');
const { UsageRun, projectID } = require('../src/usage-collector');
const { backfillFile } = require('../src/usage-backfill');
const { CodexJsonlParser } = require('../src/codex-jsonl');

function latest(store, access = {}) {
  const records = new Map();
  let cursor = null;
  let page;
  do {
    page = store.sync({ version: 1, cursor, limit: 3 }, access);
    for (const record of page.records) records.set(record.record_id, record);
    cursor = page.next_cursor;
  } while (page.has_more);
  return [...records.values()];
}
function assistant(mid, usage, extra = {}) {
  return { type: 'assistant', session_id: 'runtime-session', request_id: `provider-${mid}`, ...extra,
    message: { id: mid, model: 'glm-5.1', content: [{ text: 'SECRET PROMPT OR ANSWER', input: { key: 'SECRET' } }], usage } };
}
function stream(run, mid, parent = null, output = 17) {
  const emit = event => run.observe({ type: 'stream_event', parent_tool_use_id: parent, session_id: 'runtime-session', event });
  emit({ type: 'message_start', message: { id: mid, model: 'glm-5.1', usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 20, cache_creation_input_tokens: 7 } } });
  emit({ type: 'message_delta', usage: { output_tokens: 5 } });
  emit({ type: 'message_delta', usage: { output_tokens: output, output_tokens_details: { reasoning_tokens: 4 } } });
  emit({ type: 'message_stop' });
}

describe('durable remote usage facts', () => {
  let dir, store;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-usage-'));
    store = new UsageStore({ dir, logger: { warn: jest.fn() } });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const context = { runtime: 'claude_code', owner: 'client-a', cwd: '/project', sessionID: 'studio-session', requestId: 'request-a' };

  test('tool continuations, subagent streams, cumulative snapshots, retry notices and summaries never double count', () => {
    const run = new UsageRun(store, { ...context, taskCategory: 'development', taskID: 'task-1' });
    stream(run, 'msg-a');
    run.observe(assistant('msg-a', { input_tokens: 100, output_tokens: 1 }));
    run.observe(assistant('msg-a', { input_tokens: 100, output_tokens: 1 }));
    stream(run, 'msg-after-tool', null, 30);
    stream(run, 'msg-child', 'tool-child', 11);
    run.observe({ type: 'system', subtype: 'api_retry', uuid: 'retry-1', attempt: 2 });
    run.observe({ type: 'system', subtype: 'api_retry', uuid: 'retry-1', attempt: 2 });
    stream(run, 'msg-retried', null, 8);
    run.observe({ type: 'result', usage: { input_tokens: 300, output_tokens: 55 },
      modelUsage: { 'glm-5.1': { inputTokens: 1000, outputTokens: 800, costUSD: 19 } } });
    run.finish('succeeded');
    const records = latest(store);
    const calls = records.filter(r => r.granularity === 'model_call');
    expect(calls).toHaveLength(4);
    expect(calls.reduce((n, r) => n + r.tokens.output, 0)).toBe(66);
    expect(calls[0].tokens).toEqual({ input: 100, output: 17, cache_read: 20, cache_write: 7, thinking: 4 });
    expect(calls[0].semantics.input_includes_cache).toBe('unknown');
    expect(calls[0].task_category).toBe('development');
    expect(calls.find(r => r.parent_tool_use_id)?.tokens.output).toBe(11);
    expect(records.filter(r => r.retry_ordinal === 2)).toHaveLength(1);
    expect(records.filter(r => r.granularity.endsWith('summary'))).toHaveLength(2);
    expect(fs.readFileSync(store.file, 'utf8')).not.toMatch(/SECRET|costUSD|content|api_key/);
  });

  test('placeholder output stays missing; failures and interrupted streams are not free', () => {
    const run = new UsageRun(store, context);
    run.observe(assistant('msg-failed', { input_tokens: 12, output_tokens: 0 }, { error: 'api_error' }));
    run.observe({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg-interrupted', usage: { input_tokens: 4, output_tokens: 1 } } } });
    run.finish('interrupted');
    const calls = latest(store).filter(r => r.granularity === 'model_call');
    expect(calls.every(r => r.tokens.output === null && r.tokens.cache_read === null)).toBe(true);
    expect(calls.map(r => r.status)).toEqual(['failed', 'interrupted']);
    expect(calls[0].missing.output).toBe('final_output_not_observed');
    expect(calls[0].task_category).toBe('unclassified');
  });

  test('known Anthropic semantics retain cache and thinking subsets without adding them again', () => {
    const run = new UsageRun(store, context);
    run.configure({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' });
    stream(run, 'anthropic-call');
    run.observe(assistant('anthropic-call', { cache_creation_input_tokens: 7,
      cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 2 },
      input_tokens: '100', output_tokens: -1, api_key: 'SECRET' }));
    const call = latest(store).find(r => r.granularity === 'model_call');
    expect(call.semantics).toEqual({ input_includes_cache: 'excluded', output_includes_thinking: 'included' });
    expect(call.tokens).toEqual({ input: 100, output: 17, cache_read: 20, cache_write: 7, thinking: 4 });
    expect(call.tokens).not.toHaveProperty('total');
    expect(call.raw_usage).not.toHaveProperty('api_key');
  });

  test('stream repair revises the original fact after a restart and offline sync', () => {
    const first = new UsageRun(store, context);
    first.observe(assistant('msg-one', { input_tokens: 2, output_tokens: 1 }));
    const before = store.sync({ version: 1, limit: 100 }, { owner: hash('client-a') });
    const restarted = new UsageStore({ dir });
    const second = new UsageRun(restarted, { ...context, owner: 'client-b' });
    stream(second, 'msg-one', null, 25);
    const page = restarted.sync({ version: 1, cursor: before.next_cursor, limit: 100 }, { owner: hash('client-a') });
    expect(page.records.at(-1).tokens.output).toBe(25);
    expect(page.records.at(-1).source_id).toBe(before.source_id);
    const local = new Map();
    for (const r of [...before.records, ...page.records, ...page.records]) {
      if (!local.has(r.record_id) || local.get(r.record_id).revision < r.revision) local.set(r.record_id, r);
    }
    expect([...local.values()].filter(r => r.granularity === 'model_call')).toHaveLength(1);
    expect(latest(restarted, { owner: hash('client-b') }).filter(r => r.granularity === 'model_call')).toHaveLength(0);
    expect(() => restarted.sync({ version: 1, cursor: before.next_cursor }, { owner: hash('client-b') })).toThrow('USAGE_CURSOR_INVALID');
  });

  test('retained JSONL backfill is private, idempotent and preserves UTC across Shanghai midnight', async () => {
    const file = path.join(dir, 'history.jsonl');
    const events = [assistant('old-a', { input_tokens: 2, output_tokens: 1, headers: { Authorization: 'SECRET' } }, { timestamp: '2026-11-06T23:59:59+08:00' }),
      assistant('old-b', { input_tokens: 7, output_tokens: 1 }, { timestamp: '2026-11-07T00:00:01+08:00', isSidechain: true })];
    fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n');
    const run = new UsageRun(store, { ...context, historical: true });
    await backfillFile(run, file);
    const length = store.entries.length;
    await backfillFile(new UsageRun(store, { ...context, historical: true }), file);
    expect(store.entries.length).toBe(length);
    const calls = latest(store);
    expect(calls).toHaveLength(2);
    expect(calls.map(r => r.occurred_at)).toEqual(['2026-11-06T15:59:59.000Z', '2026-11-06T16:00:01.000Z']);
    expect(calls.every(r => r.tokens.output === null && r.run_id === null)).toBe(true);
    expect(calls[0].provider).toBeNull();
    expect(fs.readFileSync(store.file, 'utf8')).not.toMatch(/SECRET|Authorization|headers|content/);
  });

  test('Codex JSONL reports turn granularity without inventing per-call usage or an actual model', () => {
    const run = new UsageRun(store, { ...context, runtime: 'codex' });
    const parser = new CodexJsonlParser({ onUsageEvent: e => run.observe(e) });
    parser.consumeEvent({ type: 'thread.started', thread_id: 'thread-a' });
    parser.consumeEvent({ type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 30, output_tokens: 20 } });
    run.finish('succeeded');
    const records = latest(store);
    expect(records.filter(r => r.granularity === 'model_call')).toHaveLength(0);
    const summary = records.find(r => r.granularity === 'turn_summary');
    expect(summary.tokens).toMatchObject({ input: 50, cache_read: 30, output: 20 });
    expect(summary.model).toBeNull();
  });

  test('bounded pagination, disabled collection, backup restore and stale cursor diagnosis', () => {
    const run = new UsageRun(store, context);
    for (let i = 0; i < 4; i++) run.observe(assistant(`msg-${i}`, { input_tokens: i }));
    const page = store.sync({ version: 1, limit: 1 });
    expect(page.records).toHaveLength(1);
    expect(page.has_more).toBe(true);
    const backup = path.join(dir, 'backup');
    fs.mkdirSync(backup);
    fs.copyFileSync(store.file, path.join(backup, 'facts.jsonl'));
    const restored = new UsageStore({ dir: backup, enabled: false });
    expect(latest(restored)).toEqual(latest(store));
    const before = restored.entries.length;
    new UsageRun(restored, context).observe(assistant('disabled', { input_tokens: 20 }));
    expect(restored.entries).toHaveLength(before);
    expect(restored.sync({ version: 1, cursor: page.next_cursor }).source_id).toBe(page.source_id);
    expect(() => restored.sync({ version: 1, limit: 101 })).toThrow('USAGE_LIMIT_INVALID');
    expect(() => restored.sync({ version: 2 })).toThrow('USAGE_VERSION_UNSUPPORTED');
    const empty = new UsageStore({ dir: path.join(dir, 'new-source') });
    expect(() => empty.sync({ version: 1, cursor: page.next_cursor })).toThrow('USAGE_CURSOR_INVALID');
  });

  test('storage failures never throw into the runtime; torn journals never become empty success', () => {
    const run = new UsageRun(store, context);
    fs.appendFileSync(store.file, '{"torn":');
    expect(() => run.observe(assistant('lost', { input_tokens: 8 }))).not.toThrow();
    expect(store.health().status).toBe('degraded');
    expect(() => store.sync({ version: 1 })).toThrow('USAGE_JOURNAL_TORN_WRITE');
    const restored = new UsageStore({ dir, logger: { warn() {} } });
    expect(restored.health().last_error.code).toBe('USAGE_JOURNAL_TORN_WRITE');
    const invalid = path.join(dir, 'not-directory');
    fs.writeFileSync(invalid, 'blocked');
    const bad = new UsageStore({ dir: invalid, logger: { warn() {} } });
    expect(() => new UsageRun(bad, context).finish('failed')).not.toThrow();
    expect(bad.health().failures).toBeGreaterThan(0);
  });

  test('separate Agent processes append concurrently without overwriting facts', async () => {
    const script = `const {UsageStore}=require(${JSON.stringify(require.resolve('../src/usage-store'))});
      const {UsageRun}=require(${JSON.stringify(require.resolve('../src/usage-collector'))});
      const s=new UsageStore({dir:process.argv[1]});const r=new UsageRun(s,{historical:true,runtime:'claude_code'});
      for(let i=0;i<6;i++)r.observe({type:'assistant',message:{id:'msg-'+process.pid+'-'+i,usage:{input_tokens:1}}});
      if(s.health().failures)process.exitCode=1;`;
    await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, dir], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', b => { err += b; });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(err || `exit ${code}`)));
    })));
    expect(latest(store)).toHaveLength(24);
    expect(store.health().failures).toBe(0);
  });
});

module.exports = { latest, stream, assistant };
