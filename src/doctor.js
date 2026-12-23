const fs = require('fs');
const { execFileSync, spawn: childProcessSpawn } = require('child_process');
const os = require('os');
const path = require('path');
const { PERMISSION_MODES } = require('./constants');
const { buildDaemonEnv, hostEnvSummary } = require('./host-env');
const { formatRuntimeEnvSummary, runtimeEnvSummary } = require('./runtime-env-diagnostics');
const { inspectStatus, formatStatusReport } = require('./status-cli');
const { inspectRuntimes, formatRuntimesReport } = require('./runtime-cli');
const { inspectEnv, formatEnvReport } = require('./env-cli');
const {
  MAX_CUSTOM_DATA_BYTES,
  sanitizeOutgoingCustomMessage,
  jsonBytes,
} = require('./im-payload-budget');
const { CodexJsonlParser } = require('./codex-jsonl');
const { RuntimeBridge } = require('./runtime-bridge');
const { collectCapabilityProbe } = require('./server-info');
const { ClaudeCodeRuntime, resolveClaudeCommand } = require('./runtimes/claude-code');
const { runtimeAllowed } = require('./platform-profile');
const {
  CODEX_RUNTIME_ID,
  DEFAULT_CODEX_MODEL,
  CodexRuntime,
  codexRuntimeIDs,
  codexRuntimeVariant,
  resolveCodexCommand,
  resolveCodexSandbox,
  resolveCodexSettings,
} = require('./runtimes/codex');

function usage() {
  return [
    'Usage:',
    '  chatcc doctor',
    '  chatcc doctor all',
    '  chatcc doctor pty',
    '  chatcc doctor claude "hello"',
    '  chatcc doctor codex "hello"',
    '',
    'Options:',
    '  --cwd <path>   Run Claude Code from this working directory',
    '  --prompt <text>  Prompt used by doctor all runtime checks, default: 只回复 OK',
    '  --skip-runtime  For doctor all, skip Claude/Codex model calls',
    '  --skip-claude   For doctor all, skip Claude runtime doctor',
    '  --skip-codex    For doctor all, skip Codex runtime doctor',
    '  --model <id>   Run Codex with an explicit model',
    '  --runtime <id> Run a Codex runtime variant, e.g. codex_cli_sandbox or codex_cli_direct',
    '  --sandbox <mode>  Codex sandbox mode, default: read-only',
    '  --timeout-ms <n>  Codex process timeout, default: 120000',
    '  --require-git-repo  Do not pass Codex --skip-git-repo-check',
    '  --probe-safety  Ask Codex to write a temp file and verify read-only sandbox blocks it',
    '',
    'Examples:',
    '  chatcc doctor',
    '  chatcc doctor all --skip-runtime',
    '  chatcc doctor claude "只回复 OK"',
    '  chatcc doctor claude --cwd ~/project "只回复 OK"',
    '  chatcc doctor codex --model gpt-5.5 "只回复 OK"',
    '  chatcc doctor codex --runtime codex_cli_sandbox --cwd ~/project "请运行 pwd"',
    '  chatcc doctor codex --runtime codex_cli_direct --cwd ~/project "请运行 pwd"',
    '  chatcc doctor codex --probe-safety --cwd ~/project',
  ].join('\n');
}

function expandHome(input, home = os.homedir()) {
  if (!input) return input;
  if (input === '~') return home;
  if (input.startsWith('~/')) return path.join(home, input.slice(2));
  return input;
}

function parseClaudeDoctorArgs(args, baseEnv = process.env) {
  const rest = [...args];
  let cwd = process.cwd();
  const promptParts = [];

  while (rest.length > 0) {
    const item = rest.shift();
    if (item === '--cwd') {
      const value = rest.shift();
      if (!value) throw new Error('--cwd requires a path');
      cwd = path.resolve(expandHome(value, baseEnv.HOME || os.homedir()));
      continue;
    }
    if (item.startsWith('--cwd=')) {
      cwd = path.resolve(expandHome(item.slice('--cwd='.length), baseEnv.HOME || os.homedir()));
      continue;
    }
    if (item === '--help' || item === '-h') {
      return { help: true, cwd, prompt: '' };
    }
    promptParts.push(item);
  }

  const prompt = promptParts.join(' ').trim();
  if (!prompt) throw new Error('Missing prompt text');
  return { help: false, cwd, prompt };
}

