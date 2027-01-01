const WebSocket = require('ws');
global.WebSocket = WebSocket;

const path = require('path');
const os = require('os');
const { SeqStore } = require('./seq-store');
const { isThreadRequest } = require('./agent-message-catalog');

const { CURRENT_PROTOCOL_VERSION, MIN_PROTOCOL_VERSION } = require('./constants');
const { senderEnvelope } = require('./runtime-manifest');
const { sanitizeOutgoingCustomMessage, jsonBytes, MAX_CUSTOM_DATA_BYTES } = require('./im-payload-budget');
const requestLifecycle = require('./request-lifecycle');
const PROTOCOL_VERSION = CURRENT_PROTOCOL_VERSION;
const E2EE_BOOTSTRAP_DUPLICATE_WINDOW_MS = 6000;
const BYPASS_CONTROL_TYPES = new Set([
  'thread_interrupt_request',
  'thread_respond_request',
  'thread_close_request',
  'cancel_generation',
  'tool_approval_response',
  'question_answer',
]);
const SECURITY_BARRIER_TYPES = new Set([
  'client_remove',
  'pairing_reconcile_request',
  'permission_grant',
  'permission_response',
]);

class IMClient {
  constructor(sdkAppID, userID, userSig, options = {}) {
    this.userID = userID;
    this.sdkAppID = sdkAppID;
    this._reconnectAttempts = 0;
    this._maxReconnectAttempts = 10;
    this._onFatal = options.onFatal || (() => process.exit(1));
    this._onUserSigExpired = options.onUserSigExpired || null;
    this._onNetworkStateChange = options.onNetworkStateChange || null;
    this._isTrustedSender = options.isTrustedSender || (() => false);
    this._isTrustedRecipient = options.isTrustedRecipient || null;
    this._refreshTrustedSenders = options.refreshTrustedSenders || null;
    this._e2eeTransport = options.e2eeTransport || null;
    this._onE2EEEnableRequest = options.onE2EEEnableRequest || null;
    this._e2eeRetryTimers = new Map();
    this._e2eeBootstrapInFlight = new Map();
    this._e2eeBootstrapHandled = new Map();

    // Persistent monotonic sequence stamped onto standard outgoing messages as
    // `seq`, so the iOS client can order messages by real send order instead
    // of unreliable arrival order. Falls back to ~/.chatcc/seq.json when the
    // caller (tests) doesn't pass a path.
    this._seqStore = new SeqStore(options.seqFilePath || path.join(os.homedir(), '.chatcc', 'seq.json'));

    const TIM = require('@tencentcloud/chat');
    this.TIM = TIM;
    this.tim = TIM.create({ SDKAppID: sdkAppID });
    this.tim.setLogLevel(4); // Suppress all SDK noise

    this._messageHandlers = [];
    this._pendingMessages = [];
    this._maxPendingMessages = Math.max(1, Number(options.maxPendingMessages || 100));
    this._handlerDispatchTimeoutMs = Math.max(1, Number(options.handlerDispatchTimeoutMs || 30000));
    this._deliveryStarted = false;
    this._drainingMessages = false;
    this._activeOrderedMessage = null;
    this._securityQueueOverloaded = false;
    this._maxConcurrentControls = Math.max(1, Number(options.maxConcurrentControls || 4));
    this._maxPendingControls = Math.max(1, Number(options.maxPendingControls || 64));
    this._maxConcurrentCancels = Math.max(1, Number(options.maxConcurrentCancels || 1));
    this._maxPendingCancels = Math.max(1, Number(options.maxPendingCancels || 8));
    this._maxPendingControlAuth = Math.max(1, Number(options.maxPendingControlAuth || 16));
    this._activeControlCount = 0;
    this._activeCancelCount = 0;
    this._pendingControlMessages = [];
    this._pendingCancelMessages = [];
    this._pendingControlAuthMessages = [];
    this._controlAuthRefreshPromise = null;
    this._maxConcurrentFeedbackSends = Math.max(
      1,
      Number(options.maxConcurrentFeedbackSends || 2)
    );
    this._maxPendingFeedbackSends = Math.max(1, Number(options.maxPendingFeedbackSends || 64));
    this._activeFeedbackSendCount = 0;
    this._pendingFeedbackSends = [];
    this._suppressedFeedbackCount = 0;

    this.tim.on(TIM.EVENT.MESSAGE_RECEIVED, (event) => {
      for (const msg of event.data) {
        // Skip non-custom messages (e.g. image messages used as upload transport)
        if (msg.type !== TIM.TYPES.MSG_CUSTOM) continue;
        let data = {};
        try {
          data = JSON.parse(msg.payload.data);
        } catch (e) {}
        // Sender authorization is the outermost security boundary. Revoked or
        // unknown clients must not mutate handshake/auth state or cause
        // any E2EE feedback before canonical pairing has been reconciled.
        if (this._e2eeTransport && !this._isTrustedIncoming({ from: msg.from, data })) {
          Promise.resolve(this._refreshTrustedSenders?.()).catch(() => {});
          if (!isThreadRequest(data.cc_type)) console.warn(`[E2EE] Ignored unpaired sender client=${msg.from}`);
          continue;
        }
        if (this._e2eeTransport) {
          const prepared = this._e2eeTransport.unwrapIncoming(msg.from, data);
          if (prepared.notifyPeer === true) {
            this.sendCustomMessage(msg.from, 'e2ee_unavailable', {
              code: prepared.notifyCode || prepared.code || 'E2EE_TEXT_UNAVAILABLE',
            }).catch(error => {
              this._e2eeTransport?.unavailableNotificationFailed?.(msg.from);
              console.error(`[E2EE] Failed to synchronize unavailable state client=${msg.from}: ${error.code || error.message}`);
            });
          }
          if (prepared.action === 'ready') {
            this._scheduleE2EEHandshakeRetries(msg.from, 'e2ee_ready', prepared.data, 'verified');
            this._sendE2EEReady(msg.from, prepared.data)
              .catch(error => {
                console.error(`[E2EE] Failed to send ready client=${msg.from}: ${error.code || error.message}`);
              });
            continue;
          }
          if (prepared.action === 'enable_requested') {
            const generationID = prepared.generationID;
            const inFlightKey = `${msg.from}\u001f${generationID}`;
            const handledUntil = this._e2eeBootstrapHandled.get(inFlightKey) || 0;
            if (handledUntil <= Date.now()) this._e2eeBootstrapHandled.delete(inFlightKey);
            if (!this._e2eeBootstrapHandled.has(inFlightKey)
                && !this._e2eeBootstrapInFlight.has(inFlightKey)) {
              const task = Promise.resolve(
                this._onE2EEEnableRequest?.(msg.from, generationID)
              ).then(() => {
                // Collapse immediate IM redelivery, but allow an explicit retry
                // after the App's 8-second negotiation timeout.
                this._e2eeBootstrapHandled.set(
                  inFlightKey,
                  Date.now() + E2EE_BOOTSTRAP_DUPLICATE_WINDOW_MS
                );
                while (this._e2eeBootstrapHandled.size > 64) {
                  this._e2eeBootstrapHandled.delete(this._e2eeBootstrapHandled.keys().next().value);
                }
              }).catch(error => {
                console.error(
                  `[E2EE] Enable request failed client=${msg.from} `
                  + `generation=${generationID} code=${error.code || error.message}`
                );
              }).finally(() => {
                this._e2eeBootstrapInFlight.delete(inFlightKey);
              });
              this._e2eeBootstrapInFlight.set(inFlightKey, task);
            }
            continue;
          }
          if (prepared.action === 'consumed') {
            continue;
          }
          if (prepared.action === 'text_decrypt_failed') {
            console.warn(`[E2EE] Dropped text that could not be decrypted client=${msg.from} code=${prepared.code}`);
            continue;
          }
          if (prepared.action === 'e2ee_unavailable') {
            continue;
          }
          if (prepared.action === 'reject') {
            console.warn(`[E2EE] Rejected inbound client=${msg.from} code=${prepared.code}`);
            continue;
          }
          data = prepared.data;
        }
        if (isThreadRequest(data.cc_type) && Buffer.byteLength(msg.payload.data) > 11 * 1024) {
          this.threadProtocol?.reject(msg.from, data, 'BAD_REQUEST');
          continue;
        }
        const incoming = { from: msg.from, data, msg };
        if (this._deliveryStarted && BYPASS_CONTROL_TYPES.has(data.cc_type)) {
          this._acceptControlIncoming(incoming);
          continue;
        }
        if (this._securityQueueOverloaded) {
          this._rejectIncoming(incoming, 'IM_SECURITY_QUEUE_OVERLOADED');
          continue;
        }
        this._enqueueIncoming(incoming);
      }
    });

    this.tim.on(TIM.EVENT.NET_STATE_CHANGE, (event) => {
      if (event.data.state === this.TIM.NET_STATE_DISCONNECTED) {
        console.log('[IM] Network disconnected');
        this._onNetworkStateChange?.(false);
      } else if (event.data.state === this.TIM.NET_STATE_CONNECTED) {
        console.log('[IM] Network connected');
        this._onNetworkStateChange?.(true);
      }
    });

    this._lastKickoutTimes = [];

    this.tim.on(TIM.EVENT.KICKED_OUT, (event) => {
      const reason = event.data.type;
      const now = Date.now();
      this._lastKickoutTimes.push(now);
      // Only keep timestamps from the last 60 seconds
      this._lastKickoutTimes = this._lastKickoutTimes.filter(t => now - t < 60000);

      if (reason === this.TIM.KICKED_OUT_MULTIPLE_ACCOUNT) {
        console.log('[IM] Kicked out: UserSig expired, requesting refresh...');
        if (this._onUserSigExpired) {
          this._onUserSigExpired().then(newSig => {
            if (newSig) {
              this._userSig = newSig;
              this._reconnectAttempts = 0;
              this._reconnect();
            }
          }).catch(e => {
            console.log('[IM] UserSig refresh failed:', e.message, e.stack);
          });
          return;
        }
      }

      // Detect kickout loop: 5+ kickouts in 60s means something is wrong
      if (this._lastKickoutTimes.length >= 5) {
        const backoff = 15000;
        console.log(`[IM] Kickout loop detected (${this._lastKickoutTimes.length} in 60s). Cooling down ${backoff/1000}s...`);
        this._lastKickoutTimes = [];
        setTimeout(() => {
          this._reconnectAttempts = 0;
          this._reconnect();
        }, backoff);
        return;
      }

      console.log('[IM] Kicked out! Attempting reconnect...');
      this._reconnectAttempts++;
      if (this._reconnectAttempts > this._maxReconnectAttempts) {
        console.log('[IM] Max reconnect attempts reached. Waiting before retry...');
        this._reconnectAttempts = this._maxReconnectAttempts - 3;
      }
      const delay = Math.min(2000 * this._reconnectAttempts, 30000);
      setTimeout(() => this._reconnect(), delay);
    });

    this._userSig = userSig;
  }

