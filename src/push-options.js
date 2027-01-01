function compactPushText(value, maxLen = 80) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

function isCancelledStreamEnd(payload = {}) {
  const code = String(payload.code || '').toUpperCase();
  const finalState = String(payload.final_state || '').toLowerCase();
  return finalState === 'cancelled' || code.includes('CANCELLED');
}

function streamEndPushOptions(payload = {}, sessionID = '', accountRoute = '') {
  if (isCancelledStreamEnd(payload)) return null;

  const exitCode = Number(payload.exit_code || 0);
  const failed = Number.isFinite(exitCode) && exitCode !== 0;
  // Remote pushes can arrive after the device has switched accounts. Keep the
  // lock-screen body generic; the App validates account_route before opening
  // the routed session and renders account-scoped detail only after activation.
  const desc = failed ? '本次回复失败' : '已完成回复';

  return {
    title: failed ? 'Agent 处理失败' : 'Agent 回复完成',
    desc,
    ext: JSON.stringify({
      session_id: sessionID || '',
      push_type: 'agent_reply',
      account_route: accountRoute || '',
    }),
    ignoreBadge: true,
  };
}

// The IM provider selects background recipients through offlinePushInfo.
function threadPushOptions(event, accountRoute) {
  if (event.type === 'turn_ended') {
    return streamEndPushOptions({
      final_state: event.status === 'interrupted' ? 'cancelled' : event.status,
      exit_code: event.status === 'failed' ? 1 : 0,
    }, '', accountRoute);
  }
  if (event.type !== 'interactions' || !event.interactions?.length) return null;
  return {
    title: 'Agent',
    desc: '有待处理的请求',
    ext: JSON.stringify({ push_type: 'tool_confirm', account_route: accountRoute }),
    ignoreBadge: true,
  };
}

module.exports = {
  threadPushOptions,
  compactPushText,
  isCancelledStreamEnd,
  streamEndPushOptions,
};
