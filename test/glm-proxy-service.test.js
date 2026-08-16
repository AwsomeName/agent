const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const {
  GlmProxyService,
  applyGlmProxyClaudeArgs,
  applyGlmProxyClaudeEnv,
  glmProxySdkSettingSources,
  glmProxySystemPrompt,
  servicePaths,
  litellmConfig,
} = require('../src/glm-proxy-service');

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-glm-proxy-'));
}

function mockChild() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.exitCode = null;
  child.kill = jest.fn(() => {
    child.killed = true;
    child.exitCode = 0;
    child.emit('exit', 0, null);
  });
  return child;
}

describe('GlmProxyService', () => {
  test('writes LiteLLM config and state without returning API key', async () => {
    const home = tempHome();
    const child = mockChild();
    const spawn = jest.fn(() => child);
    const service = new GlmProxyService({
      home,
      spawn,
      commandExists: () => true,
      waitForLocalHttp: async () => true,
      httpRequestJson: async () => ({ statusCode: 200, json: { choices: [{ message: { content: 'OK' } }] } }),
    });

    const result = await service.configure({
      api_key: 'test-api-key-1234567890',
      model: 'glm-5.1',
      run_text_probe: false,
    });

    const paths = servicePaths(home);
    expect(result.success).toBe(true);
    expect(JSON.stringify(result)).not.toContain('test-api-key');
    expect(fs.readFileSync(paths.configFile, 'utf8')).toContain('model: openai/glm-5.1');
    expect(fs.readFileSync(paths.configFile, 'utf8')).toContain('use_chat_completions_api: true');
    expect(fs.readFileSync(paths.envFile, 'utf8')).toContain('BIGMODEL_API_KEY=test-api-key-1234567890');
    await expect(service.status()).resolves.toMatchObject({
      configured: true,
      enabled: true,
      proxy_running: true,
      model: 'glm-5.1',
    });
    expect(spawn).toHaveBeenCalledWith(
      'uvx',
      expect.arrayContaining(['--from', 'litellm[proxy]', 'litellm']),
      expect.objectContaining({ cwd: paths.dir, detached: true })
    );
  });

  test('applies proxy environment only when enabled', async () => {
    const home = tempHome();
    const service = new GlmProxyService({
      home,
      spawn: jest.fn(() => mockChild()),
      commandExists: () => true,
      waitForLocalHttp: async () => true,
      httpRequestJson: async () => ({ statusCode: 200, json: {} }),
    });

    expect(applyGlmProxyClaudeEnv({ FOO: 'bar' }, home)).toEqual({ FOO: 'bar' });

    await service.configure({
      api_key: 'test-api-key-1234567890',
      model: 'glm-5.1',
      run_text_probe: false,
    });
    const env = applyGlmProxyClaudeEnv({ FOO: 'bar' }, home);
    expect(env.FOO).toBe('bar');
    expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4000');
    expect(env.ANTHROPIC_MODEL).toBe('glm-5.1');
    expect(env.CHATCC_GLM_PROXY_ENABLED).toBe('1');
    expect(env.CHATCC_GLM_PROXY_SETTING_SOURCES).toBe('local,project');
    expect(env.ANTHROPIC_AUTH_TOKEN).toMatch(/^sk-chatcc-/);
    expect(env.ANTHROPIC_API_KEY).toBe(env.ANTHROPIC_AUTH_TOKEN);
  });

  test('adds Claude setting source isolation only for local proxy env', () => {
    const baseArgs = ['--output-format', 'stream-json'];
    expect(applyGlmProxyClaudeArgs(baseArgs, { ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic' }))
      .toEqual(baseArgs);

    const proxyEnv = {
      CHATCC_GLM_PROXY_ENABLED: '1',
      CHATCC_GLM_PROXY_SETTING_SOURCES: 'local,project',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000',
    };
    expect(applyGlmProxyClaudeArgs(baseArgs, proxyEnv)).toEqual([
      '--setting-sources',
      'local,project',
      '--append-system-prompt',
      expect.stringContaining('do not issue parallel or batched tool calls'),
      '--output-format',
      'stream-json',
    ]);
    expect(applyGlmProxyClaudeArgs(['--setting-sources', 'project', ...baseArgs], proxyEnv))
      .toEqual([
        '--append-system-prompt',
        expect.stringContaining('do not issue parallel or batched tool calls'),
        '--setting-sources',
        'project',
        ...baseArgs,
      ]);
    expect(applyGlmProxyClaudeArgs(['--append-system-prompt', 'custom', ...baseArgs], proxyEnv))
      .toEqual(['--setting-sources', 'local,project', '--append-system-prompt', 'custom', ...baseArgs]);
    expect(glmProxySdkSettingSources(proxyEnv)).toEqual(['local', 'project']);
    expect(glmProxySdkSettingSources({})).toBeUndefined();
    expect(glmProxySystemPrompt(proxyEnv)).toContain('at most one tool call');
    expect(glmProxySystemPrompt({})).toBe('');
  });

  test('deleteConfig removes key and config files', async () => {
    const home = tempHome();
    const service = new GlmProxyService({
      home,
      spawn: jest.fn(() => mockChild()),
      commandExists: () => true,
      waitForLocalHttp: async () => true,
      httpRequestJson: async () => ({ statusCode: 200, json: {} }),
    });

    await service.configure({
      api_key: 'test-api-key-1234567890',
      model: 'glm-5.1',
      run_text_probe: false,
    });
    const paths = servicePaths(home);
    expect(fs.existsSync(paths.envFile)).toBe(true);

    const result = await service.deleteConfig();

    expect(result.success).toBe(true);
    expect(fs.existsSync(paths.envFile)).toBe(false);
    expect(fs.existsSync(paths.configFile)).toBe(false);
    expect(fs.existsSync(paths.stateFile)).toBe(false);
  });

  test('start restarts from saved config without returning API key', async () => {
    const home = tempHome();
    const spawn = jest.fn(() => mockChild());
    const service = new GlmProxyService({
      home,
      spawn,
      commandExists: () => true,
      waitForLocalHttp: async () => true,
      httpRequestJson: async () => ({ statusCode: 200, json: {} }),
    });

    await service.configure({
      api_key: 'test-api-key-1234567890',
      model: 'glm-5.1',
      run_text_probe: false,
    });
    await service.stop();

    const result = await service.start({ run_text_probe: false });

    expect(result.success).toBe(true);
    expect(result.proxy_running).toBe(true);
    expect(JSON.stringify(result)).not.toContain('test-api-key');
    await expect(service.status()).resolves.toMatchObject({
      configured: true,
      enabled: true,
      proxy_running: true,
      model: 'glm-5.1',
    });
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  test('start fails clearly before key is configured', async () => {
    const home = tempHome();
    const service = new GlmProxyService({
      home,
      spawn: jest.fn(() => mockChild()),
      commandExists: () => true,
      waitForLocalHttp: async () => true,
      httpRequestJson: async () => ({ statusCode: 200, json: {} }),
    });

    await expect(service.start({ run_text_probe: false })).rejects.toMatchObject({
      code: 'GLM_PROXY_NOT_CONFIGURED',
    });
  });

  test('config template uses Z.AI chat completions shape', () => {
    expect(litellmConfig({ model: 'glm-5.1', apiBase: 'https://api.z.ai/api/coding/paas/v4' }))
      .toContain('model: openai/glm-5.1');
    expect(litellmConfig({ model: 'glm-5.1', apiBase: 'https://api.z.ai/api/coding/paas/v4' }))
      .toContain('use_chat_completions_api: true');
  });
});
