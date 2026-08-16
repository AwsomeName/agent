const fs = require('fs');
const path = require('path');
const {
  CCLinkStudioRemoteRuntime,
  createCCLinkStudioRemoteServer,
  connectCCLinkStudioRemoteWebSocket,
} = require('./cclink-studio-remote');
const { readTokenFile } = require('./remote-auth');

function parseArgs(args = []) {
  const options = {
    host: '127.0.0.1',
    port: 17374,
    workspaceRoot: process.cwd(),
    allowMockToken: false,
    verboseProtocolLog: false,
    printCapability: false,
    printWorkspaceRoot: false,
    printRuntimeProbe: false,
    printProtocolCheck: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const next = () => {
      i += 1;
      if (i >= args.length) throw new Error(`Missing value for ${arg}`);
      return args[i];
    };
    switch (arg) {
      case '--host': options.host = next(); break;
      case '--port': options.port = Number(next()); break;
      case '--workspace':
      case '--workspace-root': options.workspaceRoot = path.resolve(next()); break;
      case '--connect-url': options.connectUrl = next(); break;
      case '--env': options.env = next(); break;
      case '--dev-token': options.devToken = next(); break;
      case '--dev-token-file': options.devTokenFile = path.resolve(next()); break;
      case '--public-key-file': options.publicKeyFile = path.resolve(next()); break;
      case '--audience': options.audience = next(); break;
      case '--allow-mock-token': options.allowMockToken = true; break;
      case '--verbose-protocol-log': options.verboseProtocolLog = true; break;
      case '--print-capability': options.printCapability = true; break;
      case '--print-workspace-root': options.printWorkspaceRoot = true; break;
      case '--print-runtime-probe': options.printRuntimeProbe = true; break;
      case '--print-protocol-check': options.printProtocolCheck = true; break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown cclink-studio option: ${arg}`);
    }
  }
  if (options.env && !options.connectUrl) {
    const suffix = options.env === 'staging' ? 'STAGING_URL' : 'DEV_URL';
    options.connectUrl = process.env[`CCLINK_STUDIO_REMOTE_${suffix}`] || '';
  }
  if (!options.devToken && options.devTokenFile) options.devToken = readTokenFile(options.devTokenFile);
  return options;
}

function usage() {
  return [
    'Usage: chatcc cclink-studio [options]',
    '',
    'Options:',
    '  --host <host>                 Local HTTP host (default 127.0.0.1)',
    '  --port <port>                 Local HTTP port (default 17374)',
    '  --workspace <path>            Default workspace root for token-less root claims',
    '  --connect-url <wss-url>       Also connect to CCLink Studio dev/staging relay',
    '  --env <dev|staging>           Resolve relay URL from CCLINK_STUDIO_REMOTE_*',
    '  --dev-token <jwt>             Development remote session token',
    '  --dev-token-file <path>       Read development remote session token from file',
    '  --public-key-file <path>      private-serv JWT public key',
    '  --audience <aud>              Require one JWT audience (default cclink-studio-remote)',
    '  --allow-mock-token            Allow mock:<client>:<scopes>:<roots> tokens for local debug',
    '  --verbose-protocol-log        Print sanitized protocol events to stderr',
    '  --print-capability            Print capability probe JSON at startup',
    '  --print-workspace-root        Print effective workspace root at startup',
    '  --print-runtime-probe         Print Claude/Codex runtime probe JSON at startup',
    '  --print-protocol-check        Print protocol compatibility sample at startup',
  ].join('\n');
}

function printStartupDiagnostics(runtime, options, stdout) {
  const token = options.devToken || (options.allowMockToken ? `mock:cclink-studio-dev:remote:*:${runtime.workspaceRoot}` : '');
  let principal = null;
  if (token) {
    try {
      principal = runtime.authenticate(token, options);
    } catch (error) {
      stdout.write(`${JSON.stringify({
        type: 'cclink_studio_remote_token_error',
        code: error.code || 'TOKEN_ERROR',
        message: error.message,
      })}\n`);
    }
  }
  if (options.printWorkspaceRoot) {
    stdout.write(`${JSON.stringify({
      type: 'cclink_studio_remote_workspace_root',
      workspace_root: runtime.workspaceRoot,
      exists: fs.existsSync(runtime.workspaceRoot),
    }, null, 2)}\n`);
  }
  if (principal && options.printCapability) {
    stdout.write(`${JSON.stringify({
      type: 'cclink_studio_remote_capability',
      payload: runtime.capabilityProbe(principal, 'startup-capability'),
    }, null, 2)}\n`);
  }
  if (principal && options.printRuntimeProbe) {
    stdout.write(`${JSON.stringify({
      type: 'cclink_studio_remote_runtime_probe',
      payload: runtime.runtimeProbe(principal, {}, 'startup-runtime-probe'),
    }, null, 2)}\n`);
  }
  if (principal && options.printProtocolCheck) {
    stdout.write(`${JSON.stringify({
      type: 'cclink_studio_remote_protocol_check',
      payload: runtime.protocolCheck(principal, {
        protocol_version: 1,
        min_protocol_version: 1,
      }, 'startup-protocol-check'),
    }, null, 2)}\n`);
  }
}

function runCCLinkStudioRemoteCommand(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  try {
    const options = parseArgs(args);
    if (options.help) {
      stdout.write(`${usage()}\n`);
      return 0;
    }
    const runtime = new CCLinkStudioRemoteRuntime(options);
    printStartupDiagnostics(runtime, options, stdout);
    const { server } = createCCLinkStudioRemoteServer({ ...options, runtime });
    server.listen(options.port, options.host, () => {
      stdout.write(`CCLink Studio Remote listening on http://${options.host}:${options.port}\n`);
      stdout.write(`Workspace root: ${runtime.workspaceRoot}\n`);
      if (options.allowMockToken) {
        stdout.write(`Mock token: mock:cclink-studio-dev:remote:*:${runtime.workspaceRoot}\n`);
      }
      if (options.connectUrl) stdout.write(`Connecting relay: ${options.connectUrl}\n`);
    });
    const ws = connectCCLinkStudioRemoteWebSocket({ ...options, runtime });
    if (ws) {
      ws.on('open', () => stdout.write('CCLink Studio Remote relay connected\n'));
      ws.on('close', (code) => stderr.write(`CCLink Studio Remote relay closed: ${code}\n`));
      ws.on('error', (error) => stderr.write(`CCLink Studio Remote relay error: ${error.message}\n`));
    }
    return null;
  } catch (error) {
    stderr.write(`cclink-studio failed: ${error.message}\n`);
    stderr.write(`${usage()}\n`);
    return 1;
  }
}

module.exports = {
  parseArgs,
  usage,
  runCCLinkStudioRemoteCommand,
};
