const fs = require('fs');
const os = require('os');
const path = require('path');

function chatccDir(options = {}) {
  return options.chatccDir || path.join(options.home || os.homedir(), '.chatcc');
}

function cloudPingFile(options = {}) {
  return path.join(chatccDir(options), 'cloud-ping.json');
}

function writeCloudPingCache(data, options = {}) {
  const dir = chatccDir(options);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = cloudPingFile(options);
  const fd = fs.openSync(file, 'w', 0o600);
  fs.writeFileSync(fd, JSON.stringify(data, null, 2), 'utf-8');
  fs.closeSync(fd);
}

async function pingCloud(options = {}) {
  const {
    readRawCredentials = require('./config').readRawCredentials,
    callCloudFunction = require('./config').callCloudFunction,
    now = () => new Date(),
  } = options;
  const credentials = readRawCredentials();
  if (!credentials || !credentials.agent_im_user_id || !credentials.renew_token || !credentials.tcb_env) {
    return {
      ok: false,
      code: 'NO_CREDENTIALS',
      message: 'No Agent credentials found. Run `chatcc pair` first.',
    };
  }

  try {
    const result = await callCloudFunction('agentPing', {
      agent_im_user_id: credentials.agent_im_user_id,
      renew_token: credentials.renew_token,
    }, credentials.tcb_env);

    if (result.code !== 'OK') {
      return {
        ok: false,
        code: result.code || 'PING_FAILED',
        message: result.message || result.code || 'Cloud ping failed',
        agent_id: credentials.agent_im_user_id,
      };
    }

    const data = {
      last_ok_at: now().toISOString(),
      server_time: result.data?.server_time || '',
      agent_id: credentials.agent_im_user_id,
      tcb_env: credentials.tcb_env,
    };
    writeCloudPingCache(data, options);
    return {
      ok: true,
      code: 'OK',
      agent_id: credentials.agent_im_user_id,
      tcb_env: credentials.tcb_env,
      server_time: data.server_time,
      paired_client_count: result.data?.paired_client_count,
    };
  } catch (error) {
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      message: error.message,
      agent_id: credentials.agent_im_user_id,
    };
  }
}

async function runPingCommand(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = args.includes('--json');
  const help = args.includes('--help') || args.includes('-h');
  const unknown = args.find(arg => !['--json', '--help', '-h'].includes(arg));
  if (help) {
    stdout.write('Usage: chatcc ping [--json]\n');
    return 0;
  }
  if (unknown) {
    stderr.write(`ping failed: unknown option ${unknown}\n`);
    stderr.write('Usage: chatcc ping [--json]\n');
    return 1;
  }

  const result = await pingCloud(deps);
  if (json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    stdout.write('OK\n');
  } else {
    stderr.write(`ping failed: ${result.message || result.code}\n`);
  }
  return result.ok ? 0 : 1;
}

module.exports = {
  cloudPingFile,
  pingCloud,
  runPingCommand,
  writeCloudPingCache,
};
