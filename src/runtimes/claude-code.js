const { execFileSync } = require('child_process');
const os = require('os');
const {
  applyGlmProxyClaudeEnv,
  invalidateGlmProxyClaudeEnvCache,
} = require('../glm-proxy-service');
const { terminalRuntimeCapabilities } = require('../terminal-capabilities');
const {
  discoverCommandCandidates,
  markSelectedCandidates,
  selectCommandCandidate,
} = require('./binary-discovery');
const { runtimeEnvSummary } = require('../runtime-env-diagnostics');
const { applyPlatformCapabilityPolicy } = require('../platform-profile');

const CLAUDE_CODE_RUNTIME_ID = 'claude_code';

const CLAUDE_CODE_CAPABILITIES = {
  streaming: true,
  tools: true,
  files: true,
  file_tree: true,
  file_read: true,
  file_download: true,
  images: true,
  image_input: true,
  terminal: true,
  terminal_basic: true,
  approvals: true,
  selectQuestions: true,
  nativeSessions: true,
  compactContext: true,
  runtime_select: true,
  stream_json_input: true,
  claude_agent_sdk: true,
};

function nodeSupportsClaudeAgentSdk() {
  const major = Number(String(process.versions.node || '0').split('.')[0]);
  return Number.isFinite(major) && major >= 18;
}

function claudeAgentSdkResolvable() {
  try {
    require.resolve('@anthropic-ai/claude-agent-sdk');
    return true;
  } catch {
    return false;
  }
}

function glmProxyEnabledForClaude(home = os.homedir(), env = process.env) {
  const claudeEnv = applyGlmProxyClaudeEnv(env, home);
  return claudeEnv.CHATCC_GLM_PROXY_ENABLED === '1'
    && /^https?:\/\/127\.0\.0\.1:\d+/.test(String(claudeEnv.ANTHROPIC_BASE_URL || ''));
}

function resolveClaudeAdapterKind(env = process.env, home = os.homedir()) {
  return resolveClaudeAdapterInfo(env, home).adapter;
}

function resolveClaudeAdapterInfo(env = process.env, home = os.homedir()) {
  if (glmProxyEnabledForClaude(home, env)) {
    return {
      adapter: 'cli',
      status: 'legacy_fallback',
      reason: 'glm_compat_litellm_requires_cli',
      legacyCli: true,
      deprecated: true,
    };
  }
  const requested = String(env.CHATCC_CLAUDE_ADAPTER || 'auto').toLowerCase();
  if (requested === 'cli' || requested === 'stream-json') {
    return {
      adapter: 'cli',
      status: 'legacy_fallback',
      reason: 'manual_legacy_cli_override',
      legacyCli: true,
      deprecated: true,
    };
  }
  if (requested === 'sdk') {
    return {
      adapter: 'sdk',
      status: 'primary',
      reason: 'manual_sdk_override',
      legacyCli: false,
      deprecated: false,
    };
  }
  if (nodeSupportsClaudeAgentSdk() && claudeAgentSdkResolvable()) {
    return {
      adapter: 'sdk',
      status: 'primary',
      reason: 'sdk_available',
      legacyCli: false,
      deprecated: false,
    };
  }
  return {
    adapter: 'cli',
    status: 'legacy_fallback',
    reason: 'sdk_unavailable',
    legacyCli: true,
    deprecated: true,
  };
}

function discoverClaudeBinaries(env = process.env, options = {}) {
  return discoverCommandCandidates({
    commandName: 'claude',
    env,
    explicitKeys: ['CLAUDE_CODE_BIN'],
    includeVersions: options.includeVersions !== false,
  });
}

function resolveClaudeCommand(env = process.env, options = {}) {
  const { selected, candidates } = selectCommandCandidate(discoverClaudeBinaries(env, options), 'claude', 'path');
  return {
    command: selected.command,
    source: selected.source,
    resolved_path: selected.resolved_path || '',
    binary_candidates: markSelectedCandidates(candidates, selected),
  };
}

