const RUNTIME_ENV_KEY_PATTERN = /^(ANTHROPIC|CLAUDE|CODEX|OPENAI|BIGMODEL|ZHIPU|GLM|CHATCC_CODEX|CHATCC_CLAUDE|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)/i;
const SECRET_ENV_KEY_PATTERN = /(TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|API_KEY|KEY)$/i;

function nonEmpty(value) {
  return value != null && String(value).trim() !== '';
}

function relevantRuntimeEnvKeys(env = process.env) {
  return Object.keys(env)
    .filter(key => RUNTIME_ENV_KEY_PATTERN.test(key))
    .filter(key => nonEmpty(env[key]))
    .sort();
}

function sensitiveRuntimeEnvKeysPresent(env = process.env) {
  return relevantRuntimeEnvKeys(env)
    .filter(key => SECRET_ENV_KEY_PATTERN.test(key));
}

function providerRuntimeEnvKeysPresent(env = process.env) {
  return relevantRuntimeEnvKeys(env)
    .filter(key => !SECRET_ENV_KEY_PATTERN.test(key));
}

function runtimeEnvSummary(env = process.env, envResult = null) {
  return {
    env_source: env.CHATCC_HOST_ENV_APPLIED || envResult?.source || '',
    env_file: env.CHATCC_HOST_ENV_FILE || envResult?.envFile || '',
    env_added_keys: Array.isArray(envResult?.addedKeys) ? envResult.addedKeys : [],
    env_changed_keys: Array.isArray(envResult?.changedKeys) ? envResult.changedKeys : [],
    provider_env_keys_present: providerRuntimeEnvKeysPresent(env),
    sensitive_env_keys_present: sensitiveRuntimeEnvKeysPresent(env),
  };
}

function formatRuntimeEnvSummary(summary = {}) {
  return [
    `env_source=${summary.env_source || '-'}`,
    `env_file=${summary.env_file || '-'}`,
    `provider_env_keys=${(summary.provider_env_keys_present || []).join(',') || '-'}`,
    `sensitive_env_keys=${(summary.sensitive_env_keys_present || []).join(',') || '-'}`,
  ].join(' ');
}

module.exports = {
  formatRuntimeEnvSummary,
  providerRuntimeEnvKeysPresent,
  relevantRuntimeEnvKeys,
  runtimeEnvSummary,
  sensitiveRuntimeEnvKeysPresent,
};
