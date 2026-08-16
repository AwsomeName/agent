const path = require('path');
const { AcpBridge } = require('../../src/acp-bridge');

async function main() {
  const mode = process.argv[2] || 'resume';
  const messages = [];
  const fakeServer = path.join(__dirname, 'fake-acp-server.js');
  const bridge = new AcpBridge({
    async sendCustomMessage(_to, ccType, payload) {
      messages.push({ ccType, payload });
    },
  }, {
    descriptor: {
      id: 'fake_acp',
      label: 'Fake ACP',
      command: process.execPath,
      args: [fakeServer, mode],
      ...(mode === 'resume-no-config' ? {
        permissionMode: { configId: 'mode', manualValue: 'default' },
      } : {}),
    },
    maxConcurrency: 1,
  });

  await bridge.handleUserText('owner-resume', 'reply OK', 'session-resume', {
    cwd: process.cwd(),
    requestId: `request-${mode}`,
    runtimeSessionId: 'persisted-real-session',
  });

  const result = {
    chunks: messages
      .filter(message => message.ccType === 'stream_chunk')
      .map(message => message.payload.delta),
    endings: messages
      .filter(message => message.ccType === 'stream_end')
      .map(message => message.payload),
    controllerCount: bridge._controllers.size,
    activeTurnCount: bridge._activeTurns.size,
  };
  await bridge.killAll();
  process.stdout.write(JSON.stringify(result));
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
