const dns = require('dns');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const https = require('https');

const BLOCKED_ROOTS = ['/etc', '/var', '/private/etc', '/private/var', '/sys', '/proc', '/run', '/boot', '/root', '/srv', '/tmp'];

function isPrivateIPv4(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map(part => Number(part));
  if (nums.some(num => !Number.isInteger(num) || num < 0 || num > 255)) return false;
  const [a, b] = nums;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a === 127) return true; // loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark networks
  if (a >= 224) return true; // multicast/reserved/future use
  return false;
}

function normalizeIPv6(ip) {
  return String(ip || '')
    .split('%')[0] // strip zone id, e.g. fe80::1%lo0
    .toLowerCase();
}

function isPrivateIP(ip) {
  let value = String(ip || '').trim();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (!value) return true;
  if (value.toLowerCase().startsWith('::ffff:')) {
    return isPrivateIP(value.slice(7));
  }
  if (net.isIP(value) === 4) return isPrivateIPv4(value);
  if (net.isIP(value) === 6) {
    const v6 = normalizeIPv6(value);
    if (v6 === '::' || v6 === '::1') return true;
    if (v6.startsWith('fc') || v6.startsWith('fd')) return true; // unique local
    if (v6.startsWith('fe80:') || v6 === 'fe80::') return true; // link-local
    return false;
  }
  // Unknown/non-IP values should not be treated as safe IPs.
  return true;
}

function normalizeLookupHostname(hostname) {
  const value = String(hostname || '').trim();
  if (value.startsWith('[') && value.endsWith(']')) return value.slice(1, -1);
  return value;
}

