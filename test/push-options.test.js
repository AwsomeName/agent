const {
  compactPushText,
  isCancelledStreamEnd,
  streamEndPushOptions,
} = require('../src/push-options');

describe('push options', () => {
  test('streamEndPushOptions creates one completion push for final text', () => {
    expect(streamEndPushOptions({
      exit_code: 0,
      final_text: '  已经完成\n\n这是最终回复  ',
    }, 'sess-1', 'client-a')).toEqual({
      title: 'Agent 回复完成',
      desc: '已完成回复',
      ext: JSON.stringify({
        session_id: 'sess-1',
        push_type: 'agent_reply',
        account_route: 'client-a',
      }),
      ignoreBadge: true,
    });
  });

  test('streamEndPushOptions creates failure push from error text', () => {
    expect(streamEndPushOptions({
      exit_code: 1,
      error: 'boom',
    }, 'sess-2', 'client-b')).toEqual({
      title: 'Agent 处理失败',
      desc: '本次回复失败',
      ext: JSON.stringify({
        session_id: 'sess-2',
        push_type: 'agent_reply',
        account_route: 'client-b',
      }),
      ignoreBadge: true,
    });
  });

  test('streamEndPushOptions skips explicit cancellation', () => {
    expect(isCancelledStreamEnd({ final_state: 'cancelled' })).toBe(true);
    expect(streamEndPushOptions({ exit_code: 1, final_state: 'cancelled' }, 'sess-3')).toBeNull();
    expect(streamEndPushOptions({ exit_code: 1, code: 'CODEX_CANCELLED' }, 'sess-3')).toBeNull();
  });

  test('compactPushText trims whitespace and caps length', () => {
    const text = compactPushText(`a\n${'b'.repeat(120)}`, 20);
    expect(text).toHaveLength(20);
    expect(text.endsWith('…')).toBe(true);
    expect(text.includes('\n')).toBe(false);
  });
});
