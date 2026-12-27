const { parentPort, workerData } = require('worker_threads');
const { monitorEventLoopDelay, performance } = require('perf_hooks');
const { setImmediate, setTimeout } = require('timers/promises');
const { UsageStore } = require('../../src/usage-store');

const { dir, writer, count, keys } = workerData;
const store = new UsageStore({ dir, enabled: true });
if (store.health().status !== 'ok') throw new Error('Could not open usage history');

// All writers load the same history before racing to revise the same records.
parentPort.once('message', async command => {
  if (command !== 'start') return;
  const latencies = [];
  const loop = monitorEventLoopDelay({ resolution: 1 });
  loop.enable();
  await setTimeout(5);
  for (let i = 0; i < count; i++) {
    const key = i % keys;
    const start = performance.now();
    const record = store.upsert(`call-${key}`, old => ({
      granularity: 'model_call', writer, index: i,
      tokens: { input: key, output: (old?.tokens.output ?? 0) + 1, cache_read: null, cache_write: null, thinking: null },
      raw_usage: { input_tokens: key }, coverage: ['hidden_retries_unobservable'],
    }), { owner: `owner-${key % 2}`, project: 'project' });
    latencies.push(performance.now() - start);
    if (!record) throw new Error(store.lastError.code);
    if ((i + 1) % 8 === 0) await setImmediate();
  }
  await setTimeout(5); // Let the histogram observe the last blocking burst.
  loop.disable();
  parentPort.postMessage({ latencies, maxDelayMs: loop.max / 1e6 });
});
parentPort.postMessage('ready');
