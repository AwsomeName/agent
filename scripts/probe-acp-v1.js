#!/usr/bin/env node

const path = require('path');
const { AcpProcessConnection } = require('../src/acp/process-launcher');

function parseArgs(argv) {
  const options = { args: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--arg') options.args.push(argv[++index]);
    else if (value === '--runtime-id') options.runtimeID = argv[++index];
    else if (value === '--command') options.command = argv[++index];
    else if (value === '--prompt') options.prompt = argv[++index];
    else if (value === '--cwd') options.cwd = argv[++index];
    else if (value === '--runtime-session-id') options.runtimeSessionID = argv[++index];
    else if (value === '--initialize-timeout-ms') options.initializeTimeoutMs = Number(argv[++index]);
    else if (value === '--cancel-on-text') options.cancelOnText = argv[++index];
    else if (value === '--permission-config-id') options.permissionConfigID = argv[++index];
    else if (value === '--manual-permission-value') options.manualPermissionValue = argv[++index];
    else throw new Error(`Unknown argument: ${value}`);
  }
  if (!options.runtimeID || !options.command) {
    throw new Error('--runtime-id and --command are required.');
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const updates = [];
  const permissions = [];
  let cancelRequested = false;
  const descriptor = {
    id: options.runtimeID,
    label: options.runtimeID,
    command: options.command,
    args: options.args,
  };
  if (options.permissionConfigID || options.manualPermissionValue) {
    descriptor.permissionMode = {
      configId: options.permissionConfigID,
      manualValue: options.manualPermissionValue,
    };
  }
  const connection = new AcpProcessConnection(descriptor, {
    initializeTimeoutMs: options.initializeTimeoutMs || 10_000,
    onSessionUpdate: async (notification) => {
      updates.push(notification);
      const text = notification.update?.content?.type === 'text'
        ? String(notification.update.content.text || '')
        : '';
      if (!cancelRequested && options.cancelOnText && text.includes(options.cancelOnText)) {
        cancelRequested = true;
        await connection.cancel();
      }
    },
    onPermissionRequest: async (request) => {
      permissions.push(request);
      return { outcome: { outcome: 'cancelled' } };
    },
  });

  try {
    const started = await connection.start({
      cwd: path.resolve(options.cwd || process.cwd()),
      runtimeSessionId: options.runtimeSessionID || '',
    });
    const response = await connection.prompt(options.prompt || '只回复 OK');
    const text = updates
      .filter(item => (
        item.update?.sessionUpdate === 'agent_message_chunk'
        && item.update?.content?.type === 'text'
      ))
      .map(item => item.update.content.text || '')
      .join('');
    process.stdout.write(`${JSON.stringify({
      ok: true,
      protocolVersion: started.initialize.protocolVersion,
      runtimeSessionId: started.sessionId,
      stopReason: response.stopReason || '',
      text,
      updateCount: updates.length,
      permissionCount: permissions.length,
      cancelRequested,
      permissionMode: started.session?.configOptions?.find(
        option => option?.id === options.permissionConfigID
      )?.currentValue || '',
    })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      ok: false,
      code: error.code || 'ACP_PROBE_FAILED',
      error: error.message,
      stderrTail: connection.stderrTail,
    })}\n`);
    process.exitCode = 1;
  } finally {
    await connection.close().catch(() => {});
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
