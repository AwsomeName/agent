const { redactCredentials } = require('./redact-credentials');
const { randomUUID } = require('crypto');
const { setTimeout: delay } = require('timers/promises');
const { ProcessQueue, QUEUE_CANCELLED } = require('./process-queue');
const { controlAccepted, controlRejected } = require('./control-result');
const { MAX_CUSTOM_DATA_BYTES, jsonBytes, sanitizeOutgoingCustomMessage, truncateUtf8 } = require('./im-payload-budget');
const { splitByUTF8Bytes } = require('./stream-buffer');
const { streamEndPushOptions } = require('./push-options');
const { CODEXHOST_RUNTIME_ID, discoverEndpoints } = require('./runtimes/codexhost');
const { openEvents, post } = require('./codexhost-http');

const FRAME_LIMIT = Math.min(MAX_CUSTOM_DATA_BYTES, 11 * 1024) - 1024;
const WEB_INTERRUPT_DELAYS_MS = [150, 300, 450, 600, 600];
const terminal = new Set(['completed', 'failed', 'interrupted', 'cancelled']);
const list = value => Array.isArray(value) ? value : [];
const string = value => typeof value === 'string' ? value : '';
const SNAPSHOT_METHODS = new Set([
  'turn/completed', 'thread/status/changed', 'item/completed', 'item/agentMessage/delta',
  'serverRequest/resolved', 'item/tool/requestUserInput', 'request_user_input_async',
  'mcpServer/elicitation/request', 'codexhost/thread/questions/updated',
]);

// Keep a possible token prefix across adjacent deltas. Offsets still refer
// to the original Host text, never its redacted representation.
function textFilter(secrets, mask) {
  let pending = '';
  return (value, final = false) => {
    const text = mask(pending + value);
    pending = '';
    if (!final) {
      // Hold incomplete credential-like words until the next separator.
      pending = /(?:\b(?:eyJ|[sap]k-)[\w.\-]*|\b(?:Bearer|Basic)\s+[\w.+~\/=\-]*|(?:token|secret|password|api[-_]?key)["']?\s*[:=]\s*["']?[^\s"',}]*)$/i.exec(text)?.[0] || '';
      const tail = /\b(?:e|ey|s|a|p|sk|ak|pk|b|be|bea|bear|beare|bearer|ba|bas|basi|basic)$/i.exec(text)?.[0];
      if (tail && tail.length > pending.length) pending = tail;
      for (const token of secrets) {
        for (let n = Math.min(text.length, token.length - 1); n > pending.length; n--) {
          if (text.endsWith(token.slice(0, n))) {
            pending = text.slice(-n);
            break;
          }
        }
      }
    }
    return redactCredentials(text.slice(0, text.length - pending.length));
  };
}

async function* events(stream) {
  try {
    yield* stream.events;
  } catch { /* Recover from a broken subscription using snapshots. */ }
}

function questionsFor(raw, clean) {
  return list(raw).map(q => ({
    id: string(q?.id),
    header: truncateUtf8(clean(q?.header), 96).text,
    question: truncateUtf8(clean(q?.prompt || q?.question).trim(), 350).text,
    multiSelect: q?.multiple === true || q?.multiSelect === true,
    options: list(q?.options).map(option => ({
      label: clean(typeof option === 'string' ? option : option?.label),
      description: truncateUtf8(clean(option?.description), 180).text,
    })),
  }));
}

function answerResult(control, answers) {
  const pairs = [];
  for (const q of control.questions) {
    const value = answers?.[q.question] ?? answers?.[q.id];
    const selected = Array.isArray(value) ? value : [value];
    if (!selected.length || selected.some(item => !string(item).trim())) return null;
    pairs.push([q.id, { answers: selected }]);
  }
  return control.asyncQuestion
    ? { answer: pairs[0][1].answers.join('\n') }
    : { answers: Object.fromEntries(pairs) };
}

function approvalResult(control, approved) {
  const action = control.actions.find(a => approved
    ? a.effect === 'allowOnce' || (a.id === 'accept' && !a.effect)
    : a.effect === 'deny' || a.id === 'decline' || a.id === 'cancel');
  if (!action) return null;
  if (control.native) return { decision: action.id };
  if (control.actionId) return { action: 'accept', content: { actionId: action.id } };
  return approved ? { action: 'accept', content: {} } : { action: 'decline' };
}

