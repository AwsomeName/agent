const { createMessageGuard, parseRequestTimestamp, dedupeKey } = require('../src/message-guard');

describe('message guard', () => {
  test('parses timestamp embedded in request ids', () => {
    expect(parseRequestTimestamp('msg-1783306354157-8796AD')).toBe(1783306354157);
    expect(parseRequestTimestamp('ft-agent_4a639cb888a15d75-1783074648302')).toBe(1783074648302);
    expect(parseRequestTimestamp('no-ts')).toBeNull();
  });

  test('uses chunk index for user_text_chunk dedupe key', () => {
    expect(dedupeKey({ cc_type: 'user_text_chunk', request_id: 'chunk-1783306354157-A', chunk_index: 1 }))
      .toBe('user_text_chunk:chunk-1783306354157-A:1');
    expect(dedupeKey({ cc_type: 'user_text', request_id: 'msg-1783306354157-A' }))
      .toBe('user_text:msg-1783306354157-A');
  });

  test('drops startup replayed user_text before current agent boot', () => {
    const guard = createMessageGuard({
      startedAt: 1783306500000,
      startupReplayGraceMs: 60 * 1000,
      maxRequestAgeMs: 10 * 60 * 1000,
    });

    const result = guard.check(
      { cc_type: 'user_text', request_id: 'msg-1783301932274-239FBA' },
      1783306505000
    );

    expect(result.drop).toBe(true);
    expect(result.reason).toBe('startup_replay');
  });

  test('allows fresh request and drops same request id on redelivery', () => {
    const guard = createMessageGuard({
      startedAt: 1783306300000,
      startupReplayGraceMs: 60 * 1000,
      maxRequestAgeMs: 10 * 60 * 1000,
    });
    const data = { cc_type: 'upgrade_agent', request_id: 'upgrade-1783306354157-8796AD' };

    expect(guard.check(data, 1783306355000).drop).toBe(false);
    const duplicate = guard.check(data, 1783306356000);
    expect(duplicate.drop).toBe(true);
    expect(duplicate.reason).toBe('duplicate_request');
  });

  test('does not dedupe different chunks from the same chunked request', () => {
    const guard = createMessageGuard({
      startedAt: 1783306300000,
      startupReplayGraceMs: 60 * 1000,
      maxRequestAgeMs: 10 * 60 * 1000,
    });
    const base = { cc_type: 'user_text_chunk', request_id: 'chunk-1783306354157-8796AD' };

    expect(guard.check({ ...base, chunk_index: 0 }, 1783306355000).drop).toBe(false);
    expect(guard.check({ ...base, chunk_index: 1 }, 1783306355001).drop).toBe(false);
    const duplicate = guard.check({ ...base, chunk_index: 1 }, 1783306355002);
    expect(duplicate.drop).toBe(true);
    expect(duplicate.reason).toBe('duplicate_request');
  });
});
