const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  discoverCommandCandidates,
  markSelectedCandidates,
  selectCommandCandidate,
} = require('./binary-discovery');
const { runtimeEnvSummary } = require('../runtime-env-diagnostics');

const CODEX_RUNTIME_ID = 'codex';
const CODEX_CLI_SANDBOX_RUNTIME_ID = 'codex_cli_sandbox';
const CODEX_CLI_DIRECT_RUNTIME_ID = 'codex_cli_direct';
const CODEX_DESKTOP_RUNTIME_ID = 'codex_desktop';
const DEFAULT_CODEX_MODEL = 'gpt-5.5';
const SAFE_CODEX_SANDBOX = 'read-only';
const DIRECT_CODEX_SANDBOX = 'danger-full-access';

const CODEX_CAPABILITIES = {
  streaming: true,
  tools: false,
  files: true,
  file_tree: true,
  file_read: true,
  file_download: true,
  images: true,
  image_input: true,
  terminal: false,
  terminal_basic: false,
  approvals: false,
  selectQuestions: false,
  // Codex has native resume IDs, but the App only has a Claude-specific
  // native session list protocol today. Do not expose this until the protocol
  // is generalized to runtime_session_list_request.
  nativeSessions: false,
  compactContext: false,
  runtime_select: true,
  codex_exec_json: true,
  codex_command_events: true,
  codex_file_change_events: true,
  codex_sandbox_only: true,
};

function resolveCodexModel(env = process.env) {
  return env.CHATCC_CODEX_MODEL || env.CODEX_MODEL || DEFAULT_CODEX_MODEL;
}

function codexHome(env = process.env) {
  return env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
}

function codexConfigPath(env = process.env) {
  return path.join(codexHome(env), 'config.toml');
}

