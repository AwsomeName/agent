const os = require('os');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { PERMISSION_MODES, PERMISSION_ACTIONS } = require('./constants');
const {
  applyGlmProxyClaudeEnvAsync,
  isGlmProxyEnvEnabled,
} = require('./glm-proxy-service');

const PROBE_PROMPT = '只回复 OK';
const DEFAULT_PROBE_TIMEOUT_MS = 60000;
const DEFAULT_MIN_INTERVAL_MS = 30000;

const activeProbeClients = new Set();
const lastProbeAtByClient = new Map();

function probeTimeoutMs(env = process.env) {
  const value = Number(env.CHATCC_AGENT_PROBE_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_PROBE_TIMEOUT_MS;
}

function probeMinIntervalMs(env = process.env) {
  const value = Number(env.CHATCC_AGENT_PROBE_MIN_INTERVAL_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_MIN_INTERVAL_MS;
}

function hostFromBaseURL(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    return new URL(text).host;
  } catch {
    return text.replace(/^https?:\/\//, '').split('/')[0].slice(0, 120);
  }
}

function stringField(payload, keys) {
  for (const key of keys) {
    const value = payload?.[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value);
    }
  }
  return '';
}

function publicDiagnostics(payload = {}, runtimeMeta = {}) {
  return {
    runtime: runtimeMeta.id || payload.runtime || '',
    adapter: runtimeMeta.adapter || payload.adapter || '',
    adapter_status: runtimeMeta.adapter_status || payload.adapter_status || '',
    provider_route: stringField(payload, ['provider_route']),
    model: stringField(payload, ['claude_model', 'anthropic_model', 'model', 'settings_provider_model']),
    base_url_host: hostFromBaseURL(stringField(payload, ['anthropic_base_url', 'settings_provider_base_url', 'base_url'])),
  };
}

async function localProxyDiagnostics(env = process.env) {
  const claudeEnv = await applyGlmProxyClaudeEnvAsync({ ...env });
  if (!isGlmProxyEnvEnabled(claudeEnv)) return null;
  const baseUrl = String(claudeEnv.ANTHROPIC_BASE_URL || '');
  let parsed = null;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return {
      provider_route: 'glm_litellm_local_proxy',
      base_url_host: hostFromBaseURL(baseUrl),
      model: String(claudeEnv.ANTHROPIC_MODEL || ''),
      error_code: 'GLM_PROXY_BAD_BASE_URL',
      message: `GLM 兼容模式的本地代理地址无效：${safeMessage(baseUrl, 120)}`,
    };
  }
  return {
    provider_route: 'glm_litellm_local_proxy',
    base_url_host: hostFromBaseURL(baseUrl),
    model: String(claudeEnv.ANTHROPIC_MODEL || ''),
    url: parsed,
  };
}

function probeLocalHttp(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: '/health/readiness',
      method: 'GET',
      timeout: timeoutMs,
    }, (res) => {
      res.resume();
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 500, statusCode: res.statusCode || 0 });
    });
    req.on('error', error => resolve({ ok: false, error }));
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
      resolve({ ok: false, error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) });
    });
    req.end();
  });
}

async function preflightLocalProxy(env = process.env) {
  const diagnostics = await localProxyDiagnostics(env);
  if (!diagnostics) return null;
  if (diagnostics.error_code) return { ok: false, ...diagnostics };
  const readiness = await probeLocalHttp(diagnostics.url);
  if (readiness.ok) {
    return {
      ok: true,
      provider_route: diagnostics.provider_route,
      model: diagnostics.model,
      base_url_host: diagnostics.base_url_host,
    };
  }
  const reason = readiness.error?.code || readiness.error?.message || `HTTP ${readiness.statusCode || 0}`;
  return {
    ok: false,
    provider_route: diagnostics.provider_route,
    model: diagnostics.model,
    base_url_host: diagnostics.base_url_host,
    error_code: 'GLM_PROXY_NOT_RUNNING',
    message: `GLM 兼容模式已启用，但本地 LiteLLM 代理不可达：${diagnostics.base_url_host}（${safeMessage(reason, 120)}）。请在服务器详情页重试启动 GLM 兼容模式，或关闭兼容模式后再测。`,
  };
}

function errorCodeFromPayload(payload = {}) {
  return stringField(payload, [
    'code',
    'error_code',
    'last_rate_limit_error_code',
    'last_api_retry_error_status',
    'last_event_subtype',
  ]);
}

function errorMessageFromPayload(payload = {}) {
  return stringField(payload, [
    'error',
    'message',
    'last_api_retry_error',
    'last_sdk_event_detail',
    'last_auth_output',
  ]);
}

function safeMessage(text, max = 600) {
  return String(text || '').replace(/sk-[A-Za-z0-9._-]+/g, 'sk-<redacted>').slice(0, max);
}

class CaptureIMClient {
  constructor(onEvent) {
    this.onEvent = onEvent;
  }