class CodexHostBridge {
  constructor(imClient, options = {}) {
    this.im = imClient;
    this.discover = () => discoverEndpoints(options.env);
    this.mode = options.mode;
    this.pollMs = options.pollMs || 1200;
    this.interruptDelay = options.interruptDelay || delay;
    this.queue = new ProcessQueue(options);
    this.active = new Map();
    this.waiting = new Set();
  }

  getQueueStatus() { return this.queue.getStatus(); }

  getActiveTurn(sessionID, from) {
    const turn = this.active.get(sessionID);
    if (!turn || (from && turn.from !== from)) return null;
    return {
      ...turn.ids, owner: turn.from, client_id: turn.from, runtime_session_id: turn.threadId,
      status: turn.cancel ? 'cancelling' : turn.status || 'running', started_at: turn.started,
      elapsed_ms: Date.now() - turn.started, last_event_at: turn.lastEvent,
    };
  }

  activeSummary(limit = 5) {
    return [...this.active.keys()].slice(0, limit).map(id => this.getActiveTurn(id));
  }

  async handleCompact(from, sessionID, options = {}) {
    await this.im.sendCustomMessage(from, 'compact_response', {
      request_id: options.requestId || '', session_id: sessionID, runtime: CODEXHOST_RUNTIME_ID,
      success: false, error: 'CodexHost does not support manual compaction.',
    });
  }

  async send(turn, type, fields) {
    const { cc_type, ...payload } = sanitizeOutgoingCustomMessage({
      cc_type: type, ...turn.ids, ...fields,
    }, FRAME_LIMIT);
    // An oversized control must never turn into an approval with hidden details.
    if ((type === 'agent_tool' && JSON.stringify(payload.input) !== JSON.stringify(fields.input))
        || (payload.payload_truncated && (type === 'user_question' || type === 'agent_tool'))) {
      await this.status(turn, 'needs_input', '请在 CodexHost 中处理超长交互请求。');
      return false;
    }
    turn.lastEvent = Date.now();
    const push = type === 'stream_end'
      ? streamEndPushOptions(payload, turn.ids.session_id, turn.from) : undefined;
    await this.im.sendCustomMessage(turn.from, cc_type, payload, push);
    return true;
  }

  status(turn, status, message) {
    return this.send(turn, 'agent_status', {
      status, message, runtime_session_id: turn.threadId, elapsed_ms: Date.now() - turn.started,
    });
  }

  async handleUserText(from, content, sessionID, options = {}) {
    const msgID = options.msgID || options.msgId || options.requestId || randomUUID();
    const ids = {
      runtime: CODEXHOST_RUNTIME_ID, session_id: sessionID, msg_id: msgID,
      request_id: options.requestId || msgID, trace_id: options.traceId || '',
    };
    const turn = {
      ids, from, threadId: '', offsets: new Map(), pending: new Map(), seen: new Set(),
      controller: new AbortController(), started: Date.now(),
    };
    this.waiting.add(turn);
    try {
      await this.queue.enqueue(sessionID, () => {
        this.waiting.delete(turn);
        if (turn.cancelled) return this.finish(turn, 'cancelled');
        return this.run(turn, content, options);
      }, { requestID: ids.request_id });
    } catch (error) {
      if (turn.ended) throw new Error('CodexHost terminal delivery failed');
      await this.finish(turn, error.code === QUEUE_CANCELLED ? 'cancelled' : 'failed');
    } finally {
      this.waiting.delete(turn);
    }
  }

  finish(turn, state) {
    turn.ended = true;
    const cancelled = state === 'interrupted' || state === 'cancelled';
    const ok = state === 'completed';
    return this.send(turn, 'stream_end', {
      runtime_session_id: turn.threadId, exit_code: ok ? 0 : 1,
      final_state: cancelled ? 'cancelled' : ok ? 'completed' : 'failed',
      code: ok ? '' : cancelled ? 'CODEXHOST_CANCELLED' : 'CODEXHOST_FAILED',
      error: ok ? '' : cancelled ? 'CodexHost 本轮已取消。' : '无法确认 CodexHost 执行成功，请检查本机服务和线程状态。',
    });
  }

