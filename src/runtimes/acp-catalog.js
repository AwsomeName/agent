const { DescriptorAcpRuntime } = require('./acp-descriptor');

const ACP_RUNTIME_IDS = Object.freeze({
  KIMI_CODE: 'kimi_code',
  QWEN_CODE: 'qwen_code',
  CODEBUDDY_CODE: 'codebuddy_code',
  GEMINI_CLI: 'gemini_cli',
  OPENCODE: 'opencode',
  CURSOR_AGENT: 'cursor_agent',
  GITHUB_COPILOT: 'github_copilot',
  GOOSE: 'goose',
  MISTRAL_VIBE: 'mistral_vibe',
  QODER_CLI: 'qoder_cli',
  DEEPAGENTS: 'deepagents',
});

const MACOS_ARM64 = Object.freeze([{ platform: 'darwin', arch: 'arm64' }]);

const BUILTIN_ACP_DESCRIPTORS = Object.freeze([
  Object.freeze({
    id: ACP_RUNTIME_IDS.KIMI_CODE,
    label: 'Kimi Code',
    commandName: 'kimi',
    args: ['acp'],
    explicitKeys: ['CHATCC_KIMI_BIN'],
    envKeys: ['KIMI_CODE_HOME'],
    extraPaths: [{ homeRelative: '.kimi-code/bin/kimi', source: 'kimi_code_home' }],
    minimumVersion: '0.31.1',
    verifiedPlatforms: MACOS_ARM64,
    permissionMode: { configId: 'mode', manualValue: 'default' },
    warning: 'Kimi Code uses its own default tool permission behavior. ChatCC handles one-time decisions only when Kimi requests permission.',
  }),
  Object.freeze({
    id: ACP_RUNTIME_IDS.QWEN_CODE,
    label: 'Qwen Code',
    commandName: 'qwen',
    args: ['--acp'],
    explicitKeys: ['CHATCC_QWEN_BIN'],
    verifiedPlatforms: MACOS_ARM64,
  }),
  Object.freeze({
    id: ACP_RUNTIME_IDS.CODEBUDDY_CODE,
    label: 'CodeBuddy Code',
    commandName: 'codebuddy',
    args: ['--acp'],
    explicitKeys: ['CHATCC_CODEBUDDY_BIN'],
    verifiedPlatforms: MACOS_ARM64,
  }),
  Object.freeze({
    id: ACP_RUNTIME_IDS.GEMINI_CLI,
    label: 'Gemini CLI',
    commandName: 'gemini',
    args: ['--acp'],
    explicitKeys: ['CHATCC_GEMINI_BIN'],
    verifiedPlatforms: MACOS_ARM64,
  }),
  Object.freeze({
    id: ACP_RUNTIME_IDS.OPENCODE,
    label: 'OpenCode',
    commandName: 'opencode',
    args: ['acp'],
    explicitKeys: ['CHATCC_OPENCODE_BIN'],
    verifiedPlatforms: MACOS_ARM64,
  }),
  Object.freeze({
    id: ACP_RUNTIME_IDS.CURSOR_AGENT,
    label: 'Cursor Agent',
    commandName: 'cursor-agent',
    args: ['acp'],
    explicitKeys: ['CHATCC_CURSOR_AGENT_BIN'],
    extraPaths: [{ homeRelative: '.local/bin/cursor-agent', source: 'cursor_agent_home' }],
    verifiedPlatforms: MACOS_ARM64,
  }),
  Object.freeze({
    id: ACP_RUNTIME_IDS.GITHUB_COPILOT,
    label: 'GitHub Copilot',
    commandName: 'copilot',
    args: ['--acp'],
    explicitKeys: ['CHATCC_GITHUB_COPILOT_BIN'],
    verifiedPlatforms: MACOS_ARM64,
  }),
  Object.freeze({
    id: ACP_RUNTIME_IDS.GOOSE,
    label: 'goose',
    commandName: 'goose',
    args: ['acp'],
    explicitKeys: ['CHATCC_GOOSE_BIN'],
    extraPaths: [{ homeRelative: '.local/bin/goose', source: 'goose_home' }],
    verifiedPlatforms: MACOS_ARM64,
  }),
  Object.freeze({
    id: ACP_RUNTIME_IDS.MISTRAL_VIBE,
    label: 'Mistral Vibe',
    commandName: 'vibe-acp',
    args: [],
    explicitKeys: ['CHATCC_MISTRAL_VIBE_BIN'],
    extraPaths: [{ homeRelative: '.local/bin/vibe-acp', source: 'mistral_vibe_home' }],
    verifiedPlatforms: MACOS_ARM64,
  }),
  Object.freeze({
    id: ACP_RUNTIME_IDS.QODER_CLI,
    label: 'Qoder CLI',
    commandName: 'qodercli',
    args: ['--acp'],
    explicitKeys: ['CHATCC_QODER_BIN'],
    verifiedPlatforms: MACOS_ARM64,
  }),
  Object.freeze({
    id: ACP_RUNTIME_IDS.DEEPAGENTS,
    label: 'DeepAgents',
    commandName: 'deepagents-acp',
    args: [],
    explicitKeys: ['CHATCC_DEEPAGENTS_BIN'],
    verifiedPlatforms: MACOS_ARM64,
  }),
]);

const ACP_DESCRIPTOR_BY_ID = new Map(BUILTIN_ACP_DESCRIPTORS.map(item => [item.id, item]));

function acpRuntimeIDs() {
  return BUILTIN_ACP_DESCRIPTORS.map(item => item.id);
}

function getAcpRuntimeDescriptor(runtimeID) {
  return ACP_DESCRIPTOR_BY_ID.get(runtimeID) || null;
}

function createDescriptorAcpRuntime(runtimeID, options = {}) {
  const descriptor = getAcpRuntimeDescriptor(runtimeID);
  if (!descriptor) throw new Error(`Unsupported ACP runtime: ${runtimeID}`);
  return new DescriptorAcpRuntime(descriptor, options);
}

module.exports = {
  ACP_RUNTIME_IDS,
  BUILTIN_ACP_DESCRIPTORS,
  acpRuntimeIDs,
  createDescriptorAcpRuntime,
  getAcpRuntimeDescriptor,
};
