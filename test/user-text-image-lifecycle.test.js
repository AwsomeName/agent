const fs = require('fs');
const os = require('os');
const path = require('path');

const mockDownloadImage = jest.fn();
jest.mock('../src/image-downloader', () => ({
  downloadImage: (...args) => mockDownloadImage(...args),
}));

const { handleUserTextMessage } = require('../src/user-text-route');
const { CodexBridge } = require('../src/codex-bridge');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for asynchronous image cleanup');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function createSessions(session) {
  const map = new Map([[session.id, session]]);
  return {
    get: jest.fn(id => map.get(id) || null),
    set: jest.fn((id, value) => map.set(id, value)),
  };
}

function createIM(send = async () => 'message-id') {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
      return send(to, ccType, payload);
    }),
  };
}

function createArgs(overrides = {}) {
  const workspacePath = overrides.workspacePath || os.homedir();
  const sessionRuntime = overrides.sessionRuntime || 'claude_code';
  const session = {
    id: 'session-image',
    clientID: 'client-image',
    workspacePath,
    runtime: sessionRuntime,
  };
  const runtimeState = overrides.runtimeState || { current: 'ready' };
  const runtimeRegistry = {
    availability: jest.fn(() => {
      if (runtimeState.current === 'ready') return { ok: true, pending: false, code: '', message: '' };
      if (runtimeState.current === 'pending') {
        return { ok: false, pending: true, code: 'RUNTIME_STATUS_PENDING', message: 'checking' };
      }
      return { ok: false, pending: false, code: 'RUNTIME_UNAVAILABLE', message: 'runtime unavailable' };
    }),
    get: jest.fn(() => (runtimeState.current === 'ready' ? { id: sessionRuntime } : null)),
  };
  const bridge = overrides.bridge || {
    runtimeRegistry,
    handleUserText: jest.fn(async (_from, _content, _sessionID, options) => {
      await options.onImagesConsumed?.();
    }),
  };
  if (!bridge.runtimeRegistry) bridge.runtimeRegistry = runtimeRegistry;
  return {
    from: 'client-image',
    data: {
      cc_type: 'user_text',
      session_id: session.id,
      msg_id: 'msg-image',
      request_id: 'req-image',
      content: 'first-with-image',
      images: ['https://example.test/image.png'],
      ...overrides.data,
    },
    imClient: overrides.imClient || createIM(),
    bridge,
    sessions: createSessions(session),
    runtime: { id: sessionRuntime },
    sessionsWithTitles: new Set(),
    tempFiles: overrides.tempFiles || new Set(),
    traceID: 'trace-image',
    runtimeState,
  };
}

