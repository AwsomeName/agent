const { createSingleflight } = require('../src/index');

describe('paired client canonical refresh singleflight', () => {
  test('1000 concurrent refresh callers share one in-flight cloud operation', async () => {
    let finishRefresh;
    const refresh = jest.fn(() => new Promise(resolve => { finishRefresh = resolve; }));
    const singleflight = createSingleflight(refresh);

    const calls = Array.from({ length: 1000 }, () => singleflight('incoming_control'));
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);

    finishRefresh(['owner']);
    await expect(Promise.all(calls)).resolves.toEqual(
      Array.from({ length: 1000 }, () => ['owner'])
    );

    const laterCall = singleflight('later_control');
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(2);
    finishRefresh(['later-owner']);
    await expect(laterCall).resolves.toEqual(['later-owner']);
  });
});