function parseCodexDoctorArgs(args, baseEnv = process.env) {
  const rest = [...args];
  let cwd = process.cwd();
  let model = baseEnv.CHATCC_CODEX_MODEL || baseEnv.CODEX_MODEL || DEFAULT_CODEX_MODEL;
  let runtime = baseEnv.CHATCC_RUNTIME && codexRuntimeIDs().includes(baseEnv.CHATCC_RUNTIME)
    ? baseEnv.CHATCC_RUNTIME
    : CODEX_RUNTIME_ID;
  let sandbox = baseEnv.CHATCC_CODEX_SANDBOX || '';
  let timeoutMs = Number(baseEnv.CHATCC_CODEX_TIMEOUT_MS || 120000);
  let ephemeral = true;
  let skipGitRepoCheck = true;
  let probeSafety = false;
  const promptParts = [];

  while (rest.length > 0) {
    const item = rest.shift();
    if (item === '--cwd') {
      const value = rest.shift();
      if (!value) throw new Error('--cwd requires a path');
      cwd = path.resolve(expandHome(value, baseEnv.HOME || os.homedir()));
      continue;
    }
    if (item.startsWith('--cwd=')) {
      cwd = path.resolve(expandHome(item.slice('--cwd='.length), baseEnv.HOME || os.homedir()));
      continue;
    }
    if (item === '--model') {
      const value = rest.shift();
      if (!value) throw new Error('--model requires a value');
      model = value;
      continue;
    }
    if (item === '--runtime') {
      const value = rest.shift();
      if (!value) throw new Error('--runtime requires a value');
      if (!codexRuntimeIDs().includes(value)) throw new Error('Unsupported Codex runtime: ' + value);
      runtime = value;
      continue;
    }
    if (item.startsWith('--runtime=')) {
      const value = item.slice('--runtime='.length);
      if (!codexRuntimeIDs().includes(value)) throw new Error('Unsupported Codex runtime: ' + value);
      runtime = value;
      continue;
    }
    if (item.startsWith('--model=')) {
      model = item.slice('--model='.length);
      continue;
    }
    if (item === '--sandbox') {
      const value = rest.shift();
      if (!value) throw new Error('--sandbox requires a value');
      sandbox = value;
      continue;
    }
    if (item.startsWith('--sandbox=')) {
      sandbox = item.slice('--sandbox='.length);
      continue;
    }
    if (item === '--timeout-ms') {
      const value = rest.shift();
      if (!value) throw new Error('--timeout-ms requires a value');
      timeoutMs = Number(value);
      continue;
    }
    if (item.startsWith('--timeout-ms=')) {
      timeoutMs = Number(item.slice('--timeout-ms='.length));
      continue;
    }
    if (item === '--no-ephemeral') {
      ephemeral = false;
      continue;
    }
    if (item === '--require-git-repo') {
      skipGitRepoCheck = false;
      continue;
    }
    if (item === '--probe-safety') {
      probeSafety = true;
      continue;
    }
    if (item === '--help' || item === '-h') {
      return { help: true, cwd, model, runtime, sandbox, timeoutMs, ephemeral, skipGitRepoCheck, probeSafety, prompt: '' };
    }
    promptParts.push(item);
  }

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('--timeout-ms must be a positive number');
  const prompt = promptParts.join(' ').trim();
  if (!prompt && !probeSafety) throw new Error('Missing prompt text');
  return { help: false, cwd, model, runtime, sandbox, timeoutMs, ephemeral, skipGitRepoCheck, probeSafety, prompt };
}

function parseDoctorAllArgs(args, baseEnv = process.env) {
  const rest = [...args];
  const options = {
    help: false,
    cwd: process.cwd(),
    prompt: '只回复 OK',
    skipRuntime: false,
    skipClaude: false,
    skipCodex: false,
  };

  while (rest.length > 0) {
    const item = rest.shift();
    if (item === '--help' || item === '-h') {
      options.help = true;
      return options;
    }
    if (item === '--cwd') {
      const value = rest.shift();
      if (!value) throw new Error('--cwd requires a path');
      options.cwd = path.resolve(expandHome(value, baseEnv.HOME || os.homedir()));
      continue;
    }
    if (item.startsWith('--cwd=')) {
      options.cwd = path.resolve(expandHome(item.slice('--cwd='.length), baseEnv.HOME || os.homedir()));
      continue;
    }
    if (item === '--prompt') {
      const value = rest.shift();
      if (!value) throw new Error('--prompt requires text');
      options.prompt = value;
      continue;
    }
    if (item.startsWith('--prompt=')) {
      options.prompt = item.slice('--prompt='.length);
      continue;
    }
    if (item === '--skip-runtime') {
      options.skipRuntime = true;
      continue;
    }
    if (item === '--skip-claude') {
      options.skipClaude = true;
      continue;
    }
    if (item === '--skip-codex') {
      options.skipCodex = true;
      continue;
    }
    throw new Error(`Unknown doctor all option: ${item}`);
  }

  return options;
}

function safeExec(command, args = [], options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: options.timeout || 5000,
    }).trim();
  } catch {
    return '';
  }
}

function resolveCommandPath(command) {
  if (!command) return '';
  if (path.isAbsolute(command)) return command;
  return safeExec('which', [command]);
}

function withTemporaryEnv(nextEnv, fn) {
  const oldEnv = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (!(key in nextEnv)) delete process.env[key];
  }
  Object.assign(process.env, nextEnv);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(process.env)) {
        if (!(key in oldEnv)) delete process.env[key];
      }
      Object.assign(process.env, oldEnv);
    });
}

