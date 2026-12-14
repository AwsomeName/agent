const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { hash } = require('./usage-store');

const CATEGORIES = new Set(['collection', 'analysis', 'daily_report', 'writing', 'development', 'other']);
const RAW_FIELDS = new Set(['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
  'cached_input_tokens', 'thinking_tokens', 'reasoning_tokens', 'total_tokens', 'inputTokens', 'outputTokens',
  'cacheReadInputTokens', 'cacheCreationInputTokens']);
const RAW_NESTED = {
  cache_creation: ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'],
  output_tokens_details: ['reasoning_tokens'], input_tokens_details: ['cached_tokens'],
};
const LIMITS = ['hidden_retries_unobservable', 'pre_message_failures_unobservable', 'subagent_coverage_unverified'];
const number = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const id = v => typeof v === 'string' && /^[A-Za-z0-9_.:/@+-]{1,160}$/.test(v) ? v : null;
const time = v => typeof v === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(v) && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
function projectID(cwd) { return cwd ? hash(path.resolve(cwd)) : null; }
function rawUsage(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const key of RAW_FIELDS) if (number(value[key]) !== null) out[key] = value[key];
  for (const [key, fields] of Object.entries(RAW_NESTED)) {
    const nested = {};
    for (const field of fields) if (number(value[key]?.[field]) !== null) nested[field] = value[key][field];
    if (Object.keys(nested).length) out[key] = nested;
  }
  return out;
}
function normalize(raw, outputFinal, semantics) {
  const tokens = {
    input: number(raw.input_tokens ?? raw.inputTokens),
    output: outputFinal ? number(raw.output_tokens ?? raw.outputTokens) : null,
    cache_read: number(raw.cache_read_input_tokens ?? raw.cached_input_tokens ?? raw.cacheReadInputTokens ?? raw.input_tokens_details?.cached_tokens),
    cache_write: number(raw.cache_creation_input_tokens ?? raw.cacheCreationInputTokens),
    thinking: number(raw.thinking_tokens ?? raw.reasoning_tokens ?? raw.output_tokens_details?.reasoning_tokens),
  };
  const missing = {};
  for (const [key, value] of Object.entries(tokens)) if (value === null) missing[key] = key === 'output' && !outputFinal ? 'final_output_not_observed' : 'not_reported';
  return { tokens, missing, semantics };
}
function providerFromEnv(env = {}) {
  // No endpoint, key or arbitrary environment value leaves this function.
  if (env.CHATCC_GLM_PROXY_ENABLED === '1') {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.chatcc', 'providers', 'glm-proxy-state.json'), 'utf8'));
      if (state.enabled === true && state.api_base_host === 'api.z.ai') return 'zai';
      if (state.enabled === true && state.api_base_host === 'open.bigmodel.cn') return 'zhipu';
    } catch {}
    return null;
  }
  let hostname;
  try { hostname = new URL(env.ANTHROPIC_BASE_URL || '').hostname; } catch { return null; }
  if (hostname === 'api.anthropic.com') return 'anthropic';
  if (['api.z.ai', 'open.bigmodel.cn'].includes(hostname)) return hostname === 'api.z.ai' ? 'zai' : 'zhipu';
  return null;
}

class UsageRun {
  constructor(store, context = {}) {
    this.store = store;
    this.context = context;
    this.runID = context.historical ? null : crypto.randomUUID();
    this.runtime = context.runtime || 'claude_code';
    this.session = id(context.runtimeSessionId);
    this.provider = null;
    this.started = new Date().toISOString();
    this.streams = new Map();
    this.calls = new Set();
    this.sawResult = false;
    this.logCoverage = [];
    this.closed = false;
    this.access = { owner: context.owner ? hash(context.owner) : null, project: projectID(context.cwd) };
    if (!context.historical) this._write(`run:${this.runID}`, {}, { granularity: 'coverage_gap', data_source: 'runtime_lifecycle',
      status: 'running', coverage: [...LIMITS, 'execution_not_settled'] });
  }

  configure(env) { this.provider = providerFromEnv(env); }

