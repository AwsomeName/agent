jest.mock('ws', () => ({}), { virtual: true });

const fs = require('fs');
const os = require('os');
const path = require('path');

let TIM, tim, IMClient;

beforeEach(() => {
  jest.resetModules();

  jest.doMock('../src/seq-store', () => ({
    SeqStore: class InMemorySeqStore {
      constructor() {
        this.current = -1;
      }

      next() {
        this.current += 2;
        return this.current;
      }
    },
  }));

  jest.mock('@tencentcloud/chat', () => {
    const { EventEmitter } = require('events');
    const EVENT = {
      SDK_READY: 'SDK_READY',
      MESSAGE_RECEIVED: 'MESSAGE_RECEIVED',
      NET_STATE_CHANGE: 'NET_STATE_CHANGE',
      KICKED_OUT: 'KICKED_OUT',
    };
    const TYPES = { MSG_CUSTOM: 'MSG_CUSTOM', CONV_C2C: 'C2C' };
    const NET_STATE_DISCONNECTED = 'DISCONNECTED';
    const NET_STATE_CONNECTED = 'CONNECTED';
    const KICKED_OUT_MULTIPLE_ACCOUNT = 'KICKED_OUT_MULTIPLE_ACCOUNT';

    const mockTim = {
      _ee: new EventEmitter(),
      on: jest.fn(function(event, handler) { this._ee.on(event, handler); }),
      off: jest.fn(function(event, handler) { this._ee.off(event, handler); }),
      setLogLevel: jest.fn(),
      login: jest.fn(),
      logout: jest.fn(),
      createCustomMessage: jest.fn((opts) => ({ ID: 'mock-msg-id', payload: opts.payload })),
      sendMessage: jest.fn(),
    };

    return {
      EVENT, TYPES, NET_STATE_DISCONNECTED, NET_STATE_CONNECTED, KICKED_OUT_MULTIPLE_ACCOUNT,
      create: jest.fn(() => mockTim),
      _tim: mockTim,
    };
  });

  TIM = require('@tencentcloud/chat');
  tim = TIM._tim;
  IMClient = require('../src/im-client').IMClient;
});

afterEach(() => {
  tim._ee.removeAllListeners();
});

