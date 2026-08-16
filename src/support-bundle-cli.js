const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { inspectStatus, formatStatusReport } = require('./status-cli');
const { inspectSessions, formatSessionsReport } = require('./session-cli');
const { inspectRuntimes, formatRuntimesReport } = require('./runtime-cli');
const { inspectEnv, formatEnvReport } = require('./env-cli');
const { inspectLogs, readTail } = require('./logs-cli');
const { getVersion } = require('./version');

const DEFAULT_TAIL = 1000;
const SUPPORT_BUNDLE_DIR = 'support-bundles';

const SECRET_ASSIGNMENT_RE = /\b([A-Z0-9_-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|APIKEY|AUTH|AUTHORIZATION|COOKIE|CREDENTIAL|RENEW_TOKEN|USER_SIG|IM_USER_SIG|X[-_]ANTHROPIC[-_]BILLING[-_]HEADER)[A-Z0-9_-]*)\b\s*[:=]\s*["']?[^"'\s,}]+/gi;
const SIGNED_URL_RE = /https?:\/\/[^\s"'<>]*[?&](?:token|signature|sign|sig|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=[^\s"'<>]+/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SETUP_CODE_RE = /\bCC-[A-Z0-9]{8,}(?:@[A-Za-z0-9_-]+)?\b/g;
const SK_RE = /\b(?:sk|rk|pk|ak|api)[-_][A-Za-z0-9][A-Za-z0-9._-]{12,}\b/g;
const PEM_RE = /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g;

function parseSupportBundleArgs(args = []) {
  const options = { tail: DEFAULT_TAIL, output: '', archive: true, json: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--tail' || arg === '-n') {
      const value = Number(args[++i]);
      if (!Number.isInteger(value) || value <= 0) throw new Error('--tail must be a positive integer');
      options.tail = value;
    } else if (arg.startsWith('--tail=')) {
      const value = Number(arg.slice('--tail='.length));
      if (!Number.isInteger(value) || value <= 0) throw new Error('--tail must be a positive integer');
      options.tail = value;
    } else if (arg === '--output' || arg === '-o') {
      const value = args[++i];
      if (!value) throw new Error('--output requires a directory path');
      options.output = value;
    } else if (arg.startsWith('--output=')) {
      const value = arg.slice('--output='.length);
      if (!value) throw new Error('--output requires a directory path');
      options.output = value;
    } else if (arg === '--no-archive') {
      options.archive = false;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`Unknown support-bundle option: ${arg}`);
    }
  }
  return options;
}

function expandHome(input, home = os.homedir()) {
  if (!input) return input;
  if (input === '~') return home;
  if (input.startsWith('~/')) return path.join(home, input.slice(2));
  return input;
}

