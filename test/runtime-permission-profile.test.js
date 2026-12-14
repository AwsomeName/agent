const {
  RUNTIME_DEFAULT,
  buildPermissions,
  buildRuntimePermissionProfile,
} = require('../src/runtime-permission-profile');
const { PERMISSION_ACTIONS, PERMISSION_MODES } = require('../src/constants');

describe('runtime permission profile', () => {
  test('missing or malformed App settings defer to the Runtime', () => {
    for (const value of [undefined, null, [], {}, { default_mode: 'unknown' }]) {
      expect(buildPermissions(value)).toEqual({
        defaultMode: RUNTIME_DEFAULT,
        fileRead: PERMISSION_ACTIONS.CONFIRM,
        fileEdit: PERMISSION_ACTIONS.CONFIRM,
        codeExec: PERMISSION_ACTIONS.CONFIRM,
      });
    }
  });

  test('auto_read becomes Runtime-native allow and ask rules', () => {
    const profile = buildRuntimePermissionProfile({ default_mode: PERMISSION_MODES.AUTO_READ }, 'claude-code-sdk');
    expect(profile.permissionMode).toBe('default');
    expect(profile.allowDangerouslySkipPermissions).toBe(false);
    expect(profile.settings.permissions.allow).toEqual(expect.arrayContaining(['Read', 'Glob', 'Grep']));
    expect(profile.settings.permissions.ask).toEqual(expect.arrayContaining(['Write', 'Edit', 'Bash(*)']));
  });

  test('auto_all selects the Runtime bypass mode without per-call Agent decisions', () => {
    const profile = buildRuntimePermissionProfile({ default_mode: PERMISSION_MODES.AUTO_ALL }, 'claude-code-sdk');
    expect(profile.permissionMode).toBe('bypassPermissions');
    expect(profile.allowDangerouslySkipPermissions).toBe(true);
    expect(profile.settings.permissions.defaultMode).toBe('bypassPermissions');
  });

  test('runtime default supplies no overriding Claude settings', () => {
    const profile = buildRuntimePermissionProfile(undefined, 'claude-code-sdk');
    expect(profile.permissions.defaultMode).toBe(RUNTIME_DEFAULT);
    expect(profile.permissionMode).toBe('default');
    expect(profile.settings).toBeUndefined();
  });
});