  async run(turn, content, options) {
    const session = turn.ids.session_id;
    turn.lastEvent = turn.started = Date.now();
    this.active.set(session, turn);
    const monitor = setInterval(() => {
      if (Date.now() - turn.lastEvent >= 60000) {
        this.status(turn, 'long_running', 'CodexHost 仍在运行，可随时停止本轮。').catch(() => {});
      }
    }, 60000);
    monitor.unref?.();
    let state = 'failed';
    try {
      const { web, external } = await this.discover();
      const secrets = [web?.token, external?.token].filter(Boolean);
      const mask = value => secrets.reduce((s, token) => s.replaceAll(token, '[redacted]'), string(value));
      turn.clean = value => redactCredentials(mask(value));
      turn.filter = textFilter(secrets, mask);
      const threadId = options.runtimeSessionId || options.claudeSessionId || '';
      if (threadId) this.identify(turn, threadId);
      const cwd = options.cwd || process.cwd();
      if (web && this.mode !== 'external' && !turn.cancel) {
        try {
          turn.stream = await openEvents(web, turn.controller.signal);
        } catch {
          if (!external) throw new Error('CodexHost Web unavailable');
        }
      }
      // Only choose a fallback before the first mutation. Never resubmit a lost receipt.
      turn.web = !!turn.stream;
      turn.target = turn.web ? web : external;
      await this.send(turn, 'stream_start', { supports_streaming: turn.web, supports_approvals: turn.web });
      if (!turn.target || turn.cancel) throw new Error('No active connection');
      // A caller-supplied thread can belong to another workspace. Verify the
      // Host's actual cwd before sending any prompt or resuming the thread.
      if (threadId && options.workspaceRestricted) {
        const prior = turn.web
          ? await this.post(turn, 'snapshot', { threadId, truncateToolOutput: true })
          : await this.post(turn, 'thread/read', { threadId, view: 'result' });
        const matches = turn.web
          ? prior?.thread?.id === threadId && prior.thread.cwd === cwd && prior.cursor?.epoch === turn.stream.epoch
          : prior?.threadId === threadId && prior.cwd === cwd && (!prior.hostId || prior.hostId === 'local');
        if (!matches || turn.cancel) throw new Error('Cannot verify thread workspace');
      }
      let receipt;
      if (turn.web) {
        const started = threadId
          ? await this.rpc(turn, 'thread/resume', { threadId, excludeTurns: true })
          : await this.rpc(turn, 'thread/start', { cwd, historyMode: 'paginated' });
        this.identify(turn, started?.thread?.id || started?.threadId || threadId);
        await options.onRuntimeSessionId?.(turn.threadId);
        if (turn.cancel) throw new Error('Cancelled');
        turn.submitting = true;
        receipt = await this.rpc(turn, 'turn/start', {
          threadId: turn.threadId, input: [{ type: 'text', text: content, text_elements: [] }],
          clientUserMessageId: turn.ids.request_id,
        });
      } else {
        turn.submitting = true;
        receipt = threadId
          ? await this.post(turn, 'thread/send', { threadId, message: content })
          : await this.post(turn, 'delegate/start', {
            cwd, task: content, harnessId: 'codex', permissionModeId: ':workspace',
          });
        this.identify(turn, receipt?.threadId);
      }
      turn.turnId = string(receipt?.turn?.id || receipt?.turnId);
      if (!turn.turnId) throw new Error('Missing turn receipt');
      turn.ready?.();
      if (!turn.web) await options.onRuntimeSessionId?.(turn.threadId);
      if (turn.cancel) await turn.cancel;
      if (!turn.cancelled) {
        await this.status(turn, 'running', 'CodexHost 正在运行。');
        state = await this.observe(turn);
        if (!turn.cancelled) await this.sendText(turn, turn.filter('', true));
      }
    } catch {
      // No remote diagnostic/body is safe to put in a session log or an IM message.
      state = 'failed';
    } finally {
      turn.ready?.();
      clearInterval(monitor);
      turn.stream?.close();
      turn.controller.abort();
      this.active.delete(session);
      await this.finish(turn, turn.cancelled || (turn.cancel && !turn.submitting) ? 'cancelled' : state);
    }
  }

  identify(turn, id) {
    if (!string(id) || id.length > 512 || /[\r\n]/.test(id) || turn.clean(id) !== id
        || (turn.threadId && turn.threadId !== id)) throw new Error('Invalid thread');
    turn.threadId = id;
  }

  post(turn, path, body) {
    return post(turn.target, (turn.web ? '/api/ch/v1/' : '/v1/') + path, body, turn.controller.signal);
  }

  rpc(turn, method, params) { return this.post(turn, 'rpc', { method, params }); }

