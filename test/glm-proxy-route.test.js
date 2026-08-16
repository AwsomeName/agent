const { handleGlmProxyRequest } = require('../src/glm-proxy-route');

function createIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

function createService(overrides = {}) {
  return {
    status: jest.fn(() => ({ configured: true, enabled: true, proxy_running: true })),
    configure: jest.fn(async () => ({ status: 'ok', success: true })),
    start: jest.fn(async () => ({ status: 'ok', success: true })),
    runTextProbe: jest.fn(async () => ({ ok: true })),
    stop: jest.fn(async () => ({ status: 'ok', success: true })),
    deleteConfig: jest.fn(async () => ({ status: 'ok', success: true })),
    ...overrides,
  };
}

async function route(ccType, service = createService(), extra = {}) {
  const imClient = createIM();
  const data = { cc_type: ccType, request_id: `req-${ccType}`, ...extra };
  const handled = await handleGlmProxyRequest({
    imClient,
    glmProxyService: service,
    from: 'ipad-client',
    data,
  });
  return { handled, imClient, service, data };
}

describe('GLM proxy shared route', () => {
  test('returns current status with the original request id', async () => {
    const { handled, imClient } = await route('glm_proxy_status_request');

    expect(handled).toBe(true);
    expect(imClient.messages[0]).toEqual({
      to: 'ipad-client',
      ccType: 'glm_proxy_status_response',
      payload: expect.objectContaining({
        request_id: 'req-glm_proxy_status_request',
        status: 'ok',
        configured: true,
      }),
    });
  });

  test.each([
    ['glm_proxy_configure_request', 'configure', 'glm_proxy_configure_response'],
    ['glm_proxy_start_request', 'start', 'glm_proxy_start_response'],
    ['glm_proxy_stop_request', 'stop', 'glm_proxy_stop_response'],
    ['glm_proxy_delete_request', 'deleteConfig', 'glm_proxy_delete_response'],
  ])('routes %s through service.%s', async (ccType, method, responseType) => {
    const { service, imClient } = await route(ccType);

    expect(service[method]).toHaveBeenCalled();
    expect(imClient.messages[0]).toEqual(expect.objectContaining({
      ccType: responseType,
      payload: expect.objectContaining({
        request_id: `req-${ccType}`,
        success: true,
      }),
    }));
  });

  test('returns a stable configure failure instead of rejecting the router', async () => {
    const error = Object.assign(new Error('bad key'), { code: 'INVALID_KEY' });
    const service = createService({ configure: jest.fn(async () => { throw error; }) });
    const { imClient } = await route('glm_proxy_configure_request', service);

    expect(imClient.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-glm_proxy_configure_request',
      status: 'error',
      success: false,
      code: 'INVALID_KEY',
      error: 'bad key',
    }));
  });

  test('reports an unconfigured probe explicitly', async () => {
    const service = createService({
      status: jest.fn(() => ({ configured: false, enabled: false, proxy_running: false })),
    });
    const { imClient } = await route('glm_proxy_probe_request', service);

    expect(service.start).not.toHaveBeenCalled();
    expect(imClient.messages[0].payload).toEqual(expect.objectContaining({
      status: 'error',
      success: false,
      text_probe: 'failed',
      code: 'GLM_PROXY_NOT_CONFIGURED',
    }));
  });

  test('starts a configured stopped proxy with a text probe', async () => {
    const service = createService({
      status: jest.fn(() => ({ configured: true, enabled: false, proxy_running: false })),
    });
    const { data } = await route('glm_proxy_probe_request', service);

    expect(service.start).toHaveBeenCalledWith({ ...data, run_text_probe: true });
    expect(service.runTextProbe).not.toHaveBeenCalled();
  });

  test('runs a text probe when the proxy is already running', async () => {
    const service = createService();
    const { imClient } = await route('glm_proxy_probe_request', service);

    expect(service.runTextProbe).toHaveBeenCalled();
    expect(imClient.messages[0].payload).toEqual(expect.objectContaining({
      status: 'ok',
      success: true,
      text_probe: 'passed',
    }));
  });

  test('leaves unrelated messages for another route', async () => {
    const { handled, imClient } = await route('ping');

    expect(handled).toBe(false);
    expect(imClient.messages).toEqual([]);
  });
});