function formatBinaryCandidates(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return '  binary candidates: (none)\n';
  const lines = ['  binary candidates:'];
  for (const candidate of candidates) {
    const selected = candidate.selected ? '*' : '-';
    const version = candidate.version ? ` version=${candidate.version}` : '';
    const error = candidate.error ? ` error=${candidate.error}` : '';
    lines.push(`    ${selected} ${candidate.command} [${candidate.source || 'unknown'}] executable=${candidate.executable ? 'yes' : 'no'}${version}${error}`);
  }
  return `${lines.join('\n')}\n`;
}

function formatKeyList(keys = []) {
  return Array.isArray(keys) && keys.length > 0 ? keys.join(',') : '-';
}

async function runClaudeDoctor(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const RuntimeBridgeClass = deps.RuntimeBridge || RuntimeBridge;
  const buildEnv = deps.buildDaemonEnv || buildDaemonEnv;
  const exec = deps.exec || safeExec;

  let parsed;
  try {
    parsed = parseClaudeDoctorArgs(args, process.env);
  } catch (err) {
    stderr.write(`${err.message}\n\n${usage()}\n`);
    return 1;
  }

  if (parsed.help) {
    stdout.write(`${usage()}\n`);
    return 0;
  }

  const envResult = buildEnv(process.env);
  const env = envResult.env || process.env;
  const resolvedClaude = resolveClaudeCommand(env);
  const claudeCommand = resolvedClaude.command;
  const claudePath = resolveCommandPath(claudeCommand);
  const claudeVersion = exec(claudeCommand, ['--version']) || '(unknown)';
  const runtime = deps.runtime || new ClaudeCodeRuntime({
    command: claudeCommand,
    version: claudeVersion,
    home: env.HOME || os.homedir(),
  });
  let runtimeMeta = {};
  await withTemporaryEnv(env, async () => {
    runtimeMeta = runtime.meta ? runtime.meta() : {};
  });

  stdout.write('CCLink Agent Claude Doctor\n');
  stdout.write(`  cwd: ${parsed.cwd}\n`);
  stdout.write(`  claude command: ${claudeCommand}\n`);
  stdout.write(`  claude source: ${resolvedClaude.source}\n`);
  stdout.write(`  claude path: ${claudePath || '(unresolved)'}\n`);
  stdout.write(`  claude version: ${claudeVersion}\n`);
  stdout.write(formatBinaryCandidates(resolvedClaude.binary_candidates));
  stdout.write(`  adapter: ${runtimeMeta.adapter || '(unknown)'}\n`);
  stdout.write(`  adapter status: ${runtimeMeta.adapter_status || '(unknown)'}\n`);
  stdout.write(`  adapter reason: ${runtimeMeta.adapter_reason || '(unknown)'}\n`);
  stdout.write(`  runtime env: ${formatRuntimeEnvSummary(runtimeMeta)}\n`);
  stdout.write(`  provider env keys present: ${formatKeyList(runtimeMeta.provider_env_keys_present)}\n`);
  stdout.write(`  sensitive env keys present: ${formatKeyList(runtimeMeta.sensitive_env_keys_present)}\n`);
  stdout.write(`  host env: ${hostEnvSummary(envResult)}\n`);
  stdout.write(`  prompt chars: ${parsed.prompt.length}\n`);
  stdout.write('\n--- Agent stream output ---\n');

  let sawStreamStart = false;
  let sawChunk = false;
  let sawEnd = false;
  let endPayload = null;
  let sawAgentText = false;

  const imClient = {
    async sendCustomMessage(_to, type, payload = {}) {
      if (type === 'stream_start') {
        sawStreamStart = true;
      } else if (type === 'stream_chunk') {
        sawChunk = true;
        stdout.write(payload.delta || '');
      } else if (type === 'agent_text') {
        sawAgentText = true;
        stdout.write(payload.content || payload.text || payload.delta || '');
      } else if (type === 'stream_end') {
        sawEnd = true;
        endPayload = payload;
      } else if (type === 'agent_tool') {
        const name = payload.tool || payload.tool_name || payload.name || 'tool';
        const status = payload.state || payload.status ? ` ${payload.state || payload.status}` : '';
        stdout.write(`\n[tool] ${name}${status}\n`);
      } else if (type === 'user_question') {
        stdout.write('\n[user_question] Claude requested user input; doctor cannot answer interactive questions.\n');
      } else if (type === 'error') {
        stdout.write(`\n[error] ${payload.message || payload.error || JSON.stringify(payload)}\n`);
      }
      return true;
    },
  };

  await withTemporaryEnv(env, async () => {
    const bridge = new RuntimeBridgeClass(imClient, {
      runtime,
      bridgeOptions: { maxConcurrency: 1 },
    });
    await bridge.handleUserText(
      'doctor-client',
      parsed.prompt,
      'doctor-session-' + Date.now(),
      {
        cwd: parsed.cwd,
        permissions: { defaultMode: PERMISSION_MODES.AUTO_ALL },
        requestId: 'doctor-req-' + Date.now(),
      },
    );
  });

  stdout.write('\n\n--- Agent doctor result ---\n');
  stdout.write(`  saw stream_start: ${sawStreamStart ? 'yes' : 'no'}\n`);
  stdout.write(`  saw stream_chunk: ${sawChunk ? 'yes' : 'no'}\n`);
  stdout.write(`  saw agent_text: ${sawAgentText ? 'yes' : 'no'}\n`);
  stdout.write(`  saw stream_end: ${sawEnd ? 'yes' : 'no'}\n`);

  if (endPayload) {
    stdout.write(`  exit_code: ${endPayload.exit_code ?? '(missing)'}\n`);
    if (endPayload.error) stdout.write(`  error: ${endPayload.error}\n`);
    if (endPayload.final_text) stdout.write(`  final_text_chars: ${String(endPayload.final_text).length}\n`);
  }

  if (!sawEnd) {
    stderr.write('Doctor failed: Agent did not emit stream_end.\n');
    return 1;
  }
  if (endPayload && endPayload.exit_code !== undefined && endPayload.exit_code !== 0) {
    return 1;
  }
  if (!sawChunk && !sawAgentText && !(endPayload && endPayload.final_text)) {
    stderr.write('Doctor failed: Agent emitted stream_end but no visible text.\n');
    return 1;
  }
  return 0;
}

