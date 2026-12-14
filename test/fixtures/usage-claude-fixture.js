#!/usr/bin/env node
// Offline stream-json runtime: exercises the same stdin/control path as the probe.
if (process.argv.includes('--version')) { console.log('2.1.204'); process.exit(0); }
const readline = require('readline');
const emit = e => process.stdout.write(`${JSON.stringify(e)}\n`);
const partial = process.argv.includes('--include-partial-messages');
const call = (id, output, parent = null) => {
  if (partial) {
    emit({ type: 'stream_event', session_id: 'usage-runtime', parent_tool_use_id: parent, event: {
      type: 'message_start', message: { id, model: 'glm-5.1', usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 9 } },
    } });
    emit({ type: 'stream_event', parent_tool_use_id: parent, event: { type: 'message_delta', usage: { output_tokens: output } } });
    emit({ type: 'stream_event', parent_tool_use_id: parent, event: { type: 'message_stop' } });
  }
  emit({ type: 'assistant', session_id: 'usage-runtime', parent_tool_use_id: parent, request_id: `req-${id}`,
    message: { id, model: 'glm-5.1', usage: { input_tokens: 100, output_tokens: 1 }, content: [{ type: 'text', text: 'OK' }] } });
};
readline.createInterface({ input: process.stdin }).on('line', line => {
  const e = JSON.parse(line);
  if (e.type === 'user') {
    emit({ type: 'system', subtype: 'init', session_id: 'usage-runtime', claude_code_version: '2.1.204', model: 'glm-5.1' });
    call('fixture-before-tool', 11);
    emit({ type: 'control_request', request_id: 'control-usage', request: {
      subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool-usage', input: { command: 'pwd' },
    } });
  }
  if (e.type === 'control_response') {
    call('fixture-after-tool', 17);
    call('fixture-child', 7, 'child-tool');
    emit({ type: 'result', subtype: 'success', is_error: false, session_id: 'usage-runtime', result: 'OK', usage: { input_tokens: 200, output_tokens: 28 },
      modelUsage: { 'glm-5.1': { inputTokens: 300, outputTokens: 35 } } });
    process.exit(0);
  }
});
