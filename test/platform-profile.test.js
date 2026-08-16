const {
  activeAgentCapabilities,
  capabilityMap,
  senderEnvelope,
  runtimeManifest,
} = require('../src/runtime-manifest');
const {
  NATIVE_WINDOWS_LIMITED_PROFILE,
  currentPlatformProfile,
  runtimeAllowed,
} = require('../src/platform-profile');

describe('platform profile', () => {
  test('detects native Windows limited profile from win32 platform', () => {
    expect(currentPlatformProfile({ platform: 'win32', env: {} })).toBe(NATIVE_WINDOWS_LIMITED_PROFILE);
    expect(currentPlatformProfile({ platform: 'linux', env: {} })).toBe('standard');
  });

  test('native Windows limited capability map disables unsupported features', () => {
    const options = { env: { CHATCC_PLATFORM_PROFILE: NATIVE_WINDOWS_LIMITED_PROFILE } };
    const caps = capabilityMap({
      file_download: true,
      file_mkdir: true,
      images: true,
      image_input: true,
      runtime_select: true,
      terminal_basic: true,
      terminal_pty: true,
      skill_inventory: true,
      skill_probe: true,
    }, options);

    expect(caps).toEqual(expect.objectContaining({
      stream_json_input: true,
      file_tree: true,
      file_read: true,
      file_download: false,
      file_mkdir: false,
      images: false,
      image_input: false,
      runtime_select: false,
      terminal_basic: false,
      terminal_pty: false,
      skill_inventory: false,
      skill_probe: false,
    }));
    expect(activeAgentCapabilities(options)).toEqual(expect.arrayContaining(['stream_json_input', 'file_tree', 'file_read']));
    expect(activeAgentCapabilities(options)).not.toEqual(expect.arrayContaining(['file_download', 'terminal_basic']));
  });

  test('sender envelope and runtime manifest advertise platform mode', () => {
    const options = { env: { CHATCC_PLATFORM_PROFILE: NATIVE_WINDOWS_LIMITED_PROFILE } };
    expect(senderEnvelope(options)).toEqual(expect.objectContaining({
      platform_mode: NATIVE_WINDOWS_LIMITED_PROFILE,
      capabilities: expect.not.arrayContaining(['file_download', 'terminal_basic', 'runtime_select']),
    }));
    expect(runtimeManifest({ file_download: true }, options)).toEqual(expect.objectContaining({
      platform_mode: NATIVE_WINDOWS_LIMITED_PROFILE,
      capabilities: expect.objectContaining({ file_download: false }),
    }));
  });

  test('native Windows limited profile allows only Claude Code runtime', () => {
    const options = { env: { CHATCC_PLATFORM_PROFILE: NATIVE_WINDOWS_LIMITED_PROFILE } };
    expect(runtimeAllowed('claude_code', options)).toBe(true);
    expect(runtimeAllowed('codex', options)).toBe(false);
  });
});