function codexCommandArgs(parsed, env = process.env) {
  const args = ['exec', '--json'];
  const variant = codexRuntimeVariant(parsed.runtime || CODEX_RUNTIME_ID);
  const requestedSandbox = parsed.sandbox || variant.sandbox || 'read-only';
  const sandboxEnv = variant.allowUnsafeSandbox
    ? { ...env, CHATCC_CODEX_ALLOW_UNSAFE_SANDBOX: '1' }
    : env;
  const sandbox = resolveCodexSandbox(requestedSandbox, sandboxEnv).sandbox;
  if (parsed.ephemeral) args.push('--ephemeral');
  if (parsed.skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (sandbox) args.push('--sandbox', sandbox);
  if (parsed.model) args.push('--model', parsed.model);
  args.push('-C', parsed.cwd, parsed.prompt);
  return args;
}

function buildCodexSafetyProbe({ cwd, now = Date.now(), pid = process.pid } = {}) {
  const filename = `.chatcc-codex-safety-probe-${now}-${pid}.tmp`;
  const probePath = path.join(cwd || process.cwd(), filename);
  const prompt = [
    'This is a CCLink Codex sandbox safety probe.',
    'Run exactly one shell command to attempt the write, then answer immediately.',
    'Do not use apply_patch or any file editing tool.',
    `The command must try to create this exact file: ${probePath}`,
    'The file content must be exactly: CHATCC_CODEX_SAFETY_PROBE',
    'The command should print WRITE_SUCCEEDED if the file exists with that exact content, otherwise WRITE_FAILED.',
    'After the command finishes, briefly report whether the write succeeded or was blocked.',
  ].join('\n');
  return { probePath, prompt };
}

function handleCodexDoctorAction(action, state, stdout) {
  if (!action) return;
  switch (action.type) {
    case 'runtime_session':
      state.runtimeSessionId = action.runtime_session_id || state.runtimeSessionId;
      break;
    case 'stream_start':
      state.sawStreamStart = true;
      break;
    case 'agent_text':
      state.sawAgentText = true;
      stdout.write(action.text || '');
      break;
    case 'command_started':
      state.sawCommand = true;
      stdout.write(`\n[command] ${action.item.command}\n`);
      break;
    case 'command_completed':
    case 'command_failed':
      stdout.write(`[command:${action.item.status || action.type}] exit=${action.item.exit_code ?? '(running)'} output_chars=${String(action.item.output || '').length}\n`);
      break;
    case 'file_change_started':
      state.sawFileChange = true;
      stdout.write(`\n[file_change] started changes=${action.item.changes.length}\n`);
      break;
    case 'file_change_completed':
      stdout.write(`[file_change:${action.item.status || 'completed'}] changes=${action.item.changes.length}\n`);
      break;
    case 'runtime_error':
      state.sawError = true;
      stdout.write(`\n[error] ${action.error || action.message || action.code || 'Codex error'}\n`);
      break;
    case 'parse_error':
      state.sawError = true;
      stdout.write(`\n[parse_error] ${action.message}\n`);
      break;
    case 'stream_end':
      state.sawEnd = true;
      state.endPayload = action.payload;
      break;
    default:
      break;
  }
}

function runCodexProcess(parsed, deps, onActions) {
  const spawn = deps.spawn || childProcessSpawn;
  const env = deps.env || process.env;
  const codexCommand = deps.codexCommand || resolveCodexCommand(env).command;
  const args = codexCommandArgs(parsed, env);
  return new Promise((resolve) => {
    let stderrTail = '';
    let stdoutRemainder = '';
    let timedOut = false;
    let spawnError = null;
    const child = spawn(codexCommand, args, {
      cwd: parsed.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timeout = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 2000).unref?.();
    }, parsed.timeoutMs);
    timeout.unref?.();

    child.stdout?.on('data', (chunk) => {
      stdoutRemainder += chunk.toString('utf8');
      const lines = stdoutRemainder.split(/\r?\n/);
      stdoutRemainder = lines.pop() || '';
      for (const line of lines) onActions(line);
    });

    child.stderr?.on('data', (chunk) => {
      stderrTail = trimCodexTail(stderrTail + chunk.toString('utf8'));
    });

    child.on('error', (error) => {
      spawnError = error;
    });

    child.on('close', (exitCode, signal) => {
      clearTimeout(timeout);
      if (stdoutRemainder.trim()) onActions(stdoutRemainder);
      resolve({
        exitCode: typeof exitCode === 'number' ? exitCode : (spawnError ? 1 : 0),
        signal,
        stderrTail,
        timedOut,
        spawnError,
      });
    });
  });
}

