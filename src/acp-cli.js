const os = require('os');
const path = require('path');
const { AcpProcessConnection } = require('./acp/process-launcher');
const { resolveExecutable, safeVersion } = require('./runtimes/binary-discovery');

const ACP_USAGE = [
  'Usage: chatcc acp probe kimi [--cwd <path>] [--prompt <text>] [--permission <cancel|allow-once|reject-once>] [--json]',
  '',
  'Runs one isolated ACP V1 text probe against an installed and logged-in Kimi Code CLI.',
  'Permission selection is exact: allow-once never falls back to allow-always or YOLO.',
  'The probe does not register Kimi as a product runtime.',
].join('\n');

function parseAcpArgs(args = []) {
  const options = {
    command: args[0] || '',
    runtime: args[1] || '',
    cwd: process.cwd(),
    prompt: '只回复 OK，不要调用工具',
    permission: 'cancel',
    json: false,
  };
  if (args.includes('--help') || args.includes('-h')) {
    options.help = true;
    return options;
  }
  if (options.command !== 'probe' || options.runtime !== 'kimi') {
    throw new Error('Only "chatcc acp probe kimi" is supported in this test version.');
  }
  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--cwd' || arg === '--prompt' || arg === '--permission') {
      const value = args[index + 1];
      if (!value) throw new Error(`${arg} requires a value.`);
      options[arg.slice(2)] = value;
      index += 1;
    } else {
      throw new Error(`Unknown ACP option: ${arg}`);
    }
  }
  if (!['cancel', 'allow-once', 'reject-once'].includes(options.permission)) {
    throw new Error('--permission must be cancel, allow-once, or reject-once.');
  }
  options.cwd = path.resolve(options.cwd);
  return options;
}

function resolveKimiCommand(env = process.env, options = {}) {
  const resolver = options.resolveExecutable || resolveExecutable;
  const home = options.home || os.homedir();
  const explicit = env.CHATCC_KIMI_BIN;
  if (explicit) return resolver(explicit, env, options) || '';
  return resolver('kimi', env, options)
    || resolver(path.join(home, '.kimi-code', 'bin', 'kimi'), env, options)
    || '';
}

function textFromUpdate(notification) {
  const update = notification?.update;
  if (update?.sessionUpdate !== 'agent_message_chunk') return '';
  return update.content?.type === 'text' ? String(update.content.text || '') : '';
}

function permissionResponseForPolicy(request, policy = 'cancel') {
  const options = Array.isArray(request?.options) ? request.options : [];
  const availableKinds = options.map(option => option.kind);
  if (policy === 'cancel') {
    return {
      response: { outcome: { outcome: 'cancelled' } },
      decision: { availableKinds, selectedKind: 'cancelled' },
    };
  }
  const requestedKind = policy.replace('-', '_');
  const selected = options.find(option => option.kind === requestedKind);
  if (!selected?.optionId) {
    const error = new Error(
      `ACP runtime did not offer ${requestedKind}; available options: ${availableKinds.join(', ') || 'none'}.`
    );
    error.code = 'ACP_PERMISSION_OPTION_UNAVAILABLE';
    error.availablePermissionKinds = availableKinds;
    throw error;
  }
  return {
    response: {
      outcome: {
        outcome: 'selected',
        optionId: selected.optionId,
      },
    },
    decision: {
      availableKinds,
      selectedKind: requestedKind,
    },
  };
}

