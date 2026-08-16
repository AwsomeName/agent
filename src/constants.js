/**
 * Permission mode identifiers — used in IM protocol between Agent and iOS.
 * Chinese display labels live on the iOS side only.
 */

// Protocol versioning — bump CURRENT when introducing breaking changes.
// MIN is the oldest client/agent version we still support.
const CURRENT_PROTOCOL_VERSION = 2;
const MIN_PROTOCOL_VERSION = 2;

// Default permission modes (sent as default_mode in session settings)
const PERMISSION_MODES = {
  CONFIRM_EVERY: 'confirm_every',     // 每次确认
  AUTO_READ: 'auto_read',            // 自动允许读取
  AUTO_ALL: 'auto_all',              // 自动全部允许
};

// Per-category permission actions (sent as file_read / file_edit / code_exec)
const PERMISSION_ACTIONS = {
  AUTO_ALLOW: 'auto_allow',          // 自动允许
  CONFIRM: 'confirm',                // 需要确认
};

// Map legacy Chinese strings to new identifiers for backward compatibility
const LEGACY_MODE_MAP = {
  '每次确认': PERMISSION_MODES.CONFIRM_EVERY,
  '自动允许读取': PERMISSION_MODES.AUTO_READ,
  '自动全部允许': PERMISSION_MODES.AUTO_ALL,
  '自动允许': PERMISSION_ACTIONS.AUTO_ALLOW,
  '需要确认': PERMISSION_ACTIONS.CONFIRM,
};

/**
 * Normalize a permission value — accepts both new identifiers and legacy Chinese strings.
 * Passes through unknown values (already in new format or custom).
 */
function normalizePermission(value) {
  if (!value) return value;
  return LEGACY_MODE_MAP[value] || value;
}

module.exports = { CURRENT_PROTOCOL_VERSION, MIN_PROTOCOL_VERSION, PERMISSION_MODES, PERMISSION_ACTIONS, LEGACY_MODE_MAP, normalizePermission };
