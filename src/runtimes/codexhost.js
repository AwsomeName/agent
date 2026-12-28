const { promises: fs, constants } = require('fs');
const os = require('os');
const path = require('path');
const { openEvents, post } = require('../codexhost-http');

const CODEXHOST_RUNTIME_ID = 'codexhost';

async function readRecord(file, secret = false) {
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 16384) return {};
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & (secret ? 0o077 : 0o022)))) return {};
    const buffer = Buffer.alloc(16385);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === buffer.length) return {};
    const record = JSON.parse(buffer.toString('utf8', 0, bytesRead));
    if (record.pid !== undefined) {
      if (!Number.isSafeInteger(record.pid) || record.pid <= 0) return {};
      process.kill(record.pid, 0); // Reject stale discovery records without signalling the owner.
    }
    return record;
  } catch {
    return {};
  } finally {
    await handle?.close().catch(() => {});
  }
}

function endpoint(address, token) {
  if (typeof token !== 'string' || !/^[!-~]{1,2048}$/.test(token)) return null;
  try {
    const url = new URL(address);
    if (!['http:', 'https:'].includes(url.protocol)
        || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
        || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
    return { url: url.origin, token };
  } catch {
    return null;
  }
}

async function discoverEndpoints(env = process.env) {
  const root = path.join(env.HOME || env.USERPROFILE || os.homedir(), '.codexhost');
  const [ready, local, access, descriptor, cli] = await Promise.all([
    readRecord(path.join(root, 'web-service-ready.json')),
    readRecord(path.join(root, 'web/auth.json'), true),
    readRecord(path.join(root, 'web/access-token.json'), true),
    readRecord(path.join(root, 'external-client-endpoint.json')),
    readRecord(path.join(root, 'cli-credentials.json'), true),
  ]);
  // A CLI token belongs only to the live listener that issued it.
  const address = env.CHATCC_CODEXHOST_EXTERNAL_URL;
  const token = env.CHATCC_CODEXHOST_EXTERNAL_TOKEN;
  let external = null;
  if (token) {
    external = endpoint(address || descriptor.endpoint || cli.endpoint || 'http://127.0.0.1:4398', token);
  } else if (cli.schemaVersion === 1 && cli.pid) {
    const cliHost = endpoint(cli.endpoint, cli.token);
    if (!address || endpoint(address, cli.token)?.url === cliHost?.url) external = cliHost;
  }
  // Never send an on-disk Web credential to an unrelated override port.
  const webToken = env.CHATCC_CODEXHOST_WEB_TOKEN;
  const webAddress = env.CHATCC_CODEXHOST_WEB_URL;
  const credential = webToken || local.token || access.secret;
  let readyAddress = ready.address;
  if (credential && !(webToken && webAddress) && !endpoint(readyAddress, credential)) {
    const legacy = await readRecord(path.join(root, 'web/web-service-ready.json'));
    readyAddress = legacy.address || readyAddress;
  }
  const localWeb = endpoint(readyAddress, credential);
  const web = webToken
    ? endpoint(webAddress || readyAddress || 'http://127.0.0.1:4400', webToken)
    : !webAddress || endpoint(webAddress, credential)?.url === localWeb?.url ? localWeb : null;
  // Never parse loginUrl or accept credentials embedded in an address.
  return {
    web,
    external,
  };
}

async function probeExternal(host, timeoutMs) {
  if (!host) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const result = await post(host, '/v1/harness/list', {}, controller.signal);
    return Array.isArray(result.harnesses) && result.harnesses.includes('codex');
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

class CodexHostRuntime {
  #env;

  constructor(options = {}) {
    this.id = CODEXHOST_RUNTIME_ID;
    this.label = 'CodexHost';
    this.command = '';
    this.#env = options.env || process.env;
    this._preflightResult = options.preflightResult || options.discovery?.preflight || {
      ok: false, pending: true, message: 'CodexHost has not been checked',
    };
  }

  preflight() {
    return { ...this._preflightResult };
  }

  async protocolPreflight({ initializeTimeoutMs, timeoutMs = initializeTimeoutMs || 3000 } = {}) {
    timeoutMs = Math.min(3000, Math.max(1, Number(timeoutMs) || 3000));
    const start = Date.now();
    let timer;
    const { web, external } = await Promise.race([
      discoverEndpoints(this.#env).catch(() => ({})),
      new Promise(resolve => { timer = setTimeout(() => resolve({}), timeoutMs); }),
    ]);
    clearTimeout(timer);
    timeoutMs = Math.max(1, timeoutMs - (Date.now() - start));
    const [interactive, fallback] = await Promise.all([
      web ? openEvents(web, null, timeoutMs).then(stream => { stream.close(); return true; }, () => false) : false,
      probeExternal(external, timeoutMs),
    ]);
    const ok = interactive || fallback;
    this._preflightResult = {
      ok, web_ready: interactive, external_ready: fallback,
      mode: interactive ? 'interactive' : fallback ? 'external' : 'offline',
      code: ok ? '' : 'CODEXHOST_UNAVAILABLE',
      message: ok ? '' : 'No authenticated CodexHost Web or External HTTP channel available',
    };
    return this.preflight();
  }

  capabilities() {
    const interactive = this._preflightResult.web_ready === true;
    return {
      runtime_select: true, session_resume: true, selectQuestions: true,
      streaming: interactive, approvals: interactive, tools: interactive,
      supports_streaming: interactive, supports_approvals: interactive,
      files: false, file_tree: false, file_read: false, file_download: false,
      terminal: false, terminal_basic: false, cancel: true,
      images: false, image_input: false, nativeSessions: false, compactContext: false,
    };
  }

  meta() {
    const check = this.preflight();
    return {
      id: this.id, label: this.label, command: '', version: '',
      runtime_kind: this.id, adapter: 'codexhost', adapter_reason: check.mode,
      adapter_status: check.ok ? 'available' : 'unavailable',
      web_ready: !!check.web_ready, external_ready: !!check.external_ready,
      selectable: true, preflight_ok: check.ok, preflight_error: check.message,
      capabilities: this.capabilities(),
    };
  }

  discoverySnapshot() {
    return {
      id: this.id, command: '', binaryCandidates: [], commandSource: 'local_http',
      adapterInfo: { adapter: 'codexhost', mode: this._preflightResult.mode },
    };
  }

  createBridge(imClient, options = {}) {
    const { CodexHostBridge } = require('../codexhost-bridge');
    return new CodexHostBridge(imClient, { ...options, env: this.#env, mode: this.preflight().mode });
  }
}

async function discoverCodexHost(options = {}) {
  const runtime = new CodexHostRuntime(options);
  const preflight = await runtime.protocolPreflight(options);
  return { ...runtime.discoverySnapshot(), preflight, metadata: runtime.meta() };
}

module.exports = { CODEXHOST_RUNTIME_ID, CodexHostRuntime, discoverCodexHost, discoverEndpoints };
