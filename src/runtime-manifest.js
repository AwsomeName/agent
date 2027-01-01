const os = require('os');
const { getVersion } = require('./version');
const { CURRENT_PROTOCOL_VERSION, MIN_PROTOCOL_VERSION } = require('./constants');
const {
  applyPlatformCapabilityPolicy,
  capabilityEnabled,
  platformModeLabel,
} = require('./platform-profile');

const AGENT_CAPABILITIES = [
  'e2ee_text_fields_v2',
  'e2ee_one_click_enable',
  'stream_json_input',
  'file_tree',
  'file_tree_paging',
  'file_read',
  'file_mkdir',
  'file_download',
  'image_input',
  'runtime_select',
  'terminal_basic',
  'capability_probe',
  'workspace_list',
  'codexhost_threads_v1',
  'skill_inventory',
  'skill_probe',
  'tool_approval_ack',
  'question_answer_ack',
  'question_lifecycle_v1',
];

function capabilityMap(extra = {}, options = {}) {
  const result = {};
  for (const key of AGENT_CAPABILITIES) result[key] = true;
  for (const [key, value] of Object.entries(extra || {})) result[key] = !!value;
  return applyPlatformCapabilityPolicy(result, options);
}

function activeAgentCapabilities(options = {}) {
  const map = capabilityMap({}, options);
  return AGENT_CAPABILITIES.filter(key => capabilityEnabled(key, map, options));
}

function senderEnvelope(options = {}) {
  return {
    kind: 'agent',
    version: getVersion(),
    platform: os.platform(),
    platform_mode: platformModeLabel(options),
    protocol_version: CURRENT_PROTOCOL_VERSION,
    min_protocol_version: MIN_PROTOCOL_VERSION,
    capabilities: activeAgentCapabilities(options),
  };
}

function runtimeManifest(extraCapabilities = {}, options = {}) {
  return {
    kind: 'agent',
    version: getVersion(),
    platform: os.platform(),
    platform_mode: platformModeLabel(options),
    protocol_version: CURRENT_PROTOCOL_VERSION,
    min_protocol_version: MIN_PROTOCOL_VERSION,
    capabilities: capabilityMap(extraCapabilities, options),
  };
}

module.exports = {
  AGENT_CAPABILITIES,
  activeAgentCapabilities,
  capabilityMap,
  senderEnvelope,
  runtimeManifest,
};