  async sendCustomMessage(to, ccType, payload = {}) {
    await this.onEvent(ccType, payload, to);
    return `probe-capture-${Date.now()}`;
  }
}

async function sendProbeProgress(imClient, to, data, payload) {
  await imClient.sendCustomMessage(to, 'agent_probe_progress', {
    probe_id: data.probe_id || data.request_id || '',
    request_id: data.request_id || '',
    trace: data.trace || data.trace_id || '',
    client_id: to,
    stage: payload.stage,
    status: payload.status,
    ts: Date.now(),
    ...payload,
  }).catch(e => console.error('[AgentProbe] progress reply failed:', e.message, e.stack));
}

async function sendProbeResult(imClient, to, data, payload) {
  await imClient.sendCustomMessage(to, 'agent_probe_result', {
    probe_id: data.probe_id || data.request_id || '',
    request_id: data.request_id || '',
    trace: data.trace || data.trace_id || '',
    client_id: to,
    ts: Date.now(),
    ...payload,
  }).catch(e => console.error('[AgentProbe] result reply failed:', e.message, e.stack));
}

function resultFromStreamEnd(streamEndPayload, capturedText, runtimeMeta) {
  const diagnostics = publicDiagnostics(streamEndPayload, runtimeMeta);
  const text = `${capturedText || ''}\n${streamEndPayload.final_text || ''}`.trim();
  const exitCode = Number(streamEndPayload.exit_code ?? 0);
  if (exitCode === 0 && /\bOK\b/i.test(text)) {
    return {
      success: true,
      stage: 'done',
      status: 'ok',
      last_stage: 'model_reply',
      error_code: '',
      message: 'Agent 已收到并通过当前 runtime 返回 OK。',
      reply: text.slice(0, 120),
      ...diagnostics,
    };
  }
  if (exitCode === 0) {
    return {
      success: false,
      stage: 'failed',
      status: 'error',
      last_stage: 'model_reply',
      error_code: 'PROBE_UNEXPECTED_REPLY',
      message: `运行时已回复，但不是 OK：${safeMessage(text || '(empty)', 160)}`,
      reply: text.slice(0, 120),
      ...diagnostics,
    };
  }
  return {
    success: false,
    stage: 'failed',
    status: 'error',
    last_stage: 'model_reply',
    error_code: errorCodeFromPayload(streamEndPayload) || 'RUNTIME_FAILED',
    message: safeMessage(errorMessageFromPayload(streamEndPayload) || '运行时没有成功返回 OK。'),
    reply: text.slice(0, 120),
    ...diagnostics,
  };
}