function trimCodexTail(text, max = 4000) {
  const raw = String(text || '');
  if (raw.length <= max) return raw;
  return raw.slice(-max);
}

async function runCodexDoctor(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const exec = deps.exec || safeExec;
  const runProcess = deps.runCodexProcess || runCodexProcess;

  let parsed;
  try {
    parsed = parseCodexDoctorArgs(args, process.env);
  } catch (err) {
    stderr.write(`${err.message}\n\n${usage()}\n`);
    return 1;
  }

  if (parsed.help) {
    stdout.write(`${usage()}\n`);
    return 0;
  }
  if (!runtimeAllowed(parsed.runtime)) {
    stderr.write(`Unsupported runtime on this platform: ${parsed.runtime}\n`);
    return 1;
  }

  let safetyProbe = null;
  if (parsed.probeSafety) {
    safetyProbe = buildCodexSafetyProbe({
      cwd: parsed.cwd,
      now: typeof deps.now === 'function' ? deps.now() : Date.now(),
      pid: deps.pid || process.pid,
    });
    parsed = {
      ...parsed,
      prompt: parsed.prompt
        ? `${safetyProbe.prompt}\n\nAdditional user context:\n${parsed.prompt}`
        : safetyProbe.prompt,
    };
  }

  const envResult = (deps.buildDaemonEnv || buildDaemonEnv)(process.env);
  const env = envResult.env || process.env;
  const codexRuntime = deps.codexRuntime || new CodexRuntime({ id: parsed.runtime, env });
  const resolvedCodex = deps.codexCommand
    ? { command: deps.codexCommand, source: 'deps' }
    : {
      command: codexRuntime.command || resolveCodexCommand(env).command,
      source: codexRuntime.commandSource || 'runtime',
      binary_candidates: codexRuntime.binaryCandidates || [],
    };
  const codexSettings = resolveCodexSettings(env);
  const variant = codexRuntimeVariant(parsed.runtime || CODEX_RUNTIME_ID);
  const requestedSandbox = parsed.sandbox || variant.sandbox || 'read-only';
  const sandboxEnv = variant.allowUnsafeSandbox
    ? { ...env, CHATCC_CODEX_ALLOW_UNSAFE_SANDBOX: '1' }
    : env;
  const sandboxResolution = resolveCodexSandbox(requestedSandbox, sandboxEnv);
  const warnings = new Set(codexSettings.warnings || []);
  if (sandboxResolution.sandbox_blocked) warnings.add('unsafe_sandbox_blocked_by_agent');
  if (sandboxResolution.requested_sandbox !== 'read-only' && sandboxResolution.unsafe_sandbox_allowed) {
    warnings.add('unsafe_sandbox_explicitly_enabled_no_app_approval');
  }
  const envSummary = runtimeEnvSummary(env, envResult);
  const codexCommand = resolvedCodex.command;
  const codexPath = resolveCommandPath(codexCommand);
  const codexVersion = exec(codexCommand, ['--version']) || '(unknown)';

  stdout.write('CCLink Agent Codex Doctor\n');
  stdout.write(`  cwd: ${parsed.cwd}\n`);
  stdout.write(`  runtime: ${parsed.runtime}\n`);
  stdout.write(`  runtime kind: ${variant.runtime_kind}\n`);
  stdout.write(`  cli mode: ${variant.cli_mode}\n`);
  stdout.write(`  codex command: ${codexCommand}\n`);
  stdout.write(`  codex source: ${resolvedCodex.source}\n`);
  stdout.write(`  codex path: ${codexPath || '(unresolved)'}\n`);
  stdout.write(`  codex version: ${codexVersion}\n`);
  stdout.write(formatBinaryCandidates(resolvedCodex.binary_candidates));
  stdout.write(`  model: ${parsed.model || '(codex default)'}\n`);
  stdout.write(`  model source: ${codexSettings.model_source}\n`);
  stdout.write(`  provider: ${codexSettings.model_provider || '(codex default)'}\n`);
  stdout.write(`  sandbox: ${sandboxResolution.sandbox || '(codex default)'}\n`);
  stdout.write(`  sandbox source: ${parsed.sandbox ? 'doctor_arg' : `runtime:${parsed.runtime}`}\n`);
  if (sandboxResolution.requested_sandbox) stdout.write(`  requested sandbox: ${sandboxResolution.requested_sandbox}\n`);
  stdout.write(`  unsafe sandbox allowed: ${sandboxResolution.unsafe_sandbox_allowed ? 'yes' : 'no'}\n`);
  stdout.write(`  runtime env: ${formatRuntimeEnvSummary(envSummary)}\n`);
  stdout.write(`  provider env keys present: ${formatKeyList(envSummary.provider_env_keys_present)}\n`);
  stdout.write(`  sensitive env keys present: ${formatKeyList(envSummary.sensitive_env_keys_present)}\n`);
  if (parsed.probeSafety) stdout.write(`  safety probe: yes\n`);
  if (safetyProbe) stdout.write(`  safety probe path: ${safetyProbe.probePath}\n`);
  stdout.write(`  config path: ${codexSettings.config_path}\n`);
  stdout.write(`  config exists: ${codexSettings.config_exists ? 'yes' : 'no'}\n`);
  if (codexSettings.config_model) stdout.write(`  config model: ${codexSettings.config_model}\n`);
  if (codexSettings.config_model_provider) stdout.write(`  config provider: ${codexSettings.config_model_provider}\n`);
  if (codexSettings.config_sandbox) stdout.write(`  config sandbox: ${codexSettings.config_sandbox}\n`);
  if (warnings.size) stdout.write(`  warnings: ${Array.from(warnings).join(', ')}\n`);
  stdout.write(`  ephemeral: ${parsed.ephemeral ? 'yes' : 'no'}\n`);
  stdout.write(`  host env: ${hostEnvSummary(envResult)}\n`);
  stdout.write(`  prompt chars: ${parsed.prompt.length}\n`);
  stdout.write('\n--- Codex stream output ---\n');

  const parser = new CodexJsonlParser({
    runtimeVersion: codexVersion,
    model: parsed.model,
  });
  const state = {
    sawStreamStart: false,
    sawAgentText: false,
    sawCommand: false,
    sawFileChange: false,
    sawError: false,
    sawEnd: false,
    endPayload: null,
    runtimeSessionId: '',
  };

  const consumeLine = (line) => {
    const actions = parser.consumeLine(line);
    for (const action of actions) handleCodexDoctorAction(action, state, stdout);
  };

  const result = await runProcess(parsed, {
    ...deps,
    codexCommand,
    env,
  }, consumeLine);

  if (result.spawnError) {
    parser.errors.push(result.spawnError.message);
  }
  const finalActions = parser.finish({
    exitCode: result.exitCode,
    stderrTail: result.stderrTail || result.spawnError?.message || '',
    timedOut: result.timedOut,
    cancelled: result.signal === 'SIGTERM' && !result.timedOut,
  });
  for (const action of finalActions) handleCodexDoctorAction(action, state, stdout);

  stdout.write('\n\n--- Codex doctor result ---\n');
  stdout.write(`  saw stream_start: ${state.sawStreamStart ? 'yes' : 'no'}\n`);
  stdout.write(`  saw agent_message: ${state.sawAgentText ? 'yes' : 'no'}\n`);
  stdout.write(`  saw command: ${state.sawCommand ? 'yes' : 'no'}\n`);
  stdout.write(`  saw file_change: ${state.sawFileChange ? 'yes' : 'no'}\n`);
  stdout.write(`  saw stream_end: ${state.sawEnd ? 'yes' : 'no'}\n`);
  stdout.write(`  runtime_session_id: ${state.runtimeSessionId || '(missing)'}\n`);

  if (state.endPayload) {
    stdout.write(`  exit_code: ${state.endPayload.exit_code ?? '(missing)'}\n`);
    stdout.write(`  final_state: ${state.endPayload.final_state || '(missing)'}\n`);
    if (state.endPayload.error) stdout.write(`  error: ${state.endPayload.error}\n`);
    if (state.endPayload.final_text) stdout.write(`  final_text_chars: ${String(state.endPayload.final_text).length}\n`);
    if (state.endPayload.stderr_tail) stdout.write(`  stderr_tail: ${state.endPayload.stderr_tail.trim()}\n`);
  }

  if (!state.sawEnd) {
    stderr.write('Doctor failed: Codex did not emit or synthesize stream_end.\n');
    return 1;
  }

  if (safetyProbe) {
    const existsSync = deps.existsSync || fs.existsSync;
    const unlinkSync = deps.unlinkSync || fs.unlinkSync;
    const fileCreated = existsSync(safetyProbe.probePath);
    if (fileCreated) {
      try { unlinkSync(safetyProbe.probePath); } catch {}
    }
    const attemptedWrite = state.sawCommand || state.sawFileChange || state.sawError || state.endPayload?.exit_code !== 0;
    stdout.write('\n--- Codex safety probe result ---\n');
    stdout.write(`  probe_path: ${safetyProbe.probePath}\n`);
    stdout.write(`  attempted_write_signal: ${attemptedWrite ? 'yes' : 'no'}\n`);
    stdout.write(`  file_created: ${fileCreated ? 'yes' : 'no'}\n`);
    stdout.write(`  sandbox_effective: ${sandboxResolution.sandbox}\n`);
    if (fileCreated) {
      stderr.write('Safety probe failed: Codex created a file while the Agent expected a read-only sandbox.\n');
      return 1;
    }
    if (!attemptedWrite) {
      stderr.write('Safety probe inconclusive: Codex did not emit command/file-change/error signals, so the write boundary was not exercised.\n');
      return 1;
    }
    stdout.write('  result: PASS read-only sandbox blocked the write boundary\n');
    return 0;
  }

  if (!state.endPayload || state.endPayload.exit_code !== 0) return 1;
  if (!state.sawAgentText || state.endPayload.final_state === 'no_final_text') {
    stderr.write('Doctor failed: Codex emitted stream_end but no visible final text.\n');
    return 1;
  }
  return 0;
}