describe('user_text image lifecycle', () => {
  let tempDir;

  beforeEach(() => {
    mockDownloadImage.mockReset();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-user-image-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  test('pending Runtime with images skips download and bridge and sends one final stream_end', async () => {
    const args = createArgs({ runtimeState: { current: 'pending' } });

    await handleUserTextMessage(args);

    expect(mockDownloadImage).not.toHaveBeenCalled();
    expect(args.bridge.handleUserText).not.toHaveBeenCalled();
    expect(args.imClient.messages.filter(message => message.ccType === 'stream_end')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          msg_id: 'msg-image',
          request_id: 'req-image',
          session_id: 'session-image',
          trace_id: 'trace-image',
          traceId: 'trace-image',
          final_state: 'final_error',
          code: 'RUNTIME_STATUS_PENDING',
        }),
      }),
    ]);
  });

  test('deferred image preparation preserves user_text bridge order', async () => {
    const download = deferred();
    const bridgeOrder = [];
    const bridge = {
      handleUserText: jest.fn(async (_from, content, _sessionID, options) => {
        bridgeOrder.push(content);
        await options.onImagesConsumed?.();
      }),
    };
    const args = createArgs({ bridge });
    mockDownloadImage.mockImplementation(async (_url, trackedFiles) => {
      const file = await download.promise;
      trackedFiles.add(file);
      return file;
    });

    const orderedDispatch = (async () => {
      await handleUserTextMessage(args);
      await handleUserTextMessage({
        ...args,
        data: {
          ...args.data,
          msg_id: 'msg-plain',
          request_id: 'req-plain',
          content: 'second-plain',
          images: [],
        },
      });
    })();
    await new Promise(resolve => setImmediate(resolve));
    expect(bridgeOrder).toEqual([]);

    const imagePath = path.join(tempDir, 'deferred.png');
    fs.writeFileSync(imagePath, 'image');
    download.resolve(imagePath);
    await orderedDispatch;

    expect(bridgeOrder).toEqual(['first-with-image', 'second-plain']);
    await waitFor(() => !fs.existsSync(imagePath) && args.tempFiles.size === 0);
    expect(fs.existsSync(imagePath)).toBe(false);
    expect(args.tempFiles.size).toBe(0);
  });

  test('Runtime becoming pending during download cleans the image before one final stream_end', async () => {
    const download = deferred();
    const runtimeState = { current: 'ready' };
    const tempFiles = new Set();
    const args = createArgs({ runtimeState, tempFiles });
    mockDownloadImage.mockImplementation(async (_url, trackedFiles) => {
      const file = await download.promise;
      trackedFiles.add(file);
      return file;
    });

    const task = handleUserTextMessage(args);
    const imagePath = path.join(tempDir, 'became-pending.png');
    fs.writeFileSync(imagePath, 'image');
    runtimeState.current = 'pending';
    download.resolve(imagePath);
    await task;

    expect(args.bridge.handleUserText).not.toHaveBeenCalled();
    expect(args.imClient.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
    expect(fs.existsSync(imagePath)).toBe(false);
    expect(tempFiles.has(imagePath)).toBe(false);
  });

  test('ready Runtime with all image downloads failed sends an explicit final stream_end', async () => {
    const args = createArgs();
    mockDownloadImage.mockRejectedValue(new Error('download failed'));

    await handleUserTextMessage(args);

    expect(args.bridge.handleUserText).not.toHaveBeenCalled();
    expect(args.imClient.messages.filter(message => message.ccType === 'stream_end')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          msg_id: 'msg-image',
          request_id: 'req-image',
          session_id: 'session-image',
          trace_id: 'trace-image',
          traceId: 'trace-image',
          final_state: 'final_error',
          code: 'IMAGE_DOWNLOAD_FAILED',
        }),
      }),
    ]);
  });

  test('partial failure still runs once and removes every downloaded temporary file', async () => {
    const firstPath = path.join(tempDir, 'partial-success.png');
    fs.writeFileSync(firstPath, 'image');
    const args = createArgs({
      data: { images: ['https://example.test/one.png', 'https://example.test/two.png'] },
    });
    mockDownloadImage
      .mockImplementationOnce(async (_url, trackedFiles) => {
        trackedFiles.add(firstPath);
        return firstPath;
      })
      .mockRejectedValueOnce(new Error('second failed'));

    await handleUserTextMessage(args);

    expect(args.bridge.handleUserText).toHaveBeenCalledTimes(1);
    expect(args.imClient.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(0);
    await waitFor(() => !fs.existsSync(firstPath) && args.tempFiles.size === 0);
    expect(fs.existsSync(firstPath)).toBe(false);
    expect(args.tempFiles.size).toBe(0);
  });

  test('download and feedback send failures leave no files and no unhandled rejection', async () => {
    const leakedPath = path.join(tempDir, 'download-threw.png');
    fs.writeFileSync(leakedPath, 'partial');
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const args = createArgs({
      imClient: createIM(async () => { throw new Error('IM send failed'); }),
    });
    mockDownloadImage.mockImplementation(async (_url, trackedFiles) => {
      trackedFiles.add(leakedPath);
      throw new Error('download exploded');
    });

    try {
      await expect(handleUserTextMessage(args)).resolves.toBeUndefined();
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandled).toHaveLength(0);
      expect(fs.existsSync(leakedPath)).toBe(false);
      expect(args.tempFiles.size).toBe(0);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  test('real CodexBridge cleanup waits for its Promise and does not require onImagesConsumed', async () => {
    const imagePath = path.join(tempDir, 'codex-success.png');
    fs.writeFileSync(imagePath, 'image');
    const codexFinished = deferred();
    const imClient = createIM();
    const codexRunner = jest.fn(async ({ images }) => {
      expect(images).toEqual([imagePath]);
      await codexFinished.promise;
      return { exitCode: 0, stderrTail: '' };
    });
    const bridge = new CodexBridge(imClient, { codexRunner, maxConcurrency: 1 });
    const args = createArgs({
      bridge,
      imClient,
      sessionRuntime: 'codex',
    });
    mockDownloadImage.mockImplementation(async (_url, trackedFiles) => {
      trackedFiles.add(imagePath);
      return imagePath;
    });

    await handleUserTextMessage(args);
    await waitFor(() => codexRunner.mock.calls.length === 1);

    expect(fs.existsSync(imagePath)).toBe(true);
    expect(args.tempFiles.has(imagePath)).toBe(true);

    codexFinished.resolve();
    await waitFor(() => !fs.existsSync(imagePath) && args.tempFiles.size === 0);

    expect(fs.existsSync(imagePath)).toBe(false);
    expect(args.tempFiles.size).toBe(0);
  });

  test('asynchronous bridge rejection is contained, correlated, cleaned, and does not duplicate terminal output', async () => {
    const imagePath = path.join(tempDir, 'bridge-rejection.png');
    fs.writeFileSync(imagePath, 'image');
    const imClient = createIM();
    const bridgeFailure = deferred();
    const bridge = {
      handleUserText: jest.fn(async () => {
        await imClient.sendCustomMessage('client-image', 'stream_end', {
          msg_id: 'msg-image',
          request_id: 'req-image',
          session_id: 'session-image',
          trace_id: 'trace-image',
          final_state: 'final_error',
          code: 'BRIDGE_REPORTED_ERROR',
        });
        await bridgeFailure.promise;
      }),
    };
    const args = createArgs({ bridge, imClient });
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    process.on('unhandledRejection', onUnhandled);
    mockDownloadImage.mockImplementation(async (_url, trackedFiles) => {
      trackedFiles.add(imagePath);
      return imagePath;
    });

    try {
      await handleUserTextMessage(args);
      bridgeFailure.reject(new Error('bridge rejected asynchronously'));
      await waitFor(() => !fs.existsSync(imagePath) && args.tempFiles.size === 0);
      await new Promise(resolve => setImmediate(resolve));

      expect(unhandled).toHaveLength(0);
      expect(imClient.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('session_id=session-image'),
        expect.stringContaining('request_id=req-image'),
        expect.stringContaining('trace_id=trace-image'),
        expect.stringContaining('bridge rejected asynchronously')
      );
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
      errorSpy.mockRestore();
    }
  });

  test('Claude-style callback cleanup and Promise settlement are idempotent', async () => {
    const imagePath = path.join(tempDir, 'claude-callback.png');
    fs.writeFileSync(imagePath, 'image');
    const unlinkSpy = jest.spyOn(fs.promises, 'unlink');
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const bridge = {
      handleUserText: jest.fn(async (_from, _content, _sessionID, options) => {
        await options.onImagesConsumed();
      }),
    };
    const args = createArgs({ bridge });
    mockDownloadImage.mockImplementation(async (_url, trackedFiles) => {
      trackedFiles.add(imagePath);
      return imagePath;
    });

    try {
      await handleUserTextMessage(args);
      await waitFor(() => !fs.existsSync(imagePath) && args.tempFiles.size === 0);

      expect(unlinkSpy.mock.calls.filter(([filePath]) => filePath === imagePath)).toHaveLength(1);
      expect(errorSpy.mock.calls.flat().join(' ')).not.toContain('ENOENT');
      expect(args.imClient.messages.filter(message => message.ccType === 'stream_end')).toHaveLength(0);
    } finally {
      unlinkSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test('non-array images emit one correlated final error without download or bridge execution', async () => {
    const args = createArgs({ data: { images: 'not-an-array' } });

    await handleUserTextMessage(args);

    expect(mockDownloadImage).not.toHaveBeenCalled();
    expect(args.bridge.handleUserText).not.toHaveBeenCalled();
    expect(args.imClient.messages.filter(message => message.ccType === 'stream_end')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          msg_id: 'msg-image',
          request_id: 'req-image',
          session_id: 'session-image',
          trace_id: 'trace-image',
          traceId: 'trace-image',
          final_state: 'final_error',
          code: 'IMAGE_PAYLOAD_INVALID',
        }),
      }),
    ]);
  });
});