function timestampForName(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

function defaultBundleDir(chatccDir, now = new Date()) {
  return path.join(chatccDir, SUPPORT_BUNDLE_DIR, `chatcc-support-bundle-${timestampForName(now)}`);
}

function redactText(value) {
  return String(value || '')
    .replace(PEM_RE, '[redacted_pem]')
    .replace(SIGNED_URL_RE, '[redacted_signed_url]')
    .replace(BEARER_RE, 'Bearer ***')
    .replace(SECRET_ASSIGNMENT_RE, (match, key) => `${key}=***`)
    .replace(SETUP_CODE_RE, '[redacted_setup_code]')
    .replace(SK_RE, '[redacted_secret]');
}

function redactJson(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (typeof value === 'object') {
    const result = {};
    for (const [key, child] of Object.entries(value)) {
      if (/(token|secret|password|passwd|api[_-]?key|authorization|cookie|credential|renew_token|user_sig|im_user_sig|auth_token|x-anthropic-billing-header)$/i.test(key)) {
        result[key] = child ? 'set' : child;
      } else {
        result[key] = redactJson(child);
      }
    }
    return result;
  }
  return value;
}

function writeFileSecure(filePath, content) {
  fs.writeFileSync(filePath, content, { encoding: 'utf-8', mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

function writeJsonSecure(filePath, value) {
  writeFileSecure(filePath, `${JSON.stringify(redactJson(value), null, 2)}\n`);
}

function ensureBundleDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
}

function collectLogs(chatccDir, tail) {
  const info = inspectLogs({ chatccDir });
  if (!info.exists) return { info, lines: [], error: 'No Agent logs found yet.' };
  try {
    return { info, lines: readTail(info.file, { tail, grep: '' }).map(redactText), error: '' };
  } catch (error) {
    return { info, lines: [], error: error.message };
  }
}

function createArchive(bundleDir, deps = {}) {
  const exec = deps.execFileSync || execFileSync;
  const archivePath = `${bundleDir}.tar.gz`;
  exec('tar', ['-czf', archivePath, '-C', path.dirname(bundleDir), path.basename(bundleDir)], { stdio: 'ignore' });
  try { fs.chmodSync(archivePath, 0o600); } catch {}
  return archivePath;
}

async function createSupportBundle(options = {}, deps = {}) {
  const home = deps.home || os.homedir();
  const now = deps.now || new Date();
  const chatccDir = options.chatccDir || deps.chatccDir || path.join(home, '.chatcc');
  const bundleDir = path.resolve(expandHome(options.output, home) || defaultBundleDir(chatccDir, now));
  const warnings = [];
  const files = [];

  ensureBundleDir(bundleDir);

  function addText(name, content) {
    writeFileSecure(path.join(bundleDir, name), redactText(content));
    files.push(name);
  }
  function addJson(name, content) {
    writeJsonSecure(path.join(bundleDir, name), content);
    files.push(name);
  }

  const baseEnv = deps.baseEnv || process.env;
  const status = await inspectStatus({ chatccDir, baseEnv });
  const sessions = inspectSessions({ chatccDir, limit: 100, now: now.getTime() });
  const runtimes = await inspectRuntimes({ baseEnv });
  const env = inspectEnv({ baseEnv });
  const logs = collectLogs(chatccDir, options.tail || DEFAULT_TAIL);
  if (logs.error) warnings.push(`logs: ${logs.error}`);

  const manifest = {
    bundle_version: 1,
    generated_at: now.toISOString(),
    agent_version: getVersion(),
    chatcc_dir: chatccDir,
    redaction: {
      enabled: true,
      notes: [
        'credentials.json is not included',
        'e2ee-keys.json is not included',
        'e2ee-security.json is not included',
        'environment values are summarized by existing env diagnostics',
        'logs are tail-only and pass through support-bundle redaction',
      ],
    },
    options: { tail: options.tail || DEFAULT_TAIL, archive: options.archive !== false },
  };

  addText('README.txt', [
    'CCLink Agent Support Bundle',
    '',
    'This bundle is generated locally by an explicit `chatcc support-bundle` command.',
    'It is intended for troubleshooting Agent runtime, pairing, session, environment, and recent log issues.',
    '',
    'Privacy and redaction:',
    '- Raw ~/.chatcc/credentials.json is not included.',
    '- Raw ~/.chatcc/e2ee-keys.json is not included.',
    '- Raw ~/.chatcc/e2ee-security.json is not included.',
    '- Environment diagnostics show secret key names/presence, not secret values.',
    '- Recent logs are tailed and redacted for common tokens, signed URLs, setup codes, and PEM blocks.',
    '- Review files before sharing if the issue may involve private prompts, paths, or project names.',
    '',
    'Suggested first reads:',
    '1. status.txt',
    '2. runtimes.txt',
    '3. sessions.txt',
    '4. logs-tail.txt',
  ].join('\n'));
  addJson('manifest.json', { ...manifest, files: [] });
  addJson('status.json', status);
  addText('status.txt', formatStatusReport(status));
  addJson('sessions.json', sessions);
  addText('sessions.txt', formatSessionsReport(sessions));
  addJson('runtimes.json', runtimes);
  addText('runtimes.txt', formatRuntimesReport(runtimes));
  addJson('env.json', env);
  addText('env.txt', formatEnvReport(env));
  addJson('logs-info.json', logs.info);
  addText('logs-tail.txt', logs.lines.length ? `${logs.lines.join('\n')}\n` : `${logs.error || 'No log lines found.'}\n`);
  writeJsonSecure(path.join(bundleDir, 'manifest.json'), { ...manifest, files: [...files] });

  let archive = '';
  if (options.archive !== false) {
    try { archive = createArchive(bundleDir, deps); } catch (error) { warnings.push(`archive: ${error.message}`); }
  }

  return { dir: bundleDir, archive, files, warnings };
}

function formatSupportBundleResult(result) {
  const lines = [
    'CCLink Agent support bundle created',
    `  dir: ${result.dir}`,
    result.archive ? `  archive: ${result.archive}` : '  archive: not created',
    `  files: ${result.files.length}`,
  ];
  if (result.warnings.length) {
    lines.push('  warnings:');
    result.warnings.forEach(warning => lines.push(`    - ${warning}`));
  }
  lines.push('');
  lines.push('Review the bundle before sharing. Raw credentials are not included, but paths and recent redacted logs may still reveal project context.');
  return lines.join('\n');
}

async function runSupportBundleCommand(args = process.argv.slice(3), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  try {
    const options = parseSupportBundleArgs(args);
    if (options.help) {
      stdout.write('Usage: chatcc support-bundle [--tail N] [--output DIR] [--no-archive] [--json]\n');
      return 0;
    }
    const result = await createSupportBundle(options, deps);
    stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatSupportBundleResult(result)}\n`);
    return 0;
  } catch (error) {
    stderr.write(`support-bundle failed: ${error.message}\n`);
    stderr.write('Usage: chatcc support-bundle [--tail N] [--output DIR] [--no-archive] [--json]\n');
    return 1;
  }
}

module.exports = {
  DEFAULT_TAIL,
  parseSupportBundleArgs,
  redactText,
  redactJson,
  createSupportBundle,
  formatSupportBundleResult,
  runSupportBundleCommand,
};