  async login() {
    return new Promise((resolve, reject) => {
      const onReady = () => {
        this.tim.off(this.TIM.EVENT.SDK_READY, onReady);
        this._reconnectAttempts = 0;
        resolve();
      };
      this.tim.on(this.TIM.EVENT.SDK_READY, onReady);

      this.tim.login({ userID: this.userID, userSig: this._userSig }).catch((e) => {
        this.tim.off(this.TIM.EVENT.SDK_READY, onReady);
        reject(e);
      });
    });
  }

  async _reconnect() {
    try {
      console.log(`[IM] Reconnecting (attempt ${this._reconnectAttempts}/${this._maxReconnectAttempts})...`);
      try { await this.tim.logout(); } catch {}
      await this.login();
      console.log('[IM] Reconnected successfully');
    } catch (e) {
      console.log('[IM] Reconnect failed:', e.message, e.stack);
      this._reconnectAttempts++;
      if (this._reconnectAttempts > this._maxReconnectAttempts) {
        console.log('[IM] Max reconnect attempts reached. Backing off...');
        this._reconnectAttempts = this._maxReconnectAttempts - 3;
      }
      const delay = Math.min(2000 * this._reconnectAttempts, 30000);
      setTimeout(() => this._reconnect(), delay);
    }
  }

  async logout() {
    this._cancelE2EERetries();
    try { await this.tim.logout(); } catch {}
  }