async function probeKimi(options, deps = {}) {
  const env = deps.env || process.env;
  const command = deps.resolveKimiCommand
    ? deps.resolveKimiCommand(env)
    : resolveKimiCommand(env, deps);
  if (!command) {
    const error = new Error('Kimi Code CLI was not found. Install and log in to Kimi, or set CHATCC_KIMI_BIN.');
    error.code = 'ACP_BINARY_NOT_FOUND';
    throw error;
  }

  const updates = [];
  const permissions = [];
  let permissionFailure = null;
  const descriptor = {
    id: 'kimi_code',
    label: 'Kimi Code',
    command,
    args: ['acp'],
  };
  const connection = deps.connectionFactory
    ? deps.connectionFactory(descriptor, {
      onSessionUpdate: async notification => updates.push(notification),
      onPermissionRequest: async (request) => {
        try {
          const selection = permissionResponseForPolicy(request, options.permission);
          permissions.push(selection.decision);
          return selection.response;
        } catch (error) {
          permissionFailure = error;
          permissions.push({
            availableKinds: error.availablePermissionKinds || [],
            selectedKind: 'cancelled',
          });
          return { outcome: { outcome: 'cancelled' } };
        }
      },
    })
    : new AcpProcessConnection(descriptor, {
      onSessionUpdate: async notification => updates.push(notification),
      onPermissionRequest: async (request) => {
        try {
          const selection = permissionResponseForPolicy(request, options.permission);
          permissions.push(selection.decision);
          return selection.response;
        } catch (error) {
          permissionFailure = error;
          permissions.push({
            availableKinds: error.availablePermissionKinds || [],
            selectedKind: 'cancelled',
          });
          return { outcome: { outcome: 'cancelled' } };
        }
      },
    });

  try {
    const started = await connection.start({ cwd: options.cwd });
    const response = await connection.prompt(options.prompt);
    if (permissionFailure) throw permissionFailure;
    return {
      ok: true,
      runtime: 'kimi_code',
      adapter: 'acp_v1',
      command,
      runtimeVersion: (deps.safeVersion || safeVersion)(command, ['--version']),
      protocolVersion: started.initialize.protocolVersion,
      runtimeSessionId: started.sessionId,
      stopReason: response.stopReason || '',
      text: updates.map(textFromUpdate).join(''),
      updateCount: updates.length,
      permissionCount: permissions.length,
      permissionPolicy: options.permission,
      permissionDecisions: permissions,
    };
  } finally {
    await connection.close().catch(() => {});
  }
}

function formatProbeResult(result) {
  return [
    'CCLink Agent ACP Probe',
    `  status: ${result.ok ? 'ok' : 'failed'}`,
    `  runtime: ${result.runtime || 'kimi_code'}`,
    `  command: ${result.command || '-'}`,
    `  runtime_version: ${result.runtimeVersion || '-'}`,
    `  protocol_version: ${result.protocolVersion || '-'}`,
    `  runtime_session_id: ${result.runtimeSessionId || '-'}`,
    `  stop_reason: ${result.stopReason || '-'}`,
    `  permission_requests: ${result.permissionCount || 0}`,
    `  permission_policy: ${result.permissionPolicy || 'cancel'}`,
    `  permission_decisions: ${JSON.stringify(result.permissionDecisions || [])}`,
    `  text: ${result.text || '-'}`,
  ].join('\n');
}

async function runAcpCommand(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  let options;
  try {
    options = parseAcpArgs(args);
    if (options.help) {
      stdout.write(`${ACP_USAGE}\n`);
      return 0;
    }
    const result = await probeKimi(options, deps);
    stdout.write(options.json
      ? `${JSON.stringify(result)}\n`
      : `${formatProbeResult(result)}\n`);
    return 0;
  } catch (error) {
    const result = {
      ok: false,
      runtime: 'kimi_code',
      adapter: 'acp_v1',
      code: error.code || 'ACP_PROBE_FAILED',
      error: error.message,
      availablePermissionKinds: error.availablePermissionKinds || undefined,
    };
    if (options?.json) stdout.write(`${JSON.stringify(result)}\n`);
    else {
      stderr.write(`ACP probe failed [${result.code}]: ${result.error}\n`);
      stderr.write(`${ACP_USAGE}\n`);
    }
    return 1;
  }
}

module.exports = {
  ACP_USAGE,
  parseAcpArgs,
  resolveKimiCommand,
  textFromUpdate,
  permissionResponseForPolicy,
  probeKimi,
  formatProbeResult,
  runAcpCommand,
};
