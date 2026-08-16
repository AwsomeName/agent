const {
  ACP_RUNTIME_IDS,
  getAcpRuntimeDescriptor,
} = require('./acp-catalog');
const {
  DescriptorAcpRuntime,
  compareVersions,
  discoverDescriptorBinaries,
  parseVersion,
  resolveDescriptorCommand,
} = require('./acp-descriptor');

const KIMI_CODE_RUNTIME_ID = ACP_RUNTIME_IDS.KIMI_CODE;
const KIMI_MIN_VERSION = getAcpRuntimeDescriptor(KIMI_CODE_RUNTIME_ID).minimumVersion;

class KimiCodeRuntime extends DescriptorAcpRuntime {
  constructor(options = {}) {
    super(getAcpRuntimeDescriptor(KIMI_CODE_RUNTIME_ID), options);
  }
}

function discoverKimiBinaries(env = process.env, options = {}) {
  return discoverDescriptorBinaries(getAcpRuntimeDescriptor(KIMI_CODE_RUNTIME_ID), env, options);
}

function resolveKimiRuntimeCommand(env = process.env, options = {}) {
  return resolveDescriptorCommand(getAcpRuntimeDescriptor(KIMI_CODE_RUNTIME_ID), env, options);
}

module.exports = {
  KIMI_CODE_RUNTIME_ID,
  KIMI_MIN_VERSION,
  KimiCodeRuntime,
  compareVersions,
  discoverKimiBinaries,
  parseKimiVersion: parseVersion,
  resolveKimiRuntimeCommand,
};