  onMessage(handler) {
    this._messageHandlers.push(handler);
    return () => {
      const index = this._messageHandlers.indexOf(handler);
      if (index >= 0) this._messageHandlers.splice(index, 1);
    };
  }

  startMessageDelivery() {
    if (this._deliveryStarted) return this._drainPromise || Promise.resolve();
    this._deliveryStarted = true;
    for (const incoming of [...this._pendingMessages]) {
      const type = incoming.data.cc_type;
      if (isThreadRequest(type) && BYPASS_CONTROL_TYPES.has(type)
          && !this._controlBlockedBySecurityBarrier(incoming)) {
        this._pendingMessages.splice(this._pendingMessages.indexOf(incoming), 1);
        this._acceptControlIncoming(incoming);
      }
    }
    return this._drainIncomingQueue();
  }

  async beginE2EEHandshake(clientID) {
    if (!this._e2eeTransport) return { mode: 'legacy' };
    const next = this._e2eeTransport.beginHandshake(clientID);
    if (!next) return { mode: this._e2eeTransport.stateFor(clientID) };
    if (next.mode === 'offer') {
      await this.sendCustomMessage(clientID, 'e2ee_offer', next.payload);
      this._scheduleE2EEHandshakeRetries(clientID, 'e2ee_offer', next.payload, 'negotiating');
      return { mode: 'negotiating', keyID: next.payload.key_id };
    }
    await this._sendE2EEReady(clientID, next.payload);
    return { mode: 'verified', keyID: next.payload.key_id };
  }

