const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');
const { Worker } = require('worker_threads');
const { UsageStore, hash } = require('../src/usage-store');
const { UsageRun } = require('../src/usage-collector');

const keys = 32;

async function burst(dir, writers, count) {
  const workers = writers.map(writer => new Worker(require.resolve('./fixtures/usage-store-burst'), {
    workerData: { dir, writer, count, keys },
  }));
  let ready = 0;
  const jobs = workers.map(worker => new Promise((resolve, reject) => {
    let result;
    worker.on('message', message => {
      if (message === 'ready') {
        if (++ready === workers.length) workers.forEach(w => w.postMessage('start'));
      } else result = message;
    });
    worker.on('error', reject);
    worker.on('exit', code => code === 0 && result ? resolve(result) : reject(new Error(`Writer exited ${code}`)));
  }));
  // A startup failure must also release peers waiting at the barrier.
  const results = await Promise.all(jobs).catch(async error => {
    if (ready < workers.length) workers.forEach(worker => worker.postMessage('cancel'));
    await Promise.allSettled(jobs);
    throw error;
  });
  const times = results.flatMap(r => r.latencies).sort((a, b) => a - b);
  expect(times).toHaveLength(count * writers.length);
  const maxDelay = Math.max(...results.map(r => r.maxDelayMs));
  for (const result of results) {
    expect(result.maxDelayMs).toBeGreaterThan(0);
    expect(result.latencies).toHaveLength(count);
  }
  const middle = times.length / 2;
  return {
    writes: times.length, medianMs: ((times[middle - 1] + times[middle]) / 2).toFixed(3),
    p95Ms: times[Math.ceil(times.length * 0.95) - 1].toFixed(3), maxDelayMs: maxDelay.toFixed(3),
  };
}