  _base(patch = {}) {
    return { runtime: this.runtime, granularity: 'model_call', run_id: this.runID,
      project_id: this.access.project, session_id: id(this.context.sessionID), runtime_session_id: this.session,
      task_id: id(this.context.taskID), task_category: CATEGORIES.has(this.context.taskCategory) ? this.context.taskCategory : 'unclassified',
      provider: this.provider, model: null, request_id: id(this.context.requestId), provider_request_id: null,
      parent_tool_use_id: null, retry_ordinal: null, occurred_at: null, observed_at: new Date().toISOString(),
      status: 'unknown', duration_ms: null, data_source: 'claude_assistant', finality: 'unknown',
      estimated: false, coverage: [...LIMITS], ...patch,
      ...(patch.granularity === 'session_model_summary' ? { run_id: null, task_id: null, task_category: 'unclassified', request_id: null } : {}),
    };
  }

  _write(key, raw, patch = {}, outputFinal = false) {
    const recordID = hash(`${this.runtime}:${key}`);
    const clean = rawUsage(raw);
    return this.store.upsert(recordID, old => {
      const base = old || this._base(patch);
      // Preserve original attribution across backfill, resumed queries, clients and revisions.
      const metadata = { ...base };
      for (const key of ['provider', 'model', 'runtime_session_id', 'provider_request_id', 'parent_tool_use_id', 'occurred_at', 'duration_ms', 'retry_ordinal']) {
        if (metadata[key] == null && patch[key] != null) metadata[key] = patch[key];
      }
      const oldFinal = old?.finality === 'final';
      const authoritative = outputFinal || !oldFinal;
      const rawValue = { ...(old?.raw_usage || {}), ...clean };
      if (oldFinal && !outputFinal) {
        for (const key of ['output_tokens', 'outputTokens']) {
          if (old.raw_usage[key] !== undefined) rawValue[key] = old.raw_usage[key];
          else delete rawValue[key];
        }
      }
      const semantics = metadata.provider === 'anthropic'
        ? { input_includes_cache: 'excluded', output_includes_thinking: 'included' }
        : { input_includes_cache: 'unknown', output_includes_thinking: 'unknown' };
      const normalized = normalize(rawValue, outputFinal || oldFinal, semantics);
      for (const key of ['provider', 'model', 'occurred_at', 'duration_ms', 'provider_request_id', 'retry_ordinal', 'task_id']) {
        if (metadata[key] == null) normalized.missing[key] = 'not_observable';
      }
      const record = { ...metadata, ...normalized, raw_usage: rawValue };
      if (patch.coverage) record.coverage = patch.coverage;
      if (authoritative) {
        if (patch.data_source) record.data_source = patch.data_source;
        if (patch.status) record.status = patch.status;
        if (patch.finality) record.finality = patch.finality;
      }
      return record;
    }, this.access);
  }

  observe(event, source = 'live') {
    if (!this.store.enabled || !event || typeof event !== 'object') return;
    try { this._observe(event, source); } catch { this.store.fault('USAGE_EVENT_INVALID'); }
  }

