const os = require('os');
const path = require('path');
const { AcpProcessConnection } = require('../acp/process-launcher');
const { nodeMajor } = require('../acp/sdk');
const { applyPlatformCapabilityPolicy } = require('../platform-profile');
const { AcpRuntime } = require('./acp');
const {
  discoverCommandCandidates,
  markSelectedCandidates,
  selectCommandCandidate,
} = require('./binary-discovery');

function parseVersion(value) {
  const match = String(value || '').match(/(?:^|\s|v)(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?(?:\s|$)/);
  return match ? match.slice(1).map(part => Number.parseInt(part, 10)) : null;
}

function compareVersions(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] || 0) - (right[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function descriptorExtraPaths(descriptor, home) {
  return (descriptor.extraPaths || []).map((entry) => {
    if (typeof entry === 'string') return entry;
    if (entry.homeRelative) {
      return {
        path: path.join(home, entry.homeRelative),
        source: entry.source || 'runtime_home',
      };
    }
    return entry;
  });
}

function discoverDescriptorBinaries(descriptor, env = process.env, options = {}) {
  const home = env.HOME || options.home || os.homedir();
  return discoverCommandCandidates({
    commandName: descriptor.commandName,
    env,
    explicitKeys: descriptor.explicitKeys || [],
    extraPaths: descriptorExtraPaths(descriptor, home),
    versionArgs: descriptor.versionArgs || ['--version'],
    includeVersions: options.includeVersions !== false,
    versionTimeoutMs: descriptor.versionTimeoutMs || 2_000,
    platform: options.platform || process.platform,
  });
}

function resolveDescriptorCommand(descriptor, env = process.env, options = {}) {
  const { selected, candidates } = selectCommandCandidate(
    discoverDescriptorBinaries(descriptor, env, options),
    descriptor.commandName,
    'path'
  );
  return {
    command: selected.command,
    source: selected.source,
    resolved_path: selected.resolved_path || '',
    version: selected.version || '',
    binary_candidates: markSelectedCandidates(candidates, selected),
  };
}

function errorChainText(error) {
  const messages = [];
  let current = error;
  const seen = new Set();
  while (current && !seen.has(current)) {
    seen.add(current);
    if (current.message) messages.push(String(current.message));
    current = current.cause;
  }
  return messages.join(' ');
}

function safeProtocolFailure(descriptor, code) {
  const label = descriptor.label;
  const messages = {
    ACP_BINARY_NOT_FOUND: `${label} CLI could not be started from the resolved path.`,
    ACP_START_FAILED: `${label} ACP failed to start.`,
    ACP_INITIALIZE_TIMEOUT: `${label} ACP initialize timed out.`,
    ACP_SESSION_START_TIMEOUT: `${label} ACP session startup timed out.`,
    ACP_PROTOCOL_MISMATCH: `${label} did not negotiate stable ACP V1.`,
    ACP_PROTOCOL_ERROR: `${label} ACP protocol startup failed.`,
    ACP_SDK_LOAD_FAILED: 'ChatCC could not load its pinned ACP V1 SDK.',
    ACP_PERMISSION_MODE_INVALID: `${label} ACP permission-mode configuration is invalid.`,
    ACP_PERMISSION_MODE_UNSUPPORTED: `${label} ACP does not expose the configured runtime mode.`,
    ACP_PERMISSION_MODE_UNVERIFIED: `${label} ACP did not confirm the configured runtime mode.`,
    ACP_PERMISSION_MODE_TIMEOUT: `${label} ACP runtime-mode setup timed out.`,
  };
  const safeCode = Object.prototype.hasOwnProperty.call(messages, code)
    ? code
    : 'ACP_RUNTIME_UNAVAILABLE';
  return {
    code: safeCode,
    message: messages[safeCode] || `${label} ACP is currently unavailable.`,
  };
}

function platformVerified(descriptor, platform, arch) {
  return (descriptor.verifiedPlatforms || []).some(item => (
    item.platform === platform && (!item.arch || item.arch === arch)
  ));
}

class DescriptorAcpRuntime extends AcpRuntime {
  constructor(runtimeDescriptor, options = {}) {
    if (!runtimeDescriptor?.id || !runtimeDescriptor?.label || !runtimeDescriptor?.commandName) {
      throw new TypeError('Built-in ACP descriptor requires id, label, and commandName.');
    }
    const env = options.env || process.env;
    const discovery = options.discovery || null;
    const resolved = options.command
      ? {
        command: options.command,
        source: 'option',
        resolved_path: options.command,
        version: options.version || '',
        binary_candidates: [],
      }
      : discovery
        ? {
          command: discovery.command || runtimeDescriptor.commandName,
          source: discovery.commandSource || 'utility_worker',
          resolved_path: discovery.resolvedPath || '',
          version: options.version || discovery.preflight?.version || discovery.metadata?.version || '',
          binary_candidates: discovery.binaryCandidates || [],
        }
        : resolveDescriptorCommand(runtimeDescriptor, env, {
          includeVersions: true,
          platform: options.platform,
          home: options.home,
        });
    const descriptor = {
      id: runtimeDescriptor.id,
      label: runtimeDescriptor.label,
      command: resolved.command,
      args: [...(runtimeDescriptor.args || [])],
      envKeys: [...(runtimeDescriptor.envKeys || [])],
      ...(runtimeDescriptor.permissionMode
        ? { permissionMode: { ...runtimeDescriptor.permissionMode } }
        : {}),
    };
    super(descriptor, {
      preflightResult: options.preflightResult || discovery?.preflight,
    });
    this.runtimeDescriptor = runtimeDescriptor;
    this.commandSource = resolved.source;
    this.resolvedPath = resolved.resolved_path;
    this.binaryCandidates = resolved.binary_candidates;
    this.version = resolved.version;
    this.platform = options.platform || process.platform;
    this.arch = options.arch || process.arch;
    this.nodeVersion = options.nodeVersion || process.versions.node;
    this._connectionFactory = options.connectionFactory
      || ((processDescriptor, connectionOptions) => (
        new AcpProcessConnection(processDescriptor, connectionOptions)
      ));
    this._preflightResult = options.preflightResult || discovery?.preflight || null;
  }

  _staticPreflight() {
    const descriptor = this.runtimeDescriptor;
    if (nodeMajor(this.nodeVersion) < 18) {
      return {
        ok: false,
        code: 'ACP_NODE_VERSION_UNSUPPORTED',
        level: 'static',
        version: this.version,
        resolved_path: this.resolvedPath,
        message: `${descriptor.label} ACP requires Node.js 18+; current version is ${this.nodeVersion || 'unknown'}.`,
      };
    }
    if (!platformVerified(descriptor, this.platform, this.arch)) {
      return {
        ok: false,
        code: 'ACP_PLATFORM_UNVERIFIED',
        level: 'static',
        version: this.version,
        resolved_path: this.resolvedPath,
        message: `${descriptor.label} ACP is not verified on ${this.platform}/${this.arch}.`,
      };
    }
    if (!this.resolvedPath) {
      return {
        ok: false,
        code: 'ACP_BINARY_NOT_FOUND',
        level: 'static',
        version: '',
        resolved_path: '',
        message: `${descriptor.label} CLI was not found. Install and log in to it, or set ${descriptor.explicitKeys?.[0] || 'the descriptor binary override'}.`,
      };
    }
    const parsedVersion = parseVersion(this.version);
    if (!parsedVersion) {
      return {
        ok: false,
        code: 'ACP_VERSION_UNVERIFIED',
        level: 'static',
        version: this.version,
        resolved_path: this.resolvedPath,
        message: `${descriptor.label} returned an unrecognized CLI version.`,
      };
    }
    if (descriptor.minimumVersion) {
      const minimumVersion = parseVersion(descriptor.minimumVersion);
      if (!minimumVersion || compareVersions(parsedVersion, minimumVersion) < 0) {
        return {
          ok: false,
          code: 'ACP_VERSION_UNSUPPORTED',
          level: 'static',
          version: this.version,
          resolved_path: this.resolvedPath,
          message: `${descriptor.label} ${descriptor.minimumVersion}+ is required; found ${this.version || 'an unknown version'}.`,
        };
      }
    }
    return {
      ok: true,
      code: '',
      level: 'static',
      version: this.version,
      resolved_path: this.resolvedPath,
      message: '',
    };
  }

  preflight() {
    return { ...(this._preflightResult || this._staticPreflight()) };
  }

  capabilities() {
    return applyPlatformCapabilityPolicy({
      ...super.capabilities(),
      runtime_select: true,
      tools: true,
      approvals: true,
    }, { platform: this.platform });
  }

  async protocolPreflight(options = {}) {
    const descriptor = this.runtimeDescriptor;
    const staticResult = this._staticPreflight();
    if (!staticResult.ok) {
      this._preflightResult = staticResult;
      return { ...staticResult };
    }

    const connection = (options.connectionFactory || this._connectionFactory)(this.descriptor, {
      nodeVersion: this.nodeVersion,
      initializeTimeoutMs: options.initializeTimeoutMs || 5_000,
      sessionStartTimeoutMs: options.sessionStartTimeoutMs || options.initializeTimeoutMs || 5_000,
    });
    try {
      const started = await connection.start({ cwd: options.cwd || os.tmpdir() });
      const result = {
        ...staticResult,
        ok: true,
        code: '',
        level: 'acp_session_new',
        protocol_version: started.initialize?.protocolVersion || 0,
        runtime_session_created: !!started.sessionId,
        load_session: started.initialize?.agentCapabilities?.loadSession === true,
        auth_method_count: Array.isArray(started.initialize?.authMethods)
          ? started.initialize.authMethods.length
          : 0,
      };
      this._preflightResult = result;
      return { ...result };
    } catch (error) {
      const authRequired = /\b(auth|authentication|login|log in|logged in)\b|登录/i.test(errorChainText(error));
      const failure = safeProtocolFailure(descriptor, error.code);
      const result = {
        ...staticResult,
        ok: false,
        code: authRequired ? 'ACP_AUTH_REQUIRED' : failure.code,
        level: 'acp_session_new',
        message: authRequired
          ? `${descriptor.label} is not logged in for the operating-system user running ChatCC Agent.`
          : failure.message,
      };
      this._preflightResult = result;
      return { ...result };
    } finally {
      await connection.close().catch(() => {});
    }
  }

  discoverySnapshot() {
    return {
      id: this.id,
      command: this.command,
      commandSource: this.commandSource,
      resolvedPath: this.resolvedPath,
      binaryCandidates: this.binaryCandidates,
      selectable: true,
      adapterInfo: {
        adapter: 'acp_v1',
        protocolVersion: 1,
        serveArgs: [...this.descriptor.args],
      },
    };
  }

  meta() {
    const preflight = this.preflight();
    return {
      ...super.meta(),
      command_source: this.commandSource,
      command_resolved_path: preflight.resolved_path || this.resolvedPath,
      binary_candidates: this.binaryCandidates,
      version: preflight.version || this.version,
      selectable: true,
      adapter_status: preflight.ok ? 'available' : 'unavailable',
      adapter_reason: preflight.ok
        ? `${this.id}_acp_v1_available`
        : (preflight.code || `${this.id}_acp_unavailable`),
      runtime_kind: this.runtimeDescriptor.runtimeKind || 'acp_native',
      permission_model: 'runtime_default_with_once_when_requested',
      warning: this.runtimeDescriptor.warning
        || `${this.label} uses its own default tool permission behavior. ChatCC handles one-time decisions only when the runtime requests permission.`,
    };
  }
}

module.exports = {
  DescriptorAcpRuntime,
  compareVersions,
  discoverDescriptorBinaries,
  parseVersion,
  resolveDescriptorCommand,
};
