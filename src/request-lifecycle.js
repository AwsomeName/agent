const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();
const activeRequests = new Map();

function clean(value) {
  return typeof value === 'string' ? value : '';
}

function requestKey(context) {
  return `${context.client_id}:${context.request_id || context.trace_id}:${context.received_at}`;
}

function createContext({ from = '', data = {}, now = Date.now } = {}) {
  const receivedAt = now();
  const context = {
    cc_type: clean(data.cc_type),
    request_id: clean(data.request_id),
    trace_id: clean(data.trace_id || data.traceId || data.request_id),
    client_id: clean(from),
    session_id: clean(data.session_id),
    received_at: receivedAt,
    last_stage_at: receivedAt,
    stage: 'transport_received',
    now,
  };
  context.key = requestKey(context);
  return context;
}

function stageFields(context, stage, details = {}) {
  const at = context.now();
  const fields = {
    cc_type: context.cc_type,
    request_id: context.request_id,
    trace_id: context.trace_id,
    client_id: context.client_id,
    session_id: context.session_id,
    stage,
    elapsed_ms: at - context.received_at,
    stage_elapsed_ms: at - context.last_stage_at,
  };
  context.stage = stage;
  context.last_stage_at = at;
  return { ...fields, ...details };
}

function logStage(context, stage, details = {}) {
  const fields = stageFields(context, stage, details);
  console.log(
    `[RequestLifecycle] stage=${stage}`,
    `cc_type=${fields.cc_type || '-'}`,
    `request=${fields.request_id || '-'}`,
    `trace=${fields.trace_id || '-'}`,
    `session=${fields.session_id || '-'}`,
    `elapsed_ms=${fields.elapsed_ms}`,
    `stage_elapsed_ms=${fields.stage_elapsed_ms}`,
    details.outbound_cc_type ? `outbound=${details.outbound_cc_type}` : ''
  );
  return fields;
}

async function runInbound({ from = '', data = {}, now = Date.now } = {}, handler) {
  const context = createContext({ from, data, now });
  activeRequests.set(context.key, context);
  return storage.run(context, async () => {
    logStage(context, 'transport_received');
    try {
      return await handler(context);
    } catch (error) {
      logStage(context, 'handler_failed', {
        error_code: clean(error && error.code) || 'UNHANDLED_HANDLER_ERROR',
      });
      throw error;
    } finally {
      if (context.stage !== 'handler_failed') logStage(context, 'handler_completed');
      activeRequests.delete(context.key);
    }
  });
}

function mark(stage, details = {}) {
  const context = storage.getStore();
  if (!context) return null;
  if (stage === 'send_started') {
    context.send_count = (context.send_count || 0) + 1;
    if (context.first_send_started) return null;
    context.first_send_started = true;
  }
  if (stage === 'send_acked') {
    if (context.first_send_acked) return null;
    context.first_send_acked = true;
  }
  return logStage(context, stage, details);
}

function current() {
  return storage.getStore() || null;
}

function activeSummary(limit = 5) {
  return [...activeRequests.values()].slice(0, limit).map((context) => ({
    cc_type: context.cc_type,
    request_id: context.request_id,
    trace_id: context.trace_id,
    session_id: context.session_id,
    stage: context.stage,
    elapsed_ms: context.now() - context.received_at,
  }));
}

module.exports = {
  activeSummary,
  createContext,
  current,
  mark,
  runInbound,
};
