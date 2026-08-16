const { AcpBridge } = require('../acp-bridge');
const { applyPlatformCapabilityPolicy } = require('../platform-profile');

const ACP_V1_CAPABILITIES = Object.freeze({
  streaming: true,
  tools: false,
  files: false,
  file_tree: false,
  file_read: false,
  file_download: false,
  images: false,
  image_input: false,
  terminal: false,
  terminal_basic: false,
  approvals: false,
  selectQuestions: false,
  nativeSessions: false,
  compactContext: false,
  session_resume: false,
  runtime_select: false,
  acp_v1: true,
});

class AcpRuntime {
  constructor(descriptor, options = {}) {
    if (!descriptor?.id || !descriptor?.label || !descriptor?.command) {
      throw new TypeError('ACP runtime descriptor requires id, label, and command.');
    }
    this.descriptor = {
      args: [],
      envKeys: [],
      ...descriptor,
    };
    this.id = this.descriptor.id;
    this.label = this.descriptor.label;
    this.command = this.descriptor.command;
    this._preflightResult = options.preflightResult || {
      ok: false,
      code: 'ACP_RUNTIME_UNVERIFIED',
      message: `${this.label} has not passed ChatCC runtime preflight.`,
    };
  }

  capabilities() {
    return applyPlatformCapabilityPolicy({
      ...ACP_V1_CAPABILITIES,
      session_resume: this._preflightResult?.load_session === true,
    });
  }

  preflight() {
    return { ...this._preflightResult };
  }

  discoverySnapshot() {
    return {
      id: this.id,
      command: this.command,
      commandSource: 'bundled_descriptor',
      resolvedPath: this._preflightResult.resolved_path || '',
      adapterInfo: {
        adapter: 'acp_v1',
        protocolVersion: 1,
      },
    };
  }

  meta() {
    const preflight = this.preflight();
    return {
      id: this.id,
      label: this.label,
      command: this.command,
      version: preflight.version || '',
      adapter: 'acp_v1',
      protocol_version: 1,
      load_session: preflight.load_session === true,
      preflight_ok: preflight.ok === true,
      preflight_error: preflight.ok ? '' : preflight.message,
      capabilities: this.capabilities(),
    };
  }

  createBridge(imClient, options = {}) {
    return new AcpBridge(imClient, {
      ...options,
      descriptor: this.descriptor,
    });
  }
}

module.exports = {
  ACP_V1_CAPABILITIES,
  AcpRuntime,
};
