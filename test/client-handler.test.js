jest.mock('../src/config', () => ({
  readPairedClients: jest.fn(),
  removePairedClient: jest.fn(),
  revokePairedClientFromCloud: jest.fn(),
}));

const {
  readPairedClients,
  removePairedClient,
  revokePairedClientFromCloud,
} = require('../src/config');
const {
  handleClientList,
  handleClientRemove,
  replaceSetContents,
  revokeCanonicalPairing,
} = require('../src/client-handler');

function createMockIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

const OWNER = 'owner-001';
const CLIENT_A = 'client-A';
const CLIENT_B = 'client-B';

const defaultClients = [
  { client_id: OWNER, role: 'owner', paired_at: '2026-01-01' },
  { client_id: CLIENT_A, role: 'owner', paired_at: '2026-01-02' },
  { client_id: CLIENT_B, role: 'owner', paired_at: '2026-01-03' },
];

describe('handleClientList', () => {
  let im;

  beforeEach(() => {
    im = createMockIM();
    jest.clearAllMocks();
  });

  test('paired client requests list → returns ok with client list', async () => {
    readPairedClients.mockReturnValue(defaultClients);

    await handleClientList(im, OWNER, {
      request_id: 'req-client-list',
      trace_id: 'trace-client-list',
    });

    expect(im.sendCustomMessage).toHaveBeenCalledWith(OWNER, 'client_list_response', {
      request_id: 'req-client-list',
      traceId: 'trace-client-list',
      trace_id: 'trace-client-list',
      status: 'ok',
      clients: [
        { client_id: OWNER, role: 'owner', paired_at: '2026-01-01' },
        { client_id: CLIENT_A, role: 'owner', paired_at: '2026-01-02' },
        { client_id: CLIENT_B, role: 'owner', paired_at: '2026-01-03' },
      ],
    });
  });

  test('another paired client requests list → returns ok', async () => {
    readPairedClients.mockReturnValue(defaultClients);

    await handleClientList(im, CLIENT_A);

    const msg = im.messages[0];
    expect(msg.ccType).toBe('client_list_response');
    expect(msg.payload.status).toBe('ok');
  });

  test('unpaired client requests list → returns error', async () => {
    readPairedClients.mockReturnValue(defaultClients);

    await handleClientList(im, 'ghost');

    const msg = im.messages[0];
    expect(msg.ccType).toBe('client_list_response');
    expect(msg.payload.status).toBe('error');
    expect(msg.payload.message).toMatch(/paired/i);
  });

  test('sendCustomMessage failure → console.error, no throw', async () => {
    readPairedClients.mockReturnValue(defaultClients);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    im.sendCustomMessage.mockRejectedValue(new Error('network down'));

    await expect(handleClientList(im, OWNER)).resolves.toBeUndefined();
    errorSpy.mockRestore();
  });
});

