const fs = require('fs');
const path = require('path');
const os = require('os');
const { rotateLogStream, getLogFilePath, cleanupOldLogs } = require('../src/log-rotation');

let tmpDir;

function closeStream(stream) {
  return new Promise((resolve) => {
    stream.once('close', resolve);
    stream.end();
  });
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-rotation-test-'));
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('log-rotation', () => {
  test('rotateLogStream returns a new WriteStream', async () => {
    const stream = rotateLogStream(tmpDir, null);
    expect(stream).toBeDefined();
    expect(typeof stream.write).toBe('function');
    await closeStream(stream);
  });

  test('rotateLogStream closes old stream', async () => {
    const oldStream = fs.createWriteStream(path.join(tmpDir, 'old.log'), { flags: 'a' });
    const ended = new Promise(resolve => oldStream.on('finish', resolve));
    const stream = rotateLogStream(tmpDir, oldStream);
    await ended;
    await closeStream(stream);
  });

  // Bug #14: new stream has error handler
  test('new stream has error listener to prevent silent log loss', async () => {
    const stream = rotateLogStream(tmpDir, null);
    const listeners = stream.listenerCount('error');
    expect(listeners).toBeGreaterThan(0);
    await closeStream(stream);
  });

  test('error handler on stream does not throw', async () => {
    const stream = rotateLogStream(tmpDir, null);
    // Emit an error — should be caught by the handler, not throw
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    stream.emit('error', new Error('disk full'));
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Write error'));
    consoleSpy.mockRestore();
    await closeStream(stream);
  });

  test('cleanupOldLogs removes old log files', () => {
    // Create a log file with an old date
    const oldDate = new Date(Date.now() - 10 * 86400000);
    const stamp = oldDate.toISOString().slice(0, 10);
    const oldFile = path.join(tmpDir, `agent-${stamp}.log`);
    fs.writeFileSync(oldFile, 'old log');
    expect(fs.existsSync(oldFile)).toBe(true);

    cleanupOldLogs(tmpDir, 7);
    expect(fs.existsSync(oldFile)).toBe(false);
  });
});
