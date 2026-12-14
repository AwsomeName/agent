const {
  PERMISSION_ACTIONS,
  PERMISSION_MODES,
  normalizePermission,
} = require('./constants');

const RUNTIME_DEFAULT = 'runtime_default';

const CATEGORY_RULES = Object.freeze({
  fileRead: Object.freeze(['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch']),
  fileEdit: Object.freeze(['Write', 'Edit', 'MultiEdit']),
  codeExec: Object.freeze(['Bash(*)']),
});

const VALID_MODES = new Set(Object.values(PERMISSION_MODES));
const VALID_ACTIONS = new Set(Object.values(PERMISSION_ACTIONS));

function runtimeDefaultPermissions() {
  return {
    defaultMode: RUNTIME_DEFAULT,
    fileRead: PERMISSION_ACTIONS.CONFIRM,
    fileEdit: PERMISSION_ACTIONS.CONFIRM,
    codeExec: PERMISSION_ACTIONS.CONFIRM,
  };
}

function normalizeAction(value, fallback) {
  const normalized = normalizePermission(value);
  return VALID_ACTIONS.has(normalized) ? normalized : fallback;
}

function buildPermissions(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return runtimeDefaultPermissions();
  }
  const defaultMode = normalizePermission(data.default_mode ?? data.defaultMode);
  if (!VALID_MODES.has(defaultMode)) return runtimeDefaultPermissions();

  const defaultAction = defaultMode === PERMISSION_MODES.AUTO_ALL
    ? PERMISSION_ACTIONS.AUTO_ALLOW
    : PERMISSION_ACTIONS.CONFIRM;
  const fileReadDefault = defaultMode === PERMISSION_MODES.AUTO_READ
    ? PERMISSION_ACTIONS.AUTO_ALLOW
    : defaultAction;
  return {
    defaultMode,
    fileRead: normalizeAction(data.file_read ?? data.fileRead, fileReadDefault),
    fileEdit: normalizeAction(data.file_edit ?? data.fileEdit, defaultAction),
    codeExec: normalizeAction(data.code_exec ?? data.codeExec, defaultAction),
  };
}

function buildClaudePermissionProfile(permissions) {
  const normalized = buildPermissions(permissions);
  if (normalized.defaultMode === RUNTIME_DEFAULT) {
    return {
      permissions: normalized,
      permissionMode: 'default',
      allowDangerouslySkipPermissions: false,
      settings: undefined,
    };
  }
  if (normalized.defaultMode === PERMISSION_MODES.AUTO_ALL) {
    return {
      permissions: normalized,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      settings: { permissions: { defaultMode: 'bypassPermissions' } },
    };
  }

  const allow = [];
  const ask = [];
  for (const [category, rules] of Object.entries(CATEGORY_RULES)) {
    (normalized[category] === PERMISSION_ACTIONS.AUTO_ALLOW ? allow : ask).push(...rules);
  }
  return {
    permissions: normalized,
    permissionMode: 'default',
    allowDangerouslySkipPermissions: false,
    settings: { permissions: { allow, ask, defaultMode: 'default' } },
  };
}

function buildRuntimePermissionProfile(permissions, runtimeID = '') {
  const id = String(runtimeID || '').toLowerCase();
  if (!id || id.includes('claude')) return buildClaudePermissionProfile(permissions);
  return { permissions: buildPermissions(permissions) };
}

module.exports = {
  CATEGORY_RULES,
  RUNTIME_DEFAULT,
  buildClaudePermissionProfile,
  buildPermissions,
  buildRuntimePermissionProfile,
  runtimeDefaultPermissions,
};
