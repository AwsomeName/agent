const os = require('os');
const fs = require('fs');
const path = require('path');
const { getVersion } = require('./version');
const { CURRENT_PROTOCOL_VERSION, MIN_PROTOCOL_VERSION } = require('./constants');
const { getRuntimeMeta, getRuntimeMetas } = require('./runtimes');
const { activeAgentCapabilities, capabilityMap, runtimeManifest } = require('./runtime-manifest');
const trace = require('./trace');

function currentTraceID(options = {}) {
  return options.traceID || options.trace_id || options.traceId || trace.getTraceId() || '';
}

function terminalCapabilityMeta(workspacePtyCapability = {}) {
  if (!Object.prototype.hasOwnProperty.call(workspacePtyCapability, 'terminal_workspace_pty')) return {};
  const { buildTerminalCapability } = require('./terminal-capability-summary');
  return {
    terminal_capability: buildTerminalCapability({
      ptyAvailable: !!workspacePtyCapability.terminal_workspace_pty,
      reason: workspacePtyCapability.terminal_workspace_pty_reason || '',
    }),
  };
}

function collectCapabilityProbe(options = {}) {
  const runtimeSnapshot = options.runtimeSnapshot || null;
  const runtimeMeta = options.runtimeMeta || runtimeSnapshot?.defaultRuntime || getRuntimeMeta();
  const runtimeCount = Array.isArray(runtimeSnapshot?.diagnostics)
    ? runtimeSnapshot.diagnostics.length
    : Array.isArray(runtimeSnapshot?.availableRuntimes)
      ? runtimeSnapshot.availableRuntimes.length
      : 1;
  const workspacePtyCapability = options.workspacePtyCapability || {};
  const fileMutationCapability = options.fileMutationCapability || {};
  const markdownFileCapability = options.markdownFileCapability || {};
  const capabilities = capabilityMap({
    ...runtimeMeta.capabilities,
    ...(Object.prototype.hasOwnProperty.call(workspacePtyCapability, 'terminal_workspace_pty')
      ? { terminal_workspace_pty: workspacePtyCapability.terminal_workspace_pty }
      : {}),
    ...fileMutationCapabilityMap(fileMutationCapability),
    ...markdownFileCapabilityMap(markdownFileCapability),
  });
  const protocolVersion = CURRENT_PROTOCOL_VERSION;
  const traceID = currentTraceID(options);

  const grouped = {
    codexhost_threads_v1: true,
    file: {
      tree: !!capabilities.file_tree,
      tree_paging: !!capabilities.file_tree_paging,
      read: !!capabilities.file_read,
      mkdir: !!capabilities.file_mkdir,
      download: !!capabilities.file_download,
      image_input: !!capabilities.image_input,
      write: !!capabilities.file_write,
      create: !!capabilities.file_create,
      create_direct: !!capabilities.file_create_direct,
      rename: !!capabilities.file_rename,
      rename_direct: !!capabilities.file_rename_direct,
      delete: !!capabilities.file_delete,
      mutation_chunked: !!capabilities.file_mutation_chunked,
      markdown_open_v3: !!capabilities.file_markdown_open_v3,
      markdown_save_v3: !!capabilities.file_markdown_save_v3,
      markdown_open_v4: !!capabilities.file_markdown_open_v4,
      markdown_download_v2: !!capabilities.file_markdown_download_v2,
      markdown_save_chunked_v1: !!capabilities.file_markdown_save_chunked_v1,
    },
    shell: {
      terminal_basic: !!capabilities.terminal_basic,
      terminal_workspace_pty: !!capabilities.terminal_workspace_pty,
    },
    agent: {
      server_meta: true,
      capability_probe: true,
      workspace_list: true,
      runtime_select: !!capabilities.runtime_select,
      skill_inventory: !!capabilities.skill_inventory,
      skill_probe: !!capabilities.skill_probe,
      stream_json_input: !!capabilities.stream_json_input,
    },
    session: {
      create: true,
      sync: true,
      delete: true,
      clear: true,
      compact: true,
      cancel_generation: true,
      runtime_session: true,
      streaming: !!capabilities.streaming,
      tool_approval_ack: !!capabilities.tool_approval_ack,
      question_answer_ack: !!capabilities.question_answer_ack,
      question_lifecycle_v1: !!capabilities.question_lifecycle_v1,
    },
  };

  return {
    model_usage: require('./usage-store').getUsageStore().capability(),
    agentVersion: getVersion(),
    agent_version: getVersion(),
    protocolVersion,
    protocol_version: protocolVersion,
    minProtocolVersion: MIN_PROTOCOL_VERSION,
    min_protocol_version: MIN_PROTOCOL_VERSION,
    capability_probe_complete: true,
    traceId: traceID,
    trace_id: traceID,
    capabilities: grouped,
    capability_map: capabilities,
    capability_list: Object.keys(capabilities).filter(key => capabilities[key]),
    ...(Object.prototype.hasOwnProperty.call(workspacePtyCapability, 'terminal_workspace_pty')
      ? {
        terminal_workspace_pty_status: workspacePtyCapability.terminal_workspace_pty_status
          || (capabilities.terminal_workspace_pty ? 'available' : 'unavailable'),
        terminal_workspace_pty_reason: workspacePtyCapability.terminal_workspace_pty_reason || '',
      }
      : {}),
    ...terminalCapabilityMeta(workspacePtyCapability),
    ...fileMutationMetadata(fileMutationCapability),
    ...markdownFileMetadata(markdownFileCapability),
    runtime: runtimeMeta.id,
    runtime_label: runtimeMeta.label || runtimeMeta.id,
    runtime_probe: {
      version: 1,
      refresh_state: runtimeSnapshot?.refresh_state || 'direct',
      checked_at: runtimeSnapshot?.checked_at || null,
      stale: !!runtimeSnapshot?.stale,
      count: runtimeCount,
    },
  };
}

