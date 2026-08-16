const readline = require('readline');
const fs = require('fs');

let sessionCounter = 0;
let pendingPrompt = null;
let pendingPermissionPrompt = null;
const mode = process.argv[2] || 'normal';
const sessionStorePath = process.argv[3] || '';
let currentPermissionMode = 'auto';
let currentSessionId = '';
const stubbornInterval = mode === 'ignore-cancel' ? setInterval(() => {}, 1_000) : null;
const transportClosedInterval = mode === 'close-stdout-during-prompt'
  ? setInterval(() => {}, 1_000)
  : null;

function readPersistedSession() {
  if (!sessionStorePath) return null;
  try { return JSON.parse(fs.readFileSync(sessionStorePath, 'utf8')); } catch { return null; }
}

function writePersistedSession(value) {
  if (sessionStorePath) fs.writeFileSync(sessionStorePath, JSON.stringify(value));
}

function configOptions() {
  return [{
    type: 'select',
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    currentValue: currentPermissionMode,
    options: mode === 'missing-manual-mode'
      ? [{ value: 'auto', name: 'Auto' }]
      : [
        { value: 'default', name: 'Default' },
        { value: 'auto', name: 'Auto' },
      ],
  }];
}

function write(message, split = false) {
  const line = `${JSON.stringify(message)}\n`;
  if (!split) {
    process.stdout.write(line);
    return;
  }
  const midpoint = Math.max(1, Math.floor(line.length / 2));
  process.stdout.write(line.slice(0, midpoint));
  setImmediate(() => process.stdout.write(line.slice(midpoint)));
}

function response(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

function responseError(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

function update(sessionId, text) {
  write({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  }, true);
}

function toolUpdate(sessionId, status, rawOutput = '') {
  write({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: status === 'pending' ? 'tool_call' : 'tool_call_update',
        toolCallId: 'fake-shared-tool-id',
        title: 'Write acp-integration.txt',
        kind: 'edit',
        status,
        locations: [{ path: 'acp-integration.txt' }],
        rawInput: { file_path: 'acp-integration.txt', content: 'ACP_INTEGRATION_OK' },
        rawOutput,
      },
    },
  });
}

const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  const message = JSON.parse(line);
  if (!message.method && message.id === 'fake-permission-request') {
    const prompt = pendingPermissionPrompt;
    pendingPermissionPrompt = null;
    const selected = message.result?.outcome?.outcome === 'selected'
      ? message.result.outcome.optionId
      : 'cancelled';
    toolUpdate(prompt.params.sessionId, selected === 'fake-allow-once' ? 'completed' : 'failed', selected);
    update(prompt.params.sessionId, selected);
    setTimeout(() => response(prompt.id, { stopReason: 'end_turn' }), 100);
    return;
  }
  if (message.method === 'initialize') {
    if (mode === 'malformed-initialize') {
      process.stdout.write('{not-json}\n');
      setImmediate(() => process.exit(2));
      return;
    }
    response(message.id, {
      protocolVersion: mode === 'wrong-version' ? 2 : 1,
      agentCapabilities: {
        loadSession: mode === 'resume' || mode === 'resume-fail'
          || mode === 'resume-persist' || mode === 'resume-no-config'
          || mode === 'exit-during-load',
      },
      agentInfo: { name: 'ChatCC Fake ACP Server', version: '1.0.0' },
    });
    return;
  }
  if (message.method === 'session/new') {
    if (mode === 'resume' || mode === 'resume-fail' || mode === 'resume-no-config'
      || mode === 'exit-during-load') {
      responseError(message.id, -32002, 'session/new must not be used for resume');
      return;
    }
    sessionCounter += 1;
    currentSessionId = `fake-acp-session-${sessionCounter}`;
    if (mode === 'resume-persist') {
      writePersistedSession({ sessionId: currentSessionId, memory: '' });
    }
    response(message.id, {
      sessionId: currentSessionId,
      configOptions: configOptions(),
    });
    return;
  }
  if (message.method === 'session/load') {
    if (mode === 'exit-during-load') {
      process.exit(8);
      return;
    }
    if (mode === 'resume-fail') {
      responseError(message.id, -32001, 'persisted session not found');
      return;
    }
    if (mode === 'resume-persist') {
      const persisted = readPersistedSession();
      if (!persisted || persisted.sessionId !== message.params.sessionId) {
        responseError(message.id, -32001, 'persisted session not found');
        return;
      }
      currentSessionId = persisted.sessionId;
    }
    update(message.params.sessionId, 'OLD_HISTORY');
    setImmediate(() => response(
      message.id,
      mode === 'resume-no-config' ? {} : { configOptions: configOptions() }
    ));
    return;
  }
  if (message.method === 'session/set_config_option') {
    currentPermissionMode = message.params?.value || currentPermissionMode;
    response(message.id, { configOptions: configOptions() });
    return;
  }
  if (message.method === 'session/prompt') {
    if (mode === 'exit-during-prompt') {
      process.exit(7);
      return;
    }
    if (mode === 'close-stdout-during-prompt') {
      process.stderr.write('transport closed token=secret-value path=/Users/private/project\n');
      process.stdout.end();
      return;
    }
    const text = message.params?.prompt?.find(block => block.type === 'text')?.text || '';
    if (mode === 'resume-persist' && text.startsWith('remember:')) {
      const persisted = readPersistedSession() || { sessionId: currentSessionId };
      writePersistedSession({ ...persisted, memory: text.slice('remember:'.length) });
      update(message.params.sessionId, 'STORED');
      setImmediate(() => response(message.id, { stopReason: 'end_turn' }));
      return;
    }
    if (mode === 'resume-persist' && text === 'recall') {
      update(message.params.sessionId, readPersistedSession()?.memory || 'MISSING');
      setImmediate(() => response(message.id, { stopReason: 'end_turn' }));
      return;
    }
    if (text === 'wait-for-cancel') {
      pendingPrompt = message;
      update(message.params.sessionId, 'working');
      return;
    }
    if (text === 'request-permission') {
      pendingPermissionPrompt = message;
      toolUpdate(message.params.sessionId, 'in_progress');
      write({
        jsonrpc: '2.0',
        id: 'fake-permission-request',
        method: 'session/request_permission',
        params: {
          sessionId: message.params.sessionId,
          toolCall: {
            toolCallId: 'fake-shared-tool-id',
            title: 'Write acp-integration.txt',
            kind: 'edit',
            locations: [{ path: 'acp-integration.txt' }],
          },
          options: [
            { optionId: 'fake-allow-once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'fake-allow-always', kind: 'allow_always', name: 'Always allow' },
            { optionId: 'fake-reject-once', kind: 'reject_once', name: 'Reject once' },
          ],
        },
      });
      return;
    }
    update(message.params.sessionId, 'O');
    setImmediate(() => {
      update(message.params.sessionId, 'K');
      setImmediate(() => response(message.id, { stopReason: 'end_turn' }));
    });
    return;
  }
  if (message.method === 'session/cancel' && pendingPrompt) {
    if (mode === 'ignore-cancel') return;
    const prompt = pendingPrompt;
    pendingPrompt = null;
    response(prompt.id, { stopReason: 'cancelled' });
  }
});

process.stdin.on('end', () => {
  if (stubbornInterval || transportClosedInterval) return;
  process.exit(0);
});