describe('handleClientRemove', () => {
  let im, pairedClientIDs;

  beforeEach(() => {
    im = createMockIM();
    pairedClientIDs = new Set([OWNER, CLIENT_A, CLIENT_B]);
    jest.clearAllMocks();
    revokePairedClientFromCloud.mockResolvedValue(true);
  });

  test('paired client removes another client → success, removed from Set', async () => {
    readPairedClients.mockReturnValue(defaultClients);
    removePairedClient.mockReturnValue([defaultClients[0], defaultClients[1]]);

    await handleClientRemove(im, OWNER, {
      request_id: 'req-client-remove',
      traceId: 'trace-client-remove',
      client_id: CLIENT_B,
    }, pairedClientIDs);

    expect(removePairedClient).toHaveBeenCalledWith(CLIENT_B);
    expect(revokePairedClientFromCloud).toHaveBeenCalledWith(CLIENT_B);
    expect(pairedClientIDs.has(CLIENT_B)).toBe(false);
    const msg = im.messages[0];
    expect(msg.payload).toEqual({
      request_id: 'req-client-remove',
      traceId: 'trace-client-remove',
      trace_id: 'trace-client-remove',
      status: 'ok',
      client_id: CLIENT_B,
    });
  });

  test('another paired client removes client → success', async () => {
    readPairedClients.mockReturnValue(defaultClients);
    removePairedClient.mockReturnValue([defaultClients[0], defaultClients[1]]);

    await handleClientRemove(im, CLIENT_A, { client_id: CLIENT_B }, pairedClientIDs);

    const msg = im.messages[0];
    expect(msg.payload.status).toBe('ok');
    expect(removePairedClient).toHaveBeenCalledWith(CLIENT_B);
  });

  test('paired client can remove the original first client', async () => {
    readPairedClients.mockReturnValue(defaultClients);
    removePairedClient.mockReturnValue([defaultClients[1], defaultClients[2]]);

    await handleClientRemove(im, OWNER, { client_id: OWNER }, pairedClientIDs);

    const msg = im.messages[0];
    expect(msg.payload.status).toBe('ok');
    expect(removePairedClient).toHaveBeenCalledWith(OWNER);
  });

  test('unpaired client tries to remove → error', async () => {
    readPairedClients.mockReturnValue(defaultClients);

    await handleClientRemove(im, 'ghost', { client_id: CLIENT_B }, pairedClientIDs);

    const msg = im.messages[0];
    expect(msg.payload.status).toBe('error');
    expect(msg.payload.message).toMatch(/paired/i);
    expect(removePairedClient).not.toHaveBeenCalled();
  });

  test('missing client_id → error', async () => {
    readPairedClients.mockReturnValue(defaultClients);

    await handleClientRemove(im, OWNER, {}, pairedClientIDs);

    const msg = im.messages[0];
    expect(msg.payload.status).toBe('error');
    expect(msg.payload.message).toMatch(/client_id/);
  });

  test('target client_id not found → error', async () => {
    readPairedClients.mockReturnValue(defaultClients);

    await handleClientRemove(im, OWNER, { client_id: 'ghost' }, pairedClientIDs);

    const msg = im.messages[0];
    expect(msg.payload.status).toBe('error');
    expect(msg.payload.message).toBe('Client not found');
  });

  test('cloud revocation failure keeps local authorization unchanged', async () => {
    readPairedClients.mockReturnValue(defaultClients);
    revokePairedClientFromCloud.mockRejectedValue(new Error('cloud unavailable'));

    await handleClientRemove(im, OWNER, {
      request_id: 'req-cloud-failure',
      client_id: CLIENT_B,
    }, pairedClientIDs);

    expect(removePairedClient).not.toHaveBeenCalled();
    expect(pairedClientIDs.has(CLIENT_B)).toBe(true);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-cloud-failure',
      status: 'error',
      code: 'CLIENT_REMOVE_CLOUD_FAILED',
    }));
  });

  test('cloud success revokes memory and sessions even when local cache cleanup fails', async () => {
    readPairedClients.mockReturnValue(defaultClients);
    removePairedClient.mockImplementation(() => {
      const error = new Error('read-only filesystem');
      error.code = 'EACCES';
      throw error;
    });
    const onClientRemoved = jest.fn(async () => {});

    await handleClientRemove(im, OWNER, {
      request_id: 'req-local-failure',
      trace_id: 'trace-local-failure',
      client_id: CLIENT_B,
    }, pairedClientIDs, {
      onClientRemoved,
      localCleanupAttempts: 2,
      localCleanupRetryDelayMs: 0,
    });

    expect(revokePairedClientFromCloud).toHaveBeenCalledWith(CLIENT_B);
    expect(pairedClientIDs.has(CLIENT_B)).toBe(false);
    expect(onClientRemoved).toHaveBeenCalledWith(CLIENT_B);
    expect(removePairedClient).toHaveBeenCalledTimes(2);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-local-failure',
      trace_id: 'trace-local-failure',
      status: 'ok',
      code: 'CLIENT_REMOVE_LOCAL_CLEANUP_PENDING',
      local_cleanup_pending: true,
    }));
  });

  test('retries local cleanup after canonical cloud revocation', async () => {
    readPairedClients.mockReturnValue(defaultClients);
    removePairedClient
      .mockImplementationOnce(() => { throw new Error('temporary EIO'); })
      .mockReturnValueOnce([defaultClients[0], defaultClients[1]]);

    await handleClientRemove(im, OWNER, { client_id: CLIENT_B }, pairedClientIDs, {
      localCleanupAttempts: 2,
      localCleanupRetryDelayMs: 0,
    });

    expect(removePairedClient).toHaveBeenCalledTimes(2);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({ status: 'ok' }));
    expect(im.messages[0].payload.local_cleanup_pending).toBeUndefined();
  });

  test('cloud revocation remains effective and reports pending session persistence cleanup', async () => {
    removePairedClient.mockReturnValue(defaultClients.slice(0, 2));
    const onClientRemoved = jest.fn(async () => false);

    await handleClientRemove(im, OWNER, {
      request_id: 'req-session-cleanup-failed',
      trace_id: 'trace-session-cleanup-failed',
      client_id: CLIENT_B,
    }, pairedClientIDs, { onClientRemoved });

    expect(pairedClientIDs.has(CLIENT_B)).toBe(false);
    expect(im.messages[0].payload).toEqual(expect.objectContaining({
      status: 'ok',
      code: 'CLIENT_REMOVE_SESSION_CLEANUP_PENDING',
      session_cleanup_pending: true,
      request_id: 'req-session-cleanup-failed',
      trace_id: 'trace-session-cleanup-failed',
    }));
  });

  test('sendCustomMessage failure on reply → console.error, no throw', async () => {
    readPairedClients.mockReturnValue(defaultClients);
    removePairedClient.mockReturnValue([defaultClients[0]]);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    im.sendCustomMessage.mockRejectedValue(new Error('send failed'));

    await expect(
      handleClientRemove(im, OWNER, { client_id: CLIENT_A }, pairedClientIDs)
    ).resolves.toBeUndefined();
    errorSpy.mockRestore();
  });
});

