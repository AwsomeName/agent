const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAgentMessageRouter } = require('../../src/agent-message-router');
const { RuntimeBridge } = require('../../src/runtime-bridge');
const { AcpRuntime } = require('../../src/runtimes/acp');
const { RecentToolApprovalCache } = require('../../src/tool-approval-dedupe');

const fakeServer = path.join(__dirname, 'fake-acp-server.js');

function logToStderr(...values) {
  process.stderr.write(`${values.map(value => String(value)).join(' ')}\n`);
}

console.log = logToStderr;
console.warn = logToStderr;
console.error = logToStderr;

function createSessions() {
  const map = new Map();
  return {
    get: id => map.get(id),
    set: (id, value) => map.set(id, value),
    delete: id => map.delete(id),
    getAll: () => Object.fromEntries(map.entries()),
  };
}

function createMockIM() {
  const messages = [];
  return {
    userID: 'agent-test',
    messages,
    async sendCustomMessage(to, ccType, payload) {
      messages.push({ to, ccType, payload });
    },
  };
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for ACP App integration condition.');
}

async function main() {
  const workspace = await fs.promises.mkdtemp(path.join(os.homedir(), '.chatcc-acp-m2-'));
  const im = createMockIM();
  const sessions = createSessions();
  const runtime = new AcpRuntime({
    id: 'fake_acp',
    label: 'Fake ACP',
    command: process.execPath,
    args: [fakeServer],
  }, {
    preflightResult: { ok: true, version: '1.0.0', resolved_path: process.execPath },
  });
  const runtimeRegistry = {
    defaultRuntimeID: 'fake_acp',
    get: id => (id === 'fake_acp' ? runtime : null),
    availability: id => (id === 'fake_acp'
      ? { ok: true, pending: false, code: '', message: '' }
      : { ok: false, pending: false, code: 'UNSUPPORTED_RUNTIME' }),
  };
  const bridge = new RuntimeBridge(im, { runtimeRegistry });
  const router = createAgentMessageRouter({
    imClient: im,
    bridge,
    sessions,
    runtime,
    runtimeRegistry,
    fileService: {},
    termBridge: {},
    config: { agentUserID: 'agent-test' },
    sessionsWithTitles: new Set(),
    tempFiles: new Set(),
    recentToolApprovals: new RecentToolApprovalCache(),
  });

  try {
    await router.handle('ipad-client', {
      cc_type: 'session_create',
      request_id: 'create-acp',
      session_id: 'session-acp',
      workspace_path: workspace,
      runtime: 'fake_acp',
    });
    await router.handle('ipad-client', {
      cc_type: 'user_text',
      request_id: 'text-acp',
      session_id: 'session-acp',
      content: 'reply OK',
    }, { traceID: 'trace-text-acp' });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'stream_end' && message.payload.request_id === 'text-acp'
    )));

    await router.handle('ipad-client', {
      cc_type: 'user_text',
      request_id: 'stop-acp',
      session_id: 'session-acp',
      content: 'wait-for-cancel',
    }, { traceID: 'trace-stop-acp' });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'stream_chunk'
      && message.payload.request_id === 'stop-acp'
      && message.payload.delta === 'working'
    )));
    await router.handle('ipad-client', {
      cc_type: 'cancel_generation',
      request_id: 'cancel-acp',
      session_id: 'session-acp',
    }, { traceID: 'trace-cancel-acp' });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'stream_end' && message.payload.request_id === 'stop-acp'
    )));

    await router.handle('ipad-client', {
      cc_type: 'user_text',
      request_id: 'permission-acp',
      session_id: 'session-acp',
      content: 'request-permission',
      permissions: {
        default_mode: 'confirm_every',
        file_read: 'confirm',
        file_edit: 'confirm',
        code_exec: 'confirm',
      },
    }, { traceID: 'trace-permission-acp' });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'agent_tool'
      && message.payload.request_id === 'permission-acp'
      && message.payload.requires_approval === true
    )));
    const permissionCard = im.messages.find(message => (
      message.ccType === 'agent_tool'
      && message.payload.request_id === 'permission-acp'
      && message.payload.requires_approval === true
    ));
    const appToolUseID = permissionCard.payload.tool_use_id;
    await router.handle('ipad-client', {
      cc_type: 'tool_approval_response',
      request_id: 'approve-acp',
      session_id: 'session-acp',
      tool_use_id: appToolUseID,
      approved: true,
      explicit_user_decision: true,
    }, { traceID: 'trace-approve-acp' });
    await router.handle('ipad-client', {
      cc_type: 'tool_approval_response',
      request_id: 'approve-acp-duplicate',
      session_id: 'session-acp',
      tool_use_id: appToolUseID,
      approved: true,
      explicit_user_decision: true,
    }, { traceID: 'trace-approve-acp-duplicate' });
    await router.handle('ipad-client', {
      cc_type: 'tool_approval_response',
      request_id: 'approve-acp-opposite',
      session_id: 'session-acp',
      tool_use_id: appToolUseID,
      approved: false,
      explicit_user_decision: true,
    }, { traceID: 'trace-approve-acp-opposite' });
    await waitFor(() => im.messages.some(message => (
      message.ccType === 'stream_end' && message.payload.request_id === 'permission-acp'
    )));

    const textEndings = im.messages.filter(message => (
      message.ccType === 'stream_end' && message.payload.request_id === 'text-acp'
    ));
    const stopEndings = im.messages.filter(message => (
      message.ccType === 'stream_end' && message.payload.request_id === 'stop-acp'
    ));
    const cancelErrors = im.messages.filter(message => (
      message.ccType === 'error' && message.payload.type === 'cancel_generation_failed'
    ));
    const permissionTools = im.messages.filter(message => (
      message.ccType === 'agent_tool'
      && message.payload.request_id === 'permission-acp'
      && message.payload.tool_use_id === appToolUseID
    ));
    const permissionEndings = im.messages.filter(message => (
      message.ccType === 'stream_end' && message.payload.request_id === 'permission-acp'
    ));
    const approvalErrors = im.messages.filter(message => (
      message.ccType === 'error' && message.payload.type === 'tool_approval_failed'
    ));
    process.stdout.write(`${JSON.stringify({
      ok: true,
      session: sessions.get('session-acp'),
      text: im.messages.filter(message => (
        message.ccType === 'stream_chunk' && message.payload.request_id === 'text-acp'
      )).map(message => message.payload.delta).join(''),
      textEndings: textEndings.map(message => message.payload),
      stopEndings: stopEndings.map(message => message.payload),
      cancelErrorCount: cancelErrors.length,
      permissionTools: permissionTools.map(message => message.payload),
      permissionEndings: permissionEndings.map(message => message.payload),
      approvalErrors: approvalErrors.map(message => message.payload),
    })}\n`);
  } finally {
    await bridge.killAll();
    await fs.promises.rm(workspace, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({
    ok: false,
    code: error.code || 'ACP_APP_INTEGRATION_FAILED',
    error: error.message,
  })}\n`);
  process.exitCode = 1;
});