function diagnosticWorkspace(homeDir = os.homedir()) {
  const workspacePath = path.join(homeDir, '.chatcc', 'diagnostic-workspace');
  return {
    name: 'ChatCC Diagnostic Workspace',
    path: workspacePath,
    kind: 'diagnostic',
  };
}

function initialServerWorkspaceSnapshot(homeDir = os.homedir()) {
  const diagnostic = diagnosticWorkspace(homeDir);
  return {
    refresh_state: 'pending',
    checked_at: null,
    error: '',
    diagnostic_workspace: diagnostic,
    suggested_workspaces: [diagnostic],
  };
}

async function inspectServerWorkspaces(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const fsPromises = options.fsPromises || fs.promises;
  const diagnostic = diagnosticWorkspace(homeDir);
  let diagnosticError = '';
  try {
    await fsPromises.mkdir(diagnostic.path, { recursive: true, mode: 0o700 });
    await fsPromises.writeFile(
      path.join(diagnostic.path, 'README.md'),
      '# ChatCC Diagnostic Workspace\n\nThis directory is used by ChatCC Agent link diagnostics.\n',
      { encoding: 'utf8', flag: 'wx', mode: 0o600 }
    ).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
  } catch (error) {
    diagnosticError = error.message || 'Unable to create diagnostic workspace';
  }

  const suggestedWorkspaces = [];
  let scanError = '';
  try {
    const entries = await fsPromises.readdir(homeDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules') {
        suggestedWorkspaces.push({ name: entry.name, path: path.join(homeDir, entry.name) });
        if (suggestedWorkspaces.length >= 15) break;
      }
    }
  } catch (error) {
    scanError = error.message || 'Unable to scan home directory';
  }
  const diagnosticResult = diagnosticError ? { ...diagnostic, error: diagnosticError } : diagnostic;
  if (!suggestedWorkspaces.some(workspace => workspace.path === diagnostic.path)) {
    suggestedWorkspaces.push(diagnosticResult);
  }
  return {
    refresh_state: scanError || diagnosticError ? 'error' : 'ready',
    checked_at: new Date().toISOString(),
    error: [scanError, diagnosticError].filter(Boolean).join('; '),
    diagnostic_workspace: diagnosticResult,
    suggested_workspaces: suggestedWorkspaces,
  };
}

class ServerWorkspaceCache {
  constructor(options = {}) {
    this.homeDir = options.homeDir || os.homedir();
    this.fsPromises = options.fsPromises || fs.promises;
    this._snapshot = initialServerWorkspaceSnapshot(this.homeDir);
    this._refreshPromise = null;
  }

  snapshot() {
    return this._snapshot;
  }