  _scheduleE2EEHandshakeRetries(clientID, ccType, payload, requiredState) {
    this._cancelE2EERetries(clientID);
    const handshakeID = payload.handshake_id;
    const timers = [];
    for (const delayMs of [2000, 5000]) {
      const timer = setTimeout(() => {
        if (!this._e2eeTransport?.handshakeMatches(clientID, handshakeID, requiredState)) return;
        const send = requiredState === 'verified'
          ? this._sendE2EEReady(clientID, payload)
          : this.sendCustomMessage(clientID, ccType, payload);
        send
          .catch(error => {
            console.warn(`[E2EE] Handshake retry failed client=${clientID} type=${ccType} code=${error.code || error.message}`);
          });
      }, delayMs);
      timer.unref?.();
      timers.push(timer);
    }
    this._e2eeRetryTimers.set(clientID, timers);
  }

  _cancelE2EERetries(clientID = null) {
    const targets = clientID == null
      ? [...this._e2eeRetryTimers.keys()]
      : [clientID];
    for (const target of targets) {
      for (const timer of this._e2eeRetryTimers.get(target) || []) clearTimeout(timer);
      this._e2eeRetryTimers.delete(target);
    }
  }

  _assertTrustedRecipient(clientID) {
    if (!this._isTrustedRecipient) return;
    let trusted = false;
    try { trusted = this._isTrustedRecipient(clientID) === true; } catch {}
    if (trusted) return;
    const error = new Error('Refusing to send to a revoked or unpaired client');
    error.code = 'IM_RECIPIENT_NOT_AUTHORIZED';
    throw error;
  }

  bindThreadProtocol(protocol) {
    this.threadProtocol = protocol;
    return this._e2eeTransport;
  }