  _observe(event, source) {
    if (!event.parent_tool_use_id && !event.isSidechain) this.session = id(event.session_id || event.sessionId || event.thread_id) || this.session;
    const observed = time(event.timestamp);
    if (this.runtime === 'codex') {
      if (['turn.completed', 'turn.failed'].includes(event.type)) {
        this.sawResult = true;
        this._write(`turn:${this.runID}`, event.usage, { granularity: 'turn_summary', data_source: 'codex_jsonl',
          status: event.type === 'turn.completed' ? 'succeeded' : 'failed', finality: 'final',
          model: id(event.model), coverage: ['per_call_usage_unobservable', ...LIMITS] }, true);
      }
      return;
    }
    if (event.type === 'stream_event') {
      const raw = event.event || {};
      const parent = id(event.parent_tool_use_id) || 'main';
      if (raw.type === 'message_start' && id(raw.message?.id)) {
        const key = `call:${raw.message.id}`;
        const previous = this.streams.get(parent);
        if (previous?.key === key) return;
        if (previous) {
          this._write(previous.key, previous.raw, { status: 'interrupted', finality: 'partial', coverage: [...LIMITS, 'stream_replaced_without_stop'] });
          this.store.fault('USAGE_STREAM_OVERLAP');
        }
        this.calls.add(key);
        this.streams.set(parent, { key, raw: rawUsage(raw.message.usage), model: id(raw.message.model), hasDelta: false });
        this._write(key, raw.message.usage, { model: id(raw.message.model), parent_tool_use_id: id(event.parent_tool_use_id),
          occurred_at: observed, data_source: 'claude_stream', status: 'running', finality: 'partial' });
      } else if (raw.type === 'message_delta' || raw.type === 'message_stop') {
        const stream = this.streams.get(parent);
        if (!stream) { this.store.fault('USAGE_STREAM_ID_MISSING'); return; }
        if (raw.type === 'message_delta') {
          stream.raw = { ...stream.raw, ...rawUsage(raw.usage) };
          stream.hasDelta ||= number(raw.usage?.output_tokens) !== null;
          // Commit cumulative snapshots as partial revisions, never increments.
          this._write(stream.key, stream.raw, { data_source: 'claude_stream', finality: 'partial' });
        } else {
          this._write(stream.key, stream.raw, { model: stream.model, data_source: 'claude_stream',
            finality: stream.hasDelta ? 'final' : 'partial', status: 'succeeded' }, stream.hasDelta);
          this.streams.delete(parent);
        }
      }
      return;
    }
    if (event.type === 'assistant') {
      const message = event.message || {};
      if (!id(message.id)) {
        this._write(`missing-id:${this.runID}:${id(event.uuid) || 'unknown'}`, {}, {
          granularity: 'coverage_gap', coverage: [...LIMITS, 'model_message_id_missing'],
          status: event.error ? 'failed' : 'unknown' });
        return;
      }
      const key = `call:${message.id}`;
      this.calls.add(key);
      this._write(key, message.usage, { model: id(message.model), provider_request_id: id(event.request_id || event.requestId),
        runtime_session_id: id(event.session_id || event.sessionId) || this.session,
        parent_tool_use_id: id(event.parent_tool_use_id), occurred_at: observed,
        status: event.error || event.isApiErrorMessage ? 'failed' : 'succeeded',
        data_source: source === 'log' ? 'claude_jsonl' : 'claude_assistant', finality: 'partial' });
    } else if (event.type === 'result') {
      this.sawResult = true;
      this._write(`turn:${this.runID}`, event.usage, { granularity: 'turn_summary', data_source: 'claude_result',
        status: event.is_error ? 'failed' : 'succeeded', finality: 'final', duration_ms: number(event.duration_ms),
        coverage: ['main_loop_only', 'summary_not_additive'] }, true);
      for (const [model, usage] of Object.entries(event.modelUsage || {}).slice(0, 64)) {
        if (!id(model)) continue;
        this._write(`session-model:${this.session || this.runID}:${model}`, usage, {
          granularity: 'session_model_summary', model, data_source: 'claude_result', finality: 'final',
          coverage: ['may_include_resumed_history', 'summary_not_additive'] }, true);
      }
    } else if (event.type === 'system' && event.subtype === 'api_retry') {
      // Retry notices don't prove which response ID failed, nor whether the provider charged it.
      this._write(`retry:${this.runID}:${id(event.uuid) || number(event.attempt) || 'unknown'}`, {}, {
        granularity: 'coverage_gap', status: 'failed', retry_ordinal: number(event.attempt),
        coverage: ['retry_usage_not_reported', 'retry_call_correlation_unknown'], data_source: 'runtime_lifecycle' });
    } else if (event.type === 'system' && ['task_progress', 'task_notification'].includes(event.subtype) && id(event.task_id)) {
      this._write(`subagent:${this.runID}:${event.task_id}`, event.usage, { granularity: 'subagent_summary',
        parent_tool_use_id: id(event.tool_use_id), data_source: 'claude_result',
        status: ({ completed: 'succeeded', failed: 'failed', stopped: 'interrupted' })[event.status] || 'running',
        coverage: ['summary_not_additive', 'subagent_detail_may_be_missing'] });
    }
  }

  finish(status = 'unknown') {
    if (this.closed) return;
    this.closed = true;
    try {
      for (const stream of this.streams.values()) this._write(stream.key, stream.raw,
        { status: status === 'failed' ? 'failed' : 'interrupted', finality: 'partial' });
      this._write(`run:${this.runID}`, {}, { status, runtime_session_id: this.session, duration_ms: Date.now() - Date.parse(this.started),
        coverage: [...LIMITS, ...this.logCoverage, ...(this.sawResult ? [] : ['result_not_observed']), ...(this.calls.size ? [] : ['call_details_not_observed'])] });
    } catch { this.store.fault('USAGE_FINISH_FAILED'); }
  }
}

function startUsageRun(store, context) {
  if (!store?.enabled) return null;
  try { return new UsageRun(store, context); } catch { store.fault('USAGE_START_FAILED'); return null; }
}
module.exports = { UsageRun, startUsageRun, rawUsage, projectID, providerFromEnv, id, time };