describe('usage history under load and reconnect', () => {
  let dir;
  const open = () => new UsageStore({ dir, enabled: true, logger: { warn: jest.fn() } });
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-stress-')); });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('warm writes fsync the journal without rereading it and snapshot caller-owned values', () => {
    const store = open();
    expect(store.health().status).toBe('ok');
    const opens = jest.spyOn(fs, 'openSync');
    const flushes = jest.spyOn(fs, 'fsyncSync');
    const tokens = { input: 7, output: null };
    const saved = store.upsert('same', () => ({ tokens }), { owner: 'a' });
    const append = opens.mock.calls.findIndex(([file, mode]) => file === store.file && mode === 'a');
    expect(append).toBeGreaterThanOrEqual(0);
    expect(flushes.mock.calls).toEqual([[opens.mock.results[append].value]]);
    tokens.input = 99;
    saved.tokens.output = 77;
    const duplicate = store.upsert('same', () => ({ tokens: { input: 7, output: null } }), { owner: 'b' });
    expect(duplicate.revision).toBe(1);
    duplicate.tokens.input = 0;
    store.upsert('same', () => null).tokens.input = 88;
    const page = store.sync({ version: 1 }, { owner: 'a' });
    expect(page.records).toHaveLength(1);
    expect(page.records[0].tokens).toEqual({ input: 7, output: null });
    expect(store.sync({ version: 1 }, { owner: 'b' }).records).toEqual([]);
    expect(opens.mock.calls.filter(([file]) => file === store.file)).toHaveLength(1);
    expect(flushes).toHaveBeenCalledTimes(1);
    expect(open().sync({ version: 1 }).records).toEqual(page.records);
  });

  test('deduplicates JSON-normalized values across reopen and returns the persisted record', () => {
    const build = () => ({ missing: undefined, tokens: { output: NaN }, timestamp: new Date(0) });
    const first = open().upsert('normalized', build);
    expect(first).toMatchObject({ revision: 1, tokens: { output: null }, timestamp: new Date(0).toISOString() });
    expect(first).not.toHaveProperty('missing');
    expect(open().upsert('normalized', build)).toStrictEqual(first);
    expect(open().sync({ version: 1 }).records).toStrictEqual([first]);
  });

  test('failed journal flush cannot publish a revision to the live index', () => {
    const store = open();
    expect(store.health().status).toBe('ok');
    const offset = store.offset;
    jest.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('simulated flush failure'), { code: 'EIO' });
    });
    expect(store.upsert('failed', () => ({ status: 'running', data_source: 'runtime_lifecycle' }))).toBeNull();
    expect(store.health(false)).toMatchObject({ unsettled_runs: 0, last_error: { code: 'EIO' } });
    expect(store.offset).toBe(offset);
    expect(store.entries).toHaveLength(0);
    expect(store.records.size).toBe(0);
  });

  test('external writes retain the original owner and a replaced journal fails closed', () => {
    const store = open();
    const alice = { owner: 'alice', project: 'one' };
    const bob = { owner: 'bob', project: 'two' };
    store.upsert('shared', () => ({ count: 1 }), alice);
    const first = store.sync({ version: 1 }, alice);
    open().upsert('shared', old => ({ count: old.count + 1 }), bob);
    const page = store.sync({ version: 1, cursor: first.next_cursor }, alice);
    expect(page.records).toMatchObject([{ count: 2, revision: 2, sequence: 2 }]);
    expect(store.sync({ version: 1 }, bob).records).toEqual([]);
    expect(store.sync({ version: 1 }, { project: 'two' }).records).toEqual([]);
    expect(() => store.sync({ version: 1, cursor: first.next_cursor }, bob)).toThrow('USAGE_CURSOR_INVALID');

    const backup = path.join(dir, 'backup');
    fs.renameSync(store.file, backup);
    fs.copyFileSync(backup, store.file);
    expect(() => store.sync({ version: 1 })).toThrow('USAGE_HISTORY_REPLACED');
  });

  test('resuming after a partial stream replaces revisions and keeps overlapping summaries separate', () => {
    const store = open();
    const context = { owner: 'reader-a', cwd: dir, runtimeSessionId: 'session' };
    const access = { owner: hash(context.owner) };
    const run = new UsageRun(store, context);
    const emit = event => run.observe({ type: 'stream_event', event });
    emit({ type: 'message_start', message: { id: 'call', usage: { input_tokens: 7 } } });
    emit({ type: 'message_delta', usage: { output_tokens: 2 } });
    const before = store.sync({ version: 1 }, access);
    expect(before.records.at(-1).tokens.output).toBeNull();
    expect(before.records.at(-1).raw_usage.output_tokens).toBe(2);

    emit({ type: 'message_delta', usage: { output_tokens: 9 } });
    emit({ type: 'message_stop' });
    const result = { type: 'result', usage: { input_tokens: 7, output_tokens: 9 },
      modelUsage: { model: { inputTokens: 70, outputTokens: 90 } } };
    run.observe(result);
    run.observe(result);
    run.finish('succeeded');
    const cold = open();
    const request = { version: 1, cursor: before.next_cursor };
    const after = cold.sync(request, access);
    expect(after.records.map(r => r.sequence)).toEqual([4, 5, 6, 7, 8]);
    expect(after.health.unsettled_runs).toBe(0);
    const retry = open().sync(request, access);
    expect(retry).toEqual(after);
    expect(cold.sync({ version: 1, cursor: retry.next_cursor }, access).records).toEqual([]);

    // Simulate a consumer receiving both a redelivery and a late, stale page.
    const latest = new Map();
    const apply = records => {
      let applied = 0;
      for (const r of records) {
        const key = r.source_id + ':' + r.record_id;
        if ((latest.get(key)?.revision ?? 0) >= r.revision) continue;
        latest.set(key, r);
        applied++;
      }
      return applied;
    };
    expect(apply(before.records)).toBe(3);
    expect(apply(after.records)).toBe(5);
    expect(apply(retry.records)).toBe(0);
    expect(apply(before.records)).toBe(0);
    const values = [...latest.values()];
    expect(values).toHaveLength(4);
    const summaries = values.filter(r => r.granularity.endsWith('_summary'));
    expect(summaries.map(r => [r.granularity, r.tokens.output])).toEqual([
      ['turn_summary', 9], ['session_model_summary', 90],
    ]);
    for (const summary of summaries) expect(summary.coverage).toContain('summary_not_additive');
    const additive = values.filter(r => !r.coverage.includes('summary_not_additive') && r.tokens.output !== null);
    expect(additive).toMatchObject([{ granularity: 'model_call', revision: 4, tokens: { input: 7, output: 9 } }]);
  });

  test('unreported values remain null or empty through a cold read, distinct from an observed zero', () => {
    const run = new UsageRun(open(), { historical: true });
    run.observe({ type: 'assistant', message: { id: 'missing' } });
    run.observe({ type: 'assistant', message: { id: 'zero', usage: { input_tokens: 0 } } });
    const [missing, zero] = open().sync({ version: 1 }).records;
    expect(missing.tokens).toStrictEqual({ input: null, output: null, cache_read: null, cache_write: null, thinking: null });
    expect(missing.raw_usage).toStrictEqual({});
    expect(missing.missing).toMatchObject({ input: 'not_reported', output: 'final_output_not_observed' });
    for (const key of ['provider', 'model', 'duration_ms', 'retry_ordinal', 'occurred_at', 'task_id']) {
      expect(missing[key]).toBeNull();
    }
    expect(zero.tokens).toStrictEqual({ ...missing.tokens, input: 0 });
    expect(zero.raw_usage).toStrictEqual({ input_tokens: 0 });
    expect(zero.missing).not.toHaveProperty('input');
  });

  test('bursts serialize shared revisions and cold sync pages the complete history', async () => {
    const single = await burst(dir, ['a'], 512);
    const concurrent = await burst(dir, ['b', 'c'], 128);
    const start = performance.now();
    const cold = open();
    let page = cold.sync({ version: 1, limit: 100 });
    const firstSyncMs = performance.now() - start;
    // Report timings without tying correctness to the speed of the host filesystem.
    console.info('usage benchmark', JSON.stringify({ single, concurrent, firstSyncMs: firstSyncMs.toFixed(3) }));
    expect(page.records).toHaveLength(100);
    const records = [...page.records];
    while (page.has_more) {
      page = cold.sync({ version: 1, cursor: page.next_cursor, limit: 100 });
      records.push(...page.records);
    }
    expect(page.high_watermark).toBe(768);
    expect(records).toHaveLength(768);
    const revisions = new Map();
    const byWriter = { a: [], b: [], c: [] };
    records.forEach((record, i) => {
      const revision = (revisions.get(record.record_id) || 0) + 1;
      revisions.set(record.record_id, revision);
      expect([record.sequence, record.revision, record.tokens.output]).toEqual([i + 1, revision, revision]);
      byWriter[record.writer].push(record.index);
    });
    expect([...revisions.values()]).toEqual(Array(keys).fill(24));
    for (const [writer, count] of Object.entries({ a: 512, b: 128, c: 128 })) {
      expect(byWriter[writer]).toEqual(Array.from({ length: count }, (_, i) => i));
    }
    // Resume a filtered scan across a reopen. Invisible revisions advance the
    // cursor too, so compare the entire sequence, including the final page.
    const resumed = open();
    for (const parity of [0, 1]) {
      const filter = { owner: `owner-${parity}`, project: 'project' };
      const first = cold.sync({ version: 1, limit: 73 }, filter);
      const visible = [...first.records];
      let cursor = first.next_cursor;
      do {
        page = resumed.sync({ version: 1, limit: 73, cursor }, filter);
        expect(page.next_cursor).not.toBe(cursor);
        visible.push(...page.records);
        cursor = page.next_cursor;
      } while (page.has_more);
      expect(visible).toHaveLength(384);
      expect(visible).toEqual(records.filter(r => r.tokens.input % 2 === parity));
      expect(cold.sync({ version: 1, cursor }, filter).records).toEqual([]);
      for (const changed of [{ owner: `owner-${1 - parity}` }, { project: 'other' }]) {
        expect(() => cold.sync({ version: 1, cursor }, { ...filter, ...changed })).toThrow('USAGE_CURSOR_INVALID');
      }
    }
    expect(cold.health().failures).toBe(0);
  }, 60000);
});
