const os = require('os');
const {
  applyGlmProxyClaudeEnv,
  applyGlmProxyClaudeEnvAsync,
  isGlmProxyEnvEnabled,
} = require('./glm-proxy-service');

const PROVIDER_BASE_URL_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
];

const PROVIDER_MODEL_ENV_KEYS = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_CUSTOM_MODEL_OPTION',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_AUTO_MODE_MODEL',
  'CLAUDE_CODE_BG_CLASSIFIER_MODEL',
];

const PROVIDER_AUTH_ENV_KEYS = [
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
];

const PROVIDER_ROUTE_ENV_KEYS = [
  ...PROVIDER_BASE_URL_ENV_KEYS,
  ...PROVIDER_MODEL_ENV_KEYS,
  ...PROVIDER_AUTH_ENV_KEYS,
];

function nonEmpty(value) {
  return value != null && String(value).trim() !== '';
}

function effectiveSettingsProviderConfig(resolvedSettings = null) {
  const effective = resolvedSettings?.effective || {};
  const settingsEnv = effective.env && typeof effective.env === 'object'
    ? effective.env
    : {};
  const providerKeys = [];
  const envKeysToStrip = new Set();
  let settingsBaseUrl = '';
  let settingsModel = '';
  let settingsBaseUrlConfigured = false;
  for (const key of PROVIDER_BASE_URL_ENV_KEYS) {
    if (nonEmpty(settingsEnv[key])) {
      providerKeys.push(`env.${key}`);
      envKeysToStrip.add(key);
      settingsBaseUrlConfigured = true;
      settingsBaseUrl = String(settingsEnv[key]);
    }
  }
  for (const key of PROVIDER_MODEL_ENV_KEYS) {
    if (nonEmpty(settingsEnv[key])) {
      providerKeys.push(`env.${key}`);
      envKeysToStrip.add(key);
      if (!settingsModel) settingsModel = String(settingsEnv[key]);
    }
  }
  for (const key of PROVIDER_AUTH_ENV_KEYS) {
    if (nonEmpty(settingsEnv[key])) {
      providerKeys.push(`env.${key}`);
      for (const authKey of PROVIDER_AUTH_ENV_KEYS) envKeysToStrip.add(authKey);
    }
  }
  const settingsModelConfigured = nonEmpty(effective.model)
    || (Array.isArray(effective.fallbackModel) && effective.fallbackModel.length > 0)
    || (effective.modelOverrides && Object.keys(effective.modelOverrides).length > 0);
  if (settingsBaseUrlConfigured || settingsModelConfigured) {
    for (const key of PROVIDER_MODEL_ENV_KEYS) envKeysToStrip.add(key);
  }
  if (nonEmpty(effective.model)) providerKeys.push('model');
  if (nonEmpty(effective.model)) settingsModel = String(effective.model);
  if (Array.isArray(effective.fallbackModel) && effective.fallbackModel.length > 0) {
    providerKeys.push('fallbackModel');
  }
  if (effective.modelOverrides && Object.keys(effective.modelOverrides).length > 0) {
    providerKeys.push('modelOverrides');
  }
  return {
    hasProviderConfig: providerKeys.length > 0,
    providerKeys,
    envKeysToStrip: [...envKeysToStrip],
    settingsBaseUrl,
    settingsModel,
  };
}

function prepareClaudeChildEnvFromAppliedEnv(env, options = {}) {
  if (isGlmProxyEnvEnabled(env)) {
    return {
      env,
      providerEnvPolicy: 'chatcc_glm_proxy',
      settingsProviderConfigured: false,
      ignoredProviderEnvKeys: [],
      settingsProviderBaseUrl: '',
      settingsProviderModel: '',
    };
  }

  const settingsConfig = effectiveSettingsProviderConfig(options.resolvedSettings);
  if (!settingsConfig.hasProviderConfig) {
    return {
      env,
      providerEnvPolicy: 'shell_env_fallback',
      settingsProviderConfigured: false,
      ignoredProviderEnvKeys: [],
      settingsProviderBaseUrl: '',
      settingsProviderModel: '',
    };
  }

  const ignoredProviderEnvKeys = [];
  for (const key of settingsConfig.envKeysToStrip) {
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      delete env[key];
      ignoredProviderEnvKeys.push(key);
    }
  }

  return {
    env,
    providerEnvPolicy: 'claude_settings_first',
    settingsProviderConfigured: true,
    settingsProviderKeys: settingsConfig.providerKeys,
    ignoredProviderEnvKeys,
    settingsProviderBaseUrl: settingsConfig.settingsBaseUrl,
    settingsProviderModel: settingsConfig.settingsModel,
  };
}

function prepareClaudeChildEnv(baseEnv = process.env, options = {}) {
  const home = options.home || os.homedir();
  return prepareClaudeChildEnvFromAppliedEnv(
    applyGlmProxyClaudeEnv({ ...baseEnv }, home),
    options
  );
}

async function prepareClaudeChildEnvAsync(baseEnv = process.env, options = {}) {
  const home = options.home || os.homedir();
  return prepareClaudeChildEnvFromAppliedEnv(
    await applyGlmProxyClaudeEnvAsync({ ...baseEnv }, home),
    options
  );
}

module.exports = {
  PROVIDER_ROUTE_ENV_KEYS,
  effectiveSettingsProviderConfig,
  prepareClaudeChildEnv,
  prepareClaudeChildEnvAsync,
};
