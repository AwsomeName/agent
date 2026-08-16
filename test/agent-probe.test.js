const {
  handleAgentProbeRequest,
  __testing,
} = require('../src/agent-probe');

function createIMRecorder() {
  const calls = [];
  return {
    calls,
    async sendCustomMessage(to, ccType, payload) {
      calls.push({ to, ccType, payload });
      return `msg-${calls.length}`;
    },
  };
}

function createRuntime({ streamEndPayload = { exit_code: 0 }, text = 'OK' } = {}) {
  return {
    id: 'claude_code',
    meta: () => ({
      id: 'claude_code',
      label: 'Claude Code',
      adapter: 'sdk',
      adapter_status: 'primary',
      preflight_ok: true,
    }),
    createBridge: (captureIM) => ({
      killAll: jest.fn(async () => {}),
      handleUserText: jest.fn(async (from, content, sessionID, options) => {
        await captureIM.sendCustomMessage(from, 'agent_status', {
          session_id: sessionID,
          request_id: options.requestId,
          status: 'thinking',
          code: 'SDK_QUERY_START',
          message: 'started',
        });
        if (text) {
          await captureIM.sendCustomMessage(from, 'agent_text', {
            session_id: sessionID,
            request_id: options.requestId,
            content: text,
          });
        }
        await captureIM.sendCustomMessage(from, 'stream_end', {
          session_id: sessionID,
          request_id: options.requestId,
          ...streamEndPayload,
        });
      }),
    }),
  };
}

describe('agent probe handler', () => {
  beforeEach(() => {
    __testing.activeProbeClients.clear();
    __testing.lastProbeAtByClient.clear();
  });

  test('runs fixed prompt through captured runtime and returns probe result only', async () => {
    const im = createIMRecorder();

    await handleAgentProbeRequest({
      from: 'client-1',
      data: { request_id: 'req-1', probe_id: 'probe-1', trace: 'trace-1' },
      imClient: im,
      runtime: createRuntime(),
      agentID: 'agent-1',
      env: { CHATCC_AGENT_PROBE_MIN_INTERVAL_MS: '0', CHATCC_AGENT_PROBE_TIMEOUT_MS: '1000' },
      preflightLocalProxyFn: jest.fn(async () => null),
    });

    expect(im.calls.map(call => call.ccType)).toEqual([
      'agent_probe_progress',
      'agent_probe_progress',
      'agent_probe_progress',
      'agent_probe_result',
    ]);
    expect(im.calls.some(call => call.ccType === 'agent_text')).toBe(false);
    expect(im.calls.some(call => call.ccType === 'stream_end')).toBe(false);
    expect(im.calls.at(-1).payload).toEqual(expect.objectContaining({
      success: true,
      stage: 'done',
      status: 'ok',
      request_id: 'req-1',
      agent_id: 'agent-1',
      client_id: 'client-1',
      runtime: 'claude_code',
      adapter: 'sdk',
    }));
    expect(im.calls[0].payload).toEqual(expect.objectContaining({
      stage: 'agent_received',
      status: 'ok',
      agent_id: 'agent-1',
      client_id: 'client-1',
      probe_id: 'probe-1',
      request_id: 'req-1',
      trace: 'trace-1',
    }));
  });

  test('classifies runtime stream_end failures as model reply failures', async () => {
    const im = createIMRecorder();

    await handleAgentProbeRequest({
      from: 'client-1',
      data: { request_id: 'req-2' },
      imClient: im,
      runtime: createRuntime({
        text: '',
        streamEndPayload: {
          exit_code: 1,
          code: 'CLAUDE_STARTUP_API_RETRY_TIMEOUT',
          error: 'rate limit',
          provider_route: 'claude_settings',
          claude_model: 'glm-5.1',
          anthropic_base_url: 'https://open.bigmodel.cn/api/anthropic',
        },
      }),
      agentID: 'agent-1',
      env: { CHATCC_AGENT_PROBE_MIN_INTERVAL_MS: '0', CHATCC_AGENT_PROBE_TIMEOUT_MS: '1000' },
      preflightLocalProxyFn: jest.fn(async () => null),
    });

    expect(im.calls.at(-1).payload).toEqual(expect.objectContaining({
      success: false,
      last_stage: 'model_reply',
      error_code: 'CLAUDE_STARTUP_API_RETRY_TIMEOUT',
      provider_route: 'claude_settings',
      model: 'glm-5.1',
      base_url_host: 'open.bigmodel.cn',
      message: 'rate limit',
    }));
  });

  test('fails fast when GLM local proxy is configured but not reachable', async () => {
    const im = createIMRecorder();
    const handleUserText = jest.fn();
    const runtime = {
      id: 'claude_code',
      meta: () => ({
        id: 'claude_code',
        label: 'Claude Code',
        adapter: 'cli',
        adapter_status: 'legacy_fallback',
        preflight_ok: true,
      }),
      createBridge: jest.fn(() => ({
        killAll: jest.fn(async () => {}),
        handleUserText,
      })),
    };

    await handleAgentProbeRequest({
      from: 'client-1',
      data: { request_id: 'req-glm-proxy-down' },
      imClient: im,
      runtime,
      agentID: 'agent-1',
      env: { CHATCC_AGENT_PROBE_MIN_INTERVAL_MS: '0', CHATCC_AGENT_PROBE_TIMEOUT_MS: '1000' },
      preflightLocalProxyFn: jest.fn(async () => ({
        ok: false,
        provider_route: 'glm_litellm_local_proxy',
        model: 'glm-5.1',
        base_url_host: '127.0.0.1:4000',
        error_code: 'GLM_PROXY_NOT_RUNNING',
        message: 'GLM 兼容模式已启用，但本地 LiteLLM 代理不可达：127.0.0.1:4000（ECONNREFUSED）。',
      })),
    });

    expect(runtime.createBridge).not.toHaveBeenCalled();
    expect(handleUserText).not.toHaveBeenCalled();
    expect(im.calls.map(call => call.ccType)).toEqual([
      'agent_probe_progress',
      'agent_probe_result',
    ]);
    expect(im.calls.at(-1).payload).toEqual(expect.objectContaining({
      success: false,
      last_stage: 'runtime_start',
      error_code: 'GLM_PROXY_NOT_RUNNING',
      provider_route: 'glm_litellm_local_proxy',
      model: 'glm-5.1',
      base_url_host: '127.0.0.1:4000',
    }));
  });

  test('rate limits repeated probes from the same client', async () => {
    const first = createIMRecorder();
    const env = { CHATCC_AGENT_PROBE_MIN_INTERVAL_MS: '30000', CHATCC_AGENT_PROBE_TIMEOUT_MS: '1000' };

    await handleAgentProbeRequest({
      from: 'client-1',
      data: { request_id: 'req-3' },
      imClient: first,
      runtime: createRuntime(),
      agentID: 'agent-1',
      env,
      preflightLocalProxyFn: jest.fn(async () => null),
    });

    const second = createIMRecorder();
    await handleAgentProbeRequest({
      from: 'client-1',
      data: { request_id: 'req-4' },
      imClient: second,
      runtime: createRuntime(),
      agentID: 'agent-1',
      env,
      preflightLocalProxyFn: jest.fn(async () => null),
    });

    expect(second.calls).toHaveLength(1);
    expect(second.calls[0].ccType).toBe('agent_probe_result');
    expect(second.calls[0].payload).toEqual(expect.objectContaining({
      success: false,
      error_code: 'PROBE_RATE_LIMITED',
    }));
  });
});
