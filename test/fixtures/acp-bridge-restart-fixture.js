const fs = require('fs');
const os = require('os');
const path = require('path');
const { AcpBridge } = require('../../src/acp-bridge');

function createBridge(messages, fakeServer, storePath) {
  return new AcpBridge({
    async sendCustomMessage(_to, ccType, payload) {
      messages.push({ ccType, payload });
    },
  }, {
    descriptor: {
      id: 'descriptor_generic',
      label: 'Descriptor Generic',
      command: process.execPath,
      args: [fakeServer, 'resume-persist', storePath],
    },
    maxConcurrency: 1,
  });
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-acp-resume-'));
  const storePath = path.join(tempDir, 'runtime-session.json');
  const fakeServer = path.join(__dirname, 'fake-acp-server.js');
  const firstMessages = [];
  const secondMessages = [];
  let runtimeSessionId = '';

  try {
    const firstBridge = createBridge(firstMessages, fakeServer, storePath);
    await firstBridge.handleUserText('owner', 'remember:ORANGE-731', 'chat-session', {
      cwd: process.cwd(),
      requestId: 'request-before-restart',
      onRuntimeSessionId(value) { runtimeSessionId = value; },
    });
    await firstBridge.killAll();

    const secondBridge = createBridge(secondMessages, fakeServer, storePath);
    await secondBridge.handleUserText('owner', 'recall', 'chat-session', {
      cwd: process.cwd(),
      requestId: 'request-after-restart',
      runtimeSessionId,
    });

    const output = {
      runtimeSessionId,
      before: firstMessages.filter(message => message.ccType === 'stream_end').map(message => message.payload),
      afterChunks: secondMessages.filter(message => message.ccType === 'stream_chunk').map(message => message.payload.delta),
      after: secondMessages.filter(message => message.ccType === 'stream_end').map(message => message.payload),
      activeTurnCount: secondBridge._activeTurns.size,
    };
    await secondBridge.killAll();
    process.stdout.write(JSON.stringify(output));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
