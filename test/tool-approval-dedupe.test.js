const { RecentToolApprovalCache } = require('../src/tool-approval-dedupe');

describe('RecentToolApprovalCache', () => {
  test('recognizes duplicate accepted approval responses', () => {
    let now = 1000;
    const cache = new RecentToolApprovalCache({ now: () => now, ttlMs: 5000 });
    const payload = {
      from: 'user1',
      sessionID: 'sess-1',
      toolUseID: 'call-1',
      approved: true,
    };

    expect(cache.has(payload)).toBe(false);
    cache.mark(payload);
    expect(cache.has(payload)).toBe(true);

    now += 6000;
    expect(cache.has(payload)).toBe(false);
  });

  test('keeps sessions and decisions isolated', () => {
    const cache = new RecentToolApprovalCache({ now: () => 1000, ttlMs: 5000 });
    cache.mark({
      from: 'user1',
      sessionID: 'sess-1',
      toolUseID: 'call-1',
      approved: true,
    });

    expect(cache.has({
      from: 'user1',
      sessionID: 'sess-2',
      toolUseID: 'call-1',
      approved: true,
    })).toBe(false);
    expect(cache.has({
      from: 'user1',
      sessionID: 'sess-1',
      toolUseID: 'call-1',
      approved: false,
    })).toBe(false);
  });

  test('reports the first accepted decision without crossing sessions', () => {
    const cache = new RecentToolApprovalCache({ now: () => 1000, ttlMs: 5000 });
    cache.mark({
      from: 'user1',
      sessionID: 'sess-1',
      toolUseID: 'call-1',
      approved: true,
    });

    expect(cache.getDecision({
      from: 'user1',
      sessionID: 'sess-1',
      toolUseID: 'call-1',
    })).toEqual({ found: true, approved: true });
    expect(cache.getDecision({
      from: 'user1',
      sessionID: 'sess-2',
      toolUseID: 'call-1',
    })).toEqual({ found: false, approved: null });
  });
});