  async observe(turn) {
    if (turn.web) {
      // The Host can finish between subscription and the start receipt.
      const initial = await this.snapshot(turn);
      if (terminal.has(initial)) return initial;
      for await (const event of events(turn.stream)) {
        if (turn.cancelled) return 'cancelled';
        if (event.type === 'hello' && event.cursor?.epoch !== turn.stream.epoch) break;
        if (event.threadId !== turn.threadId && !['hello', 'heartbeat'].includes(event.type)) continue;
        if (event.type === 'item-delta') {
          if (event.kind !== 'text' || event.turnId !== turn.turnId) continue;
          if (await this.text(turn, event.itemId, event.offset, event.delta)) continue;
        } else if (event.type === 'changed') {
          // The public gateway often emits only invalidations for live text.
          if (!SNAPSHOT_METHODS.has(event.method) && !string(event.method).endsWith('/requestApproval')) continue;
          if (event.method === 'item/agentMessage/delta') {
            if (event.cursor?.epoch === turn.stream.epoch && event.cursor.sequence <= turn.sequence) continue;
            const wait = (turn.lastRead || 0) + 100 - Date.now();
            if (wait > 0) await delay(wait, undefined, { signal: turn.controller.signal });
          }
        } else if (!['hello', 'heartbeat'].includes(event.type)) continue;
        const state = await this.snapshot(turn);
        if (terminal.has(state)) return state;
      }
      if (!turn.cancelled) await this.status(turn, 'reconnecting', '事件流已断开，正在查询本轮状态。');
    }
    while (!turn.cancelled) {
      const state = turn.web ? await this.snapshot(turn) : await this.read(turn);
      if (terminal.has(state)) return state;
      await delay(this.pollMs, undefined, { signal: turn.controller.signal });
    }
    return 'cancelled';
  }

  // Snapshot text starts at zero. Delta offsets use UTF-16 code units, not UTF-8 bytes.
  async text(turn, id, offset, text) {
    if (!string(id) || !Number.isSafeInteger(offset) || offset < 0 || !string(text)) return true;
    const sent = turn.offsets.get(id) || 0;
    if (offset > sent) return false;
    const suffix = text.slice(sent - offset);
    if (!suffix) return true;
    await this.sendText(turn, turn.filter(suffix));
    turn.offsets.set(id, offset + text.length);
    return true;
  }

  async sendText(turn, text) {
    if (!text) return;
    // A control character may expand to six bytes in JSON. Split before
    // sanitization so no part of a large reply disappears during fitting.
    const budget = Math.floor((FRAME_LIMIT - jsonBytes(turn.ids) - 128) / 6);
    if (budget < 4) throw new Error('Invalid IM envelope');
    for (const content of splitByUTF8Bytes(text, budget)) {
      if (turn.cancelled) return;
      await this.send(turn, 'agent_text', { content });
    }
  }

  async snapshot(turn) {
    const data = await this.post(turn, 'snapshot', { threadId: turn.threadId, truncateToolOutput: true });
    if (data?.thread?.id !== turn.threadId) throw new Error('Wrong thread');
    turn.lastRead = Date.now();
    if (data.cursor?.epoch !== turn.stream.epoch) throw new Error('Host epoch changed');
    turn.sequence = data.cursor.sequence;
    const current = [...list(data.turnsPage?.data), ...list(data.thread.turns)].find(t => t?.id === turn.turnId);
    if (!current && data.activeTurnId !== turn.turnId) return;
    // A final text delivery can still be awaiting IM while Stop is backing off.
    if (terminal.has(current?.status)) turn.status = current.status;
    for (const item of list(current?.items)) {
      if (item?.type === 'agentMessage') await this.text(turn, item.id, 0, item.text);
    }
    if (!terminal.has(current?.status)) {
      const controls = list(data.interactions).filter(item => {
        const source = item?.request?.params?.turnId;
        return item?.threadId === turn.threadId && (source ? source === turn.turnId : data.activeTurnId === turn.turnId);
      });
      const status = controls.length ? 'needs_input' : 'running';
      if (status !== (turn.status || 'running')) {
        await this.status(turn, status, status === 'running' ? 'CodexHost 正在运行。' : 'CodexHost 等待确认。');
        turn.status = status;
      }
      await this.controls(turn, controls, data.cursor?.epoch);
    }
    return current?.status;
  }