  refresh() {
    if (this._refreshPromise) return this._refreshPromise;
    this._snapshot = { ...this._snapshot, refresh_state: 'refreshing' };
    this._refreshPromise = inspectServerWorkspaces({
      homeDir: this.homeDir,
      fsPromises: this.fsPromises,
    }).then((snapshot) => {
      this._snapshot = snapshot;
      return snapshot;
    }).finally(() => {
      this._refreshPromise = null;
    });
    return this._refreshPromise;
  }
}

function collectServerMeta(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const runtimeSnapshot = options.runtimeSnapshot || null;
  const runtimeMeta = options.runtimeMeta || runtimeSnapshot?.defaultRuntime || getRuntimeMeta();
  const runtimeMetas = options.runtimeMetas
    || runtimeSnapshot?.availableRuntimes
    || (options.runtimeMeta ? [runtimeMeta] : getRuntimeMetas());
  const runtimeDiagnostics = options.runtimeDiagnostics
    || runtimeSnapshot?.diagnostics
    || getRuntimeMetas({ includeUnavailable: true });
  const defaultWorkspaceSnapshot = initialServerWorkspaceSnapshot(homeDir);
  const workspaceSnapshot = options.workspaceSnapshot || defaultWorkspaceSnapshot;
  const diagnostic = options.diagnosticWorkspace
    || workspaceSnapshot.diagnostic_workspace
    || defaultWorkspaceSnapshot.diagnostic_workspace;
  const suggestedWorkspaces = options.suggestedWorkspaces
    || workspaceSnapshot.suggested_workspaces
    || defaultWorkspaceSnapshot.suggested_workspaces;

  const workspacePtyCapability = options.workspacePtyCapability || {};
  const fileMutationCapability = options.fileMutationCapability || {};
  const markdownFileCapability = options.markdownFileCapability || {};
  const capabilities = capabilityMap({
    ...runtimeMeta.capabilities,
    ...(Object.prototype.hasOwnProperty.call(workspacePtyCapability, 'terminal_workspace_pty')
      ? { terminal_workspace_pty: workspacePtyCapability.terminal_workspace_pty }
      : {}),
    ...fileMutationCapabilityMap(fileMutationCapability),
    ...markdownFileCapabilityMap(markdownFileCapability),
  });
  const skillInventory = capabilities.skill_inventory
    ? (options.skillInventory || {
      version: 1,
      roots: [],
      skills: [],
      refresh_state: 'pending',
      reason: 'snapshot_unavailable',
    })
    : { version: 1, roots: [], skills: [], disabled: true, reason: 'capability_disabled' };

  return {
    model_usage: require('./usage-store').getUsageStore().capability(),
    agent_id: String(options.agentID || options.agent_id || process.env.CHATCC_AGENT_ID || ''),
    hostname: os.hostname(),
    os: os.type() + ' ' + os.release(),
    arch: os.arch(),
    cpuCount: os.cpus().length,
    memoryGB: Math.round(os.totalmem() / 1024 / 1024 / 1024),
    agentVersion: getVersion(),
    agent_version: getVersion(),
    protocol_version: CURRENT_PROTOCOL_VERSION,
    min_protocol_version: MIN_PROTOCOL_VERSION,
    capabilities,
    capability_list: [...new Set([
      ...activeAgentCapabilities(),
      ...(capabilities.terminal_workspace_pty ? ['terminal_workspace_pty'] : []),
      ...Object.keys(fileMutationCapabilityMap(fileMutationCapability))
        .filter(key => capabilities[key]),
      ...Object.keys(markdownFileCapabilityMap(markdownFileCapability))
        .filter(key => capabilities[key]),
    ])],
    ...(Object.prototype.hasOwnProperty.call(workspacePtyCapability, 'terminal_workspace_pty')
      ? {
        terminal_workspace_pty_status: workspacePtyCapability.terminal_workspace_pty_status
          || (capabilities.terminal_workspace_pty ? 'available' : 'unavailable'),
        terminal_workspace_pty_reason: workspacePtyCapability.terminal_workspace_pty_reason || '',
      }
      : {}),
    ...terminalCapabilityMeta(workspacePtyCapability),
    ...fileMutationMetadata(fileMutationCapability),
    ...markdownFileMetadata(markdownFileCapability),
    manifest: runtimeManifest(capabilities),
    runtime: runtimeMeta.id,
    runtime_label: runtimeMeta.label,
    runtime_version: runtimeMeta.version || '',
    runtime_adapter: runtimeMeta.adapter || '',
    runtime_adapter_status: runtimeMeta.adapter_status || '',
    runtime_adapter_reason: runtimeMeta.adapter_reason || '',
    legacy_cli_bridge: !!runtimeMeta.legacy_cli_bridge,
    legacy_cli_deprecated: !!runtimeMeta.legacy_cli_deprecated,
    claude_version: runtimeMeta.id === 'claude_code' ? (runtimeMeta.version || '') : '',
    claudeVersion: runtimeMeta.id === 'claude_code' ? (runtimeMeta.version || '') : '',
    runtime_capabilities: capabilities,
    runtimes: runtimeMetas.map((meta) => ({
      ...meta,
      capabilities: capabilityMap(meta.capabilities),
    })),
    runtime_inventory: {
      version: 1,
      refresh_state: runtimeSnapshot?.refresh_state || 'direct',
      checked_at: runtimeSnapshot?.checked_at || null,
      stale: !!runtimeSnapshot?.stale,
      error: runtimeSnapshot?.error || '',
      runtimes: runtimeDiagnostics.map((meta) => ({
        ...meta,
        capabilities: capabilityMap(meta.capabilities),
      })),
    },
    skill_inventory: skillInventory,
    workspace_inventory: {
      refresh_state: workspaceSnapshot.refresh_state || 'pending',
      checked_at: workspaceSnapshot.checked_at || null,
      error: workspaceSnapshot.error || '',
    },
    diagnostic_workspace: diagnostic,
    suggestedWorkspaces: suggestedWorkspaces,
  };
}

