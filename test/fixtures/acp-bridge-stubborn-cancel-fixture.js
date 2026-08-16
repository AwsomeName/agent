const path = require('path');
const { AcpBridge } = require('../../src/acp-bridge');
const { AcpProcessConnection } = require('../../src/acp/process-launcher');

const fakeServer = path.join(__dirname, 'fake-acp-server.js');

async function waitFor(predicate, timeoutMs = 2_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for stubborn ACP child.');
}

async function main() {
  const messages = [];
  const imClient = {
    async sendCustomMessage(to, ccType, payload) {
      messages.push({ to, ccType, payload });
    },
  };
  let controller;
  const bridge = new AcpBridge(imClient, {
    descriptor: {
      id: 'fake_acp',
      label: 'Fake ACP',
      command: process.execPath,
      args: [fakeServer, 'ignore-cancel'],
    },
    cancelGraceMs: 50,
    controllerFactory(runtimeDescriptor, controllerOptions) {
      controller = new AcpProcessConnection(runtimeDescriptor, {
        ...controllerOptions,
        shutdownGraceMs: 100,
        shutdownKillWaitMs: 100,
      });
      return controller;
    },
  });

  try {
    const turn = bridge.handleUserText(
      'owner-1',
      'wait-for-cancel',
      'real-stubborn-session',
      { requestId: 'real-stubborn-request' }
    );
    await waitFor(() => messages.some(message => (
      message.ccType === 'stream_chunk' && message.payload.delta === 'working'
    )));
    const cancelResult = await bridge.cancelGeneration('real-stubborn-session', 'owner-1', {
      cancelRequestID: 'cancel-real-stubborn',
      targetRequestID: 'real-stubborn-request',
    });
    await turn;
    process.stdout.write(`${JSON.stringify({
      ok: true,
      cancelResult,
      endings: messages
        .filter(message => message.ccType === 'stream_end')
        .map(message => message.payload),
      child: {
        pid: controller?.process?.pid || null,
        exitCode: controller?.process?.exitCode ?? null,
        signalCode: controller?.process?.signalCode || null,
      },
      activeTurnCount: bridge._activeTurns.size,
      controllerCount: bridge._controllers.size,
    })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      ok: false,
      code: error.code || 'STUBBORN_CANCEL_FIXTURE_FAILED',
      error: error.message,
      messages,
    })}\n`);
    process.exitCode = 1;
  } finally {
    await bridge.killAll().catch(() => {});
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
