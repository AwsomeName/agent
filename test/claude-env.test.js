const fs = require('fs');
const os = require('os');
const path = require('path');
const { servicePaths } = require('../src/glm-proxy-service');
const {
  effectiveSettingsProviderConfig,
  prepareClaudeChildEnv,
} = require('../src/claude-env');

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-claude-env-'));
}

function writeGlmProxyState(home) {
  const paths = servicePaths(home);
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.stateFile, JSON.stringify({
    enabled: true,
    port: 4000,
    base_url: 'http://127.0.0.1:4000',
    model: 'glm-5.1',
  }));
  fs.writeFileSync(paths.envFile, 'LITELLM_MASTER_KEY=sk-chatcc-test\n');
}

describe('Claude child environment policy', () => {
  test('detects provider config from Claude settings', () => {
    const config = effectiveSettingsProviderConfig({
      effective: {
        model: 'gpt-5.5',
        env: {
          ANTHROPIC_BASE_URL: 'https://token.example.com',
        },
      },
    });

    expect(config.hasProviderConfig).toBe(true);
    expect(config.providerKeys).toEqual(expect.arrayContaining([
      'model',
      'env.ANTHROPIC_BASE_URL',
    ]));
  });

  test('uses Claude settings first by stripping inherited route and model env only', () => {
    const home = tempHome();
    const result = prepareClaudeChildEnv({
      HOME: '/Users/test',
      PATH: '/opt/homebrew/bin:/usr/bin',
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-chat',
      ANTHROPIC_AUTH_TOKEN: 'sk-secret',
      HTTPS_PROXY: 'http://proxy.example.com:8080',
    }, {
      resolvedSettings: {
        effective: {
          model: 'gpt-5.5',
          env: {
            ANTHROPIC_BASE_URL: 'https://token.example.invalid',
          },
        },
      },
      home,
    });

    expect(result.providerEnvPolicy).toBe('claude_settings_first');
    expect(result.settingsProviderConfigured).toBe(true);
    expect(result.ignoredProviderEnvKeys).toEqual(expect.arrayContaining([
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
    ]));
    expect(result.env).not.toHaveProperty('ANTHROPIC_BASE_URL');
    expect(result.env).not.toHaveProperty('ANTHROPIC_DEFAULT_SONNET_MODEL');
    expect(result.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-secret');
    expect(result.env.PATH).toBe('/opt/homebrew/bin:/usr/bin');
    expect(result.env.HTTPS_PROXY).toBe('http://proxy.example.com:8080');
  });

  test('strips inherited model env when settings configure provider base URL', () => {
    const home = tempHome();
    const result = prepareClaudeChildEnv({
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-chat',
      ANTHROPIC_AUTH_TOKEN: 'shared-secret',
    }, {
      home,
      resolvedSettings: {
        effective: {
          env: {
            ANTHROPIC_BASE_URL: 'https://token.example.invalid',
          },
        },
      },
    });

    expect(result.providerEnvPolicy).toBe('claude_settings_first');
    expect(result.ignoredProviderEnvKeys).toEqual(expect.arrayContaining([
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
    ]));
    expect(result.env).not.toHaveProperty('ANTHROPIC_BASE_URL');
    expect(result.env).not.toHaveProperty('ANTHROPIC_DEFAULT_SONNET_MODEL');
    expect(result.env.ANTHROPIC_AUTH_TOKEN).toBe('shared-secret');
  });

  test('strips inherited auth only when settings configure auth', () => {
    const home = tempHome();
    const result = prepareClaudeChildEnv({
      ANTHROPIC_AUTH_TOKEN: 'old-secret',
      ANTHROPIC_API_KEY: 'old-api-key',
      PATH: '/usr/bin',
    }, {
      home,
      resolvedSettings: {
        effective: {
          env: {
            ANTHROPIC_AUTH_TOKEN: 'settings-secret',
          },
        },
      },
    });

    expect(result.providerEnvPolicy).toBe('claude_settings_first');
    expect(result.ignoredProviderEnvKeys).toEqual(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']);
    expect(result.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    expect(result.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(result.env.PATH).toBe('/usr/bin');
  });

  test('keeps inherited provider env as fallback when settings do not configure provider', () => {
    const home = tempHome();
    const result = prepareClaudeChildEnv({
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-chat',
    }, {
      resolvedSettings: {
        effective: {
          permissions: { defaultMode: 'default' },
        },
      },
      home,
    });

    expect(result.providerEnvPolicy).toBe('shell_env_fallback');
    expect(result.settingsProviderConfigured).toBe(false);
    expect(result.env.ANTHROPIC_BASE_URL).toBe('https://api.deepseek.com/anthropic');
    expect(result.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('deepseek-chat');
  });

  test('strips only model env when settings configure model but not base URL', () => {
    const home = tempHome();
    const result = prepareClaudeChildEnv({
      ANTHROPIC_BASE_URL: 'https://token.example.com',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-chat',
    }, {
      home,
      resolvedSettings: {
        effective: {
          model: 'gpt-5.5',
        },
      },
    });

    expect(result.providerEnvPolicy).toBe('claude_settings_first');
    expect(result.ignoredProviderEnvKeys).toEqual(['ANTHROPIC_DEFAULT_SONNET_MODEL']);
    expect(result.env.ANTHROPIC_BASE_URL).toBe('https://token.example.com');
    expect(result.env).not.toHaveProperty('ANTHROPIC_DEFAULT_SONNET_MODEL');
  });

  test('does not strip ChatCC GLM compatibility proxy env', () => {
    const home = tempHome();
    writeGlmProxyState(home);

    const result = prepareClaudeChildEnv({
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-chat',
    }, {
      home,
      resolvedSettings: {
        effective: {
          model: 'gpt-5.5',
          env: { ANTHROPIC_BASE_URL: 'https://token.example.invalid' },
        },
      },
    });

    expect(result.providerEnvPolicy).toBe('chatcc_glm_proxy');
    expect(result.env.CHATCC_GLM_PROXY_ENABLED).toBe('1');
    expect(result.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:4000');
    expect(result.env.ANTHROPIC_MODEL).toBe('glm-5.1');
    expect(result.ignoredProviderEnvKeys).toEqual([]);
  });
});