describe('IMClient', () => {
  test('deduplicates immediate enable redelivery, permits timeout retry, and never blocks business work', async () => {
    const dateNow = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    let release;
    const deferred = new Promise(resolve => { release = resolve; });
    const generationID = '123e4567-e89b-42d3-a456-426614174000';
    const transport = {
      unwrapIncoming: jest.fn((_clientID, envelope) => (
        envelope.cc_type === 'e2ee_enable_request'
          ? { action: 'enable_requested', generationID }
          : { action: 'dispatch', data: envelope }
      )),
      wrapOutgoing: jest.fn((_clientID, envelope) => envelope),
    };
    const onE2EEEnableRequest = jest.fn(() => deferred);
    const client = new IMClient('app', 'agent-a', 'sig', {
      e2eeTransport: transport,
      isTrustedSender: from => from === 'client-a',
      onE2EEEnableRequest,
    });
    const handler = jest.fn();
    client.onMessage(handler);
    await client.startMessageDelivery();
    const message = {
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'client-a',
      payload: { data: JSON.stringify({ cc_type: 'e2ee_enable_request', generation_id: generationID }) },
    };

    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [message, message] });
    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'client-a',
      payload: { data: JSON.stringify({ cc_type: 'user_text', request_id: 'business-continues' }) },
    }] });
    await new Promise(resolve => setImmediate(resolve));
    expect(onE2EEEnableRequest).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][1]).toMatchObject({
      cc_type: 'user_text', request_id: 'business-continues',
    });

    release();
    await new Promise(resolve => setImmediate(resolve));
    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [message] });
    await new Promise(resolve => setImmediate(resolve));
    expect(onE2EEEnableRequest).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);

    dateNow.mockReturnValue(1_006_001);
    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [message] });
    await new Promise(resolve => setImmediate(resolve));
    expect(onE2EEEnableRequest).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledTimes(1);
    dateNow.mockRestore();
  });

  test('rejects an unpaired sender before E2EE state can mutate', async () => {
    const transport = {
      unwrapIncoming: jest.fn(),
      wrapOutgoing: jest.fn((_clientID, envelope) => envelope),
    };
    const refreshTrustedSenders = jest.fn().mockResolvedValue();
    new IMClient('app', 'agent-a', 'sig', {
      e2eeTransport: transport,
      isTrustedSender: () => false,
      refreshTrustedSenders,
    });

    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'attacker-client',
      payload: { data: JSON.stringify({ cc_type: 'user_text', content: 'must not run' }) },
    }] });
    await new Promise(resolve => setImmediate(resolve));

    expect(refreshTrustedSenders).toHaveBeenCalled();
    expect(transport.unwrapIncoming).not.toHaveBeenCalled();
  });

  test('E2EE negotiation never queues or delays ordinary business output', async () => {
    const transport = {
      stateFor: jest.fn(() => 'negotiating'),
      wrapOutgoing: jest.fn((_clientID, envelope) => envelope),
    };
    tim.sendMessage.mockResolvedValue({});
    const client = new IMClient('app', 'agent-a', 'sig', { e2eeTransport: transport });

    await expect(client.sendCustomMessage('client-a', 'stream_end', {
      request_id: 'direct-1', final_text: 'standard while negotiating',
    })).resolves.toBe('mock-msg-id');
    expect(tim.sendMessage).toHaveBeenCalledTimes(1);
    expect(client._e2eeOutboundQueues).toBeUndefined();
    expect(JSON.parse(tim.createCustomMessage.mock.calls[0][0].payload.data)).toMatchObject({
      cc_type: 'stream_end', request_id: 'direct-1', final_text: 'standard while negotiating',
    });
  });

  test('decrypt failure synchronizes E2EE once without emitting a business error or retry', async () => {
    let firstFailure = true;
    const transport = {
      unwrapIncoming: jest.fn(() => ({
        action: 'text_decrypt_failed',
        code: 'E2EE_AUTH_FAILED',
        notifyPeer: firstFailure ? (firstFailure = false, true) : false,
      })),
      wrapOutgoing: jest.fn((_clientID, envelope) => envelope),
    };
    tim.sendMessage.mockResolvedValue({});
    const client = new IMClient('app', 'agent-a', 'sig', {
      e2eeTransport: transport,
      isTrustedSender: from => from === 'client-a',
    });
    const handler = jest.fn();
    client.onMessage(handler);
    await client.startMessageDelivery();

    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'client-a',
      payload: { data: JSON.stringify({
        cc_type: 'user_text', request_id: 'failed-1', content_e2ee: { ciphertext: 'bad' },
      }) },
    }] });
    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'client-a',
      payload: { data: JSON.stringify({
        cc_type: 'user_text', request_id: 'failed-1', content_e2ee: { ciphertext: 'bad' },
      }) },
    }] });
    await new Promise(resolve => setImmediate(resolve));

    const feedback = tim.createCustomMessage.mock.calls.map(call => JSON.parse(call[0].payload.data));
    expect(feedback).toHaveLength(1);
    expect(feedback[0]).toMatchObject({
      cc_type: 'e2ee_unavailable', code: 'E2EE_AUTH_FAILED',
      sender: expect.any(Object), seq: expect.any(Number),
    });
    expect(JSON.stringify(feedback)).not.toContain('failed_message_id');
    expect(JSON.stringify(feedback)).not.toContain('"cc_type":"error"');
    expect(handler).not.toHaveBeenCalled();
    expect(tim.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('failed E2EE unavailable notification is rearmed for the next inbound text', async () => {
    let notified = false;
    const transport = {
      unwrapIncoming: jest.fn(() => {
        const notifyPeer = !notified;
        notified = true;
        return { action: 'text_decrypt_failed', code: 'E2EE_KEY_STORE_CORRUPT', notifyPeer };
      }),
      unavailableNotificationFailed: jest.fn(() => { notified = false; }),
      wrapOutgoing: jest.fn((_clientID, envelope) => envelope),
    };
    tim.sendMessage
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'IM_SEND_FAILED' }))
      .mockResolvedValue({});
    const client = new IMClient('app', 'agent-a', 'sig', {
      e2eeTransport: transport,
      isTrustedSender: from => from === 'client-a',
    });
    await client.startMessageDelivery();

    const badText = {
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'client-a',
      payload: { data: JSON.stringify({
        cc_type: 'user_text', request_id: 'failed-notify', content_e2ee: { ciphertext: 'bad' },
      }) },
    };
    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [badText] });
    await new Promise(resolve => setImmediate(resolve));
    expect(transport.unavailableNotificationFailed).toHaveBeenCalledWith('client-a');

    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [badText] });
    await new Promise(resolve => setImmediate(resolve));

    expect(tim.sendMessage).toHaveBeenCalledTimes(2);
    expect(transport.unwrapIncoming).toHaveBeenCalledTimes(2);
  });

  test('handshake retries are bound to the active handshake generation', async () => {
    jest.useFakeTimers();
    try {
      let active = true;
      const transport = {
        stateFor: jest.fn(() => 'legacy'),
        beginHandshake: jest.fn(() => ({
          mode: 'offer',
          payload: {
            cc_type: 'e2ee_offer',
            e2ee_v: 1,
            key_id: 'key-a',
            handshake_id: 'handshake-a',
            challenge_agent: Buffer.alloc(32, 1).toString('base64'),
            agent_id: 'agent-a',
          },
        })),
        handshakeMatches: jest.fn(() => active),
        wrapOutgoing: jest.fn((_clientID, envelope) => envelope),
      };
      tim.sendMessage.mockResolvedValue({});
      const client = new IMClient('app', 'agent-a', 'sig', { e2eeTransport: transport });

      await client.resumeE2EEHandshakes(['client-a']);
      expect(tim.sendMessage).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(2001);
      expect(tim.sendMessage).toHaveBeenCalledTimes(2);

      active = false;
      await jest.advanceTimersByTimeAsync(4000);
      expect(tim.sendMessage).toHaveBeenCalledTimes(2);
      await client.logout();
    } finally {
      jest.useRealTimers();
    }
  });

  test('opens outbound text encryption only after ready send succeeds', async () => {
    const transport = {
      wrapOutgoing: jest.fn((_clientID, envelope) => envelope),
      readySendSucceeded: jest.fn(),
    };
    const client = new IMClient('app', 'agent-a', 'sig', { e2eeTransport: transport });
    const payload = { handshake_id: 'handshake-ready' };

    tim.sendMessage.mockRejectedValueOnce(Object.assign(new Error('offline'), {
      code: 'IM_SEND_FAILED',
    }));
    await expect(client._sendE2EEReady('client-a', payload)).rejects.toMatchObject({
      code: 'IM_SEND_FAILED',
    });
    expect(transport.readySendSucceeded).not.toHaveBeenCalled();

    let confirmSend;
    tim.sendMessage.mockImplementationOnce(() => new Promise(resolve => {
      confirmSend = resolve;
    }));
    const pendingReady = client._sendE2EEReady('client-a', payload);
    await Promise.resolve();
    expect(transport.readySendSucceeded).not.toHaveBeenCalled();
    confirmSend({});
    await expect(pendingReady).resolves.toBeUndefined();
    expect(transport.readySendSucceeded).toHaveBeenCalledTimes(1);
    expect(transport.readySendSucceeded).toHaveBeenCalledWith(
      'client-a', 'handshake-ready'
    );
  });

  test('one client failure does not block handshake recovery for other clients', async () => {
    const client = new IMClient('app', 'agent-a', 'sig');
    client.beginE2EEHandshake = jest.fn(async clientID => {
      if (clientID === 'client-bad') {
        throw Object.assign(new Error('send failed'), { code: 'IM_SEND_FAILED' });
      }
      return { mode: 'verified', keyID: 'key-good' };
    });

    await expect(client.resumeE2EEHandshakes(['client-bad', 'client-good']))
      .resolves.toEqual([
        { clientID: 'client-bad', ok: false, code: 'IM_SEND_FAILED' },
        { clientID: 'client-good', ok: true, result: { mode: 'verified', keyID: 'key-good' } },
      ]);
    expect(client.beginE2EEHandshake).toHaveBeenCalledTimes(2);
  });

  test('constructor registers event listeners', () => {
    const client = new IMClient('app123', 'user1', 'sig1');

    expect(TIM.create).toHaveBeenCalledWith({ SDKAppID: 'app123' });
    expect(tim.setLogLevel).toHaveBeenCalledWith(4);
    expect(tim.on).toHaveBeenCalledWith(TIM.EVENT.MESSAGE_RECEIVED, expect.any(Function));
    expect(tim.on).toHaveBeenCalledWith(TIM.EVENT.NET_STATE_CHANGE, expect.any(Function));
    expect(tim.on).toHaveBeenCalledWith(TIM.EVENT.KICKED_OUT, expect.any(Function));
  });

  test('constructor suppresses console during SDK init then restores', () => {
    const origLog = console.log;
    const origWarn = console.warn;
    const origErr = console.error;

    new IMClient('app', 'user', 'sig');

    expect(console.log).toBe(origLog);
    expect(console.warn).toBe(origWarn);
    expect(console.error).toBe(origErr);
  });

  test('login resolves when SDK_READY fires', async () => {
    tim.login.mockResolvedValue();

    const client = new IMClient('app', 'user', 'sig');
    const loginPromise = client.login();

    tim._ee.emit(TIM.EVENT.SDK_READY);

    await expect(loginPromise).resolves.toBeUndefined();
    expect(client._reconnectAttempts).toBe(0);
  });

  test('login rejects on login failure', async () => {
    tim.login.mockRejectedValue(new Error('login failed'));

    const client = new IMClient('app', 'user', 'sig');
    const loginPromise = client.login();

    await expect(loginPromise).rejects.toThrow('login failed');
  });

  // Bug #12: onReady listener removed on login failure
  test('login failure removes SDK_READY listener to prevent leak', async () => {
    tim.login.mockRejectedValue(new Error('login failed'));

    const client = new IMClient('app', 'user', 'sig');
    await expect(client.login()).rejects.toThrow('login failed');

    expect(tim.off).toHaveBeenCalledWith(TIM.EVENT.SDK_READY, expect.any(Function));
  });

  test('repeated login failures do not accumulate listeners', async () => {
    tim.login.mockRejectedValue(new Error('fail'));

    const client = new IMClient('app', 'user', 'sig');
    for (let i = 0; i < 5; i++) {
      await expect(client.login()).rejects.toThrow('fail');
    }

    // Each failure should have called off, so no residual listeners
    const listenerCount = tim._ee.listenerCount(TIM.EVENT.SDK_READY);
    expect(listenerCount).toBe(0);
  });

  test('logout calls tim.logout', async () => {
    tim.logout.mockResolvedValue();

    const client = new IMClient('app', 'user', 'sig');
    await client.logout();

    expect(tim.logout).toHaveBeenCalled();
  });

  test('logout silently catches errors', async () => {
    tim.logout.mockRejectedValue(new Error('oops'));

    const client = new IMClient('app', 'user', 'sig');
    await expect(client.logout()).resolves.toBeUndefined();
  });

  test('onMessage handler receives custom messages', async () => {
    const handler = jest.fn();
    const client = new IMClient('app', 'user', 'sig');
    client.onMessage(handler);
    await client.startMessageDelivery();

    const msg = {
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'sender-1',
      payload: { data: JSON.stringify({ cc_type: 'user_text', text: 'hello' }) },
    };
    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [msg] });
    await client._drainPromise;

    expect(handler).toHaveBeenCalledWith('sender-1', { cc_type: 'user_text', text: 'hello' }, msg);
  });

  test('buffers messages received after login until delivery is explicitly started', async () => {
    const client = new IMClient('app', 'user', 'sig');
    const handler = jest.fn();
    const msg = {
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'early-sender',
      payload: { data: JSON.stringify({ cc_type: 'ping', request_id: 'early-request' }) },
    };

    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [msg] });
    expect(handler).not.toHaveBeenCalled();

    client.onMessage(handler);
    expect(handler).not.toHaveBeenCalled();
    await client.startMessageDelivery();
    expect(handler).toHaveBeenCalledWith(
      'early-sender',
      { cc_type: 'ping', request_id: 'early-request' },
      msg
    );
    expect(client._pendingMessages).toHaveLength(0);
  });

  test('onMessage contains rejected async handlers instead of leaking unhandled rejection', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = new IMClient('app', 'user', 'sig');
      client.onMessage(async () => {
        throw new Error('handler failed');
      });
      await client.startMessageDelivery();

      tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, {
        data: [{
          type: TIM.TYPES.MSG_CUSTOM,
          from: 'sender-1',
          payload: { data: JSON.stringify({ cc_type: 'ping' }) },
        }],
      });
      await client._drainPromise;

      expect(error).toHaveBeenCalledWith(
        '[IM] Incoming message handler failed:',
        'handler failed',
        expect.stringContaining('handler failed')
      );
    } finally {
      error.mockRestore();
    }
  });

  test('onMessage skips non-custom messages', async () => {
    const handler = jest.fn();
    const client = new IMClient('app', 'user', 'sig');
    client.onMessage(handler);
    await client.startMessageDelivery();

    const msg = { type: 'MSG_IMAGE', from: 'sender', payload: {} };
    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [msg] });

    expect(handler).not.toHaveBeenCalled();
  });

  test('onMessage handles invalid JSON payload → handler receives empty object', async () => {
    const handler = jest.fn();
    const client = new IMClient('app', 'user', 'sig');
    client.onMessage(handler);
    await client.startMessageDelivery();

    const msg = {
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'sender',
      payload: { data: 'not-json{{{' },
    };
    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [msg] });
    await client._drainPromise;

    expect(handler).toHaveBeenCalledWith('sender', {}, msg);
  });

  test('ordered lane is true async FIFO and messages arriving during drain cannot overtake', async () => {
    const client = new IMClient('app', 'user', 'sig');
    const events = [];
    let releaseFirst;
    client.onMessage(async (_from, data) => {
      events.push(`start:${data.request_id}`);
      if (data.request_id === '1') await new Promise(resolve => { releaseFirst = resolve; });
      events.push(`end:${data.request_id}`);
    });
    await client.startMessageDelivery();

    const emit = (ccType, requestID) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'sender',
      payload: { data: JSON.stringify({ cc_type: ccType, request_id: requestID }) },
    }] });
    emit('session_create', '1');
    await Promise.resolve();
    emit('user_text', '2');
    await Promise.resolve();
    expect(events).toEqual(['start:1']);

    releaseFirst();
    await client._drainPromise;
    expect(events).toEqual(['start:1', 'end:1', 'start:2', 'end:2']);
  });

  test('handler rejection is logged and FIFO continues to the next message', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = new IMClient('app', 'user', 'sig');
      const handled = [];
      client.onMessage(async (_from, data) => {
        if (data.request_id === 'bad') throw new Error('route failed');
        handled.push(data.request_id);
      });
      await client.startMessageDelivery();
      for (const requestID of ['bad', 'good']) {
        tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
          type: TIM.TYPES.MSG_CUSTOM,
          from: 'sender',
          payload: { data: JSON.stringify({ cc_type: 'ping', request_id: requestID }) },
        }] });
      }
      await client._drainPromise;
      expect(handled).toEqual(['good']);
      expect(error).toHaveBeenCalledWith(
        '[IM] Incoming message handler failed:',
        'route failed',
        expect.stringContaining('route failed')
      );
    } finally {
      error.mockRestore();
    }
  });

  test('all handlers registered before delivery receive every early message in registration order', async () => {
    const client = new IMClient('app', 'user', 'sig');
    const deliveries = [];
    tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'sender',
      payload: { data: JSON.stringify({ cc_type: 'ping', request_id: 'early' }) },
    }] });
    client.onMessage(async () => { deliveries.push('first'); });
    client.onMessage(async () => { deliveries.push('second'); });

    await client.startMessageDelivery();
    expect(deliveries).toEqual(['first', 'second']);
  });

  test('bounded queue drops oldest and logs only correlation metadata', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = new IMClient('app', 'user', 'sig', {
        maxPendingMessages: 2,
        isTrustedSender: from => from === 'sender',
      });
      const handled = [];
      client.onMessage(async (_from, data) => { handled.push(data.request_id); });
      for (const requestID of ['one', 'two', 'three']) {
        tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
          type: TIM.TYPES.MSG_CUSTOM,
          from: 'sender',
          payload: { data: JSON.stringify({
            cc_type: 'session_create', request_id: requestID, trace_id: `trace-${requestID}`, secret: 'do-not-log',
          }) },
        }] });
      }
      await client.startMessageDelivery();
      expect(handled).toEqual(['two', 'three']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(
        'cc_type=session_create request_id=one trace_id=trace-one'
      ));
      expect(warn.mock.calls.flat().join(' ')).not.toContain('do-not-log');
    } finally {
      warn.mockRestore();
    }
  });

  test('cancel control bypasses a blocked ordered message without reordering ordinary requests', async () => {
    const client = new IMClient('app', 'user', 'sig', {
      isTrustedSender: from => from === 'sender',
    });
    const handled = [];
    let releaseWork;
    client.onMessage(async (_from, data) => {
      handled.push(data.cc_type);
      if (data.cc_type === 'user_text') await new Promise(resolve => { releaseWork = resolve; });
    });
    await client.startMessageDelivery();
    const emit = ccType => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'sender',
      payload: { data: JSON.stringify({ cc_type: ccType, request_id: ccType }) },
    }] });

    emit('user_text');
    await Promise.resolve();
    emit('client_remove');
    emit('cancel_generation');
    await Promise.resolve();
    await Promise.resolve();
    expect(handled).toEqual(['user_text', 'cancel_generation']);

    releaseWork();
    await client._drainPromise;
    expect(handled).toEqual(['user_text', 'cancel_generation', 'client_remove']);
  });

  test('handler timeout warns but does not release user_text before session_create completes', async () => {
    jest.useFakeTimers();
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    let releaseCreate;
    try {
      const client = new IMClient('app', 'user', 'sig', { handlerDispatchTimeoutMs: 20 });
      const events = [];
      client.onMessage(async (_from, data) => {
        events.push(`start:${data.cc_type}`);
        if (data.cc_type === 'session_create') {
          await new Promise(resolve => { releaseCreate = resolve; });
        }
        events.push(`end:${data.cc_type}`);
      });
      await client.startMessageDelivery();
      const emit = ccType => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
        type: TIM.TYPES.MSG_CUSTOM,
        from: 'owner',
        payload: { data: JSON.stringify({ cc_type: ccType, request_id: ccType }) },
      }] });

      emit('session_create');
      emit('user_text');
      await Promise.resolve();
      expect(events).toEqual(['start:session_create']);

      await jest.advanceTimersByTimeAsync(21);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('handler exceeded 20ms'));
      expect(events).toEqual(['start:session_create']);

      releaseCreate();
      await client._drainPromise;
      expect(events).toEqual([
        'start:session_create',
        'end:session_create',
        'start:user_text',
        'end:user_text',
      ]);
    } finally {
      releaseCreate?.();
      error.mockRestore();
      jest.useRealTimers();
    }
  });

  test('client_remove cloud and memory revocation form a barrier before later ordinary requests', async () => {
    jest.useFakeTimers();
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    let finishCloudRevocation;
    try {
      const paired = new Set(['owner', 'removed-client']);
      const client = new IMClient('app', 'user', 'sig', {
        handlerDispatchTimeoutMs: 20,
        isTrustedSender: from => paired.has(from),
      });
      const observations = [];
      client.onMessage(async (from, data) => {
        if (data.cc_type === 'client_remove') {
          await new Promise(resolve => { finishCloudRevocation = resolve; });
          paired.delete(data.client_id);
          return;
        }
        observations.push({ from, authorized: paired.has(from), ccType: data.cc_type });
      });
      await client.startMessageDelivery();

      tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
        type: TIM.TYPES.MSG_CUSTOM,
        from: 'owner',
        payload: { data: JSON.stringify({
          cc_type: 'client_remove', client_id: 'removed-client', request_id: 'remove-client',
        }) },
      }] });
      tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
        type: TIM.TYPES.MSG_CUSTOM,
        from: 'removed-client',
        payload: { data: JSON.stringify({ cc_type: 'ping', request_id: 'after-remove' }) },
      }] });

      await jest.advanceTimersByTimeAsync(21);
      expect(observations).toEqual([]);

      finishCloudRevocation();
      await client._drainPromise;
      expect(observations).toEqual([
        { from: 'removed-client', authorized: false, ccType: 'ping' },
      ]);
    } finally {
      finishCloudRevocation?.();
      error.mockRestore();
      jest.useRealTimers();
    }
  });

  test('queue overflow retains client_remove and later business cannot overtake it', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = new IMClient('app', 'user', 'sig', {
        maxPendingMessages: 2,
        isTrustedSender: from => from === 'owner',
      });
      const handled = [];
      client.onMessage(async (_from, data) => { handled.push(data.request_id); });
      const emit = (ccType, requestID) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
        type: TIM.TYPES.MSG_CUSTOM,
        from: 'owner',
        payload: { data: JSON.stringify({
          cc_type: ccType,
          request_id: requestID,
          trace_id: `trace-${requestID}`,
          secret: `secret-${requestID}`,
        }) },
      }] });

      emit('client_remove', 'remove-first');
      emit('user_text', 'business-one');
      emit('user_text', 'business-two');
      await client.startMessageDelivery();

      expect(handled).toEqual(['remove-first', 'business-two']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(
        'cc_type=user_text request_id=business-one trace_id=trace-business-one'
      ));
      expect(warn.mock.calls.flat().join(' ')).not.toContain('secret-');
    } finally {
      warn.mockRestore();
    }
  });

  test('queue hard bound rejects excess security without evicting accepted barriers', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = new IMClient('app', 'user', 'sig', {
        maxPendingMessages: 2,
        isTrustedSender: from => from === 'owner',
      });
      const handled = [];
      client.onMessage(async (_from, data) => { handled.push(data.request_id); });
      for (const requestID of ['remove-one', 'remove-two', 'remove-three']) {
        tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
          type: TIM.TYPES.MSG_CUSTOM,
          from: 'owner',
          payload: { data: JSON.stringify({ cc_type: 'client_remove', request_id: requestID }) },
        }] });
      }

      await client.startMessageDelivery();
      expect(handled).toEqual(['remove-one', 'remove-two']);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(
        'code=IM_SECURITY_QUEUE_OVERLOADED cc_type=client_remove request_id=remove-three'
      ));
      const responses = tim.createCustomMessage.mock.calls.map(call => JSON.parse(call[0].payload.data));
      expect(responses).toContainEqual(expect.objectContaining({
        cc_type: 'error',
        code: 'IM_SECURITY_QUEUE_OVERLOADED',
        request_id: 'remove-three',
      }));
    } finally {
      warn.mockRestore();
    }
  });

  test.each(['permission_grant', 'permission_response'])(
    'queue overflow retains %s authorization changes ahead of later business',
    async securityType => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const client = new IMClient('app', 'user', 'sig', {
          maxPendingMessages: 1,
          isTrustedSender: from => from === 'owner',
        });
        const handled = [];
        client.onMessage(async (_from, data) => { handled.push(data.request_id); });
        const emit = (ccType, requestID) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
          type: TIM.TYPES.MSG_CUSTOM,
          from: 'owner',
          payload: { data: JSON.stringify({ cc_type: ccType, request_id: requestID }) },
        }] });

        emit(securityType, 'security-change');
        emit('user_text', 'later-business');
        await client.startMessageDelivery();

        expect(handled).toEqual(['security-change']);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(
          'code=IM_QUEUE_OVERLOADED cc_type=user_text request_id=later-business'
        ));
      } finally {
        warn.mockRestore();
      }
    }
  );

  test.each(['cancel_generation', 'tool_approval_response', 'question_answer'])(
    '%s bypasses blocked ordinary work through the same authenticated handler without releasing FIFO',
    async controlType => {
      const paired = new Set(['owner']);
      const client = new IMClient('app', 'user', 'sig', {
        isTrustedSender: from => paired.has(from),
      });
      const sessions = new Map([['session-1', 'owner']]);
      const handled = [];
      let releaseFirst;
      client.onMessage(async (from, data) => {
        if (!paired.has(from) || sessions.get(data.session_id) !== from) return;
        handled.push(data.request_id);
        if (data.request_id === 'ordinary-one') {
          await new Promise(resolve => { releaseFirst = resolve; });
        }
      });
      await client.startMessageDelivery();
      const emit = (ccType, requestID) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
        type: TIM.TYPES.MSG_CUSTOM,
        from: 'owner',
        payload: { data: JSON.stringify({
          cc_type: ccType, request_id: requestID, session_id: 'session-1',
        }) },
      }] });

      emit('user_text', 'ordinary-one');
      emit('user_text', 'ordinary-two');
      await Promise.resolve();
      emit(controlType, 'valid-control');
      await new Promise(resolve => setImmediate(resolve));
      expect(handled).toEqual(['ordinary-one', 'valid-control']);

      releaseFirst();
      await client._drainPromise;
      expect(handled).toEqual(['ordinary-one', 'valid-control', 'ordinary-two']);
    }
  );

  test('controls arriving after client_remove wait for revocation and cannot pass stale authorization', async () => {
    const paired = new Set(['owner', 'removed-client']);
    const client = new IMClient('app', 'user', 'sig', {
      isTrustedSender: from => paired.has(from),
    });
    const sessions = new Map([['removed-session', 'removed-client']]);
    const authorizedControls = [];
    let releaseOrdinary;
    let releaseRevocation;
    client.onMessage(async (from, data) => {
      if (data.cc_type === 'user_text') {
        await new Promise(resolve => { releaseOrdinary = resolve; });
        return;
      }
      if (data.cc_type === 'client_remove') {
        await new Promise(resolve => { releaseRevocation = resolve; });
        paired.delete(data.client_id);
        sessions.delete('removed-session');
        return;
      }
      if (paired.has(from) && sessions.get(data.session_id) === from) {
        authorizedControls.push(data.cc_type);
      }
    });
    await client.startMessageDelivery();
    const emit = (from, data) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from,
      payload: { data: JSON.stringify(data) },
    }] });

    emit('owner', { cc_type: 'user_text', request_id: 'ordinary' });
    emit('owner', {
      cc_type: 'client_remove', request_id: 'remove', client_id: 'removed-client',
    });
    for (const ccType of ['cancel_generation', 'tool_approval_response', 'question_answer']) {
      emit('removed-client', {
        cc_type: ccType, request_id: ccType, session_id: 'removed-session',
      });
    }
    await new Promise(resolve => setImmediate(resolve));
    expect(authorizedControls).toEqual([]);

    releaseOrdinary();
    await new Promise(resolve => setImmediate(resolve));
    expect(authorizedControls).toEqual([]);

    releaseRevocation();
    await client._drainPromise;
    expect(authorizedControls).toEqual([]);
  });

  test('permanently slow first handler keeps later handlers and ordinary messages blocked after warning', async () => {
    jest.useFakeTimers();
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    let releaseHungHandler;
    try {
      const client = new IMClient('app', 'user', 'sig', { handlerDispatchTimeoutMs: 20 });
      const events = [];
      client.onMessage(async (_from, data) => {
        events.push(`first:${data.request_id}`);
        if (data.request_id === 'hung') {
          await new Promise(resolve => { releaseHungHandler = resolve; });
        }
      });
      client.onMessage(async (_from, data) => { events.push(`second:${data.request_id}`); });
      await client.startMessageDelivery();
      for (const requestID of ['hung', 'later']) {
        tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
          type: TIM.TYPES.MSG_CUSTOM,
          from: 'owner',
          payload: { data: JSON.stringify({ cc_type: 'user_text', request_id: requestID }) },
        }] });
      }

      await jest.advanceTimersByTimeAsync(21);
      expect(events).toEqual(['first:hung']);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('handler exceeded 20ms'));

      releaseHungHandler();
      await client._drainPromise;
      expect(events).toEqual([
        'first:hung', 'second:hung', 'first:later', 'second:later',
      ]);
    } finally {
      releaseHungHandler?.();
      error.mockRestore();
      jest.useRealTimers();
    }
  });

  test('unknown sender forged client_remove does not block victim cancel', async () => {
    const paired = new Set(['owner', 'victim']);
    const client = new IMClient('app', 'user', 'sig', {
      isTrustedSender: from => paired.has(from),
    });
    const handled = [];
    let releaseWork;
    client.onMessage(async (from, data) => {
      if (!paired.has(from)) return;
      handled.push(`${from}:${data.cc_type}`);
      if (data.cc_type === 'user_text') {
        await new Promise(resolve => { releaseWork = resolve; });
      }
    });
    await client.startMessageDelivery();
    const emit = (from, data) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from,
      payload: { data: JSON.stringify(data) },
    }] });

    emit('owner', { cc_type: 'user_text', request_id: 'blocked-work' });
    emit('attacker', {
      cc_type: 'client_remove', client_id: 'victim', request_id: 'forged-remove',
    });
    emit('victim', {
      cc_type: 'cancel_generation', session_id: 'victim-session', request_id: 'victim-cancel',
    });
    await new Promise(resolve => setImmediate(resolve));

    expect(handled).toEqual(['owner:user_text', 'victim:cancel_generation']);
    releaseWork();
    await client._drainPromise;
  });

  test('unknown security flood remains within hard queue bound', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const client = new IMClient('app', 'user', 'sig', {
        maxPendingMessages: 2,
        isTrustedSender: () => false,
      });

      for (let index = 0; index < 1000; index += 1) {
        tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
          type: TIM.TYPES.MSG_CUSTOM,
          from: 'attacker',
          payload: { data: JSON.stringify({
            cc_type: 'client_remove', client_id: 'victim', request_id: `forged-${index}`,
          }) },
        }] });
      }

      expect(client._pendingMessages.length).toBeLessThanOrEqual(2);
    } finally {
      warn.mockRestore();
    }
  });

  test('forged security message cannot evict legitimate ordinary work', async () => {
    const paired = new Set(['owner']);
    const client = new IMClient('app', 'user', 'sig', {
      maxPendingMessages: 2,
      isTrustedSender: from => paired.has(from),
    });
    const emit = (from, ccType, requestID) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from,
      payload: { data: JSON.stringify({
        cc_type: ccType, client_id: 'victim', request_id: requestID,
      }) },
    }] });

    emit('owner', 'user_text', 'legitimate-one');
    emit('owner', 'user_text', 'legitimate-two');
    emit('attacker', 'client_remove', 'forged-remove');

    expect(client._pendingMessages.map(incoming => incoming.data.request_id)).toEqual([
      'legitimate-one', 'legitimate-two',
    ]);
  });

  test('authenticated client_remove remains an ordering barrier for target controls', async () => {
    const paired = new Set(['owner', 'victim']);
    const client = new IMClient('app', 'user', 'sig', {
      isTrustedSender: from => paired.has(from),
    });
    const handled = [];
    let finishRevocation;
    client.onMessage(async (from, data) => {
      if (!paired.has(from)) return;
      if (data.cc_type === 'client_remove') {
        handled.push('remove:start');
        await new Promise(resolve => { finishRevocation = resolve; });
        paired.delete(data.client_id);
        handled.push('remove:end');
        return;
      }
      handled.push(`${from}:${data.cc_type}`);
    });
    await client.startMessageDelivery();
    const emit = (from, data) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from,
      payload: { data: JSON.stringify(data) },
    }] });

    emit('owner', {
      cc_type: 'client_remove', client_id: 'victim', request_id: 'genuine-remove',
    });
    emit('victim', {
      cc_type: 'cancel_generation', session_id: 'victim-session', request_id: 'late-cancel',
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(handled).toEqual(['remove:start']);

    finishRevocation();
    await client._drainPromise;
    expect(handled).toEqual(['remove:start', 'remove:end']);
  });

  test('saturated security queue fails closed without allowing later business to overtake', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const paired = new Set(['owner']);
      const client = new IMClient('app', 'user', 'sig', {
        maxPendingMessages: 2,
        isTrustedSender: from => paired.has(from),
      });
      const emit = (ccType, requestID, traceID) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
        type: TIM.TYPES.MSG_CUSTOM,
        from: 'owner',
        payload: { data: JSON.stringify({
          cc_type: ccType,
          client_id: `target-${requestID}`,
          request_id: requestID,
          trace_id: traceID,
        }) },
      }] });

      emit('client_remove', 'security-one', 'trace-one');
      emit('client_remove', 'security-two', 'trace-two');
      emit('client_remove', 'security-overflow', 'trace-overflow');
      emit('user_text', 'business-after-overload', 'trace-business');
      await new Promise(resolve => setImmediate(resolve));

      expect(client._pendingMessages).toHaveLength(2);
      expect(client._pendingMessages.map(incoming => incoming.data.request_id)).toEqual([
        'security-one', 'security-two',
      ]);
      const responses = tim.createCustomMessage.mock.calls.map(call => JSON.parse(call[0].payload.data));
      expect(responses).toEqual(expect.arrayContaining([
        expect.objectContaining({
          cc_type: 'error',
          code: 'IM_SECURITY_QUEUE_OVERLOADED',
          request_id: 'security-overflow',
          trace_id: 'trace-overflow',
        }),
        expect.objectContaining({
          cc_type: 'error',
          code: 'IM_SECURITY_QUEUE_OVERLOADED',
          request_id: 'business-after-overload',
          trace_id: 'trace-business',
        }),
      ]));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(
        'request_id=security-overflow trace_id=trace-overflow'
      ));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(
        'request_id=business-after-overload trace_id=trace-business'
      ));
    } finally {
      warn.mockRestore();
    }
  });

  test('saturated security queue still permits owner cancel to release hung ordinary work', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const paired = new Set(['owner', 'target-one', 'target-two', 'target-three']);
    const client = new IMClient('app', 'user', 'sig', {
      maxPendingMessages: 2,
      isTrustedSender: from => paired.has(from),
    });
    const events = [];
    let releaseHung;
    client.onMessage(async (from, data) => {
      if (!paired.has(from)) return;
      if (data.cc_type === 'user_text') {
        events.push('ordinary:start');
        await new Promise(resolve => { releaseHung = resolve; });
        events.push('ordinary:end');
        return;
      }
      if (data.cc_type === 'cancel_generation') {
        events.push('cancel');
        releaseHung();
        return;
      }
      if (data.cc_type === 'client_remove') events.push(data.request_id);
    });
    await client.startMessageDelivery();
    const emit = data => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'owner',
      payload: { data: JSON.stringify(data) },
    }] });

    try {
      emit({ cc_type: 'user_text', request_id: 'hung-work' });
      await Promise.resolve();
      emit({ cc_type: 'client_remove', client_id: 'target-one', request_id: 'remove-one' });
      emit({ cc_type: 'client_remove', client_id: 'target-two', request_id: 'remove-two' });
      emit({ cc_type: 'client_remove', client_id: 'target-three', request_id: 'remove-overflow' });
      expect(client._securityQueueOverloaded).toBe(true);

      emit({ cc_type: 'cancel_generation', session_id: 'owner-session', request_id: 'owner-cancel' });
      await new Promise(resolve => setImmediate(resolve));
      expect(events).toEqual(['ordinary:start', 'cancel', 'ordinary:end', 'remove-one', 'remove-two']);
      await client._drainPromise;
      expect(client._pendingMessages).toHaveLength(0);
      expect(client._securityQueueOverloaded).toBe(false);
    } finally {
      releaseHung?.();
      warn.mockRestore();
    }
  });

  test('saturated security queue still permits unrelated tool approval and question controls', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const paired = new Set(['owner', 'target-one', 'target-two', 'target-three']);
    const sessions = new Map([['owner-session', 'owner']]);
    const client = new IMClient('app', 'user', 'sig', {
      maxPendingMessages: 2,
      isTrustedSender: from => paired.has(from),
    });
    const controls = [];
    let releaseHung;
    client.onMessage(async (from, data) => {
      if (!paired.has(from)) return;
      if (data.cc_type === 'user_text') {
        await new Promise(resolve => { releaseHung = resolve; });
        return;
      }
      if (
        sessions.get(data.session_id) === from
        && ['tool_approval_response', 'question_answer'].includes(data.cc_type)
      ) {
        controls.push(data.cc_type);
      }
    });
    await client.startMessageDelivery();
    const emit = data => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from: 'owner',
      payload: { data: JSON.stringify(data) },
    }] });

    try {
      emit({ cc_type: 'user_text', request_id: 'hung-work' });
      await Promise.resolve();
      emit({ cc_type: 'client_remove', client_id: 'target-one', request_id: 'remove-one' });
      emit({ cc_type: 'client_remove', client_id: 'target-two', request_id: 'remove-two' });
      emit({ cc_type: 'client_remove', client_id: 'target-three', request_id: 'remove-overflow' });
      emit({
        cc_type: 'tool_approval_response', session_id: 'owner-session', request_id: 'owner-approval',
      });
      emit({
        cc_type: 'question_answer', session_id: 'owner-session', request_id: 'owner-answer',
      });
      await new Promise(resolve => setImmediate(resolve));

      expect(controls).toEqual(['tool_approval_response', 'question_answer']);
      expect(client._pendingMessages.map(incoming => incoming.data.request_id)).toEqual([
        'remove-one', 'remove-two',
      ]);
    } finally {
      releaseHung?.();
      await client._drainPromise;
      warn.mockRestore();
    }
  });

  test('saturated queue does not let target control bypass an accepted client_remove', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const paired = new Set(['owner', 'victim', 'target-two', 'target-three']);
    const sessions = new Map([['victim-session', 'victim']]);
    const client = new IMClient('app', 'user', 'sig', {
      maxPendingMessages: 2,
      isTrustedSender: from => paired.has(from),
    });
    const authorizedControls = [];
    let releaseHung;
    client.onMessage(async (from, data) => {
      if (!paired.has(from)) return;
      if (data.cc_type === 'user_text') {
        await new Promise(resolve => { releaseHung = resolve; });
        return;
      }
      if (data.cc_type === 'client_remove') {
        paired.delete(data.client_id);
        if (data.client_id === 'victim') sessions.delete('victim-session');
        return;
      }
      if (sessions.get(data.session_id) === from) authorizedControls.push(data.cc_type);
    });
    await client.startMessageDelivery();
    const emit = (from, data) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from,
      payload: { data: JSON.stringify(data) },
    }] });

    try {
      emit('owner', { cc_type: 'user_text', request_id: 'hung-work' });
      await Promise.resolve();
      emit('owner', { cc_type: 'client_remove', client_id: 'victim', request_id: 'remove-victim' });
      emit('owner', { cc_type: 'client_remove', client_id: 'target-two', request_id: 'remove-two' });
      emit('owner', { cc_type: 'client_remove', client_id: 'target-three', request_id: 'remove-overflow' });
      for (const ccType of ['cancel_generation', 'tool_approval_response', 'question_answer']) {
        emit('victim', {
          cc_type: ccType, session_id: 'victim-session', request_id: `victim-${ccType}`,
        });
      }
      await new Promise(resolve => setImmediate(resolve));

      expect(authorizedControls).toEqual([]);
      const responses = tim.createCustomMessage.mock.calls.map(call => JSON.parse(call[0].payload.data));
      for (const ccType of ['cancel_generation', 'tool_approval_response', 'question_answer']) {
        expect(responses).toContainEqual(expect.objectContaining({
          cc_type: 'error',
          code: 'IM_SECURITY_QUEUE_OVERLOADED',
          request_id: `victim-${ccType}`,
        }));
      }
    } finally {
      releaseHung?.();
      await client._drainPromise;
      warn.mockRestore();
    }
  });

  test.each(['tool_approval_response', 'question_answer'])(
    'unknown sender forged client_remove does not block victim %s',
    async controlType => {
      const paired = new Set(['owner', 'victim']);
      const sessions = new Map([['victim-session', 'victim']]);
      const client = new IMClient('app', 'user', 'sig', {
        isTrustedSender: from => paired.has(from),
      });
      const controls = [];
      let releaseWork;
      client.onMessage(async (from, data) => {
        if (!paired.has(from)) return;
        if (data.cc_type === 'user_text') {
          await new Promise(resolve => { releaseWork = resolve; });
          return;
        }
        if (sessions.get(data.session_id) === from) controls.push(data.cc_type);
      });
      await client.startMessageDelivery();
      const emit = (from, data) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
        type: TIM.TYPES.MSG_CUSTOM,
        from,
        payload: { data: JSON.stringify(data) },
      }] });

      try {
        emit('owner', { cc_type: 'user_text', request_id: 'blocked-work' });
        emit('attacker', {
          cc_type: 'client_remove', client_id: 'victim', request_id: 'forged-remove',
        });
        emit('victim', {
          cc_type: controlType, session_id: 'victim-session', request_id: `victim-${controlType}`,
        });
        await new Promise(resolve => setImmediate(resolve));
        expect(controls).toEqual([controlType]);
      } finally {
        releaseWork?.();
        await client._drainPromise;
      }
    }
  );

  describe('bounded control scheduler', () => {
    const emitControl = (from, data) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from,
      payload: { data: JSON.stringify(data) },
    }] });

    test('1000 unknown controls remain bounded and share one canonical refresh', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const paired = new Set(['owner']);
      let finishRefresh;
      const refreshTrustedSenders = jest.fn(() => new Promise(resolve => { finishRefresh = resolve; }));
      let activeHandlers = 0;
      let peakHandlers = 0;
      let releaseHandlers;
      try {
        const client = new IMClient('app', 'user', 'sig', {
          isTrustedSender: from => paired.has(from),
          refreshTrustedSenders,
          maxPendingControlAuth: 4,
          maxConcurrentControls: 2,
          maxPendingControls: 3,
        });
        client.onMessage(async () => {
          activeHandlers += 1;
          peakHandlers = Math.max(peakHandlers, activeHandlers);
          await new Promise(resolve => { releaseHandlers = resolve; });
          activeHandlers -= 1;
        });
        await client.startMessageDelivery();

        for (let index = 0; index < 1000; index += 1) {
          emitControl('attacker', {
            cc_type: 'question_answer',
            session_id: 'attacker-session',
            request_id: `unknown-control-${index}`,
          });
        }
        await new Promise(resolve => setImmediate(resolve));

        expect(refreshTrustedSenders).toHaveBeenCalledTimes(1);
        expect(peakHandlers).toBe(0);
        expect(client._pendingControlAuthMessages).toHaveLength(4);
        expect(client._activeControlCount + client._activeCancelCount).toBe(0);
        expect(client._pendingMessages).toHaveLength(0);
        expect(tim.createCustomMessage).not.toHaveBeenCalled();

        finishRefresh();
        await new Promise(resolve => setImmediate(resolve));
        expect(client._pendingControlAuthMessages).toHaveLength(0);
        expect(peakHandlers).toBe(0);
      } finally {
        finishRefresh?.();
        releaseHandlers?.();
        warn.mockRestore();
      }
    });

    test('1000 paired controls keep handler concurrency and pending queue within hard limits', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const paired = new Set(['owner']);
      let blocked = true;
      const releases = [];
      let activeHandlers = 0;
      let peakHandlers = 0;
      try {
        const client = new IMClient('app', 'user', 'sig', {
          isTrustedSender: from => paired.has(from),
          maxConcurrentControls: 3,
          maxPendingControls: 5,
        });
        client.onMessage(async () => {
          activeHandlers += 1;
          peakHandlers = Math.max(peakHandlers, activeHandlers);
          if (blocked) await new Promise(resolve => { releases.push(resolve); });
          activeHandlers -= 1;
        });
        await client.startMessageDelivery();

        for (let index = 0; index < 1000; index += 1) {
          emitControl('owner', {
            cc_type: 'question_answer',
            session_id: 'owner-session',
            request_id: `paired-control-${index}`,
            trace_id: `trace-paired-${index}`,
          });
        }
        await new Promise(resolve => setImmediate(resolve));

        expect(peakHandlers).toBe(3);
        expect(client._activeControlCount).toBe(3);
        expect(client._pendingControlMessages).toHaveLength(5);
        expect(client._activeControlCount + client._activeCancelCount).toBeLessThanOrEqual(3);
      } finally {
        blocked = false;
        for (const release of releases) release();
        await new Promise(resolve => setImmediate(resolve));
        warn.mockRestore();
      }
    });

    test('permanently hung control handlers never release slots or exceed configured limits', async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const paired = new Set(['owner']);
      let blocked = true;
      const releases = [];
      let activeHandlers = 0;
      let peakHandlers = 0;
      try {
        const client = new IMClient('app', 'user', 'sig', {
          isTrustedSender: from => paired.has(from),
          handlerDispatchTimeoutMs: 10,
          maxConcurrentControls: 2,
          maxPendingControls: 3,
        });
        client.onMessage(async () => {
          activeHandlers += 1;
          peakHandlers = Math.max(peakHandlers, activeHandlers);
          if (blocked) await new Promise(resolve => { releases.push(resolve); });
          activeHandlers -= 1;
        });
        await client.startMessageDelivery();
        for (let index = 0; index < 10; index += 1) {
          emitControl('owner', {
            cc_type: 'tool_approval_response',
            session_id: 'owner-session',
            request_id: `hung-control-${index}`,
          });
        }
        await jest.advanceTimersByTimeAsync(1000);

        expect(peakHandlers).toBe(2);
        expect(activeHandlers).toBe(2);
        expect(client._pendingControlMessages).toHaveLength(3);
      } finally {
        blocked = false;
        for (const release of releases) release();
        await Promise.resolve();
        warn.mockRestore();
        jest.useRealTimers();
      }
    });

    test('control queue overflow returns one correlated error without exceeding bounds', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const paired = new Set(['owner']);
      let blocked = true;
      const releases = [];
      try {
        const client = new IMClient('app', 'user', 'sig', {
          isTrustedSender: from => paired.has(from),
          maxConcurrentControls: 1,
          maxPendingControls: 1,
        });
        client.onMessage(async () => {
          if (blocked) await new Promise(resolve => { releases.push(resolve); });
        });
        await client.startMessageDelivery();
        emitControl('owner', {
          cc_type: 'question_answer', session_id: 'owner-session', request_id: 'control-active',
        });
        emitControl('owner', {
          cc_type: 'question_answer', session_id: 'owner-session', request_id: 'control-pending',
        });
        emitControl('owner', {
          cc_type: 'question_answer',
          session_id: 'owner-session',
          request_id: 'control-overflow',
          trace_id: 'trace-control-overflow',
        });
        await new Promise(resolve => setImmediate(resolve));

        expect(client._activeControlCount).toBe(1);
        expect(client._pendingControlMessages).toHaveLength(1);
        const responses = tim.createCustomMessage.mock.calls.map(call => JSON.parse(call[0].payload.data));
        expect(responses).toContainEqual(expect.objectContaining({
          cc_type: 'error',
          code: 'IM_CONTROL_QUEUE_OVERLOADED',
          request_id: 'control-overflow',
          trace_id: 'trace-control-overflow',
        }));
      } finally {
        blocked = false;
        for (const release of releases) release();
        await new Promise(resolve => setImmediate(resolve));
        warn.mockRestore();
      }
    });

    test('reserved cancel capacity releases ordinary work while normal control lane is full', async () => {
      const paired = new Set(['owner']);
      let releaseOrdinary;
      let blockControls = true;
      const controlReleases = [];
      const events = [];
      const client = new IMClient('app', 'user', 'sig', {
        isTrustedSender: from => paired.has(from),
        maxConcurrentControls: 1,
        maxPendingControls: 1,
        maxConcurrentCancels: 1,
        maxPendingCancels: 1,
      });
      client.onMessage(async (_from, data) => {
        if (data.cc_type === 'user_text') {
          events.push('ordinary:start');
          await new Promise(resolve => { releaseOrdinary = resolve; });
          events.push('ordinary:end');
        } else if (data.cc_type === 'cancel_generation') {
          events.push('cancel');
          releaseOrdinary();
        } else if (blockControls) {
          await new Promise(resolve => { controlReleases.push(resolve); });
        }
      });
      await client.startMessageDelivery();

      try {
        emitControl('owner', { cc_type: 'user_text', request_id: 'hung-ordinary' });
        await Promise.resolve();
        emitControl('owner', {
          cc_type: 'question_answer', session_id: 'owner-session', request_id: 'normal-active',
        });
        emitControl('owner', {
          cc_type: 'question_answer', session_id: 'owner-session', request_id: 'normal-pending',
        });
        emitControl('owner', {
          cc_type: 'cancel_generation', session_id: 'owner-session', request_id: 'emergency-cancel',
        });
        await new Promise(resolve => setImmediate(resolve));

        expect(events).toEqual(['ordinary:start', 'cancel', 'ordinary:end']);
        expect(client._activeControlCount).toBe(1);
        expect(client._pendingControlMessages).toHaveLength(1);
        expect(client._activeCancelCount).toBe(0);
      } finally {
        releaseOrdinary?.();
        blockControls = false;
        for (const release of controlReleases) release();
        await client._drainPromise;
      }
    });

    test('queued target control is reauthorized after client_remove before handler execution', async () => {
      const paired = new Set(['owner', 'victim']);
      let blockFirst = true;
      let releaseFirst;
      const executed = [];
      const client = new IMClient('app', 'user', 'sig', {
        isTrustedSender: from => paired.has(from),
        maxConcurrentControls: 1,
        maxPendingControls: 2,
      });
      client.onMessage(async (from, data) => {
        if (!paired.has(from)) return;
        if (data.request_id === 'blocking-control' && blockFirst) {
          await new Promise(resolve => { releaseFirst = resolve; });
          return;
        }
        if (data.cc_type === 'client_remove') {
          paired.delete(data.client_id);
          return;
        }
        executed.push(data.request_id);
      });
      await client.startMessageDelivery();

      emitControl('owner', {
        cc_type: 'question_answer', session_id: 'owner-session', request_id: 'blocking-control',
      });
      emitControl('victim', {
        cc_type: 'tool_approval_response', session_id: 'victim-session', request_id: 'queued-victim-control',
      });
      emitControl('owner', {
        cc_type: 'client_remove', client_id: 'victim', request_id: 'remove-victim-before-control',
      });
      await new Promise(resolve => setImmediate(resolve));
      expect(client._pendingControlMessages).toHaveLength(1);

      blockFirst = false;
      releaseFirst();
      await client._drainPromise;
      await new Promise(resolve => setImmediate(resolve));
      expect(executed).not.toContain('queued-victim-control');
    });
  });

  describe('bounded rejection feedback scheduler', () => {
    const emit = (from, data) => tim._ee.emit(TIM.EVENT.MESSAGE_RECEIVED, { data: [{
      type: TIM.TYPES.MSG_CUSTOM,
      from,
      payload: { data: JSON.stringify(data) },
    }] });

    test('1000 paired control overflows keep hung feedback sends within hard limits', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      let blockHandlers = true;
      const handlerReleases = [];
      let activeHandlers = 0;
      let peakHandlers = 0;
      let activeErrorSends = 0;
      let peakErrorSends = 0;
      const client = new IMClient('app', 'user', 'sig', {
        isTrustedSender: from => from === 'owner',
        maxConcurrentControls: 1,
        maxPendingControls: 1,
      });
      client.onMessage(async () => {
        activeHandlers += 1;
        peakHandlers = Math.max(peakHandlers, activeHandlers);
        if (blockHandlers) await new Promise(resolve => { handlerReleases.push(resolve); });
        activeHandlers -= 1;
      });
      client.sendCustomMessage = jest.fn(() => {
        activeErrorSends += 1;
        peakErrorSends = Math.max(peakErrorSends, activeErrorSends);
        return new Promise(() => {});
      });
      await client.startMessageDelivery();

      try {
        for (let index = 0; index < 1000; index += 1) {
          emit('owner', {
            cc_type: 'question_answer',
            session_id: 'owner-session',
            request_id: `feedback-flood-${index}`,
            trace_id: `feedback-trace-${index}`,
          });
        }
        await new Promise(resolve => setImmediate(resolve));

        expect(peakHandlers).toBe(1);
        expect(activeHandlers).toBe(1);
        expect(client._pendingControlMessages).toHaveLength(1);
        expect(peakErrorSends).toBe(2);
        expect(activeErrorSends).toBe(2);
        expect(client._activeFeedbackSendCount).toBe(2);
        expect(client._pendingFeedbackSends).toHaveLength(64);
        expect(client._suppressedFeedbackCount).toBe(932);
        expect(client.sendCustomMessage).toHaveBeenCalledTimes(2);
      } finally {
        blockHandlers = false;
        for (const release of handlerReleases) release();
        await new Promise(resolve => setImmediate(resolve));
        warn.mockRestore();
      }
    });

    test.each([
      ['question_answer', 'IM_CONTROL_QUEUE_OVERLOADED'],
      ['cancel_generation', 'IM_CANCEL_QUEUE_OVERLOADED'],
    ])('%s overflow sends one correlated %s feedback', async (ccType, expectedCode) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      let blockHandlers = true;
      const handlerReleases = [];
      const client = new IMClient('app', 'user', 'sig', {
        isTrustedSender: from => from === 'owner',
        maxConcurrentControls: 1,
        maxPendingControls: 1,
        maxConcurrentCancels: 1,
        maxPendingCancels: 1,
        maxConcurrentFeedbackSends: 1,
        maxPendingFeedbackSends: 1,
      });
      client.onMessage(async () => {
        if (blockHandlers) await new Promise(resolve => { handlerReleases.push(resolve); });
      });
      client.sendCustomMessage = jest.fn(() => new Promise(() => {}));
      await client.startMessageDelivery();

      try {
        for (let index = 0; index < 3; index += 1) {
          emit('owner', {
            cc_type: ccType,
            session_id: 'owner-session',
            request_id: `${ccType}-${index}`,
            trace_id: `${ccType}-trace-${index}`,
          });
        }
        await new Promise(resolve => setImmediate(resolve));

        expect(client.sendCustomMessage).toHaveBeenCalledWith('owner', 'error', expect.objectContaining({
          request_id: `${ccType}-2`,
          trace_id: `${ccType}-trace-2`,
          code: expectedCode,
          retryable: true,
        }));
        expect(client._activeFeedbackSendCount).toBe(1);
        expect(client._pendingFeedbackSends).toHaveLength(0);
      } finally {
        blockHandlers = false;
        for (const release of handlerReleases) release();
        await new Promise(resolve => setImmediate(resolve));
        warn.mockRestore();
      }
    });

    test.each([
      [
        'ordinary queue overload',
        [
          { cc_type: 'permission_grant', request_id: 'accepted-security' },
          { cc_type: 'user_text', request_id: 'ordinary-overflow' },
        ],
        'IM_QUEUE_OVERLOADED',
        'ordinary-overflow',
      ],
      [
        'ordinary eviction',
        [
          { cc_type: 'user_text', request_id: 'evicted-ordinary' },
          { cc_type: 'client_remove', client_id: 'victim', request_id: 'accepted-remove' },
        ],
        'IM_QUEUE_EVICTED',
        'evicted-ordinary',
      ],
      [
        'security queue overload',
        [
          { cc_type: 'permission_grant', request_id: 'accepted-security' },
          { cc_type: 'permission_response', request_id: 'security-overflow' },
        ],
        'IM_SECURITY_QUEUE_OVERLOADED',
        'security-overflow',
      ],
    ])('%s uses bounded correlated feedback', async (_name, messages, expectedCode, requestID) => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const client = new IMClient('app', 'user', 'sig', {
        isTrustedSender: from => from === 'owner',
        maxPendingMessages: 1,
        maxConcurrentFeedbackSends: 1,
        maxPendingFeedbackSends: 1,
      });
      client.sendCustomMessage = jest.fn(() => new Promise(() => {}));

      try {
        for (const [index, data] of messages.entries()) {
          emit('owner', { ...data, trace_id: `fifo-trace-${index}` });
        }
        await new Promise(resolve => setImmediate(resolve));

        expect(client.sendCustomMessage).toHaveBeenCalledWith('owner', 'error', expect.objectContaining({
          request_id: requestID,
          code: expectedCode,
          retryable: true,
        }));
        expect(client._activeFeedbackSendCount).toBe(1);
        expect(client._pendingFeedbackSends).toHaveLength(0);
      } finally {
        warn.mockRestore();
      }
    });

    test('successful feedback sends release slots and drain the queue in order', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      let blockHandlers = true;
      const handlerReleases = [];
      const sendResolvers = [];
      const client = new IMClient('app', 'user', 'sig', {
        isTrustedSender: from => from === 'owner',
        maxConcurrentControls: 1,
        maxPendingControls: 1,
        maxConcurrentFeedbackSends: 1,
        maxPendingFeedbackSends: 2,
      });
      client.onMessage(async () => {
        if (blockHandlers) await new Promise(resolve => { handlerReleases.push(resolve); });
      });
      client.sendCustomMessage = jest.fn(() => new Promise(resolve => { sendResolvers.push(resolve); }));
      await client.startMessageDelivery();

      try {
        for (let index = 0; index < 5; index += 1) {
          emit('owner', {
            cc_type: 'question_answer',
            session_id: 'owner-session',
            request_id: `drain-feedback-${index}`,
          });
        }
        await new Promise(resolve => setImmediate(resolve));
        expect(client.sendCustomMessage).toHaveBeenCalledTimes(1);
        expect(client._pendingFeedbackSends).toHaveLength(2);

        sendResolvers.shift()('first');
        await new Promise(resolve => setImmediate(resolve));
        expect(client.sendCustomMessage).toHaveBeenCalledTimes(2);
        expect(client._pendingFeedbackSends).toHaveLength(1);

        sendResolvers.shift()('second');
        await new Promise(resolve => setImmediate(resolve));
        expect(client.sendCustomMessage).toHaveBeenCalledTimes(3);
        expect(client._pendingFeedbackSends).toHaveLength(0);

        sendResolvers.shift()('third');
        await new Promise(resolve => setImmediate(resolve));
        expect(client._activeFeedbackSendCount).toBe(0);
        expect(client.sendCustomMessage.mock.calls.map(call => call[2].request_id)).toEqual([
          'drain-feedback-2', 'drain-feedback-3', 'drain-feedback-4',
        ]);
      } finally {
        blockHandlers = false;
        for (const release of handlerReleases) release();
        await new Promise(resolve => setImmediate(resolve));
        warn.mockRestore();
      }
    });

    test('rejected feedback sends release slots without unhandled rejection', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const error = jest.spyOn(console, 'error').mockImplementation(() => {});
      const unhandled = [];
      const onUnhandled = reason => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      let blockHandlers = true;
      const handlerReleases = [];
      const client = new IMClient('app', 'user', 'sig', {
        isTrustedSender: from => from === 'owner',
        maxConcurrentControls: 1,
        maxPendingControls: 1,
        maxConcurrentFeedbackSends: 1,
        maxPendingFeedbackSends: 1,
      });
      client.onMessage(async () => {
        if (blockHandlers) await new Promise(resolve => { handlerReleases.push(resolve); });
      });
      client.sendCustomMessage = jest.fn()
        .mockRejectedValueOnce(new Error('feedback send failed'))
        .mockResolvedValueOnce('recovered-feedback');
      await client.startMessageDelivery();

      try {
        for (let index = 0; index < 4; index += 1) {
          emit('owner', {
            cc_type: 'question_answer',
            session_id: 'owner-session',
            request_id: `reject-feedback-${index}`,
          });
        }
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));

        expect(client.sendCustomMessage).toHaveBeenCalledTimes(2);
        expect(client._activeFeedbackSendCount).toBe(0);
        expect(client._pendingFeedbackSends).toHaveLength(0);
        expect(unhandled).toEqual([]);
        expect(error).toHaveBeenCalledWith(expect.stringContaining(
          'Queue rejection response failed code=IM_CONTROL_QUEUE_OVERLOADED'
        ));
      } finally {
        blockHandlers = false;
        for (const release of handlerReleases) release();
        await new Promise(resolve => setImmediate(resolve));
        process.off('unhandledRejection', onUnhandled);
        error.mockRestore();
        warn.mockRestore();
      }
    });

    test('full feedback queue suppresses excess ordinary feedback at a fixed memory bound', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      let activeErrorSends = 0;
      let peakErrorSends = 0;
      const client = new IMClient('app', 'user', 'sig', {
        isTrustedSender: from => from === 'owner',
        maxPendingMessages: 1,
        maxConcurrentFeedbackSends: 1,
        maxPendingFeedbackSends: 2,
      });
      client.sendCustomMessage = jest.fn(() => {
        activeErrorSends += 1;
        peakErrorSends = Math.max(peakErrorSends, activeErrorSends);
        return new Promise(() => {});
      });

      try {
        for (let index = 0; index < 1000; index += 1) {
          emit('owner', {
            cc_type: 'user_text',
            request_id: `ordinary-feedback-flood-${index}`,
          });
        }
        await new Promise(resolve => setImmediate(resolve));

        expect(peakErrorSends).toBe(1);
        expect(activeErrorSends).toBe(1);
        expect(client._activeFeedbackSendCount).toBe(1);
        expect(client._pendingFeedbackSends).toHaveLength(2);
        expect(client.sendCustomMessage).toHaveBeenCalledTimes(1);
        expect(client._pendingMessages).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });
  });

  test('sendCustomMessage creates and sends message, returns ID', async () => {
    tim.sendMessage.mockResolvedValue();

    const client = new IMClient('app', 'user', 'sig');
    const id = await client.sendCustomMessage('recipient', 'chat_msg', { text: 'hi' });

    expect(id).toBe('mock-msg-id');
    const createInput = tim.createCustomMessage.mock.calls[0][0];
    expect(createInput.to).toBe('recipient');
    expect(createInput.conversationType).toBe(TIM.TYPES.CONV_C2C);
    expect(createInput.payload.description).toBe('CCLink');
    expect(JSON.parse(createInput.payload.data)).toEqual({
      cc_type: 'chat_msg',
      v: 2,
      min_v: 2,
      sender: expect.objectContaining({
        kind: 'agent',
        version: expect.any(String),
        protocol_version: 2,
        min_protocol_version: 2,
        capabilities: expect.arrayContaining(['file_download']),
      }),
      text: 'hi',
      seq: expect.any(Number),
    });
    expect(tim.sendMessage).toHaveBeenCalledWith(
      expect.anything(),
      {
        messageControlInfo: {
          excludedFromUnreadCount: true,
          excludedFromLastMessage: false,
        },
        offlinePushInfo: { disablePush: true },
      }
    );
  });

  test('server_meta always carries the current Agent IM user ID', async () => {
    tim.sendMessage.mockResolvedValue();
    const client = new IMClient('app', 'agent-im-id', 'sig');

    await client.sendCustomMessage('recipient', 'server_meta', {
      agent_id: 'stale-id',
      hostname: 'host',
    });

    const payload = JSON.parse(tim.createCustomMessage.mock.calls[0][0].payload.data);
    expect(payload.agent_id).toBe('agent-im-id');
  });

  test('capability probe send preserves dynamic capabilities and removes runtime diagnostics', async () => {
    tim.sendMessage.mockResolvedValue();
    const client = new IMClient('app', 'agent-im-id', 'sig');
    const runtimeDiagnostics = Array.from({ length: 24 }, (_, index) => ({
      id: `runtime-${index}`,
      command_resolved_path: `/very/long/runtime/path/${index}/binary`,
      warning: 'diagnostic'.repeat(100),
      capabilities: Object.fromEntries(
        Array.from({ length: 50 }, (_, feature) => [`feature_${feature}`, true])
      ),
    }));

    await client.sendCustomMessage('recipient', 'capability_probe_response', {
      request_id: 'probe-send',
      trace_id: 'probe-send-trace',
      agentVersion: '0.8.test',
      protocolVersion: 2,
      capability_probe_complete: true,
      runtime: 'claude_code',
      runtime_probe: {
        version: 1,
        refresh_state: 'ready',
        stale: false,
        runtimes: runtimeDiagnostics,
      },
      capabilities: {
        file: { create: true, rename: true, markdown_open_v3: true },
        shell: { terminal_workspace_pty: true },
      },
      capability_map: {
        terminal_workspace_pty: true,
        file_create: true,
        file_rename: true,
        file_markdown_open_v3: true,
      },
      capability_list: [
        'terminal_workspace_pty', 'file_create', 'file_rename', 'file_markdown_open_v3',
      ],
      terminal_workspace_pty_status: 'available',
      terminal_workspace_pty_reason: '',
      file_create_status: 'available',
      file_create_reason: '',
      file_rename_status: 'available',
      file_rename_reason: '',
      file_markdown_inline_max_bytes: 1048576,
    });

    const data = tim.createCustomMessage.mock.calls[0][0].payload.data;
    const parsed = JSON.parse(data);
    expect(Buffer.byteLength(data, 'utf8')).toBeLessThanOrEqual(11 * 1024);
    expect(parsed).toMatchObject({
      cc_type: 'capability_probe_response',
      request_id: 'probe-send',
      trace_id: 'probe-send-trace',
      capability_probe_complete: true,
      capability_map: {
        terminal_workspace_pty: true,
        file_create: true,
        file_rename: true,
        file_markdown_open_v3: true,
      },
      terminal_workspace_pty_status: 'available',
      file_create_status: 'available',
      file_rename_status: 'available',
      file_markdown_inline_max_bytes: 1048576,
      payload_truncated: true,
      payload_truncation_reason: 'capability_probe_runtime_details_removed',
    });
    expect(parsed.runtime_probe).not.toHaveProperty('runtimes');
  });

  test('routes a capability probe through the real IM client budget sanitizer to the wire', async () => {
    tim.sendMessage.mockResolvedValue();
    const client = new IMClient('app', 'agent-im-id', 'sig');
    const { createAgentMessageRouter } = require('../src/agent-message-router');
    const runtimeDiagnostics = Array.from({ length: 24 }, (_, index) => ({
      id: `runtime-${index}`,
      label: `Runtime ${index}`,
      command_resolved_path: `/private/runtime/${index}`,
      warning: 'diagnostic'.repeat(100),
    }));
    const runtimeSnapshot = {
      defaultRuntime: {
        id: 'claude_code',
        label: 'Claude Code',
        capabilities: { terminal_basic: true, file_read: true },
      },
      availableRuntimes: runtimeDiagnostics,
      diagnostics: runtimeDiagnostics,
      refresh_state: 'ready',
      checked_at: '2026-08-16T00:00:00.000Z',
      stale: false,
    };
    let oversizedReason = false;
    const router = createAgentMessageRouter({
      imClient: client,
      bridge: {},
      sessions: {},
      runtime: { id: 'claude_code' },
      fileService: {},
      termBridge: {},
      config: { agentUserID: 'agent-im-id' },
      maintenanceService: { handle: jest.fn(async () => true) },
      runtimeRegistry: { refreshIfStale: jest.fn(() => runtimeSnapshot) },
      workspacePtyManager: {
        ready: jest.fn(async () => {}),
        capability: jest.fn(() => ({
          terminal_workspace_pty: true,
          terminal_workspace_pty_status: 'available',
          terminal_workspace_pty_reason: oversizedReason
            ? 'oversized-diagnostic-'.repeat(1000)
            : '',
        })),
      },
    });

    await expect(router.handle('studio-client', {
      cc_type: 'capability_probe_request',
      request_id: 'probe-wire-success',
      trace_id: 'trace-wire-success',
    })).resolves.toBe(true);

    const successData = tim.createCustomMessage.mock.calls[0][0].payload.data;
    const successWire = JSON.parse(successData);
    expect(successWire).toMatchObject({
      cc_type: 'capability_probe_response',
      request_id: 'probe-wire-success',
      trace_id: 'trace-wire-success',
      capability_probe_complete: true,
      runtime_probe: { count: 24 },
      capability_map: { terminal_workspace_pty: true },
      terminal_workspace_pty_status: 'available',
    });
    expect(successWire.runtime_probe).not.toHaveProperty('runtimes');

    oversizedReason = true;
    await expect(router.handle('studio-client', {
      cc_type: 'capability_probe_request',
      request_id: '00000000-0000-4000-8000-000000000101',
      trace_id: '00000000-0000-4000-8000-000000000101',
    })).resolves.toBe(true);

    expect(tim.sendMessage).toHaveBeenCalledTimes(2);
    const data = tim.createCustomMessage.mock.calls[1][0].payload.data;
    const wire = JSON.parse(data);
    expect(Buffer.byteLength(data, 'utf8')).toBeLessThanOrEqual(11 * 1024);
    expect(wire).toMatchObject({
      cc_type: 'capability_probe_response',
      v: 2,
      min_v: 2,
      request_id: '00000000-0000-4000-8000-000000000101',
      trace_id: '00000000-0000-4000-8000-000000000101',
      agentVersion: expect.any(String),
      protocolVersion: 2,
      capability_probe_complete: false,
      status: 'error',
      code: 'CAPABILITY_PROBE_INCOMPLETE',
    });
    expect(wire).not.toHaveProperty('capability_map');
  });

  test('sendCustomMessage shrinks oversized agent_tool payloads before Tencent IM send', async () => {
    tim.sendMessage.mockResolvedValue();

    const client = new IMClient('app', 'user', 'sig');
    await client.sendCustomMessage('recipient', 'agent_tool', {
      msg_id: 'msg-big-tool',
      session_id: 'sess-big-tool',
      request_id: 'req-big-tool',
      tool: 'Write',
      tool_use_id: 'tool-big-write',
      state: 'executing',
      input: {
        file_path: '/tmp/report.md',
        content: '很长的报告正文'.repeat(3000),
      },
      preview: '预览'.repeat(3000),
      output: '输出'.repeat(3000),
    });

    const createInput = tim.createCustomMessage.mock.calls[0][0];
    const data = createInput.payload.data;
    const parsed = JSON.parse(data);

    expect(Buffer.byteLength(data, 'utf8')).toBeLessThanOrEqual(11 * 1024);
    expect(parsed.cc_type).toBe('agent_tool');
    expect(parsed.msg_id).toBe('msg-big-tool');
    expect(parsed.tool_use_id).toBe('tool-big-write');
    expect(parsed.input.file_path).toBe('/tmp/report.md');
    expect(parsed.input.content_truncated).toBe(true);
    expect(parsed.payload_truncated).toBeUndefined();
  });

  test('sendCustomMessage with pushOptions sends offlinePushInfo', async () => {
    tim.sendMessage.mockResolvedValue();

    const client = new IMClient('app', 'user', 'sig');
    await client.sendCustomMessage('recipient', 'stream_start', { msg_id: 'm1' }, {
      title: 'CCLink',
      desc: '正在回复...',
      ext: JSON.stringify({ session_id: 's1', push_type: 'agent_reply' }),
      ignoreBadge: true,
    });

    expect(tim.sendMessage).toHaveBeenCalledWith(
      expect.anything(),
      {
        messageControlInfo: {
          excludedFromUnreadCount: true,
          excludedFromLastMessage: false,
        },
        offlinePushInfo: {
          title: 'CCLink',
          description: '正在回复...',
          extension: JSON.stringify({ session_id: 's1', push_type: 'agent_reply' }),
          disablePush: false,
          apnsInfo: { ignoreIOSBadge: true },
        },
      }
    );
  });

  test('sendCustomMessage with pushOptions uses defaults for missing fields', async () => {
    tim.sendMessage.mockResolvedValue();

    const client = new IMClient('app', 'user', 'sig');
    await client.sendCustomMessage('recipient', 'type', {}, { title: 'Test' });

    expect(tim.sendMessage).toHaveBeenCalledWith(
      expect.anything(),
      {
        messageControlInfo: {
          excludedFromUnreadCount: true,
          excludedFromLastMessage: false,
        },
        offlinePushInfo: {
          title: 'Test',
          description: '',
          extension: '',
          disablePush: false,
          apnsInfo: { ignoreIOSBadge: false },
        },
      }
    );
  });

  test('NET_STATE_CHANGE handler runs without error on disconnected', () => {
    new IMClient('app', 'user', 'sig');
    expect(() => {
      tim._ee.emit(TIM.EVENT.NET_STATE_CHANGE, { data: { state: TIM.NET_STATE_DISCONNECTED } });
    }).not.toThrow();
  });

  test('NET_STATE_CHANGE handler runs without error on connected', () => {
    new IMClient('app', 'user', 'sig');
    expect(() => {
      tim._ee.emit(TIM.EVENT.NET_STATE_CHANGE, { data: { state: TIM.NET_STATE_CONNECTED } });
    }).not.toThrow();
  });

  test('NET_STATE_CHANGE reports disconnect and reconnect to lifecycle owners', () => {
    const onNetworkStateChange = jest.fn();
    new IMClient('app', 'user', 'sig', { onNetworkStateChange });

    tim._ee.emit(TIM.EVENT.NET_STATE_CHANGE, { data: { state: TIM.NET_STATE_DISCONNECTED } });
    tim._ee.emit(TIM.EVENT.NET_STATE_CHANGE, { data: { state: TIM.NET_STATE_CONNECTED } });

    expect(onNetworkStateChange.mock.calls).toEqual([[false], [true]]);
  });

  test('KICKED_OUT with UserSig expired + onUserSigExpired returns new sig → updates sig and reconnects', async () => {
    jest.useFakeTimers();
    tim.login.mockResolvedValue();
    tim.logout.mockResolvedValue();

    const onExpired = jest.fn().mockResolvedValue('new-sig-123');
    const client = new IMClient('app', 'user', 'old-sig', { onUserSigExpired: onExpired });

    tim._ee.emit(TIM.EVENT.KICKED_OUT, { data: { type: TIM.KICKED_OUT_MULTIPLE_ACCOUNT } });

    await Promise.resolve();
    await Promise.resolve();

    expect(onExpired).toHaveBeenCalled();
    expect(client._userSig).toBe('new-sig-123');

    jest.advanceTimersByTime(1000);
    await Promise.resolve();

    expect(tim.logout).toHaveBeenCalled();

    jest.useRealTimers();
  });

  test('KICKED_OUT with UserSig expired + onUserSigExpired returns null → no reconnect', async () => {
    jest.useFakeTimers();

    const onExpired = jest.fn().mockResolvedValue(null);
    new IMClient('app', 'user', 'sig', { onUserSigExpired: onExpired });

    tim._ee.emit(TIM.EVENT.KICKED_OUT, { data: { type: TIM.KICKED_OUT_MULTIPLE_ACCOUNT } });
    await Promise.resolve();
    await Promise.resolve();

    expect(jest.getTimerCount()).toBe(0);

    jest.useRealTimers();
  });

  test('KICKED_OUT loop detection: 5 kicks in 60s → 15s cooldown', async () => {
    jest.useFakeTimers();
    tim.login.mockResolvedValue();
    tim.logout.mockResolvedValue();

    new IMClient('app', 'user', 'sig');

    for (let i = 0; i < 5; i++) {
      tim._ee.emit(TIM.EVENT.KICKED_OUT, { data: { type: 'OTHER_REASON' } });
    }

    jest.advanceTimersByTime(15000);
    await Promise.resolve();

    expect(tim.logout).toHaveBeenCalled();

    jest.useRealTimers();
  });
});