class ClaudeCodeRuntime {
  constructor(options = {}) {
    const env = options.env || process.env;
    const discovery = options.discovery || null;
    const resolved = options.command
      ? {
        command: options.command,
        source: 'option',
        resolved_path: options.command,
        binary_candidates: [],
      }
      : discovery
        ? {
          command: discovery.command || 'claude',
          source: discovery.commandSource || 'worker_fallback',
          resolved_path: discovery.resolvedPath || '',
          binary_candidates: discovery.binaryCandidates || [],
        }
        : resolveClaudeCommand(env, { includeVersions: false });
    this.id = CLAUDE_CODE_RUNTIME_ID;
    this.label = 'Claude Code';
    this.command = resolved.command;
    this.commandSource = resolved.source;
    this.binaryCandidates = resolved.binary_candidates || markSelectedCandidates(
      discoverClaudeBinaries(env, { includeVersions: false }),
      resolved
    );
    this.version = options.version || discovery?.preflight?.version || '';
    this.home = options.home || os.homedir();
    this.adapterInfo = options.adapterInfo || discovery?.adapterInfo || resolveClaudeAdapterInfo(env, this.home);
    this.envSummary = discovery?.envSummary || runtimeEnvSummary(env);
    this._preflightResult = options.preflightResult || discovery?.preflight || null;
  }

  capabilities() {
    const adapterInfo = this.adapterInfo;
    return applyPlatformCapabilityPolicy({
      ...CLAUDE_CODE_CAPABILITIES,
      ...terminalRuntimeCapabilities(),
      claude_agent_sdk: adapterInfo.adapter === 'sdk',
      legacy_cli_bridge: adapterInfo.adapter === 'cli',
    });
  }

  refreshMetadata(env = process.env) {
    invalidateGlmProxyClaudeEnvCache(this.home);
    this.adapterInfo = resolveClaudeAdapterInfo(env, this.home);
    this.envSummary = runtimeEnvSummary(env);
    return this.adapterInfo;
  }

  applyDiscovery(discovery = {}) {
    this.command = discovery.command || this.command;
    this.commandSource = discovery.commandSource || this.commandSource;
    this.binaryCandidates = discovery.binaryCandidates || this.binaryCandidates;
    this.adapterInfo = discovery.adapterInfo || this.adapterInfo;
    this.envSummary = discovery.envSummary || this.envSummary;
  }

  discoverySnapshot() {
    return {
      id: this.id,
      command: this.command,
      commandSource: this.commandSource,
      resolvedPath: this.binaryCandidates.find(candidate => candidate.selected)?.resolved_path || '',
      binaryCandidates: this.binaryCandidates,
      adapterInfo: this.adapterInfo,
      envSummary: this.envSummary,
    };
  }

  bridgeCacheKey() {
    const adapter = this.adapterInfo.adapter;
    return `${this.id}:${adapter}`;
  }

  meta() {
    const adapterInfo = this.adapterInfo;
    const preflight = this.preflight();
    return {
      id: this.id,
      label: this.label,
      command: this.command,
      command_source: this.commandSource,
      command_resolved_path: preflight.resolved_path || this.command,
      binary_candidates: this.binaryCandidates,
      version: preflight.version || this.version,
      adapter: adapterInfo.adapter,
      adapter_status: adapterInfo.status,
      adapter_reason: adapterInfo.reason,
      legacy_cli_bridge: adapterInfo.legacyCli,
      legacy_cli_deprecated: adapterInfo.deprecated,
      env_source: this.envSummary.env_source,
      env_file: this.envSummary.env_file,
      provider_env_keys_present: this.envSummary.provider_env_keys_present,
      sensitive_env_keys_present: this.envSummary.sensitive_env_keys_present,
      preflight_ok: preflight.ok,
      preflight_error: preflight.ok ? '' : preflight.message,
      capabilities: this.capabilities(),
    };
  }

  preflight() {
    if (this._preflightResult) {
      if (this._preflightResult.version) this.version = this._preflightResult.version;
      return this._preflightResult;
    }
    try {
      const version = execFileSync(this.command, ['--version'], {
        encoding: 'utf-8',
        stdio: 'pipe',
      }).trim();
      this.version = version;
      this._preflightResult = { ok: true, version, resolved_path: this.command };
      return this._preflightResult;
    } catch (error) {
      this._preflightResult = {
        ok: false,
        message: `Claude CLI not found. Install it first: npm install -g @anthropic-ai/claude-code`,
        error,
      };
      return this._preflightResult;
    }
  }

  createBridge(imClient, options = {}) {
    if (this.adapterInfo.adapter === 'sdk') {
      const { ClaudeSdkBridge } = require('../claude-sdk-bridge');
      return new ClaudeSdkBridge(imClient, options);
    }
    const { ClaudeBridge } = require('../claude-bridge');
    return new ClaudeBridge(imClient, options);
  }
}

module.exports = {
  CLAUDE_CODE_RUNTIME_ID,
  CLAUDE_CODE_CAPABILITIES,
  ClaudeCodeRuntime,
  discoverClaudeBinaries,
  glmProxyEnabledForClaude,
  resolveClaudeCommand,
  resolveClaudeAdapterInfo,
  resolveClaudeAdapterKind,
};