  async read(turn) {
    const data = await this.post(turn, 'thread/read', { threadId: turn.threadId, view: 'result' });
    if (data?.threadId !== turn.threadId) throw new Error('Wrong thread');
    if (data.turn?.turnId !== turn.turnId) {
      if (turn.observed) throw new Error('External thread changed turns');
      return;
    }
    turn.observed = true;
    if (data.status === 'completed') {
      if (data.result?.availability !== 'available' || typeof data.result.text !== 'string') return 'failed';
      await this.text(turn, 'result', 0, data.result.text);
    } else if (!terminal.has(data.status)) {
      const controls = list(data.pendingQuestions).filter(q => q?.turnId === turn.turnId).map(q => {
        const asyncQuestion = q.kind === 'requestUserInputAsync';
        const raw = q.request || {};
        return {
          requestId: q.interactionId, asyncQuestion,
          interaction: { type: 'question', questions: asyncQuestion
            ? [{ id: raw.questionItemId || q.interactionId, prompt: raw.title, options: raw.options, secret: raw.secret || raw.isSecret }]
            : raw.questions },
        };
      });
      await this.controls(turn, controls);
    }
    return data.status;
  }

  async controls(turn, items, epoch) {
    const current = new Set();
    for (const item of items) {
      const { requestId, interaction, request } = item;
      if ((turn.web && !epoch) || (!string(requestId) && !Number.isInteger(requestId))) continue;
      const key = JSON.stringify([epoch, requestId]);
      current.add(key);
      if (turn.seen.has(key)) continue;
      const id = randomUUID();
      const control = { key, epoch, requestId, kind: interaction?.type };
      let type, payload;
      if (control.kind === 'question') {
        const questions = questionsFor(interaction.questions, turn.clean);
        if (!questions.length || questions.some(q => !q.id || !q.question)
            || new Set(questions.map(q => q.id)).size !== questions.length
            || new Set(questions.map(q => q.question)).size !== questions.length
            || interaction.questions.some(q => q?.secret || q?.isSecret)) {
          await this.status(turn, 'needs_input', '请在 CodexHost 中处理此问题。');
          turn.seen.add(key);
          continue;
        }
        control.questions = questions;
        control.asyncQuestion = item.asyncQuestion;
        type = 'user_question';
        payload = { questions: questions.map(({ id: _, ...q }) => q) };
      } else if (turn.web && control.kind === 'approval') {
        const { method, params = {} } = request || {};
        control.actions = list(interaction.actions).filter(a => string(a?.id));
        control.native = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method);
        control.actionId = !!params.requestedSchema?.properties?.actionId;
        const rawCommand = params.command || interaction.subject?.command;
        const command = Array.isArray(rawCommand) ? rawCommand.join(' ') : string(rawCommand);
        const details = [command, interaction.title, interaction.description, params.path || params.grantRoot];
        if (Buffer.byteLength(command) > 1200 || details.some(value => value && turn.clean(value) !== value)
            || (method === 'item/commandExecution/requestApproval' && !command)) {
          turn.seen.add(key);
          await this.status(turn, 'needs_input', '请在 CodexHost 中确认完整命令。');
          continue;
        }
        type = 'agent_tool';
        payload = {
          tool: command ? 'Bash' : method === 'item/fileChange/requestApproval' ? 'Edit' : 'CodexHost',
          input: {
            title: turn.clean(interaction.title), description: turn.clean(interaction.description),
            command, file_path: turn.clean(params.path || params.grantRoot),
          },
          state: 'pending', requires_approval: true, requires_explicit_approval: true,
        };
      } else continue;
      turn.seen.add(key);
      turn.pending.set(id, control);
      if (!await this.send(turn, type, { tool_use_id: id, ...payload })) turn.pending.delete(id);
    }
    for (const [id, control] of turn.pending) {
      if (!current.has(control.key)) turn.pending.delete(id);
    }
  }

  resolveToolApproval(id, approved, from, session) {
    return this.respond(session, from, id, 'approval', approved);
  }

  resolveQuestionAnswer(id, answers, from, session) {
    return this.respond(session, from, id, 'question', answers);
  }

  async respond(session, from, id, kind, value) {
    const turn = this.active.get(session);
    const control = turn?.pending.get(id);
    if (turn?.from !== from || !control || control.kind !== kind || control.sending || turn.cancel) {
      return controlRejected('CONTROL_NOT_PENDING');
    }
    const result = kind === 'question' ? answerResult(control, value) : approvalResult(control, value === true);
    if (!result) return controlRejected('CONTROL_INVALID_RESPONSE');
    control.sending = true;
    try {
      const { threadId } = turn;
      const receipt = turn.web
        ? await this.post(turn, 'respond', { epoch: control.epoch, threadId, requestId: control.requestId, result })
        : await this.post(turn, 'thread/answer', { threadId, interactionId: control.requestId, result });
      turn.pending.delete(id);
      const delivered = turn.web ? receipt?.resolved === true
        : receipt?.turnId === turn.turnId && receipt.interactionId === control.requestId;
      return delivered ? controlAccepted() : controlRejected('CONTROL_NOT_PENDING');
    } catch {
      control.sending = false;
      return controlRejected('CONTROL_DELIVERY_FAILED', 'CodexHost 未确认收到此操作。', true);
    }
  }

  async cancelGeneration(session, from, options = {}) {
    const turn = this.active.get(session);
    const target = options.targetRequestID;
    // ProcessQueue starts tasks in a microtask. Stop must also cover the
    // interval between admission and registration in the active map.
    const queued = [...this.waiting].filter(t => t.ids.session_id === session && t.from === from
      && (!target || t.ids.request_id === target));
    if (!turn || (target && target !== turn.ids.request_id)) {
      if (!queued.length) return controlRejected('CONTROL_NOT_PENDING');
      for (const item of queued) {
        item.cancelled = true;
        this.queue.cancelRequest(session, item.ids.request_id);
      }
      return controlAccepted();
    }
    if (turn.from !== from || (options.runtimeSessionID && turn.threadId
        && options.runtimeSessionID !== turn.threadId)) return controlRejected('CONTROL_NOT_PENDING');
    if (!target) this.queue.cancelSession(session);
    if (!turn.cancel) turn.cancel = this.interrupt(turn);
    return turn.cancel;
  }

  async interruptWeb(turn, threadId, turnId) {
    // A start receipt can precede registration of the active turn on the Host.
    const { signal } = turn.controller;
    const deadline = Date.now() + 3000;
    for (let attempt = 0; ; attempt++) {
      if (this.active.get(turn.ids.session_id) !== turn || turn.threadId !== threadId
          || turn.turnId !== turnId || turn.ended || terminal.has(turn.status) || signal.aborted) {
        throw new Error('Turn is no longer active');
      }
      try {
        return await this.rpc(turn, 'turn/interrupt', { threadId, turnId });
      } catch (error) {
        const wait = WEB_INTERRUPT_DELAYS_MS[attempt];
        if (wait === undefined || Date.now() + wait > deadline) throw error;
        await this.interruptDelay(wait, undefined, { signal });
        if (Date.now() > deadline) throw error;
      }
    }
  }

  async interrupt(turn) {
    // Wait for an in-flight submission receipt so Stop targets exactly this turn.
    if (!turn.turnId) await new Promise(resolve => { turn.ready = resolve; });
    try {
      if (!turn.turnId && turn.submitting) {
        return controlRejected('CONTROL_DELIVERY_FAILED', 'CodexHost 未确认提交，无法确认取消。', false);
      }
      if (turn.turnId) {
        const { threadId, turnId } = turn;
        if (turn.web) {
          await this.interruptWeb(turn, threadId, turnId);
        } else {
          // The fallback API cancels by thread only. Check for an intervening turn.
          const latest = await this.post(turn, 'thread/read', { threadId, view: 'result' });
          if (latest.threadId !== threadId || latest.turn?.turnId !== turnId || terminal.has(latest.status)) {
            throw new Error('Turn is no longer active');
          }
          const result = await this.post(turn, 'thread/cancel', { threadId });
          if (!result?.cancelled || result.threadId !== threadId || result.turnId !== turnId) throw new Error('Not cancelled');
        }
      }
      turn.cancelled = true;
      turn.controller.abort();
      turn.stream?.close();
      return controlAccepted();
    } catch {
      turn.cancel = null;
      return controlRejected('CONTROL_DELIVERY_FAILED', 'CodexHost 未确认取消。', true);
    }
  }

  async closeSession(session, { from } = {}) {
    const turn = this.active.get(session);
    const owner = turn?.from || [...this.waiting].find(t => t.ids.session_id === session)?.from;
    if (!owner || (from && owner !== from)) return false;
    return (await this.cancelGeneration(session, owner)).ok;
  }

  async killAll() {
    for (const turn of this.waiting) turn.cancelled = true;
    this.queue.cancelAll();
    await Promise.all([...this.active].map(async ([session, turn]) => {
      await this.cancelGeneration(session, turn.from);
      turn.controller.abort();
      turn.stream?.close();
    }));
  }
}

module.exports = { CodexHostBridge };