describe('replaceSetContents', () => {
  test('keeps the shared Set identity while replacing cloud state', () => {
    const shared = new Set(['old-client']);
    const capturedByRouter = shared;

    replaceSetContents(shared, ['owner', 'new-client']);
    capturedByRouter.delete('new-client');

    expect(shared).toBe(capturedByRouter);
    expect([...shared]).toEqual(['owner']);
  });
});

describe('revokeCanonicalPairing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('cloud failure leaves memory local cache and sessions untouched', async () => {
    const paired = new Set([CLIENT_B]);
    const removeLocal = jest.fn();
    const onClientRemoved = jest.fn();
    const result = await revokeCanonicalPairing(CLIENT_B, paired, {
      revokeFromCloud: jest.fn(async () => { throw new Error('cloud unavailable'); }),
      removeLocal,
      onClientRemoved,
    });

    expect(result).toEqual(expect.objectContaining({ ok: false, stage: 'cloud' }));
    expect(paired.has(CLIENT_B)).toBe(true);
    expect(removeLocal).not.toHaveBeenCalled();
    expect(onClientRemoved).not.toHaveBeenCalled();
  });

  test('canonical success revokes memory before local and session cleanup failures', async () => {
    const paired = new Set([CLIENT_B]);
    const result = await revokeCanonicalPairing(CLIENT_B, paired, {
      revokeFromCloud: jest.fn(async () => true),
      removeLocal: jest.fn(() => { throw new Error('EACCES'); }),
      onClientRemoved: jest.fn(async () => false),
      localCleanupAttempts: 1,
    });

    expect(result.ok).toBe(true);
    expect(result.sessionCleanupOK).toBe(false);
    expect(result.localCleanup.ok).toBe(false);
    expect(paired.has(CLIENT_B)).toBe(false);
  });
});