  revokeClient(clientID) {
    this.threadProtocol?.revoke(clientID);
    for (const queue of [this._pendingMessages, this._pendingControlMessages,
      this._pendingCancelMessages, this._pendingControlAuthMessages]) {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].from === clientID && isThreadRequest(queue[i].data.cc_type)) queue.splice(i, 1);
      }
    }
    this._cancelE2EERetries(clientID);
    this._e2eeTransport?.forgetClient?.(clientID);
  }

  async _sendE2EEReady(clientID, payload) {
    this._assertTrustedRecipient(clientID);
    await this._sendCustomMessageNow(clientID, 'e2ee_ready', payload);
    this._e2eeTransport?.readySendSucceeded?.(clientID, payload.handshake_id);
  }

  async resumeE2EEHandshakes(clientIDs) {
    return Promise.all((clientIDs || []).map(async clientID => {
      try {
        return { clientID, ok: true, result: await this.beginE2EEHandshake(clientID) };
      } catch (error) {
        console.warn(`[E2EE] Handshake recovery failed client=${clientID} code=${error.code || error.message}`);
        return { clientID, ok: false, code: error.code || 'E2EE_HANDSHAKE_RECOVERY_FAILED' };
      }
    }));
  }

  _messageMetadata(incoming) {
    const data = incoming?.data || {};
    if (isThreadRequest(data.cc_type)) return `cc_type=${data.cc_type}`;
    return `cc_type=${data.cc_type || ''} request_id=${data.request_id || ''} trace_id=${data.trace_id || data.traceId || ''}`;
  }

  _isSecurityBarrier(incoming) {
    return this._isTrustedIncoming(incoming)
      && SECURITY_BARRIER_TYPES.has(incoming?.data?.cc_type);
  }

  _isTrustedIncoming(incoming) {
    try {
      return this._isTrustedSender(incoming?.from || '', incoming?.data || {}) === true;
    } catch (error) {
      console.error(
        `[IM] Queue trust check failed ${this._messageMetadata(incoming)}: ${error.message}`
      );
      return false;
    }
  }

  _controlBlockedBySecurityBarrier(control) {
    const barriers = [this._activeOrderedMessage, ...this._pendingMessages];
    return barriers.some(incoming => {
      if (!this._isSecurityBarrier(incoming)) return false;
      if (incoming.data.cc_type === 'client_remove') {
        return !!incoming.data.client_id && incoming.data.client_id === control.from;
      }
      return false;
    });
  }

  _acceptControlIncoming(incoming) {
    if (!this._isTrustedIncoming(incoming)) {
      return this._queueControlForTrustRefresh(incoming);
    }
    if (this._controlBlockedBySecurityBarrier(incoming)) {
      if (this._securityQueueOverloaded) {
        return this._rejectIncoming(incoming, 'IM_SECURITY_QUEUE_OVERLOADED');
      }
      return this._enqueueIncoming(incoming);
    }
    return this._scheduleControl(incoming);
  }

  _queueControlForTrustRefresh(incoming) {
    if (typeof this._refreshTrustedSenders !== 'function') {
      console.warn(`[IM] Untrusted control rejected ${this._messageMetadata(incoming)}`);
      return false;
    }
    if (this._pendingControlAuthMessages.length >= this._maxPendingControlAuth) {
      return this._rejectIncoming(incoming, 'IM_CONTROL_AUTH_QUEUE_OVERLOADED');
    }
    this._pendingControlAuthMessages.push(incoming);
    this._startControlTrustRefresh();
    return true;
  }

  _startControlTrustRefresh() {
    if (this._controlAuthRefreshPromise) return this._controlAuthRefreshPromise;
    const refresh = (async () => {
      try {
        await this._refreshTrustedSenders();
      } catch (error) {
        console.error(`[IM] Control trust refresh failed: ${error.message}`);
      }
      const pending = this._pendingControlAuthMessages.splice(0);
      for (const incoming of pending) {
        if (!this._isTrustedIncoming(incoming)) {
          console.warn(`[IM] Untrusted control rejected after refresh ${this._messageMetadata(incoming)}`);
          continue;
        }
        this._acceptControlIncoming(incoming);
      }
    })();
    this._controlAuthRefreshPromise = refresh;
    void refresh.then(
      () => {
        if (this._controlAuthRefreshPromise === refresh) this._controlAuthRefreshPromise = null;
      },
      error => {
        if (this._controlAuthRefreshPromise === refresh) this._controlAuthRefreshPromise = null;
        console.error(`[IM] Control trust refresh dispatch failed: ${error.message}`);
      }
    );
    return refresh;
  }

  _scheduleControl(incoming) {
    const cancelLane = ['cancel_generation', 'thread_interrupt_request'].includes(incoming?.data?.cc_type);
    const active = cancelLane ? this._activeCancelCount : this._activeControlCount;
    const maxActive = cancelLane ? this._maxConcurrentCancels : this._maxConcurrentControls;
    const pending = cancelLane ? this._pendingCancelMessages : this._pendingControlMessages;
    const maxPending = cancelLane ? this._maxPendingCancels : this._maxPendingControls;
    if (active < maxActive) {
      this._startControlTask(incoming, cancelLane);
      return true;
    }
    if (pending.length >= maxPending) {
      return this._rejectIncoming(
        incoming,
        cancelLane ? 'IM_CANCEL_QUEUE_OVERLOADED' : 'IM_CONTROL_QUEUE_OVERLOADED'
      );
    }
    pending.push(incoming);
    return true;
  }

  _startControlTask(incoming, cancelLane) {
    if (cancelLane) this._activeCancelCount += 1;
    else this._activeControlCount += 1;
    const task = this._executeControlTask(incoming);
    void task.then(
      () => this._finishControlTask(cancelLane),
      error => {
        console.error(`[IM] Control dispatch failed ${this._messageMetadata(incoming)}: ${error.message}`);
        this._finishControlTask(cancelLane);
      }
    );
  }

  async _executeControlTask(incoming) {
    if (!this._isTrustedIncoming(incoming)) {
      console.warn(`[IM] Queued control authorization changed ${this._messageMetadata(incoming)}`);
      return;
    }
    if (this._controlBlockedBySecurityBarrier(incoming)) {
      this._rejectIncoming(incoming, 'IM_CONTROL_BLOCKED_BY_SECURITY_BARRIER');
      return;
    }
    await this._dispatchToHandlers(incoming, { lane: 'control' });
  }

  _finishControlTask(cancelLane) {
    if (cancelLane) this._activeCancelCount -= 1;
    else this._activeControlCount -= 1;
    this._drainControlLane(cancelLane);
  }

  _drainControlLane(cancelLane) {
    const pending = cancelLane ? this._pendingCancelMessages : this._pendingControlMessages;
    const maxActive = cancelLane ? this._maxConcurrentCancels : this._maxConcurrentControls;
    while (
      pending.length > 0
      && (cancelLane ? this._activeCancelCount : this._activeControlCount) < maxActive
    ) {
      this._startControlTask(pending.shift(), cancelLane);
    }
  }

  _oldestEvictableMessageIndex() {
    return this._pendingMessages.findIndex(incoming => !this._isSecurityBarrier(incoming));
  }

  _rejectIncoming(incoming, code) {
    const metadata = this._messageMetadata(incoming);
    console.warn(`[IM] Incoming queue rejected code=${code} ${metadata}`);
    if (!this._isTrustedIncoming(incoming)) return false;
    const data = incoming?.data || {};
    if (isThreadRequest(data.cc_type)) {
      this.threadProtocol?.reject(incoming.from, data, 'INTERNAL');
      return false;
    }
    const traceID = data.trace_id || data.traceId || '';
    this._scheduleRejectionFeedback({
      to: incoming.from,
      code,
      metadata,
      payload: {
        request_id: data.request_id || '',
        trace_id: traceID,
        traceId: traceID,
        code,
        error: code === 'IM_SECURITY_QUEUE_OVERLOADED'
          ? 'Agent security queue is overloaded; request was not accepted'
          : 'Agent incoming queue is full; request was not accepted',
        retryable: true,
      },
    });
    return false;
  }

  _scheduleRejectionFeedback(feedback) {
    if (this._activeFeedbackSendCount < this._maxConcurrentFeedbackSends) {
      this._startRejectionFeedback(feedback);
      return true;
    }
    if (this._pendingFeedbackSends.length >= this._maxPendingFeedbackSends) {
      this._suppressedFeedbackCount += 1;
      console.warn(
        `[IM] Rejection feedback suppressed code=${feedback.code} ${feedback.metadata} `
        + `active=${this._activeFeedbackSendCount} pending=${this._pendingFeedbackSends.length}`
      );
      return false;
    }
    this._pendingFeedbackSends.push(feedback);
    return true;
  }

  _startRejectionFeedback(feedback) {
    this._activeFeedbackSendCount += 1;
    let send;
    try {
      send = this.sendCustomMessage(feedback.to, 'error', feedback.payload);
    } catch (error) {
      console.error(
        `[IM] Queue rejection response failed code=${feedback.code} ${feedback.metadata}: ${error.message}`
      );
      this._finishRejectionFeedback();
      return;
    }
    void Promise.resolve(send).then(
      () => this._finishRejectionFeedback(),
      error => {
        console.error(
          `[IM] Queue rejection response failed code=${feedback.code} ${feedback.metadata}: ${error.message}`
        );
        this._finishRejectionFeedback();
      }
    );
  }

  _finishRejectionFeedback() {
    this._activeFeedbackSendCount -= 1;
    this._drainRejectionFeedback();
  }

  _drainRejectionFeedback() {
    while (
      this._pendingFeedbackSends.length > 0
      && this._activeFeedbackSendCount < this._maxConcurrentFeedbackSends
    ) {
      this._startRejectionFeedback(this._pendingFeedbackSends.shift());
    }
  }

  _enqueueIncoming(incoming) {
    if (this._securityQueueOverloaded) {
      return this._rejectIncoming(incoming, 'IM_SECURITY_QUEUE_OVERLOADED');
    }
    if (this._pendingMessages.length >= this._maxPendingMessages) {
      if (!this._isTrustedIncoming(incoming)) {
        return this._rejectIncoming(incoming, 'IM_QUEUE_OVERLOADED');
      }
      const evictableIndex = this._oldestEvictableMessageIndex();
      if (evictableIndex >= 0) {
        const [dropped] = this._pendingMessages.splice(evictableIndex, 1);
        console.warn(`[IM] Incoming queue overflow; dropped oldest ordinary ${this._messageMetadata(dropped)}`);
        this._rejectIncoming(dropped, 'IM_QUEUE_EVICTED');
      } else if (this._isSecurityBarrier(incoming)) {
        this._securityQueueOverloaded = true;
        return this._rejectIncoming(incoming, 'IM_SECURITY_QUEUE_OVERLOADED');
      } else {
        return this._rejectIncoming(incoming, 'IM_QUEUE_OVERLOADED');
      }
    }
    this._pendingMessages.push(incoming);
    if (this._deliveryStarted) void this._drainIncomingQueue();
    return true;
  }

  _drainIncomingQueue() {
    if (this._drainingMessages) return this._drainPromise;
    this._drainingMessages = true;
    this._drainPromise = (async () => {
      while (this._deliveryStarted && this._pendingMessages.length > 0) {
        const incoming = this._pendingMessages.shift();
        this._activeOrderedMessage = incoming;
        try {
          await this._dispatchToHandlers(incoming, { lane: 'ordered' });
        } finally {
          if (this._activeOrderedMessage === incoming) this._activeOrderedMessage = null;
        }
      }
    })().finally(() => {
      this._drainingMessages = false;
      this._drainPromise = null;
      if (this._pendingMessages.length === 0 && !this._activeOrderedMessage) {
        this._securityQueueOverloaded = false;
      }
      if (this._deliveryStarted && this._pendingMessages.length > 0) {
        void this._drainIncomingQueue();
      }
    });
    return this._drainPromise;
  }

  async _dispatchToHandlers({ from, data, msg }, { lane }) {
    const handlers = [...this._messageHandlers];
    for (const handler of handlers) {
      let timer = null;
      const work = Promise.resolve().then(() => handler(from, data, msg));
      const guardedWork = work.catch((error) => {
        console.error('[IM] Incoming message handler failed:', error.message, error.stack);
      });
      if (lane === 'control') {
        await guardedWork;
        continue;
      }
      timer = setTimeout(() => {
        console.error(
          `[IM] Incoming handler exceeded ${this._handlerDispatchTimeoutMs}ms; FIFO lane remains blocked `
          + this._messageMetadata({ data })
        );
      }, this._handlerDispatchTimeoutMs);
      timer.unref?.();
      await guardedWork;
      clearTimeout(timer);
    }
  }

  async sendCustomMessage(to, ccType, payload = {}, pushOptions = null) {
    this._assertTrustedRecipient(to);
    return this._sendCustomMessageNow(to, ccType, payload, pushOptions);
  }

  async _sendCustomMessageNow(to, ccType, payload = {}, pushOptions = null) {
    this._assertTrustedRecipient(to);
    requestLifecycle.mark('send_started', { outbound_cc_type: ccType });
    const thread = ccType === 'thread_event' || ccType === 'thread_response';
    // Thread events use one subscription sequence across all their parts.
    // Only the standard envelope uses the global per-frame sort key.
    if (ccType === 'thread_event' && (!Number.isSafeInteger(payload.seq) || payload.seq < 1)) {
      throw new Error('Invalid thread event sequence');
    }
    if (!thread) {
      const traceId = require('./trace').getTraceId();
      payload = { ...payload, seq: this._seqStore.next() };
      if (ccType === 'server_meta') {
        payload.agent_id = this.userID;
      }
      if (traceId) {
        payload.trace_id = traceId;
        payload.traceId = payload.traceId || traceId;
      }
    }
    const envelope = sanitizeOutgoingCustomMessage(thread ? {
      cc_type: ccType, v: 1, request_id: payload.request_id,
      ...(ccType === 'thread_event' && { seq: payload.seq }),
      part: payload.part, parts: payload.parts, body: payload.body,
    } : {
      cc_type: ccType,
      v: PROTOCOL_VERSION,
      min_v: MIN_PROTOCOL_VERSION,
      sender: senderEnvelope(),
      ...payload,
    }, MAX_CUSTOM_DATA_BYTES);
    const wireEnvelope = this._e2eeTransport
      ? this._e2eeTransport.wrapOutgoing(to, envelope, { maxBytes: MAX_CUSTOM_DATA_BYTES })
      : envelope;
    const data = JSON.stringify(wireEnvelope);
    const dataBytes = jsonBytes(wireEnvelope);
    if (dataBytes > MAX_CUSTOM_DATA_BYTES) {
      const error = new Error(
        `IM custom payload exceeds budget after sanitization: cc_type=${ccType} `
        + `bytes=${dataBytes} max=${MAX_CUSTOM_DATA_BYTES}`
      );
      error.code = 'IM_PAYLOAD_BUDGET_EXCEEDED';
      throw error;
    }
    if (ccType === 'server_meta') {
      const runtimeIds = Array.isArray(envelope.runtimes)
        ? envelope.runtimes.map(runtime => runtime?.id).filter(Boolean)
        : [];
      const diagnosticIds = Array.isArray(envelope.runtime_inventory?.runtimes)
        ? envelope.runtime_inventory.runtimes.map(runtime => runtime?.id).filter(Boolean)
        : [];
      console.log(`[ServerMeta] send to=${to} request=${envelope.request_id || ''} encrypted=${wireEnvelope.cc_type === 'e2ee' ? 'yes' : 'no'} bytes=${dataBytes}/${MAX_CUSTOM_DATA_BYTES} runtimes=${runtimeIds.length}[${runtimeIds.join(',')}] diagnostics=${diagnosticIds.length}[${diagnosticIds.join(',')}] truncated=${envelope.payload_truncated ? 'yes' : 'no'} reason=${envelope.payload_truncation_reason || ''}`);
    }

    const message = this.tim.createCustomMessage({
      to,
      conversationType: this.TIM.TYPES.CONV_C2C,
      payload: {
        data,
        description: 'CCLink',
      },
    });

    // Default: silent (disablePush). Only messages with explicit pushOptions trigger notifications.
    const sendOpts = {
      messageControlInfo: {
        excludedFromUnreadCount: true,
        excludedFromLastMessage: false,
      },
    };
    if (pushOptions) {
      sendOpts.offlinePushInfo = {
        title: pushOptions.title || 'CCLink',
        description: pushOptions.desc || '',
        extension: pushOptions.ext || '',
        disablePush: false,
        apnsInfo: { ignoreIOSBadge: pushOptions.ignoreBadge ?? false },
      };
    } else {
      sendOpts.offlinePushInfo = { disablePush: true };
    }

    // Re-check at the final transport boundary. Revocation may happen while a
    // preceding queued send is awaiting the SDK.
    this._assertTrustedRecipient(to);
    await this.tim.sendMessage(message, sendOpts);
    requestLifecycle.mark('send_acked', { outbound_cc_type: ccType });
    return message.ID;
  }
}

module.exports = { BYPASS_CONTROL_TYPES, IMClient, PROTOCOL_VERSION };