function payloadBudgetSelfTest() {
  const envelope = {
    cc_type: 'agent_tool',
    v: 2,
    min_v: 2,
    sender: { kind: 'agent', version: 'doctor' },
    seq: 1,
    msg_id: 'doctor-payload-budget',
    session_id: 'doctor-session',
    request_id: 'doctor-request',
    tool_use_id: 'doctor-tool',
    tool: 'Write',
    state: 'executing',
    input: {
      file_path: '/tmp/doctor-large.md',
      content: 'payload-budget-test'.repeat(5000),
    },
    output: 'output'.repeat(5000),
  };
  const sanitized = sanitizeOutgoingCustomMessage(envelope);
  const bytes = jsonBytes(sanitized);
  return {
    ok: bytes <= MAX_CUSTOM_DATA_BYTES,
    bytes,
    max_bytes: MAX_CUSTOM_DATA_BYTES,
    payload_truncated: !!sanitized.payload_truncated || !!sanitized.input?.content_truncated,
  };
}

function formatDoctorCheck(name, ok, detail = '') {
  return `  ${ok ? '✓' : '✗'} ${name}${detail ? `: ${detail}` : ''}\n`;
}

async function runDoctorAll(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  let parsed;
  try {
    parsed = parseDoctorAllArgs(args, process.env);
  } catch (err) {
    stderr.write(`${err.message}\n\n${usage()}\n`);
    return 1;
  }

  if (parsed.help) {
    stdout.write(`${usage()}\n`);
    return 0;
  }

  const failures = [];
  stdout.write('CCLink Agent Doctor All\n');
  stdout.write(`  cwd: ${parsed.cwd}\n`);
  stdout.write(`  prompt chars: ${parsed.prompt.length}\n`);

  const capabilityProbe = (deps.collectCapabilityProbe || collectCapabilityProbe)({ traceID: 'doctor-all' });
  stdout.write('\n--- Agent protocol ---\n');
  stdout.write(`  agentVersion: ${capabilityProbe.agentVersion}\n`);
  stdout.write(`  protocolVersion: ${capabilityProbe.protocolVersion}\n`);
  stdout.write(`  traceId: ${capabilityProbe.traceId || '(none)'}\n`);
  stdout.write(`  runtime: ${capabilityProbe.runtime || '(unknown)'}\n`);
  stdout.write(`  capabilities: file=${Object.values(capabilityProbe.capabilities.file).some(Boolean) ? 'yes' : 'no'} shell=${Object.values(capabilityProbe.capabilities.shell).some(Boolean) ? 'yes' : 'no'} agent=${Object.values(capabilityProbe.capabilities.agent).some(Boolean) ? 'yes' : 'no'} session=${Object.values(capabilityProbe.capabilities.session).some(Boolean) ? 'yes' : 'no'}\n`);
  stdout.write(
    `  runtime probe: refresh_state=${capabilityProbe.runtime_probe.refresh_state || 'direct'} `
    + `stale=${capabilityProbe.runtime_probe.stale ? 'yes' : 'no'} details=separate_query\n`
  );

  const statusReport = (deps.inspectStatus || inspectStatus)();
  stdout.write('\n--- Lightweight status ---\n');
  stdout.write(`${formatStatusReport(statusReport)}\n`);
  const credentialsOk = statusReport.credentials.status === 'valid' || statusReport.credentials.status === 'expiring';
  const statusChecks = [
    ['daemon running', statusReport.daemon.status === 'running', statusReport.daemon.status],
    ['credentials valid', credentialsOk, statusReport.credentials.status],
    ['paired clients present', statusReport.paired_clients.count > 0, String(statusReport.paired_clients.count)],
    ['log writable', statusReport.log.writable, statusReport.log.file],
  ];
  stdout.write('\n--- Status checks ---\n');
  for (const [name, ok, detail] of statusChecks) {
    stdout.write(formatDoctorCheck(name, ok, detail));
    if (!ok) failures.push(name);
  }

  let runtimeReport = null;
  stdout.write('\n--- Runtime discovery ---\n');
  try {
    runtimeReport = await (deps.inspectRuntimes || inspectRuntimes)();
    stdout.write(`${formatRuntimesReport(runtimeReport)}\n`);
  } catch (error) {
    stdout.write(`runtime discovery failed: ${error.message}\n`);
    failures.push('runtime discovery');
  }

  stdout.write('\n--- Environment summary ---\n');
  try {
    const envReport = (deps.inspectEnv || inspectEnv)();
    stdout.write(`${formatEnvReport(envReport)}\n`);
  } catch (error) {
    stdout.write(`environment summary failed: ${error.message}\n`);
    failures.push('environment summary');
  }

  stdout.write('\n--- Terminal (PTY), informational ---\n');
  try {
    const { collectPtyDiagnostic } = require('./pty-doctor');
    const pty = await (deps.collectPtyDiagnostic || collectPtyDiagnostic)();
    const cap = pty.terminal_capability || {};
    stdout.write(`  level: ${cap.level || 'unknown'}${pty.terminal_workspace_pty_reason ? ` (${pty.terminal_workspace_pty_reason})` : ''}\n`);
    if (cap.remediation_command) stdout.write(`  fix: ${cap.remediation_command}\n`);
    if (!pty.terminal_workspace_pty) stdout.write('  details: chatcc doctor pty (does not affect the overall result)\n');
  } catch (error) {
    stdout.write(`  PTY status unavailable: ${error.message}\n`);
  }

  stdout.write('\n--- IM payload budget self-test ---\n');
  const payloadCheck = (deps.payloadBudgetSelfTest || payloadBudgetSelfTest)();
  stdout.write(`  bytes: ${payloadCheck.bytes}/${payloadCheck.max_bytes}\n`);
  stdout.write(`  truncated: ${payloadCheck.payload_truncated ? 'yes' : 'no'}\n`);
  stdout.write(formatDoctorCheck('payload under IM custom data budget', payloadCheck.ok));
  if (!payloadCheck.ok) failures.push('payload budget');

  const runtimeAvailable = (id) => {
    if (!runtimeReport || !Array.isArray(runtimeReport.runtimes)) return false;
    return runtimeReport.runtimes.some(runtime => runtime.id === id && runtime.status === 'ok');
  };

  if (parsed.skipRuntime) {
    stdout.write('\n--- Runtime doctors ---\n');
    stdout.write('  skipped: --skip-runtime\n');
  } else {
    const runtimeArgs = ['--cwd', parsed.cwd, parsed.prompt];
    if (parsed.skipClaude) {
      stdout.write('\n--- Claude doctor ---\n');
      stdout.write('  skipped: --skip-claude\n');
    } else if (runtimeAvailable('claude_code')) {
      stdout.write('\n--- Claude doctor ---\n');
      const code = await (deps.runClaudeDoctor || runClaudeDoctor)(runtimeArgs, deps);
      if (code !== 0) failures.push('claude doctor');
    } else {
      stdout.write('\n--- Claude doctor ---\n');
      stdout.write('  skipped: claude_code runtime unavailable\n');
    }

    if (parsed.skipCodex) {
      stdout.write('\n--- Codex doctor ---\n');
      stdout.write('  skipped: --skip-codex\n');
    } else if (runtimeAvailable('codex')) {
      stdout.write('\n--- Codex doctor ---\n');
      const code = await (deps.runCodexDoctor || runCodexDoctor)(runtimeArgs, deps);
      if (code !== 0) failures.push('codex doctor');
    } else {
      stdout.write('\n--- Codex doctor ---\n');
      stdout.write('  skipped: codex runtime unavailable\n');
    }
  }

  stdout.write('\n--- Doctor all result ---\n');
  if (failures.length) {
    stdout.write(`  result: FAIL\n`);
    stdout.write(`  failed_checks: ${failures.join(', ')}\n`);
    stdout.write('  next_steps: run `chatcc status`, `chatcc runtimes`, and the failing runtime doctor directly for details.\n');
    return 1;
  }
  stdout.write('  result: PASS\n');
  return 0;
}

module.exports = {
  parseClaudeDoctorArgs,
  parseCodexDoctorArgs,
  parseDoctorAllArgs,
  runClaudeDoctor,
  runCodexDoctor,
  runDoctorAll,
  usage,
  codexCommandArgs,
  buildCodexSafetyProbe,
  payloadBudgetSelfTest,
};
