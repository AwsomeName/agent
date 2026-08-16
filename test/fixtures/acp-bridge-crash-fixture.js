const path = require('path');
const { spawn } = require('child_process');
const { AcpBridge } = require('../../src/acp-bridge');

async function main() {
  const messages = [];
  let spawnCount = 0;
  const fakeServer = path.join(__dirname, 'fake-acp-server.js');
  const mode = process.argv[2] || 'exit-during-prompt';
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
    },
    controllerOptions: {
      spawn(command, args, options) {
        spawnCount += 1;
        return spawn(command, args, options);
      },
    },
    maxConcurrency: 1,
  });

  await bridge.handleUserText('owner-crash', 'do not replay', 'session-crash', {
    cwd: process.cwd(),
    requestId: 'request-crash',
    traceId: 'trace-crash',
  });

  process.stdout.write(JSON.stringify({
    endings: messages
      .filter(message => message.ccType === 'stream_end')
      .map(message => message.payload),
    spawnCount,
    controllerCount: bridge._controllers.size,
    activeTurnCount: bridge._activeTurns.size,
  }));
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