async function handleAgentProbeRequest({
  from,
  data,
  imClient,
  runtime,
  runtimeMeta: providedRuntimeMeta = null,
  agentID,
  bridgeOptions = {},
  env = process.env,
  preflightLocalProxyFn = preflightLocalProxy,
}) {
  const requestID = data.request_id || '';
  const now = Date.now();
  const minIntervalMs = probeMinIntervalMs(env);
  const lastProbeAt = lastProbeAtByClient.get(from) || 0;

  if (activeProbeClients.has(from)) {
    await sendProbeResult(imClient, from, data, {
      success: false,
      stage: 'failed',
      status: 'error',
      last_stage: 'agent_received',
      agent_id: agentID,
      error_code: 'PROBE_ALREADY_RUNNING',
      message: '该客户端已有链路自检正在运行，请稍后再试。',
    });
    return;
  }

  if (minIntervalMs > 0 && now - lastProbeAt < minIntervalMs) {
    await sendProbeResult(imClient, from, data, {
      success: false,
      stage: 'failed',
      status: 'error',
      last_stage: 'agent_received',
      agent_id: agentID,
      error_code: 'PROBE_RATE_LIMITED',
      message: `链路自检过于频繁，请 ${Math.ceil((minIntervalMs - (now - lastProbeAt)) / 1000)} 秒后重试。`,
    });
    return;
  }

  activeProbeClients.add(from);
  lastProbeAtByClient.set(from, now);

  let tempBridge = null;
  let settled = false;
  let lastStage = 'agent_received';
  let capturedText = '';
  let lastPayload = {};
  let runtimeMeta = providedRuntimeMeta || {};
  let timeout = null;

  const finish = async (payload) => {
    if (settled) return;
    settled = true;
    activeProbeClients.delete(from);
    if (timeout) clearTimeout(timeout);
    await sendProbeResult(imClient, from, data, {
      agent_id: agentID,
      ...payload,
    });
    if (tempBridge?.killAll) {
      tempBridge.killAll().catch(() => {});
    }
  };

  await sendProbeProgress(imClient, from, data, {
    agent_id: agentID,
    stage: 'agent_received',
    status: 'ok',
    last_stage: 'agent_received',
    message: 'Agent 已收到链路自检请求。',
  });

  try {
    if (!providedRuntimeMeta && runtime) {
      runtimeMeta = runtime.meta ? runtime.meta() : { id: runtime.id || '' };
    }
    if (!runtime) {
      await finish({
        success: false,
        stage: 'failed',
        status: 'error',
        last_stage: 'runtime_start',
        error_code: runtimeMeta.preflight_code || 'RUNTIME_STATUS_PENDING',
        message: safeMessage(runtimeMeta.preflight_error || '运行时仍在后台检查或当前不可用。'),
        ...publicDiagnostics({}, runtimeMeta),
      });
      return;
    }
    if (runtimeMeta.preflight_ok === false) {
      await finish({
        success: false,
        stage: 'failed',
        status: 'error',
        last_stage: 'runtime_start',
        error_code: 'RUNTIME_PREFLIGHT_FAILED',
        message: safeMessage(runtimeMeta.preflight_error || '运行时预检失败。'),
        ...publicDiagnostics({}, runtimeMeta),
      });
      return;
    }

    const proxyPreflight = await preflightLocalProxyFn(env);
    if (proxyPreflight?.ok === false) {
      lastStage = 'runtime_start';
      await finish({
        success: false,
        stage: 'failed',
        status: 'error',
        last_stage: 'runtime_start',
        error_code: proxyPreflight.error_code || 'PROVIDER_PROXY_UNAVAILABLE',
        message: safeMessage(proxyPreflight.message || '本地模型代理不可达。'),
        ...publicDiagnostics({}, runtimeMeta),
        provider_route: proxyPreflight.provider_route || '',
        model: proxyPreflight.model || '',
        base_url_host: proxyPreflight.base_url_host || '',
      });
      return;
    }

    const captureIM = new CaptureIMClient(async (ccType, payload) => {
      lastPayload = payload || {};
      if (ccType === 'agent_status') {
        const code = String(payload.code || '');
        const providerError = /RETRY|RATE_LIMIT|API|PROVIDER/i.test(code);
        lastStage = providerError ? 'model_reply' : lastStage;
        await sendProbeProgress(imClient, from, data, {
          agent_id: agentID,
          stage: providerError ? 'provider_retry' : 'runtime_started',
          status: providerError ? 'running' : 'ok',
          last_stage: lastStage,
          error_code: providerError ? code : '',
          message: safeMessage(payload.message || code || '运行时状态更新。'),
          ...publicDiagnostics(payload, runtimeMeta),
        });
        return;
      }
      if (ccType === 'agent_text') {
        capturedText += String(payload.content || '');
        lastStage = 'model_reply';
        return;
      }
      if (ccType === 'stream_end') {
        await finish(resultFromStreamEnd(payload, capturedText, runtimeMeta));
      }
    });

    tempBridge = runtime.createBridge(captureIM, bridgeOptions);
    lastStage = 'runtime_start';
    await sendProbeProgress(imClient, from, data, {
      agent_id: agentID,
      stage: 'runtime_started',
      status: 'ok',
      last_stage: 'runtime_start',
      message: `${runtimeMeta.label || runtimeMeta.id || 'Runtime'} 已启动链路自检。`,
      ...publicDiagnostics({}, runtimeMeta),
    });

    const probeSessionID = `probe-${requestID || crypto.randomUUID()}`;
    timeout = setTimeout(() => {
      finish({
        success: false,
        stage: 'failed',
        status: 'error',
        last_stage: lastStage,
        error_code: 'PROBE_TIMEOUT',
        message: '链路自检超时，运行时没有返回最终结果。',
        ...publicDiagnostics(lastPayload, runtimeMeta),
      }).catch(() => {});
    }, probeTimeoutMs(env));
    timeout.unref?.();

    await tempBridge.handleUserText(from, PROBE_PROMPT, probeSessionID, {
      cwd: os.homedir(),
      requestId: requestID,
      traceId: data.trace || data.trace_id || requestID,
      imagePaths: [],
      clientHistory: [],
      workspaceRestricted: false,
      permissions: {
        defaultMode: PERMISSION_MODES.AUTO_ALL,
        fileRead: PERMISSION_ACTIONS.AUTO_ALLOW,
        fileEdit: PERMISSION_ACTIONS.AUTO_ALLOW,
        codeExec: PERMISSION_ACTIONS.AUTO_ALLOW,
      },
    });
  } catch (e) {
    await finish({
      success: false,
      stage: 'failed',
      status: 'error',
      last_stage: lastStage,
      error_code: 'PROBE_RUNTIME_ERROR',
      message: safeMessage(e.message || '链路自检启动失败。'),
      ...publicDiagnostics(lastPayload, runtimeMeta),
    });
  }
}

module.exports = {
  PROBE_PROMPT,
  CaptureIMClient,
  handleAgentProbeRequest,
  __testing: {
    activeProbeClients,
    lastProbeAtByClient,
    publicDiagnostics,
    resultFromStreamEnd,
    probeTimeoutMs,
    probeMinIntervalMs,
    localProxyDiagnostics,
    preflightLocalProxy,
  },
};
