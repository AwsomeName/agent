const STANDARD_PROFILE = 'standard';
const NATIVE_WINDOWS_LIMITED_PROFILE = 'native_windows_limited';

const WINDOWS_LIMITED_DISABLED_CAPABILITIES = new Set([
  'file_download',
  'file_mkdir',
  'images',
  'image_input',
  'runtime_select',
  'terminal_basic',
  'terminal_pty',
  'terminal_workspace_pty',
  'skill_inventory',
  'skill_probe',
]);

const WINDOWS_LIMITED_ALLOWED_RUNTIMES = new Set(['claude_code']);

function currentPlatformProfile(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const explicit = String(env.CHATCC_PLATFORM_PROFILE || '').trim().toLowerCase();
  if (explicit) return explicit;
  if (platform === 'win32') return NATIVE_WINDOWS_LIMITED_PROFILE;
  return STANDARD_PROFILE;
}

function isNativeWindowsLimited(options = {}) {
  return currentPlatformProfile(options) === NATIVE_WINDOWS_LIMITED_PROFILE;
}

function disabledCapabilitiesForProfile(profile = currentPlatformProfile()) {
  if (profile === NATIVE_WINDOWS_LIMITED_PROFILE) {
    return new Set(WINDOWS_LIMITED_DISABLED_CAPABILITIES);
  }
  return new Set();
}

function applyPlatformCapabilityPolicy(capabilities = {}, options = {}) {
  const result = { ...(capabilities || {}) };
  for (const key of disabledCapabilitiesForProfile(currentPlatformProfile(options))) {
    result[key] = false;
  }
  return result;
}

function capabilityEnabled(capability, capabilities = {}, options = {}) {
  const profile = currentPlatformProfile(options);
  if (disabledCapabilitiesForProfile(profile).has(capability)) return false;
  return capabilities[capability] === true;
}

function runtimeAllowed(runtimeID, options = {}) {
  const profile = currentPlatformProfile(options);
  if (profile !== NATIVE_WINDOWS_LIMITED_PROFILE) return true;
  return WINDOWS_LIMITED_ALLOWED_RUNTIMES.has(runtimeID);
}

function platformModeLabel(options = {}) {
  return currentPlatformProfile(options) === NATIVE_WINDOWS_LIMITED_PROFILE
    ? 'native_windows_limited'
    : 'standard';
}

module.exports = {
  STANDARD_PROFILE,
  NATIVE_WINDOWS_LIMITED_PROFILE,
  applyPlatformCapabilityPolicy,
  capabilityEnabled,
  currentPlatformProfile,
  disabledCapabilitiesForProfile,
  isNativeWindowsLimited,
  platformModeLabel,
  runtimeAllowed,
};
