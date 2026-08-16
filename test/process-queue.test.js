const { ProcessQueue, QUEUE_CANCELLED } = require('../src/process-queue');

describe('ProcessQueue', () => {
  test('executes a single task', async () => {
    const q = new ProcessQueue();
    const result = await q.enqueue('sess-1', () => Promise.resolve(42));
    expect(result).toBe(42);
  });

  test('serializes tasks within same session', async () => {
    const q = new ProcessQueue({ maxConcurrency: 2 });
    const order = [];
    const makeTask = (id, delay) => () => new Promise(resolve => {
      setTimeout(() => { order.push(id); resolve(id); }, delay);
    });
    await Promise.all([
      q.enqueue('sess-1', makeTask('a', 50)),
      q.enqueue('sess-1', makeTask('b', 10)),
    ]);
    expect(order).toEqual(['a', 'b']);
  });

  test('runs tasks from different sessions concurrently', async () => {
    const q = new ProcessQueue({ maxConcurrency: 5 });
    const order = [];
    const makeTask = (id, delay) => () => new Promise(resolve => {
      setTimeout(() => { order.push(id); resolve(id); }, delay);
    });
    await Promise.all([
      q.enqueue('sess-1', makeTask('a', 50)),
      q.enqueue('sess-2', makeTask('b', 10)),
    ]);
    expect(order).toEqual(['b', 'a']);
  });

  test('respects maxConcurrency', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    const q = new ProcessQueue({ maxConcurrency: 2 });
    const makeTask = () => () => new Promise(resolve => {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      setTimeout(() => { concurrent--; resolve(); }, 30);
    });
    await Promise.all([
      q.enqueue('s1', makeTask()),
      q.enqueue('s2', makeTask()),
      q.enqueue('s3', makeTask()),
      q.enqueue('s4', makeTask()),
    ]);
    expect(maxConcurrent).toBeLessThanOrEqual(2);
  });

  test('rejects when queue is full', async () => {
    const q = new ProcessQueue({ maxConcurrency: 1, maxQueueSize: 2 });
    const blocker = () => new Promise(resolve => setTimeout(resolve, 200));
    const fast = () => Promise.resolve();
    // Fill: 1 active + 2 queued
    const p1 = q.enqueue('s1', blocker);
    const p2 = q.enqueue('s2', fast);
    const p3 = q.enqueue('s3', fast);
    // Should reject
    await expect(q.enqueue('s4', fast)).rejects.toThrow('Queue full');
    await p1; await p2; await p3;
  });

  test('times out queued tasks', async () => {
    const q = new ProcessQueue({ maxConcurrency: 1, queueTimeout: 100 });
    const blocker = () => new Promise(resolve => setTimeout(resolve, 500));
    const fast = () => Promise.resolve('ok');
    const p1 = q.enqueue('s1', blocker);
    // s2 task will be queued and should time out
    await expect(q.enqueue('s2', fast)).rejects.toThrow('timed out');
    await p1;
  });

  test('cancelAll rejects all queued tasks', async () => {
    const q = new ProcessQueue({ maxConcurrency: 1 });
    const blocker = () => new Promise(resolve => setTimeout(resolve, 500));
    const fast = () => Promise.resolve('ok');
    const p1 = q.enqueue('s1', blocker);
    const p2 = q.enqueue('s2', fast);
    const p3 = q.enqueue('s3', fast);
    q.cancelAll('shutting down');
    await expect(p2).rejects.toMatchObject({
      message: 'shutting down',
      code: QUEUE_CANCELLED,
    });
    await expect(p3).rejects.toMatchObject({
      message: 'shutting down',
      code: QUEUE_CANCELLED,
    });
    await p1;
  });

  test('cancelSession rejects queued tasks for one session only', async () => {
    const q = new ProcessQueue({ maxConcurrency: 1 });
    const blocker = () => new Promise(resolve => setTimeout(resolve, 100));
    const fast = (value) => () => Promise.resolve(value);

    const p1 = q.enqueue('s1', blocker);
    const p2 = q.enqueue('s1', fast('cancelled'));
    const p3 = q.enqueue('s2', fast('kept'));

    const cancelled = q.cancelSession('s1', 'user cancelled session');

    expect(cancelled).toBe(1);
    await expect(p2).rejects.toMatchObject({
      message: 'user cancelled session',
      code: QUEUE_CANCELLED,
    });
    await expect(p3).resolves.toBe('kept');
    await p1;
  });

  test('cancelRequest rejects only the exact queued request', async () => {
    const q = new ProcessQueue({ maxConcurrency: 1 });
    const blocker = () => new Promise(resolve => setTimeout(resolve, 50));
    const fast = value => () => Promise.resolve(value);

    const active = q.enqueue('blocker', blocker, { requestID: 'active' });
    const cancelled = q.enqueue('same-session', fast('cancelled'), { requestID: 'old-request' });
    const kept = q.enqueue('same-session', fast('kept'), { requestID: 'new-request' });

    expect(q.cancelRequest('same-session', 'old-request', 'stale request cancelled')).toBe(1);
    await expect(cancelled).rejects.toMatchObject({
      message: 'stale request cancelled',
      code: QUEUE_CANCELLED,
    });
    await expect(kept).resolves.toBe('kept');
    await active;
  });

  test('preserves a caller-provided cancellation Error and code', async () => {
    const q = new ProcessQueue({ maxConcurrency: 1 });
    const blocker = new Promise(resolve => setTimeout(resolve, 50));
    const active = q.enqueue('blocker', () => blocker);
    const customError = Object.assign(new Error('ACP cancelled'), {
      code: 'ACP_CANCELLED',
    });
    const cancelled = q.enqueue('acp-session', () => Promise.resolve(), {
      requestID: 'acp-request',
    });

    expect(q.cancelRequest('acp-session', 'acp-request', customError)).toBe(1);
    await expect(cancelled).rejects.toBe(customError);
    await active;
  });

  test('cancelAll preserves a caller-provided Error and code', async () => {
    const q = new ProcessQueue({ maxConcurrency: 1 });
    const blocker = new Promise(resolve => setTimeout(resolve, 50));
    const active = q.enqueue('blocker', () => blocker);
    const customError = Object.assign(new Error('shutdown cancelled'), {
      code: 'CUSTOM_SHUTDOWN_CANCELLED',
    });
    const cancelled = q.enqueue('queued', () => Promise.resolve());

    q.cancelAll(customError);
    await expect(cancelled).rejects.toBe(customError);
    await active;
  });

  test('getStatus reports correctly', async () => {
    const q = new ProcessQueue({ maxConcurrency: 1 });
    const blocker = () => new Promise(resolve => setTimeout(resolve, 100));
    const fast = () => Promise.resolve();
    const p1 = q.enqueue('s1', blocker);
    const p2 = q.enqueue('s2', fast);
    // Give microtask queue a tick
    await new Promise(r => setTimeout(r, 10));
    const status = q.getStatus();
    expect(status.activeCount).toBe(1);
    expect(status.queuedCount).toBe(1);
    await p1; await p2;
  });
});
