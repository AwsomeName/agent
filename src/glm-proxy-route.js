const GLM_PROXY_TYPES = new Set([
  'glm_proxy_status_request',
  'glm_proxy_configure_request',
  'glm_proxy_start_request',
  'glm_proxy_probe_request',
  'glm_proxy_stop_request',
  'glm_proxy_delete_request',
]);

async function sendResult(imClient, from, responseType, requestID, result) {
  await imClient.sendCustomMessage(from, responseType, {
    request_id: requestID,
    ...result,
  });
}

async function sendFailure(imClient, from, responseType, requestID, error, defaults = {}) {
  await imClient.sendCustomMessage(from, responseType, {
    request_id: requestID,
    status: 'error',
    success: false,
    ...defaults,
    code: error.code || defaults.code,
    error: error.message || defaults.error,
  }).catch(() => {});
}

async function handleGlmProxyRequest(options = {}) {
  const { imClient, glmProxyService, from, data = {} } = options;
  if (!GLM_PROXY_TYPES.has(data.cc_type)) return false;
  const requestID = data.request_id;

  if (data.cc_type === 'glm_proxy_status_request') {
    try {
      await sendResult(imClient, from, 'glm_proxy_status_response', requestID, {
        status: 'ok',
        ...(await glmProxyService.status()),
      });
    } catch (error) {
      await sendFailure(imClient, from, 'glm_proxy_status_response', requestID, error, {
        code: 'GLM_PROXY_STATUS_FAILED',
        error: '读取 GLM 兼容模式状态失败',
      });
    }
    return true;
  }

  if (data.cc_type === 'glm_proxy_configure_request') {
    try {
      await sendResult(
        imClient,
        from,
        'glm_proxy_configure_response',
        requestID,
        await glmProxyService.configure(data)
      );
    } catch (error) {
      console.warn('[GLMProxy] configure failed:', error.code || '', error.message);
      await sendFailure(imClient, from, 'glm_proxy_configure_response', requestID, error, {
        code: 'GLM_PROXY_CONFIGURE_FAILED',
        error: 'GLM 兼容模式启用失败',
      });
    }
    return true;
  }

  if (data.cc_type === 'glm_proxy_start_request') {
    try {
      await sendResult(
        imClient,
        from,
        'glm_proxy_start_response',
        requestID,
        await glmProxyService.start(data)
      );
    } catch (error) {
      console.warn('[GLMProxy] start failed:', error.code || '', error.message);
      await sendFailure(imClient, from, 'glm_proxy_start_response', requestID, error, {
        code: 'GLM_PROXY_START_FAILED',
        error: 'GLM 兼容模式启动失败',
      });
    }
    return true;
  }

  if (data.cc_type === 'glm_proxy_probe_request') {
    try {
      const current = await glmProxyService.status();
      if (!current.configured) {
        throw Object.assign(new Error('GLM 兼容模式尚未配置 Key。'), {
          code: 'GLM_PROXY_NOT_CONFIGURED',
        });
      }
      if (!current.enabled || !current.proxy_running) {
        await sendResult(
          imClient,
          from,
          'glm_proxy_probe_response',
          requestID,
          await glmProxyService.start({ ...data, run_text_probe: true })
        );
        return true;
      }
      const probe = await glmProxyService.runTextProbe();
      await sendResult(imClient, from, 'glm_proxy_probe_response', requestID, {
        status: probe.ok ? 'ok' : 'error',
        success: probe.ok,
        text_probe: probe.ok ? 'passed' : 'failed',
        code: probe.code || '',
        error: probe.error || '',
      });
    } catch (error) {
      await sendFailure(imClient, from, 'glm_proxy_probe_response', requestID, error, {
        text_probe: 'failed',
        code: 'GLM_PROXY_PROBE_FAILED',
        error: 'GLM 兼容模式探针失败',
      });
    }
    return true;
  }

  const isStop = data.cc_type === 'glm_proxy_stop_request';
  const responseType = isStop ? 'glm_proxy_stop_response' : 'glm_proxy_delete_response';
  try {
    const result = isStop
      ? await glmProxyService.stop()
      : await glmProxyService.deleteConfig();
    await sendResult(imClient, from, responseType, requestID, result);
  } catch (error) {
    await sendFailure(imClient, from, responseType, requestID, error, {
      code: isStop ? 'GLM_PROXY_STOP_FAILED' : 'GLM_PROXY_DELETE_FAILED',
      error: isStop ? '关闭 GLM 兼容模式失败' : '删除 GLM 兼容模式配置失败',
    });
  }
  return true;
}

module.exports = {
  GLM_PROXY_TYPES,
  handleGlmProxyRequest,
};