const TRUSTED_DOH_PROVIDERS = Object.freeze([
  Object.freeze({
    hostname: 'cloudflare-dns.com',
    path: hostname => `/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
  }),
  Object.freeze({
    hostname: 'dns.google',
    path: hostname => `/resolve?name=${encodeURIComponent(hostname)}&type=A`,
  }),
]);
const PUBLIC_DOH_ROUNDS = 3;
const PUBLIC_DOH_RETRY_DELAY_MS = 250;

function normalizeDNSName(value) {
  return String(value || '').trim().replace(/\.$/, '').toLowerCase();
}

function isTrustedTencentIMImageHost(hostname) {
  const normalized = normalizeDNSName(hostname);
  return /^[a-z0-9-]+\.rich\.my-imcloud\.com$/.test(normalized);
}

function isTrustedTencentIMCname(hostname) {
  const normalized = normalizeDNSName(hostname);
  return isTrustedTencentIMImageHost(normalized)
    || /^[a-z0-9-]+\.imrich\.qcloud\.com$/.test(normalized)
    || normalized === 'accelerator.tencent-cloud.com'
    || /^(?:imrich|accelerator)(?:-[a-z0-9-]+)?\.tencent-cloud-gslb\.com$/.test(normalized);
}

function parsePublicDNSPayload(hostname, payload) {
  if (payload?.Status !== 0 || !Array.isArray(payload.Answer)) {
    throw new Error('Trusted public DNS lookup failed');
  }
  const cnameByName = new Map();
  const addressesByName = new Map();
  for (const answer of payload.Answer) {
    const name = normalizeDNSName(answer?.name);
    if (!name) continue;
    if (answer.type === 5) {
      const target = normalizeDNSName(answer.data);
      if (!target || cnameByName.has(name)) throw new Error('Trusted public DNS response invalid');
      cnameByName.set(name, target);
    } else if (answer.type === 1) {
      const addresses = addressesByName.get(name) || [];
      addresses.push(String(answer.data || '').trim());
      addressesByName.set(name, addresses);
    }
  }

  let current = normalizeDNSName(hostname);
  const cnameChain = [current];
  const visited = new Set();
  for (let hop = 0; hop < 16; hop += 1) {
    if (visited.has(current)) throw new Error('Trusted public DNS response invalid');
    visited.add(current);
    const addresses = addressesByName.get(current) || [];
    if (addresses.length) return { addresses, cnameChain };
    const target = cnameByName.get(current);
    if (!target) throw new Error('Trusted public DNS lookup failed');
    cnameChain.push(target);
    current = target;
  }
  throw new Error('Trusted public DNS response invalid');
}

function isBenchmarkFakeIP(ip) {
  const value = normalizeIPv6(ip);
  if (net.isIP(value) === 4) {
    const [a, b] = value.split('.').map(Number);
    return a === 198 && (b === 18 || b === 19);
  }
  if (net.isIP(value) === 6) {
    // Clash.Meta's default IPv6 fake-IP pool is fdfe:dcba:9876::/64.
    // It can be returned together with 198.18.0.0/15 for an AF_UNSPEC
    // lookup. This is only a marker that triggers the separately
    // authenticated Tencent IM + public DoH path below; it is never used as
    // the download destination.
    return /^fdfe:dcba:9876:(?:0{1,4}:|:)/.test(value);
  }
  return false;
}

function queryPublicDNS(hostname, provider = TRUSTED_DOH_PROVIDERS[0], requestTransport = https.get) {
  return new Promise((resolve, reject) => {
    const request = requestTransport({
      protocol: 'https:',
      hostname: provider.hostname,
      port: 443,
      servername: provider.hostname,
      path: provider.path(hostname),
      method: 'GET',
      headers: {
        Accept: 'application/dns-json',
      },
      rejectUnauthorized: true,
    }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error('Trusted public DNS lookup failed'));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
        if (body.length > 64 * 1024) request.destroy(new Error('Trusted public DNS response too large'));
      });
      response.on('end', () => {
        try {
          const payload = JSON.parse(body);
          resolve(parsePublicDNSPayload(hostname, payload));
        } catch {
          reject(new Error('Trusted public DNS response invalid'));
        }
      });
    });
    request.setTimeout(5000, () => request.destroy(new Error('Trusted public DNS lookup timeout')));
    request.on('error', () => reject(new Error('Trusted public DNS lookup failed')));
  });
}

async function resolveTrustedPublicHost(hostname, query = queryPublicDNS, retryDelayMs = PUBLIC_DOH_RETRY_DELAY_MS) {
  let lastError = null;
  const totalAttempts = TRUSTED_DOH_PROVIDERS.length * PUBLIC_DOH_ROUNDS;
  let attempt = 0;
  for (let round = 0; round < PUBLIC_DOH_ROUNDS; round += 1) {
    for (const provider of TRUSTED_DOH_PROVIDERS) {
      attempt += 1;
      try {
        return await query(hostname, provider);
      } catch (error) {
        lastError = error;
        if (attempt < totalAttempts && retryDelayMs > 0) {
          const delayMs = Math.min(1000, retryDelayMs * attempt);
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
      }
    }
  }
  throw lastError || new Error('Trusted public DNS lookup failed');
}

function validateTrustedPublicResolution(hostname, resolution) {
  const addresses = Array.isArray(resolution?.addresses) ? resolution.addresses : [];
  const cnameChain = Array.isArray(resolution?.cnameChain) ? resolution.cnameChain : [];
  const normalizedHost = normalizeDNSName(hostname);
  const normalizedChain = cnameChain
    .map(normalizeDNSName)
    .filter((name, index, values) => name && name !== values[index - 1]);
  if (!addresses.length || !normalizedChain.length || normalizedChain[0] !== normalizedHost) {
    throw new Error('Trusted public DNS lookup failed');
  }
  if (!isTrustedTencentIMImageHost(normalizedHost) || !normalizedChain.every(isTrustedTencentIMCname)) {
    throw new Error('Untrusted Tencent IM DNS chain');
  }
  if (addresses.some(address => isPrivateIP(address)) || addresses.some(address => net.isIP(address) === 0)) {
    throw new Error('Private IP not allowed');
  }
  return addresses[0];
}

function resolveAndCheckTarget(hostname, options = {}) {
  return new Promise((resolve, reject) => {
    dns.lookup(normalizeLookupHostname(hostname), { all: true, verbatim: false }, (err, addresses) => {
      if (err) return reject(new Error('DNS lookup failed'));
      const list = Array.isArray(addresses) ? addresses : [];
      if (!list.length) return reject(new Error('DNS lookup failed'));
      if (list.some(item => isPrivateIP(item.address))) {
        const fakeIPOnly = list.every(item => isBenchmarkFakeIP(item.address));
        const canResolveTrustedFakeIP = options.protocol === 'https:'
          && options.allowTrustedFakeIP === true
          && fakeIPOnly
          && isTrustedTencentIMImageHost(hostname);
        if (!canResolveTrustedFakeIP) return reject(new Error('Private IP not allowed'));
        const publicResolver = options.resolvePublicHost || resolveTrustedPublicHost;
        Promise.resolve(publicResolver(normalizeLookupHostname(hostname)))
          .then(result => resolve({
            address: validateTrustedPublicResolution(hostname, result),
            viaTrustedFakeIP: true,
          }))
          .catch(error => reject(error instanceof Error ? error : new Error('Trusted public DNS lookup failed')));
        return;
      }
      resolve({ address: list[0].address, viaTrustedFakeIP: false });
    });
  });
}

async function resolveAndCheckIP(hostname, options = {}) {
  const target = await resolveAndCheckTarget(hostname, options);
  return target.address;
}

function isWorkspaceAllowed(resolvedPath) {
  let realPath;
  try { realPath = fs.realpathSync(resolvedPath); } catch { return false; }
  const home = os.homedir();
  if (realPath === home || realPath.startsWith(home + path.sep)) {
    for (const blocked of BLOCKED_ROOTS) {
      if (realPath === blocked || realPath.startsWith(blocked + path.sep)) return false;
    }
    return true;
  }
  return false;
}

function resolveHomePath(p) {
  let resolved;
  const home = os.homedir();
  if (p === '~' || p === '~/') {
    return home;
  }
  if (p.startsWith('~/')) {
    resolved = path.normalize(path.join(home, p.slice(2)));
    if (resolved !== home && !resolved.startsWith(home + path.sep)) {
      return null;
    }
  } else {
    resolved = path.resolve(p);
  }
  // Resolve symlinks — prevent ~/symlink -> /etc escape
  try {
    const real = fs.realpathSync(resolved);
    if (p.startsWith('~/') && real !== home && !real.startsWith(home + path.sep)) {
      return null;
    }
    return real;
  } catch {
    try {
      const parentReal = fs.realpathSync(path.dirname(resolved));
      if (p.startsWith('~/') && parentReal !== home && !parentReal.startsWith(home + path.sep)) {
        return null;
      }
    } catch {}
    return resolved;
  }
}

// ── Terminal command whitelist ──────────────────────────────────
// Keep this intentionally small: terminal_command is remotely triggered by a
// paired client, so every allowed command must be safe without a shell.
const TERMINAL_ALLOWED_COMMANDS = new Set(['pwd', 'ls', 'git']);

const GIT_READ_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'branch', 'show', 'remote', 'tag',
  'describe', 'shortlog', 'reflog', 'blame', 'ls-files', 'ls-tree',
  'rev-list', 'rev-parse', 'name-rev', '--version',
  'help', 'var', 'for-each-ref', 'whatchanged',
]);

const DANGEROUS_PATTERNS = [
  /[|&;]/,             // pipe, &&, ||, ;
  /[><]/,              // redirect
  /\$\(/,              // $(...) command substitution
  /\$\{/,              // ${...} variable expansion
  /`/,                 // backtick (any usage)
  /\\/,                // backslash — line continuation & escape
];

const DANGEROUS_WORDS_RE = /\b(sudo|su|chmod|chown|chgrp|rm|rmdir|mv|cp|mkdir|mkfifo|mknod|ln|kill|pkill|killall|reboot|shutdown|halt|poweroff|init|systemctl|service|crontab|at|batch|nohup|screen|tmux|mount|umount|fdisk|mkfs|dd)\b/;

function validateTerminalCommand(input) {
  const parsed = parseTerminalCommand(input);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  return { ok: true };
}

function parseShellLikeArgs(input) {
  const args = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote) return null;
  if (current) args.push(current);
  return args;
}

function resolveCommandPath(cwd, arg) {
  if (!arg || arg.startsWith('-')) return null;
  if (arg === '.' || arg === '..' || arg.includes('/')) {
    return path.resolve(cwd, arg);
  }
  return null;
}

function isPathInsideWorkspace(candidatePath, workspacePath) {
  let realWorkspace;
  try { realWorkspace = fs.realpathSync(workspacePath); } catch { return false; }
  let realCandidate;
  try {
    realCandidate = fs.realpathSync(candidatePath);
  } catch {
    realCandidate = path.resolve(candidatePath);
  }
  return realCandidate === realWorkspace || realCandidate.startsWith(realWorkspace + path.sep);
}

function validateTerminalPathArgs(args, cwd) {
  for (const arg of args) {
    const candidate = resolveCommandPath(cwd, arg);
    if (!candidate) continue;
    if (!isPathInsideWorkspace(candidate, cwd)) {
      return { ok: false, reason: '路径必须位于当前工作区内' };
    }
  }
  return { ok: true };
}

function parseTerminalCommand(input, options = {}) {
  if (!input || typeof input !== 'string') {
    return { ok: false, reason: '命令不能为空' };
  }

  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, reason: '命令不能为空' };
  }

  // Block newlines / carriage returns — prevents multi-command injection
  if (/[\r\n]/.test(trimmed)) {
    return { ok: false, reason: '不允许换行符' };
  }

  // Block non-ASCII control characters (tab, null byte, etc.)
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(trimmed)) {
    return { ok: false, reason: '包含非法控制字符' };
  }

  // Block shell metacharacters even though execution uses shell:false. This
  // prevents users from relying on shell-only behavior and keeps logging simple.
  for (const pattern of DANGEROUS_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { ok: false, reason: '不允许使用管道、重定向、命令链或转义字符' };
    }
  }

  // Block dangerous keywords
  if (DANGEROUS_WORDS_RE.test(trimmed)) {
    return { ok: false, reason: '包含禁止的命令' };
  }

  // Only allow ASCII printable + CJK (no hidden Unicode tricks)
  if (!/^[\x20-\x7E一-鿿　-〿＀-￯]+$/.test(trimmed)) {
    return { ok: false, reason: '包含不允许的字符' };
  }

  const tokens = parseShellLikeArgs(trimmed);
  if (!tokens || tokens.length === 0) {
    return { ok: false, reason: '命令格式错误' };
  }

  const baseCmd = tokens[0];
  const args = tokens.slice(1);

  if (!TERMINAL_ALLOWED_COMMANDS.has(baseCmd)) {
    return { ok: false, reason: `不允许的命令: ${baseCmd}` };
  }

  const cwd = options.cwd || process.cwd();
  const pathCheck = validateTerminalPathArgs(args, cwd);
  if (!pathCheck.ok) return pathCheck;

  if (baseCmd === 'pwd' && args.length > 0) {
    return { ok: false, reason: 'pwd 不允许参数' };
  }

  if (baseCmd === 'ls') {
    for (const arg of args) {
      if (arg.startsWith('-') && !/^-[A-Za-z0-9._-]+$/.test(arg)) {
        return { ok: false, reason: 'ls 参数不被允许' };
      }
    }
  }

  // Special handling: git only allows read subcommands
  if (baseCmd === 'git') {
    const subcmd = args[0];
    if (!subcmd || !GIT_READ_SUBCOMMANDS.has(subcmd)) {
      return { ok: false, reason: `git 仅允许只读子命令 (如 status, log, diff, branch)` };
    }
    for (const arg of args) {
      if (/^-(c|C)$/.test(arg) || arg.startsWith('-c') || arg.startsWith('--config-env')
          || arg.startsWith('--exec-path') || arg.startsWith('--upload-pack')
          || arg.startsWith('--receive-pack') || arg === '--ext-diff'
          || arg === '--textconv' || arg.startsWith('--output')) {
        return { ok: false, reason: 'git 参数不被允许' };
      }
    }
  }

  return { ok: true, command: baseCmd, args };
}

