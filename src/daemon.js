const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { getLogFilePath } = require('./log-rotation');
const { buildDaemonEnv, hostEnvSummary } = require('./host-env');
const {
  DAEMON_PROTOCOL_FILE,
  assertDaemonLockProtocol,
} = require('./daemon-protocol-state');

const SERVICE_NAME = 'chatcc-agent';
const SERVICE_FILE = `/etc/systemd/system/${SERVICE_NAME}.service`;
const USAGE = [
  'Usage: chatcc <command>',
  '',
  'Core commands:',
  '  pair                 Pair this Agent with CCLink',
  '  ping                 Check CloudBase reachability with Agent credentials',
  '  status               Show lightweight Agent status',
  '  start                Start the Agent daemon',
  '  stop                 Stop the Agent daemon',
  '  restart              Restart the Agent daemon',
  '  doctor <runtime>     Run runtime diagnostics (claude|codex, codex supports --runtime)',
  '  doctor pty           Read-only Terminal (node-pty) diagnostic with fix command',
  '  sessions             Inspect local Agent sessions',
  '  usage <command>      Inspect usage health, sync revisions, or backfill local logs',
  '  usage subscriptions [--runtime ID] [--json]  Read local plan metadata separately from usage',
  '  runtimes             Inspect runtime discovery',
  '  acp probe kimi       Run an isolated Kimi ACP V1 text probe',
  '  env                  Inspect Agent environment',
  '  logs                 Inspect local Agent logs',
  '  support-bundle       Create a local redacted diagnostics bundle',
  '  cclink-studio        Start the CCLink Studio remote protocol/debug endpoint',
  '  skill <command>      Manage Agent skills',
  '  service <command>    Manage Linux systemd service (install|uninstall|status)',
  '  reset                Clear local Agent identity and session state (--dry-run|--yes)',
  '  --version            Print installed Agent version',
].join('\n');

const CHATCC_DIR = path.join(os.homedir(), '.chatcc');
const PID_FILE = path.join(CHATCC_DIR, 'agent.pid');
const PAIRING_RELOAD_FILE = path.join(CHATCC_DIR, 'pairing-reload.json');

function ensureDir() {
  if (!fs.existsSync(CHATCC_DIR)) fs.mkdirSync(CHATCC_DIR, { recursive: true });
}

function readPid() {
  try {
    return parseInt(fs.readFileSync(PID_FILE, 'utf-8').trim(), 10);
  } catch { return null; }
}

function writePid(pid) {
  fs.writeFileSync(PID_FILE, String(pid), 'utf-8');
  fs.chmodSync(PID_FILE, 0o600);
}

function removePid() {
  try { fs.unlinkSync(PID_FILE); } catch {}
}