function tomlStringValue(contents, key) {
  for (const line of String(contents || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) continue;
    const index = trimmed.indexOf('=');
    if (index < 0) continue;
    const lineKey = trimmed.slice(0, index).trim();
    if (lineKey !== key) continue;
    const raw = trimmed.slice(index + 1).split(/\s+#/)[0].trim();
    const quoted = raw.match(/^["'](.*)["']$/);
    return (quoted ? quoted[1] : raw).trim();
  }
  return '';
}

function readCodexConfigSummary(env = process.env) {
  const configPath = codexConfigPath(env);
  let contents = '';
  try {
    contents = fs.readFileSync(configPath, 'utf-8');
  } catch {
    return {
      config_path: configPath,
      config_exists: false,
      config_model: '',
      config_model_provider: '',
      config_sandbox: '',
    };
  }
  return {
    config_path: configPath,
    config_exists: true,
    config_model: tomlStringValue(contents, 'model'),
    config_model_provider: tomlStringValue(contents, 'model_provider'),
    config_sandbox: tomlStringValue(contents, 'sandbox_mode'),
  };
}

function resolveCodexSandbox(requestedSandbox = SAFE_CODEX_SANDBOX, env = process.env) {
  const requested = requestedSandbox || SAFE_CODEX_SANDBOX;
  const unsafeSandboxAllowed = env.CHATCC_CODEX_ALLOW_UNSAFE_SANDBOX === '1';
  const sandbox = requested === SAFE_CODEX_SANDBOX || unsafeSandboxAllowed
    ? requested
    : SAFE_CODEX_SANDBOX;
  return {
    sandbox,
    requested_sandbox: requested,
    unsafe_sandbox_allowed: unsafeSandboxAllowed,
    sandbox_blocked: requested !== SAFE_CODEX_SANDBOX && sandbox === SAFE_CODEX_SANDBOX,
  };
}

function resolveCodexSettings(env = process.env) {
  const config = readCodexConfigSummary(env);
  const envSummary = runtimeEnvSummary(env);
  const sandboxResolution = resolveCodexSandbox(env.CHATCC_CODEX_SANDBOX || SAFE_CODEX_SANDBOX, env);
  const requestedSandbox = sandboxResolution.requested_sandbox;
  const effectiveSandbox = sandboxResolution.sandbox;
  const modelSource = env.CHATCC_CODEX_MODEL
    ? 'CHATCC_CODEX_MODEL'
    : env.CODEX_MODEL
      ? 'CODEX_MODEL'
      : 'agent_default';
  const sandboxSource = env.CHATCC_CODEX_SANDBOX
    ? effectiveSandbox === requestedSandbox
      ? 'CHATCC_CODEX_SANDBOX'
      : 'agent_safety_override'
    : 'agent_default';
  const effectiveModel = resolveCodexModel(env);
  const warnings = [];
  if (config.config_model && config.config_model !== effectiveModel) {
    warnings.push('config_model_overridden_by_agent');
  }
  if (config.config_sandbox && config.config_sandbox !== effectiveSandbox) {
    warnings.push('config_sandbox_overridden_by_agent');
  }
  if (sandboxResolution.sandbox_blocked) {
    warnings.push('unsafe_sandbox_blocked_by_agent');
  } else if (requestedSandbox !== SAFE_CODEX_SANDBOX && sandboxResolution.unsafe_sandbox_allowed) {
    warnings.push('unsafe_sandbox_explicitly_enabled_no_app_approval');
  }
  return {
    ...config,
    model: effectiveModel,
    model_source: modelSource,
    model_provider: config.config_model_provider || '',
    sandbox: effectiveSandbox,
    requested_sandbox: requestedSandbox,
    sandbox_source: sandboxSource,
    profile: env.CHATCC_CODEX_PROFILE || '',
    unsafe_sandbox_allowed: sandboxResolution.unsafe_sandbox_allowed,
    ...envSummary,
    warnings,
  };
}

function bundledCodexCandidates(env = process.env) {
  const home = env.HOME || os.homedir();
  return [
    { path: '/Applications/Codex.app/Contents/Resources/codex', source: 'codex_app_bundle' },
    { path: path.join(home, 'Applications/Codex.app/Contents/Resources/codex'), source: 'codex_app_bundle' },
  ];
}

function isCodexDesktopCandidate(candidate = {}) {
  return candidate.source === 'codex_app_bundle'
    || String(candidate.command || candidate.path || '').includes('Codex.app/Contents/Resources/codex');
}

function discoverCodexBinaries(env = process.env, options = {}) {
  return discoverCommandCandidates({
    commandName: 'codex',
    env,
    explicitKeys: ['CHATCC_CODEX_BIN', 'CODEX_BIN'],
    extraPaths: bundledCodexCandidates(env),
    includeVersions: options.includeVersions !== false,
  });
}

function resolveCodexCommand(env = process.env, options = {}) {
  const { selected, candidates } = selectCommandCandidate(discoverCodexBinaries(env, options), 'codex', 'path');
  return {
    command: selected.command,
    source: selected.source,
    resolved_path: selected.resolved_path || '',
    binary_candidates: markSelectedCandidates(candidates, selected),
  };
}

function resolveCodexDesktopCommand(env = process.env, options = {}) {
  const candidates = discoverCodexBinaries(env, options);
  const desktopCandidates = candidates.filter(isCodexDesktopCandidate);
  const selected = desktopCandidates.find(candidate => candidate.executable) || desktopCandidates[0] || {
    command: '/Applications/Codex.app/Contents/Resources/codex',
    source: 'codex_app_bundle',
    explicit: false,
    executable: false,
    resolved_path: '',
    version: '',
    error: 'Codex.app bundled CLI not found',
  };
  return {
    command: selected.command,
    source: selected.source,
    resolved_path: selected.resolved_path || '',
    binary_candidates: markSelectedCandidates(desktopCandidates.length ? desktopCandidates : [selected], selected),
  };
}

function codexRuntimeVariant(runtimeID = CODEX_RUNTIME_ID) {
  switch (runtimeID) {
    case CODEX_CLI_SANDBOX_RUNTIME_ID:
      return {
        id: CODEX_CLI_SANDBOX_RUNTIME_ID,
        label: 'Codex CLI - Sandbox',
        runtime_kind: 'codex_cli',
        cli_mode: 'sandbox',
        sandbox: SAFE_CODEX_SANDBOX,
        allowUnsafeSandbox: false,
        safety_policy: 'read_only_sandbox_no_app_approval',
        permission_model: 'sandbox_only',
        warning: 'Linux sandbox may fail if bwrap/namespace is unavailable.',
      };
    case CODEX_CLI_DIRECT_RUNTIME_ID:
      return {
        id: CODEX_CLI_DIRECT_RUNTIME_ID,
        label: 'Codex CLI - Direct',
        runtime_kind: 'codex_cli',
        cli_mode: 'direct',
        sandbox: DIRECT_CODEX_SANDBOX,
        allowUnsafeSandbox: true,
        safety_policy: 'trusted_host_direct_no_app_approval',
        permission_model: 'host_direct',
        warning: 'Trusted host only. Codex can execute commands in the project directory.',
      };
    case CODEX_DESKTOP_RUNTIME_ID:
      return {
        id: CODEX_DESKTOP_RUNTIME_ID,
        label: 'Codex Desktop',
        runtime_kind: 'codex_desktop',
        cli_mode: 'managed_by_desktop',
        sandbox: SAFE_CODEX_SANDBOX,
        allowUnsafeSandbox: false,
        safety_policy: 'codex_desktop_runtime_managed',
        permission_model: 'desktop_managed',
        warning: '',
      };
    case CODEX_RUNTIME_ID:
    default:
      return {
        id: CODEX_RUNTIME_ID,
        label: 'Codex',
        runtime_kind: 'codex_cli',
        cli_mode: 'legacy_sandbox',
        sandbox: null,
        allowUnsafeSandbox: false,
        safety_policy: 'read_only_sandbox_no_app_approval',
        permission_model: 'sandbox_only',
        warning: 'Legacy Codex runtime alias. Prefer codex_cli_sandbox or codex_cli_direct for new sessions.',
        legacy_alias: true,
      };
  }
}

function codexRuntimeIDs() {
  return [
    CODEX_RUNTIME_ID,
    CODEX_CLI_SANDBOX_RUNTIME_ID,
    CODEX_CLI_DIRECT_RUNTIME_ID,
    CODEX_DESKTOP_RUNTIME_ID,
  ];
}

class CodexRuntime {
  constructor(options = {}) {
    const env = options.env || process.env;
    const discovery = options.discovery || null;
    const variant = codexRuntimeVariant(options.id || options.runtimeID || CODEX_RUNTIME_ID);
    const resolved = options.command
      ? { command: options.command, source: 'option' }
      : discovery
        ? {
          command: discovery.command || (variant.id === CODEX_DESKTOP_RUNTIME_ID
            ? '/Applications/Codex.app/Contents/Resources/codex'
            : 'codex'),
          source: discovery.commandSource || 'worker_fallback',
          resolved_path: discovery.resolvedPath || '',
          binary_candidates: discovery.binaryCandidates || [],
        }
      : variant.id === CODEX_DESKTOP_RUNTIME_ID
        ? resolveCodexDesktopCommand(env, { includeVersions: false })
      : resolveCodexCommand(env, { includeVersions: false });
    const settings = discovery?.settings || resolveCodexSettings(env);
    this.id = variant.id;
    this.label = options.label || variant.label;
    this.variant = variant;
    this.command = resolved.command;
    this.commandSource = resolved.source;
    this.binaryCandidates = resolved.binary_candidates || markSelectedCandidates(
      discoverCodexBinaries(env, { includeVersions: false }),
      resolved
    );
    this.version = options.version || discovery?.preflight?.version || '';
    this.settings = settings;
    this.model = options.model || settings.model;
    this.sandbox = options.sandbox || variant.sandbox || settings.sandbox;
    this.allowUnsafeSandbox = options.allowUnsafeSandbox ?? variant.allowUnsafeSandbox;
    this._preflightResult = options.preflightResult || discovery?.preflight || null;
  }

  capabilities() {
    return { ...CODEX_CAPABILITIES };
  }

  applyDiscovery(discovery = {}) {
    this.command = discovery.command || this.command;
    this.commandSource = discovery.commandSource || this.commandSource;
    this.binaryCandidates = discovery.binaryCandidates || this.binaryCandidates;
    if (discovery.settings) {
      this.settings = discovery.settings;
      this.model = this.settings.model || this.model;
      if (!this.variant.sandbox) this.sandbox = this.settings.sandbox || this.sandbox;
    }
  }

  discoverySnapshot() {
    return {
      id: this.id,
      command: this.command,
      commandSource: this.commandSource,
      resolvedPath: this.binaryCandidates.find(candidate => candidate.selected)?.resolved_path || '',
      binaryCandidates: this.binaryCandidates,
      settings: this.settings,
    };
  }

  meta() {
    const preflight = this.preflight();
    const settingWarnings = [...(this.settings.warnings || [])];
    const configSandboxWarningIndex = settingWarnings.indexOf('config_sandbox_overridden_by_agent');
    if (configSandboxWarningIndex >= 0 && this.settings.config_sandbox === this.sandbox) {
      settingWarnings.splice(configSandboxWarningIndex, 1);
    }
    return {
      id: this.id,
      label: this.label,
      command: this.command,
      command_source: this.commandSource,
      command_resolved_path: preflight.resolved_path || this.command,
      binary_candidates: this.binaryCandidates,
      version: preflight.version || this.version || '',
      adapter: 'cli_jsonl',
      adapter_status: preflight.ok ? 'available' : 'unavailable',
      adapter_reason: preflight.ok ? 'codex_cli_available' : 'codex_cli_unavailable',
      base_runtime: CODEX_RUNTIME_ID,
      runtime_kind: this.variant.runtime_kind,
      cli_mode: this.variant.cli_mode,
      model: this.model,
      model_source: this.settings.model_source,
      model_provider: this.settings.model_provider,
      sandbox: this.sandbox,
      sandbox_source: this.variant.sandbox ? `runtime:${this.id}` : this.settings.sandbox_source,
      requested_sandbox: this.variant.sandbox || this.settings.requested_sandbox,
      unsafe_sandbox_allowed: !!this.allowUnsafeSandbox,
      safety_policy: this.variant.safety_policy,
      permission_model: this.variant.permission_model,
      approval_mode: 'unsupported',
      command_policy: 'codex_runtime_event_observed_only',
      file_change_policy: 'codex_runtime_event_observed_only',
      profile: this.settings.profile,
      config_path: this.settings.config_path,
      config_exists: this.settings.config_exists,
      config_model: this.settings.config_model,
      config_model_provider: this.settings.config_model_provider,
      config_sandbox: this.settings.config_sandbox,
      warning: this.variant.warning,
      legacy_alias: !!this.variant.legacy_alias,
      env_source: this.settings.env_source,
      env_file: this.settings.env_file,
      provider_env_keys_present: this.settings.provider_env_keys_present,
      sensitive_env_keys_present: this.settings.sensitive_env_keys_present,
      setting_warnings: settingWarnings,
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
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      }).trim();
      this.version = version;
      this._preflightResult = { ok: true, version, resolved_path: this.command };
      return this._preflightResult;
    } catch (error) {
      this._preflightResult = {
        ok: false,
        version: this.version || '',
        message: `Codex CLI not found or not executable: ${this.command}`,
        error,
      };
      return this._preflightResult;
    }
  }

  createBridge(imClient, options = {}) {
    const { CodexBridge } = require('../codex-bridge');
    return new CodexBridge(imClient, {
      ...options,
      model: options.model || this.model,
      sandbox: options.sandbox || this.sandbox,
      allowUnsafeSandbox: options.allowUnsafeSandbox ?? this.allowUnsafeSandbox,
      codexCommand: options.codexCommand || this.command,
      ephemeral: false,
    });
  }
}

module.exports = {
  CODEX_RUNTIME_ID,
  CODEX_CLI_SANDBOX_RUNTIME_ID,
  CODEX_CLI_DIRECT_RUNTIME_ID,
  CODEX_DESKTOP_RUNTIME_ID,
  DEFAULT_CODEX_MODEL,
  SAFE_CODEX_SANDBOX,
  DIRECT_CODEX_SANDBOX,
  CODEX_CAPABILITIES,
  CodexRuntime,
  bundledCodexCandidates,
  codexRuntimeIDs,
  codexRuntimeVariant,
  discoverCodexBinaries,
  readCodexConfigSummary,
  resolveCodexCommand,
  resolveCodexDesktopCommand,
  resolveCodexModel,
  resolveCodexSandbox,
  resolveCodexSettings,
};
