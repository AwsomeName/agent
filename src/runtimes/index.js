const { ClaudeCodeRuntime, CLAUDE_CODE_RUNTIME_ID } = require('./claude-code');
const { CodexHostRuntime, CODEXHOST_RUNTIME_ID } = require('./codexhost');
const {
  CodexRuntime,
  CODEX_RUNTIME_ID,
  CODEX_CLI_SANDBOX_RUNTIME_ID,
  CODEX_CLI_DIRECT_RUNTIME_ID,
  CODEX_DESKTOP_RUNTIME_ID,
  codexRuntimeIDs,
} = require('./codex');
const {
  ACP_RUNTIME_IDS,
  acpRuntimeIDs,
  createDescriptorAcpRuntime,
} = require('./acp-catalog');
const { runtimeAllowed } = require('../platform-profile');

const ACP_RUNTIME_ID_SET = new Set(acpRuntimeIDs());

function createRuntime(runtimeID = process.env.CHATCC_RUNTIME || CLAUDE_CODE_RUNTIME_ID, options = {}) {
  if (!runtimeAllowed(runtimeID)) {
    throw new Error(`Unsupported runtime on this platform: ${runtimeID}`);
  }
  if (ACP_RUNTIME_ID_SET.has(runtimeID)) {
    return createDescriptorAcpRuntime(runtimeID, options);
  }
  switch (runtimeID) {
    case CODEXHOST_RUNTIME_ID:
      return new CodexHostRuntime(options);
    case CLAUDE_CODE_RUNTIME_ID:
      return new ClaudeCodeRuntime(options);
    case CODEX_RUNTIME_ID:
    case CODEX_CLI_SANDBOX_RUNTIME_ID:
    case CODEX_CLI_DIRECT_RUNTIME_ID:
    case CODEX_DESKTOP_RUNTIME_ID:
      return new CodexRuntime({ ...options, id: runtimeID });
    default:
      throw new Error(`Unsupported runtime: ${runtimeID}`);
  }
}

function buildRuntimeDescriptors(runtimes = []) {
  const preflightByCommand = new Map();
  return runtimes.map((runtime) => {
    const commandKey = runtime.command || `missing:${runtime.id}`;
    let preflight = preflightByCommand.get(commandKey);
    if (!preflight) {
      preflight = runtime.preflight();
      preflightByCommand.set(commandKey, preflight);
    } else {
      runtime._preflightResult = { ...preflight };
    }
    const metadata = runtime.meta();
    return {
      ...runtime.discoverySnapshot(),
      preflight: {
        ok: preflight.ok === true,
        version: preflight.version || '',
        resolved_path: preflight.resolved_path || '',
        code: preflight.code || (preflight.ok ? '' : 'RUNTIME_UNAVAILABLE'),
        message: preflight.ok ? '' : preflight.message || 'Runtime unavailable',
      },
      metadata,
    };
  });
}

async function discoverRuntimeDescriptors(options = {}) {
  const runtimeIDs = knownRuntimeIDs().filter(id => id !== CODEXHOST_RUNTIME_ID || options.includeCodexHost !== false);
  const asyncIDs = runtimeIDs.filter(id => id === CODEXHOST_RUNTIME_ID || ACP_RUNTIME_ID_SET.has(id));
  const standardIDs = runtimeIDs.filter(id => !asyncIDs.includes(id));
  const descriptors = buildRuntimeDescriptors(standardIDs.map(runtimeID => (
    createRuntime(runtimeID, { env: options.env })
  )));
  const protocolDescriptors = await Promise.all(asyncIDs
    .map(async (runtimeID) => {
      const runtime = createRuntime(runtimeID, {
        env: options.env,
        platform: options.platform,
        arch: options.arch,
        nodeVersion: options.nodeVersion,
        connectionFactory: options.connectionFactory,
      });
      const preflight = await runtime.protocolPreflight({
        cwd: options.cwd,
        initializeTimeoutMs: options.initializeTimeoutMs,
      });
      return {
        ...runtime.discoverySnapshot(),
        preflight: {
          ...preflight,
          ok: preflight.ok === true,
          version: preflight.version || '',
          resolved_path: preflight.resolved_path || '',
          code: preflight.code || (preflight.ok ? '' : 'RUNTIME_UNAVAILABLE'),
          message: preflight.ok ? '' : preflight.message || 'Runtime unavailable',
        },
        metadata: runtime.meta(),
      };
    }));
  return [...descriptors, ...protocolDescriptors];
}

function knownRuntimeIDs() {
  return [CLAUDE_CODE_RUNTIME_ID, ...codexRuntimeIDs(), CODEXHOST_RUNTIME_ID, ...acpRuntimeIDs()].filter(runtimeAllowed);
}

function isRuntimeSupported(runtimeID) {
  try {
    createRuntime(runtimeID);
    return true;
  } catch {
    return false;
  }
}

function getDefaultRuntime() {
  return createRuntime();
}

function getRuntimeMeta(runtime = getDefaultRuntime()) {
  return runtime.meta();
}

function getRuntimeMetas({ includeUnavailable = false, includeUnselectable = false } = {}) {
  const metas = [];
  for (const runtimeID of knownRuntimeIDs()) {
    const runtime = createRuntime(runtimeID);
    const meta = runtime.meta();
    if ((includeUnavailable || meta.preflight_ok !== false)
      && (includeUnselectable || meta.selectable !== false)) metas.push(meta);
  }
  return metas;
}

module.exports = {
  CODEXHOST_RUNTIME_ID,
  CLAUDE_CODE_RUNTIME_ID,
  CODEX_RUNTIME_ID,
  CODEX_CLI_SANDBOX_RUNTIME_ID,
  CODEX_CLI_DIRECT_RUNTIME_ID,
  CODEX_DESKTOP_RUNTIME_ID,
  KIMI_CODE_RUNTIME_ID: ACP_RUNTIME_IDS.KIMI_CODE,
  QWEN_CODE_RUNTIME_ID: ACP_RUNTIME_IDS.QWEN_CODE,
  CODEBUDDY_CODE_RUNTIME_ID: ACP_RUNTIME_IDS.CODEBUDDY_CODE,
  GEMINI_CLI_RUNTIME_ID: ACP_RUNTIME_IDS.GEMINI_CLI,
  OPENCODE_RUNTIME_ID: ACP_RUNTIME_IDS.OPENCODE,
  CURSOR_AGENT_RUNTIME_ID: ACP_RUNTIME_IDS.CURSOR_AGENT,
  GITHUB_COPILOT_RUNTIME_ID: ACP_RUNTIME_IDS.GITHUB_COPILOT,
  GOOSE_RUNTIME_ID: ACP_RUNTIME_IDS.GOOSE,
  MISTRAL_VIBE_RUNTIME_ID: ACP_RUNTIME_IDS.MISTRAL_VIBE,
  QODER_CLI_RUNTIME_ID: ACP_RUNTIME_IDS.QODER_CLI,
  DEEPAGENTS_RUNTIME_ID: ACP_RUNTIME_IDS.DEEPAGENTS,
  buildRuntimeDescriptors,
  createRuntime,
  discoverRuntimeDescriptors,
  knownRuntimeIDs,
  isRuntimeSupported,
  getDefaultRuntime,
  getRuntimeMeta,
  getRuntimeMetas,
};