function isRunning(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function isSystemdServiceActive() {
  if (process.platform !== 'linux' || !fs.existsSync(SERVICE_FILE)) return false;
  try {
    execFileSync('systemctl', ['is-active', '--quiet', SERVICE_NAME], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function runningDaemon() {
  if (isSystemdServiceActive()) {
    try {
      const pid = Number(execFileSync(
        'systemctl',
        ['show', '--property', 'MainPID', '--value', SERVICE_NAME],
        { encoding: 'utf8' }
      ).trim());
      return { running: true, pid: Number.isInteger(pid) && pid > 0 ? pid : null };
    } catch {
      return { running: true, pid: null };
    }
  }
  const pid = readPid();
  return { running: Boolean(pid && isRunning(pid)), pid };
}

function assertRunningDaemonLockProtocol() {
  const daemon = runningDaemon();
  if (!daemon.running) return null;
  return assertDaemonLockProtocol(CHATCC_DIR, daemon.pid);
}

function hasValidCredentials() {
  try {
    const credFile = path.join(CHATCC_DIR, 'credentials.json');
    if (!fs.existsSync(credFile)) return false;
    const data = JSON.parse(fs.readFileSync(credFile, 'utf-8'));
    if (!data.expires_at) return false;
    // Same logic as config.js readCachedCredentials: must have >1 day remaining
    return Date.now() < new Date(data.expires_at).getTime() - 86400000;
  } catch { return false; }
}

function spawnDaemon() {
  const logPath = getLogFilePath(CHATCC_DIR);
  const logFd = fs.openSync(logPath, 'a');
  const envResult = buildDaemonEnv(process.env);
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js'), '--daemon'], {
    cwd: os.homedir(),
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: envResult.env,
  });

  child.unref();
  fs.closeSync(logFd);
  writePid(child.pid);
  console.log(`Host env: ${hostEnvSummary(envResult)}`);

  return child;
}

function cmdStart() {
  const oldPid = readPid();
  if (oldPid && isRunning(oldPid)) {
    console.log(`CCLink Agent already running (PID ${oldPid})`);
    process.exit(1);
  }
  removePid();
  ensureDir();

  const { tryRenewFromRaw, validateAgentExists } = require('./config');

  (async () => {
    const { readPairedClients, readRawCredentials, syncPairedClientsFromCloud } = require('./config');
    const rawCredentials = readRawCredentials();
    const pairedClients = rawCredentials?.agent_im_user_id
      ? await syncPairedClientsFromCloud(rawCredentials.agent_im_user_id, rawCredentials)
      : readPairedClients();
    if (pairedClients.length === 0) {
      console.log('No paired App clients. Run "chatcc pair" first, then run "chatcc start".');
      process.exit(1);
    }

    if (hasValidCredentials()) {
      // Credentials look valid locally, but verify agent still exists on server
      console.log('Verifying agent status...');
      const valid = await validateAgentExists();
      if (!valid) {
        console.log('Agent no longer exists on server (account may have been reset).');
        console.log('Local credentials were kept for safety. Run "chatcc reset" only if you explicitly want to clear local state.');
        console.log('Please run "chatcc pair" with a new Setup Code to repair pairing, then run "chatcc start".');
        process.exit(1);
      }
      console.log('Agent verified. Starting daemon...');
      const child = spawnDaemon();
      setTimeout(() => {
        if (isRunning(child.pid)) {
          console.log(`CCLink Agent started (PID ${child.pid})`);
          console.log(`Log: ${getLogFilePath(CHATCC_DIR)}`);
        } else {
          console.log('CCLink Agent failed to start. Check log:');
          console.log(`  ${getLogFilePath(CHATCC_DIR)}`);
          removePid();
          process.exit(1);
        }
      }, 1500);
      return;
    }

    // Credentials expired or missing — try renewal
    console.log('Credentials expired or missing. Attempting auto-renewal...');
    const renewed = await tryRenewFromRaw();
    if (renewed) {
      console.log('Credentials renewed successfully. Starting daemon...');
      const child = spawnDaemon();
      setTimeout(() => {
        if (isRunning(child.pid)) {
          console.log(`CCLink Agent started (PID ${child.pid})`);
          console.log(`Log: ${getLogFilePath(CHATCC_DIR)}`);
        } else {
          console.log('CCLink Agent failed to start. Check log:');
          console.log(`  ${getLogFilePath(CHATCC_DIR)}`);
          removePid();
          process.exit(1);
        }
      }, 1500);
    } else {
      console.log('Auto-renewal failed. Please run "chatcc pair" with a Setup Code, then run "chatcc start".');
      process.exit(1);
    }
  })();
}

function cmdStop() {
  const pid = readPid();
  if (!pid) {
    console.log('CCLink Agent is not running');
    process.exit(0);
  }
  if (!isRunning(pid)) {
    console.log('CCLink Agent is not running (stale PID file)');
    removePid();
    process.exit(0);
  }

  process.kill(pid, 'SIGTERM');

  let waited = 0;
  const check = setInterval(() => {
    waited += 500;
    if (!isRunning(pid) || waited >= 10000) {
      clearInterval(check);
      if (isRunning(pid)) {
        process.kill(pid, 'SIGKILL');
        console.log(`CCLink Agent force-killed (PID ${pid})`);
      } else {
        console.log(`CCLink Agent stopped (PID ${pid})`);
      }
      removePid();
    }
  }, 500);
}

function cmdRestart() {
  const pid = readPid();
  if (pid && isRunning(pid)) {
    process.kill(pid, 'SIGTERM');
    let waited = 0;
    const check = setInterval(() => {
      waited += 500;
      if (!isRunning(pid) || waited >= 10000) {
        clearInterval(check);
        if (isRunning(pid)) process.kill(pid, 'SIGKILL');
        removePid();
        cmdStart();
      }
    }, 500);
  } else {
    removePid();
    cmdStart();
  }
}

function activateAgentAfterPair() {
  if (isSystemdServiceActive()) {
    console.log('');
    requestPairingReload();
    reportPairingReloadIfUnacknowledged();
    console.log('  ✓ Running Agent will load the new pairing without stopping active tasks.');
    console.log('    This App device can use the standard connection immediately; text encryption negotiates separately.');
    return;
  }

  const pid = readPid();
  if (pid && isRunning(pid)) {
    console.log('');
    requestPairingReload();
    reportPairingReloadIfUnacknowledged();
    console.log('  ✓ Running Agent will load the new pairing without stopping active tasks.');
    console.log('    This App device can use the standard connection immediately; text encryption negotiates separately.');
    return;
  }

  if (pid) removePid();
  console.log('');
  console.log('  Starting Agent...');
  cmdStart();
}

function requestPairingReload() {
  ensureDir();
  const tmp = `${PAIRING_RELOAD_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ requested_at: new Date().toISOString() }), {
    encoding: 'utf8', mode: 0o600,
  });
  fs.renameSync(tmp, PAIRING_RELOAD_FILE);
}

function reportPairingReloadIfUnacknowledged() {
  setTimeout(() => {
    if (!fs.existsSync(PAIRING_RELOAD_FILE)) return;
    console.log('  ! Running Agent has not acknowledged the new pairing yet.');
    console.log('    Active tasks were not interrupted. If the App remains offline, restart after they finish: chatcc restart');
  }, 3500);
}

function cmdStatus() {
  const { runStatusCommand } = require('./status-cli');
  runStatusCommand(process.argv.slice(3))
    .then(code => process.exit(code))
    .catch((err) => {
      console.error('Status failed:', err.message);
      process.exit(1);
    });
}

function cmdPing() {
  const { runPingCommand } = require('./ping-cli');
  runPingCommand(process.argv.slice(3))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('Ping failed:', err.message);
      process.exit(1);
    });
}

function runSetupPair() {
  console.log('');
  console.log('  Pair this Agent with CCLink');
  console.log('  Generate a Setup Code in the App, then paste it here.');
  console.log('');

  const { spawn: fgSpawn } = require('child_process');
  const fg = fgSpawn(process.execPath, [path.join(__dirname, 'index.js'), '--setup'], {
    cwd: os.homedir(),
    stdio: 'inherit',
    env: { ...process.env },
  });
  fg.on('exit', (code) => {
    if (code === 0) {
      console.log('');
      console.log('  ✓ Pairing saved.');
      activateAgentAfterPair();
    } else {
      process.exit(code || 1);
    }
  });
}

function runAddClientPair(options = {}) {
  const {
    callCloudFunction,
    getHostname,
    addPairedClient,
    assertActiveSequenceState,
    readPairedClients,
    readRawCredentials,
    CREDENTIALS_FILE,
  } = require('./config');
  const readline = require('readline');

  const clients = readPairedClients();
  if (clients.length === 0) {
    if (!options.allowCredentialsOnly) {
      console.log('No existing paired client. Starting first-time pairing.');
      runSetupPair();
      return;
    }
    console.log('Existing Agent credentials found, but local paired clients are empty.');
    console.log('Repairing the local paired client list with a fresh App Setup Code.');
  }

  console.log('');
  console.log(clients.length === 0
    ? '  Pair this Agent with CCLink App'
    : '  Pair this Agent with another CCLink App');
  console.log('  Generate a Setup Code in that App, then paste it here.');
  console.log('');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('  Enter Setup Code: ', async (input) => {
    rl.close();
    const code = input.trim();
    if (!code.startsWith('CC-') || code.length < 6) {
      console.log('  Invalid format. Setup Code should start with CC-');
      process.exit(1);
    }

    const atIdx = code.indexOf('@');
    if (atIdx === -1) {
      console.log('  ✗ Invalid format. Setup Code should contain environment info (CC-XXXX@tcb_env)');
      process.exit(1);
    }
    const setupCode = code.slice(0, atIdx);
    const tcbEnv = code.slice(atIdx + 1);
    if (!/^[a-z0-9-]+$/.test(tcbEnv)) {
      console.log('  ✗ Invalid format. Environment info may contain only lowercase letters, numbers, and hyphens.');
      process.exit(1);
    }

    console.log('  Validating...');
    try {
      const activeCredentials = readRawCredentials();
      assertActiveSequenceState({
        credentialsFile: CREDENTIALS_FILE,
        seqFilePath: path.join(path.dirname(CREDENTIALS_FILE), 'seq.json'),
      });
      const result = await callCloudFunction('addClientToAgent', {
        setup_code: setupCode,
        agent_hostname: getHostname(),
        agent_im_user_id: activeCredentials?.agent_im_user_id || '',
        renew_token: activeCredentials?.renew_token || '',
      }, tcbEnv);
      if (result.code !== 'OK') {
        if (result.code === 'AGENT_NOT_FOUND') {
          console.log('  ✗ The saved Agent identity no longer exists in the cloud.');
          console.log('  Delete the old server in the App, then run:');
          console.log('    chatcc reset --yes');
          console.log('    chatcc pair');
          process.exit(1);
        }
        if (result.code === 'CLIENT_LIMIT') {
          console.log('  ✗ ' + (result.message || result.code));
          console.log('  Remove an old paired App first, then run `chatcc pair` again.');
          process.exit(1);
        }
        console.log('  ✗ ' + (result.message || result.code));
        process.exit(1);
      }
      addPairedClient(
        result.data.new_client_id,
        'owner',
        result.data.new_client_info || {}
      );
      try {
        require('./e2ee-key-store').getDefaultE2EEKeyStore()
          .stagePairing(result.data.new_client_id, setupCode);
      } catch (error) {
        console.warn(
          `[E2EE] Client paired without text encryption client=${result.data.new_client_id} `
          + `code=${error.code || error.message}`
        );
      }
      console.log(`  ✓ Paired client: ${formatClientLabel({
        client_id: result.data.new_client_id,
        ...(result.data.new_client_info || {}),
      })}`);
      console.log(`  Total clients: ${result.data.total_clients}`);
      activateAgentAfterPair();
    } catch (e) {
      console.log('  ✗ Pairing failed: ' + e.message);
      if (e.code === 'AGENT_IDENTITY_REPAIR_REQUIRED') {
        console.log('  Delete the old server in the App, then run:');
        console.log('    chatcc reset --yes');
        console.log('    chatcc pair');
      }
      process.exit(1);
    }
  });
}

function cmdPair() {
  ensureDir();
  const { readRawCredentials, assertActiveSequenceState } = require('./config');
  try {
    assertRunningDaemonLockProtocol();
    assertActiveSequenceState();
  } catch (error) {
    console.log(`  ✗ ${error.message}`);
    process.exit(1);
    return;
  }
  // Credential expiry does not erase identity ownership. Reuse the existing
  // identity through addClientToAgent instead of creating an orphan in cloud.
  const hasCredentials = Boolean(readRawCredentials()?.agent_im_user_id);
  if (hasCredentials) {
    runAddClientPair({ allowCredentialsOnly: true });
  } else {
    runSetupPair();
  }
}

function askQuestion(question) {
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function shortClientID(clientID) {
  const text = String(clientID || '');
  if (text.length <= 12) return text;
  return text.slice(0, 8) + '...' + text.slice(-6);
}

function formatClientLabel(client) {
  const device = client.device_name || client.user_id || 'Unknown App';
  const platform = [client.platform, client.os].filter(Boolean).join(' ');
  const since = client.paired_at ? String(client.paired_at).slice(0, 10) : '';
  const parts = [device, platform, since].filter(Boolean);
  return `${parts.join(' · ')} · ${shortClientID(client.client_id)}`;
}

async function resolveUnpairTarget(clients, args) {
  const nonFlagArgs = args.filter(a => !a.startsWith('--'));
  if (args.includes('--all')) return { all: true };
  if (nonFlagArgs[0]) {
    const arg = nonFlagArgs[0];
    if (arg.toLowerCase() === 'all') return { all: true };
    const numeric = Number(arg);
    if (Number.isInteger(numeric) && numeric >= 1 && numeric <= clients.length) {
      return { clientID: clients[numeric - 1].client_id };
    }
    return { clientID: arg };
  }
  if (clients.length === 1) return { clientID: clients[0].client_id };

  console.log('');
  console.log('  Paired clients:');
  clients.forEach((client, index) => {
    console.log(`    ${index + 1}. ${formatClientLabel(client)}`);
  });
  console.log('');
  console.log('  Choose a number. Advanced users may paste a full client id.');
  const answer = await askQuestion('  Unpair which App? ');
  if (answer.toLowerCase() === 'all') return { all: true };
  const numeric = Number(answer);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= clients.length) {
    return { clientID: clients[numeric - 1].client_id };
  }
  return { clientID: answer };
}

async function cmdUnpair() {
  ensureDir();
  try {
    assertRunningDaemonLockProtocol();
  } catch (error) {
    console.log(`  ✗ ${error.message}`);
    process.exit(1);
    return;
  }
  const {
    callCloudFunction,
    readPairedClients,
    removePairedClient,
    readRawCredentials,
  } = require('./config');

  const args = process.argv.slice(3);
  const credentials = readRawCredentials();
  if (!credentials || !credentials.agent_im_user_id || !credentials.renew_token || !credentials.tcb_env) {
    console.log('No Agent credentials found. Nothing to unpair.');
    console.log('If you want to clear local stale state, run "chatcc reset".');
    process.exit(1);
  }

  const clients = readPairedClients();
  if (clients.length === 0) {
    console.log('No paired App clients found locally.');
    console.log('If this looks stale, run "chatcc pair" with a fresh Setup Code.');
    process.exit(0);
  }

  const target = await resolveUnpairTarget(clients, args);
  if (target.all && !args.includes('--yes')) {
    const confirm = await askQuestion('  This will unpair all App clients from this Agent. Type "UNPAIR ALL" to continue: ');
    if (confirm !== 'UNPAIR ALL') {
      console.log('Cancelled.');
      process.exit(1);
    }
  }
  if (!target.all && !target.clientID) {
    console.log('Client ID is required.');
    process.exit(1);
  }

  console.log('Unpairing...');
  try {
    const result = await callCloudFunction('agentUnpairClient', {
      agent_im_user_id: credentials.agent_im_user_id,
      renew_token: credentials.renew_token,
      target_client_id: target.clientID,
      all_clients: target.all === true,
    }, credentials.tcb_env);

    if (result.code !== 'OK') {
      console.log('  ✗ ' + (result.message || result.code));
      process.exit(1);
    }

    const removed = result.data?.removed_clients || [];
    for (const id of removed) removePairedClient(id);

    console.log(`  ✓ Unpaired ${removed.length} client(s).`);
    if (removed.length > 0) {
      for (const id of removed) {
        const oldClient = clients.find(c => c.client_id === id) || { client_id: id };
        console.log(`    ${formatClientLabel(oldClient)}`);
      }
    }
    const remaining = readPairedClients();
    console.log(`  Remaining local clients: ${remaining.length}`);
    const pid = readPid();
    if (pid && isRunning(pid)) {
      console.log('');
      console.log('  Agent is currently running. Run "chatcc restart" to apply the updated client allowlist immediately.');
    }
    if (remaining.length === 0) {
      console.log('');
      console.log('  No App clients remain. To pair again, run "chatcc pair", then "chatcc start" or "chatcc restart".');
    }
  } catch (e) {
    console.log('  ✗ Network error: ' + e.message);
    process.exit(1);
  }
}

function cmdCode() {
  console.log('Deprecated: `chatcc code` is hidden. Use `chatcc status`; use `chatcc pair` to pair another App.');
  console.log('');
  const { readPairedClients } = require('./config');

  const credFile = path.join(CHATCC_DIR, 'credentials.json');
  let agentID = '(unknown)';
  let credStatus = 'no credentials';

  try {
    if (fs.existsSync(credFile)) {
      const data = JSON.parse(fs.readFileSync(credFile, 'utf-8'));
      agentID = data.agent_im_user_id || agentID;
      const remaining = (new Date(data.expires_at).getTime() - Date.now()) / 86400000;
      if (remaining > 0) {
        credStatus = `credentials expire in ${Math.ceil(remaining)}d`;
      } else {
        credStatus = 'credentials expired';
      }
    }
  } catch {}

  const clients = readPairedClients();
  const pid = readPid();
  const running = pid && isRunning(pid);

  console.log('');
  console.log('  Agent ID:', agentID);
  console.log('  Status:', credStatus);
  if (clients.length > 0) {
    console.log(`  Paired clients (${clients.length}):`);
    clients.forEach((client, index) => {
      console.log(`    ${index + 1}. ${formatClientLabel(client)}`);
    });
  } else {
    console.log('  Paired clients: (none)');
  }
  console.log('  Daemon:', running ? `running (PID ${pid})` : 'stopped');
  console.log('');
  console.log('  To pair another App: chatcc pair');
  console.log('  To unpair: delete this server in the App. Advanced fallback: chatcc unpair');
  console.log('');
}

function generateServiceFile() {
  const nodePath = process.execPath;
  const indexPath = path.join(__dirname, 'index.js');
  return `[Unit]
Description=CCLink Agent Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${nodePath} ${indexPath} --daemon
WorkingDirectory=${os.homedir()}
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=CHATCC_LOAD_HOST_ENV=1

[Install]
WantedBy=multi-user.target
`;
}

function cmdInstall() {
  if (process.platform !== 'linux') {
    console.log('Error: systemd install is only supported on Linux');
    process.exit(1);
  }

  try {
    execFileSync('which', ['systemctl'], { stdio: 'pipe' });
  } catch {
    console.log('Error: systemctl not found. Is systemd installed?');
    process.exit(1);
  }

  try {
    fs.accessSync('/etc/systemd/system', fs.constants.W_OK);
  } catch {
    console.log('This command needs root. Re-run with: sudo chatcc service install');
    process.exit(1);
  }

  const existing = fs.existsSync(SERVICE_FILE);
  if (existing) {
    console.log(`${SERVICE_NAME} service already installed. Reinstalling...`);
  }

  const content = generateServiceFile();
  fs.writeFileSync(SERVICE_FILE, content, 'utf-8');

  execFileSync('systemctl', ['daemon-reload'], { stdio: 'inherit' });
  execFileSync('systemctl', ['enable', SERVICE_NAME], { stdio: 'inherit' });

  // Stop the manually-spawned daemon first (if running) — systemd will take over
  const pid = readPid();
  if (pid && isRunning(pid)) {
    console.log('Stopping existing daemon (systemd will manage it now)...');
    process.kill(pid, 'SIGTERM');
  }

  execFileSync('systemctl', ['start', SERVICE_NAME], { stdio: 'inherit' });
  console.log('');
  console.log(`${SERVICE_NAME} installed and started.`);
  console.log(`  Auto-start on boot: enabled`);
  console.log(`  Auto-restart on crash: enabled (5s delay)`);
  console.log(`  Manage with: systemctl <start|stop|status> ${SERVICE_NAME}`);
}

function cmdUninstall() {
  if (process.platform !== 'linux') {
    console.log('Error: systemd is only supported on Linux');
    process.exit(1);
  }

  if (!fs.existsSync(SERVICE_FILE)) {
    console.log(`${SERVICE_NAME} service is not installed.`);
    process.exit(0);
  }

  try {
    fs.accessSync('/etc/systemd/system', fs.constants.W_OK);
  } catch {
    console.log('This command needs root. Re-run with: sudo chatcc service uninstall');
    process.exit(1);
  }

  try { execFileSync('systemctl', ['stop', SERVICE_NAME], { stdio: 'inherit' }); } catch {}
  try { execFileSync('systemctl', ['disable', SERVICE_NAME], { stdio: 'inherit' }); } catch {}
  fs.unlinkSync(SERVICE_FILE);
  execFileSync('systemctl', ['daemon-reload'], { stdio: 'inherit' });

  console.log('');
  console.log(`${SERVICE_NAME} uninstalled.`);
}

function cmdService() {
  const subcommand = process.argv[3];
  switch (subcommand) {
    case 'install':
      cmdInstall();
      return;
    case 'uninstall':
      cmdUninstall();
      return;
    case 'status':
      cmdServiceStatus();
      return;
    default:
      console.log('Usage: chatcc service <install|uninstall|status>');
      process.exit(1);
  }
}

function cmdServiceStatus() {
  if (process.platform !== 'linux') {
    console.log('CCLink Agent service: unsupported');
    console.log('  systemd service management is only supported on Linux.');
    process.exit(1);
  }

  let hasSystemctl = true;
  try {
    execFileSync('which', ['systemctl'], { stdio: 'pipe' });
  } catch {
    hasSystemctl = false;
  }

  const installed = fs.existsSync(SERVICE_FILE);
  let active = false;
  let enabled = false;
  if (hasSystemctl && installed) {
    try {
      execFileSync('systemctl', ['is-active', '--quiet', SERVICE_NAME], { stdio: 'ignore' });
      active = true;
    } catch {}
    try {
      execFileSync('systemctl', ['is-enabled', '--quiet', SERVICE_NAME], { stdio: 'ignore' });
      enabled = true;
    } catch {}
  }

  console.log('CCLink Agent service:');
  console.log(`  systemctl: ${hasSystemctl ? 'available' : 'missing'}`);
  console.log(`  installed: ${installed ? 'yes' : 'no'}`);
  console.log(`  active: ${active ? 'yes' : 'no'}`);
  console.log(`  enabled: ${enabled ? 'yes' : 'no'}`);
  console.log(`  service_file: ${SERVICE_FILE}`);
}

function resetTargets() {
  const targets = [
    path.join(CHATCC_DIR, 'credentials.json'),
    path.join(CHATCC_DIR, 'paired-clients.json'),
    path.join(CHATCC_DIR, 'paired-client.json'),
    path.join(CHATCC_DIR, 'sessions.json'),
    path.join(CHATCC_DIR, 'seq.json'),
    path.join(CHATCC_DIR, 'seq.json.bak'),
    path.join(CHATCC_DIR, 'seq.json.guard'),
    path.join(CHATCC_DIR, 'pair-provision.json'),
    path.join(CHATCC_DIR, 'pair-provision-staging'),
    path.join(CHATCC_DIR, 'e2ee-keys.json'),
    path.join(CHATCC_DIR, 'e2ee-security.json'),
    path.join(CHATCC_DIR, '.paired-clients-state-lock'),
    path.join(CHATCC_DIR, DAEMON_PROTOCOL_FILE),
    PAIRING_RELOAD_FILE,
  ];
  try {
    for (const name of fs.readdirSync(CHATCC_DIR)) {
      if (name === 'e2ee-state.lock'
          || name.startsWith('.e2ee-state.lock.')
          || name.startsWith('.e2ee-state.lock-private.')
          || name.startsWith('.e2ee-state.owner.')) {
        targets.push(path.join(CHATCC_DIR, name));
      }
    }
  } catch {}
  return [...new Set(targets)];
}

async function cmdReset() {
  const args = process.argv.slice(3);
  const dryRun = args.includes('--dry-run');
  const yes = args.includes('--yes');
  const unknown = args.find(arg => arg !== '--dry-run' && arg !== '--yes');
  if (unknown) {
    console.log(`Unknown reset option: ${unknown}`);
    console.log('Usage: chatcc reset [--dry-run|--yes]');
    process.exit(1);
  }

  const files = resetTargets();
  const existing = files.filter(f => fs.existsSync(f));
  const pid = readPid();

  console.log('CCLink Agent reset will clear local Agent identity and session state.');
  console.log(`  Daemon: ${pid && isRunning(pid) ? `running (PID ${pid})` : 'not running'}`);
  console.log('  Files:');
  for (const f of files) {
    console.log(`    ${fs.existsSync(f) ? 'will delete' : 'not found  '} ${f}`);
  }

  if (dryRun) {
    console.log('');
    console.log('Dry run only. No files were deleted and the daemon was not stopped.');
    return;
  }

  if (!yes) {
    const answer = await askQuestion('Type RESET to continue: ');
    if (answer !== 'RESET') {
      console.log('Cancelled. No files were deleted and the daemon was not stopped.');
      process.exit(1);
    }
  }

  // Stop daemon only after explicit confirmation.
  if (pid && isRunning(pid)) {
    console.log('Stopping running agent...');
    process.kill(pid, 'SIGTERM');
    let waited = 0;
    while (isRunning(pid) && waited < 10000) {
      execFileSync('sleep', ['0.5']);
      waited += 500;
    }
    if (isRunning(pid)) process.kill(pid, 'SIGKILL');
    removePid();
  } else {
    removePid();
  }

  let cleared = 0;
  const failures = [];
  const deletionTargets = resetTargets().filter(f => fs.existsSync(f));
  for (const f of deletionTargets) {
    try {
      if (fs.existsSync(f)) {
        fs.rmSync(f, { recursive: true, force: true });
        if (fs.existsSync(f)) {
          const error = new Error('path still exists after delete');
          error.code = 'DELETE_INCOMPLETE';
          throw error;
        }
        cleared += 1;
      }
    } catch (e) {
      failures.push({
        path: f,
        code: e.code || 'DELETE_FAILED',
        message: e.message,
      });
    }
  }

  if (failures.length > 0) {
    console.error('CCLink Agent reset failed. These paths were not deleted:');
    for (const failure of failures) {
      console.error(`  ${failure.path} [${failure.code}]: ${failure.message}`);
    }
    console.error('Local Agent state remains. Fix the file permissions, then run "chatcc reset --yes" again.');
    process.exitCode = 1;
    return;
  }

  if (cleared > 0) {
    console.log(`CCLink Agent reset complete. Cleared ${cleared} path(s).`);
    console.log('Run "chatcc pair" to pair with a new Setup Code, then "chatcc start".');
  } else {
    console.log('CCLink Agent reset complete. No local state found.');
  }
}

function cmdDoctor() {
  const subcommand = process.argv[3];
  if (subcommand === 'pty') {
    const { runPtyDoctor } = require('./pty-doctor');
    runPtyDoctor()
      .then((code) => process.exit(code))
      .catch((err) => {
        console.error('PTY doctor failed:', err.message);
        process.exit(1);
      });
    return;
  }
  const { runClaudeDoctor, runCodexDoctor, runDoctorAll } = require('./doctor');
  if (subcommand === undefined || subcommand === 'all') {
    runDoctorAll(process.argv.slice(subcommand === 'all' ? 4 : 3))
      .then((code) => process.exit(code))
      .catch((err) => {
        console.error('Doctor failed:', err.message);
        process.exit(1);
      });
    return;
  }
  if (subcommand !== 'claude' && subcommand !== 'codex') {
    console.log('Usage: chatcc doctor [all|claude|codex|pty] [--runtime codex_cli_direct] "hello"');
    process.exit(1);
  }
  const runner = subcommand === 'codex' ? runCodexDoctor : runClaudeDoctor;
  runner(process.argv.slice(4))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('Doctor failed:', err.message);
      process.exit(1);
    });
}

function cmdSessions() {
  const { runSessionsCommand } = require('./session-cli');
  const code = runSessionsCommand(process.argv.slice(3));
  process.exit(code);
}

function cmdRuntimes() {
  const { runRuntimesCommand } = require('./runtime-cli');
  runRuntimesCommand(process.argv.slice(3))
    .then(code => process.exit(code))
    .catch((err) => {
      console.error('Runtime discovery failed:', err.message);
      process.exit(1);
    });
}

function cmdAcp() {
  const { runAcpCommand } = require('./acp-cli');
  runAcpCommand(process.argv.slice(3))
    .then(code => process.exit(code))
    .catch((err) => {
      console.error('ACP probe failed:', err.message);
      process.exit(1);
    });
}

function cmdEnv() {
  const { runEnvCommand } = require('./env-cli');
  const code = runEnvCommand(process.argv.slice(3));
  process.exit(code);
}

function cmdLogs() {
  const { runLogsCommand } = require('./logs-cli');
  const code = runLogsCommand(process.argv.slice(3));
  if (code !== null) process.exit(code);
}

function cmdSupportBundle() {
  const { runSupportBundleCommand } = require('./support-bundle-cli');
  runSupportBundleCommand(process.argv.slice(3))
    .then(code => process.exit(code))
    .catch((err) => {
      console.error('Support bundle failed:', err.message);
      process.exit(1);
    });
}

function cmdCCLinkStudio() {
  const { runCCLinkStudioRemoteCommand } = require('./cclink-studio-remote-cli');
  const code = runCCLinkStudioRemoteCommand(process.argv.slice(3));
  if (code !== null) process.exit(code);
}

function cmdSkill() {
  const subcommand = process.argv[3];
  const skillID = process.argv[4];
  const force = process.argv.includes('--force');
  const {
    doctorSkill,
    installSkill,
    listSkills,
    removeSkill,
  } = require('./skill-manager');

  try {
    switch (subcommand) {
      case 'list': {
        const inventory = listSkills();
        console.log('CCLink Agent Skills');
        console.log(`  roots: ${inventory.roots.map(root => root.path).join(', ')}`);
        if (!inventory.skills.length) {
          console.log('  No skills installed.');
          return;
        }
        for (const skill of inventory.skills) {
          const triggers = skill.triggers?.length ? ` ${skill.triggers.join(' ')}` : '';
          console.log(`  - ${skill.skill_id} [${skill.scope}]${triggers}`);
          if (skill.install_path) console.log(`    path: ${skill.install_path}`);
        }
        return;
      }
      case 'install': {
        const result = installSkill(skillID, { force });
        if (result.changed) {
          console.log(`Installed skill ${result.skill_id} at ${result.install_path}`);
        } else {
          console.log(`Skill ${result.skill_id} already installed at ${result.install_path}`);
          console.log('Use --force to reinstall.');
        }
        return;
      }
      case 'remove': {
        const result = removeSkill(skillID);
        if (result.changed) {
          console.log(`Removed skill ${result.skill_id} from ${result.install_path}`);
        } else {
          console.log(`Skill ${result.skill_id} is not installed at ${result.install_path}`);
        }
        return;
      }
      case 'doctor': {
        const result = doctorSkill(skillID);
        console.log(`Skill doctor: ${result.skill_id}`);
        console.log(`  installed: ${result.installed ? 'yes' : 'no'}`);
        console.log(`  path: ${result.install_path}`);
        console.log(`  triggers: ${result.triggers.length ? result.triggers.join(' ') : '-'}`);
        console.log(`  status: ${result.ok ? 'ok' : 'not ready'}`);
        if (!result.ok) process.exitCode = 1;
        return;
      }
      default:
        console.log('Usage: chatcc skill <list|install|remove|doctor> [skill-id] [--force]');
        process.exit(1);
    }
  } catch (err) {
    console.error(`Skill command failed: ${err.message}`);
    process.exit(1);
  }
}

function cmdTestTransport() {
  if (process.env.CHATCC_TEST_TRANSPORT !== 'jsonl') {
    console.error('test-transport is only available with CHATCC_TEST_TRANSPORT=jsonl');
    process.exit(1);
  }
  const { runJsonlTestTransport } = require('./test-transport');
  runJsonlTestTransport()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('test-transport failed:', err.message);
      process.exit(1);
    });
}

function cmdVersion() {
  const { getVersion } = require('./version');
  console.log(getVersion());
}

const command = process.argv[2];
switch (command) {
  case undefined:
  case '--help':
  case '-h':
  case 'help':
    console.log(USAGE);
    break;
  case '--version':
  case '-v':
  case 'version':
    cmdVersion();
    break;
  case 'pair': cmdPair(); break;
  case 'start': cmdStart(); break;
  case 'stop': cmdStop(); break;
  case 'restart': cmdRestart(); break;
  case 'ping': cmdPing(); break;
  case 'status': cmdStatus(); break;
  case 'code': cmdCode(); break;
  case 'doctor': cmdDoctor(); break;
  case 'sessions': cmdSessions(); break;
  case 'runtimes': cmdRuntimes(); break;
  case 'acp': cmdAcp(); break;
  case 'env': cmdEnv(); break;
  case 'logs': cmdLogs(); break;
  case 'support-bundle': cmdSupportBundle(); break;
  case 'cclink-studio': cmdCCLinkStudio(); break;
  case 'skill': cmdSkill(); break;
  case 'test-transport': cmdTestTransport(); break;
  case 'service': cmdService(); break;
  case 'unpair':
    cmdUnpair().catch((e) => {
      console.log('Unpair failed:', e.message);
      process.exit(1);
    });
    break;
  case 'add-client':
    console.log('Error: `chatcc add-client` has been removed. Use `chatcc pair`.');
    process.exit(1);
    break;
  case 'install':
    console.log('Deprecated: use `chatcc service install`.');
    cmdInstall();
    break;
  case 'uninstall':
    console.log('Deprecated: use `chatcc service uninstall`.');
    cmdUninstall();
    break;
  case 'reset':
    cmdReset().catch((e) => {
      console.log('Reset failed:', e.message);
      process.exit(1);
    });
    break;
  default:
    console.log(USAGE);
    process.exit(1);
}
