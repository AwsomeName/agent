const ACP_SDK_SPECIFIER = '@agentclientprotocol/sdk';
const ACP_PROTOCOL_VERSION = 1;
const ACP_MIN_NODE_MAJOR = 18;

let sharedSdkPromise = null;

function nodeMajor(version = process.versions.node) {
  const major = Number.parseInt(String(version || '').split('.')[0], 10);
  return Number.isFinite(major) ? major : 0;
}

function acpError(code, message, cause = null) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

function assertAcpNodeVersion(version = process.versions.node) {
  if (nodeMajor(version) < ACP_MIN_NODE_MAJOR) {
    throw acpError(
      'ACP_NODE_VERSION_UNSUPPORTED',
      `ACP requires Node.js ${ACP_MIN_NODE_MAJOR}+; current version is ${version || 'unknown'}.`
    );
  }
}

async function importAndValidateAcpSdk(importer) {
  let sdk;
  try {
    sdk = await importer(ACP_SDK_SPECIFIER);
  } catch (error) {
    throw acpError('ACP_SDK_LOAD_FAILED', 'Failed to load the ACP SDK.', error);
  }
  if (sdk.PROTOCOL_VERSION !== ACP_PROTOCOL_VERSION) {
    throw acpError(
      'ACP_PROTOCOL_MISMATCH',
      `ACP SDK protocol version ${sdk.PROTOCOL_VERSION} is not supported; expected ${ACP_PROTOCOL_VERSION}.`
    );
  }
  return sdk;
}

async function loadAcpSdk(options = {}) {
  assertAcpNodeVersion(options.nodeVersion);
  if (options.importer) return importAndValidateAcpSdk(options.importer);
  if (!sharedSdkPromise) {
    sharedSdkPromise = importAndValidateAcpSdk(specifier => import(specifier))
      .catch((error) => {
        sharedSdkPromise = null;
        throw error;
      });
  }
  return sharedSdkPromise;
}

module.exports = {
  ACP_MIN_NODE_MAJOR,
  ACP_PROTOCOL_VERSION,
  ACP_SDK_SPECIFIER,
  acpError,
  assertAcpNodeVersion,
  loadAcpSdk,
  nodeMajor,
};