function fileMutationCapabilityMap(capability = {}) {
  return {
    file_write: capability.file_write === true,
    file_create: capability.file_create === true,
    file_create_direct: capability.file_create_direct === true,
    file_rename: capability.file_rename === true,
    file_rename_direct: capability.file_rename_direct === true,
    file_delete: capability.file_delete === true,
    file_mutation_chunked: capability.file_mutation_chunked === true,
  };
}

function fileMutationMetadata(capability = {}) {
  if (!Object.prototype.hasOwnProperty.call(capability, 'file_mutation_status')) return {};
  return {
    file_mutation_protocol_version: capability.file_mutation_protocol_version || 1,
    file_mutation_fingerprint_version: capability.file_mutation_fingerprint_version || 1,
    file_mutation_status: capability.file_mutation_status || 'unavailable',
    file_mutation_reason: capability.file_mutation_reason || '',
    file_mutation_limits: capability.file_mutation_limits || {
      inline_decoded_bytes: 2048,
      max_file_bytes: 2097152,
      chunk_decoded_bytes: 4096,
      max_chunks: 512,
      transfer_ttl_seconds: 600,
    },
    file_create_status: capability.file_create_status || 'unavailable',
    file_create_reason: capability.file_create_reason || '',
    file_rename_status: capability.file_rename_status || 'unavailable',
    file_rename_reason: capability.file_rename_reason || '',
  };
}

function markdownFileCapabilityMap(capability = {}) {
  return {
    file_markdown_open_v3: capability.file_markdown_open_v3 === true,
    file_markdown_save_v3: capability.file_markdown_save_v3 === true,
    file_markdown_open_v4: capability.file_markdown_open_v4 === true,
    file_markdown_download_v2: capability.file_markdown_download_v2 === true,
    file_markdown_save_chunked_v1: capability.file_markdown_save_chunked_v1 === true,
  };
}

function markdownFileMetadata(capability = {}) {
  return {
    ...(Number.isSafeInteger(capability.file_markdown_inline_max_bytes)
      ? { file_markdown_inline_max_bytes: capability.file_markdown_inline_max_bytes }
      : {}),
    ...(Number.isSafeInteger(capability.file_markdown_chunked_max_bytes)
      ? { file_markdown_chunked_max_bytes: capability.file_markdown_chunked_max_bytes }
      : {}),
  };
}

module.exports = {
  collectServerMeta,
  collectCapabilityProbe,
  diagnosticWorkspace,
  initialServerWorkspaceSnapshot,
  inspectServerWorkspaces,
  ServerWorkspaceCache,
};