function summarizeTerminalCommand(input) {
  const parsed = parseTerminalCommand(input);
  if (!parsed.ok) {
    const firstToken = typeof input === 'string' ? input.trim().split(/\s+/)[0] || '' : '';
    return firstToken ? `${firstToken} [rejected]` : '[invalid]';
  }
  return `${parsed.command} argc=${parsed.args.length}`;
}

function buildPermissions(data) {
  const { normalizePermission, PERMISSION_MODES, PERMISSION_ACTIONS } = require('./constants');
  if (!data) {
    return {
      defaultMode: PERMISSION_MODES.AUTO_ALL,
      fileRead: PERMISSION_ACTIONS.AUTO_ALLOW,
      fileEdit: PERMISSION_ACTIONS.AUTO_ALLOW,
      codeExec: PERMISSION_ACTIONS.AUTO_ALLOW,
    };
  }
  const defaultMode = normalizePermission(data.default_mode || PERMISSION_MODES.AUTO_ALL);
  const defaultAction = defaultMode === PERMISSION_MODES.AUTO_ALL
    ? PERMISSION_ACTIONS.AUTO_ALLOW
    : PERMISSION_ACTIONS.CONFIRM;
  return {
    defaultMode,
    fileRead: normalizePermission(data.file_read || defaultAction),
    fileEdit: normalizePermission(data.file_edit || defaultAction),
    codeExec: normalizePermission(data.code_exec || defaultAction),
  };
}

module.exports = {
  BLOCKED_ROOTS,
  isPrivateIP,
  isBenchmarkFakeIP,
  isTrustedTencentIMImageHost,
  isTrustedTencentIMCname,
  parsePublicDNSPayload,
  queryPublicDNS,
  resolveTrustedPublicHost,
  resolveAndCheckTarget,
  resolveAndCheckIP,
  isWorkspaceAllowed,
  resolveHomePath,
  buildPermissions,
  validateTerminalCommand,
  parseTerminalCommand,
  summarizeTerminalCommand,
};
