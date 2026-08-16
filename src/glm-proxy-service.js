const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { spawn, execFile } = require('child_process');

const DEFAULT_PROVIDER = 'zai';
const DEFAULT_MODEL = 'glm-5.1';
const DEFAULT_PORT = 4000;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_API_BASE = 'https://api.z.ai/api/coding/paas/v4';
const TEXT_PROBE_PROMPT = '请只输出两个英文字母：OK';
const DEFAULT_START_TIMEOUT_MS = 90 * 1000;
const GLM_PROXY_SYSTEM_PROMPT = [
  'ChatCC GLM compatibility mode is active through a local Anthropic-compatible proxy.',
  'For reliability, do not issue parallel or batched tool calls.',
  'Use at most one tool call per assistant turn, wait for its result, then either finish or request the next single tool.',
  'Prefer concise read-only inspection commands and keep tool output small.',
].join(' ');
const claudeEnvStateByHome = new Map();

function chatccDir(home = os.homedir()) {
  return path.join(home, '.chatcc');
}

function providersDir(home = os.homedir()) {
  return path.join(chatccDir(home), 'providers');
}

function servicePaths(home = os.homedir()) {
  const dir = providersDir(home);
  return {
    dir,
    envFile: path.join(dir, 'glm-proxy.env'),
    configFile: path.join(dir, 'glm-litellm.yaml'),
    stateFile: path.join(dir, 'glm-proxy-state.json'),
  };
}

function ensureSecureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
}

function writeSecure(file, content) {
  ensureSecureDir(path.dirname(file));
  const fd = fs.openSync(file, 'w', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(file, 0o600); } catch {}
}

function readJson(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readEnvFile(file) {
  const result = {};
  try {
    if (!fs.existsSync(file)) return result;
    const content = fs.readFileSync(file, 'utf8');
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const index = line.indexOf('=');
      if (index <= 0) continue;
      const key = line.slice(0, index).trim();
      const value = line.slice(index + 1);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) result[key] = value;
    }
  } catch {}
  return result;
}

async function pathExists(file) {
  try {
    await fs.promises.access(file);
    return true;
  } catch {
    return false;
  }
}

async function readJsonAsync(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function readEnvFileAsync(file) {
  const result = {};
  try {
    const content = await fs.promises.readFile(file, 'utf8');
    for (const raw of content.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const index = line.indexOf('=');
      if (index <= 0) continue;
      const key = line.slice(0, index).trim();
      const value = line.slice(index + 1);
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) result[key] = value;
    }
  } catch {}
  return result;
}

async function writeSecureAsync(file, content) {
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(dir, 0o700).catch(() => {});
  const handle = await fs.promises.open(file, 'w', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.chmod(file, 0o600).catch(() => {});
}

function escapeEnvValue(value) {
  return String(value || '').replace(/\r?\n/g, '');
}

function redactError(value) {
  return String(value || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer ***')
    .replace(/(api[_-]?key|token|auth|secret|password)[=:]\s*["']?[A-Za-z0-9._-]+/gi, '$1=***')
    .slice(0, 1200);
}

function normalizeModel(value) {
  const model = String(value || DEFAULT_MODEL).trim();
  return /^[-A-Za-z0-9_./:]+$/.test(model) ? model : DEFAULT_MODEL;
}

function normalizePort(value) {
  const port = Number(value || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return DEFAULT_PORT;
  return port;
}

function execFileText(command, args = [], options = {}) {
  return new Promise((resolve) => {
    execFile(command, args, {
      encoding: 'utf8',
      timeout: options.timeout || 5000,
      windowsHide: true,
    }, (error, stdout = '') => {
      resolve({
        status: error ? Number(error.code) || 1 : 0,
        stdout: String(stdout || ''),
      });
    });
  });
}

async function commandExists(command) {
  const result = process.platform === 'win32'
    ? await execFileText('where', [command])
    : await execFileText('/usr/bin/which', [command]);
  return result.status === 0 && String(result.stdout || '').trim().length > 0;
}

function httpRequestJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const body = options.body ? JSON.stringify(options.body) : '';
    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: {
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
        ...(options.headers || {}),
      },
      timeout: options.timeoutMs || 30000,
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ statusCode: res.statusCode || 0, body: text, json });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    if (body) req.write(body);
    req.end();
  });
}

async function waitForLocalHttp(port, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const readiness = await httpRequestJson(`http://${DEFAULT_HOST}:${port}/health/readiness`, { timeoutMs: 1500 });
      if (readiness.statusCode >= 200 && readiness.statusCode < 500) return true;
    } catch {}
    try {
      const root = await httpRequestJson(`http://${DEFAULT_HOST}:${port}/`, { timeoutMs: 1500 });
      if (root.statusCode >= 200 && root.statusCode < 500) return true;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  return false;
}

async function processRows() {
  try {
    const result = await execFileText('/bin/ps', ['-axo', 'pid=,ppid=,command=']);
    if (result.status !== 0) return [];
    return String(result.stdout || '')
      .split(/\r?\n/)
      .map(line => {
        const match = line.trim().match(/^(\d+)\s+(\d+)\s+([\s\S]+)$/);
        if (!match) return null;
        return {
          pid: Number(match[1]),
          ppid: Number(match[2]),
          command: match[3],
        };
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function childPids(rootPid) {
  const rows = await processRows();
  const byParent = new Map();
  for (const row of rows) {
    if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
    byParent.get(row.ppid).push(row.pid);
  }
  const found = [];
  const visit = (pid) => {
    for (const child of byParent.get(pid) || []) {
      found.push(child);
      visit(child);
    }
  };
  visit(Number(rootPid));
  return found;
}

async function terminateProcessTree(pid) {
  const root = Number(pid);
  if (!Number.isInteger(root) || root <= 1) return;
  try { process.kill(-root, 'SIGTERM'); } catch {}
  const pids = [...(await childPids(root)).reverse(), root];
  for (const item of pids) {
    try { process.kill(item, 'SIGTERM'); } catch {}
  }
}

function litellmConfig({ model = DEFAULT_MODEL, apiBase = DEFAULT_API_BASE } = {}) {
  return [
    'model_list:',
    `  - model_name: ${model}`,
    '    litellm_params:',
    `      model: openai/${model}`,
    '      api_key: os.environ/BIGMODEL_API_KEY',
    `      api_base: ${apiBase}`,
    '      use_chat_completions_api: true',
    'litellm_settings:',
    '  drop_params: true',
    '',
  ].join('\n');
}

function stateForClaudeEnv(home = os.homedir()) {
  if (claudeEnvStateByHome.has(home)) return claudeEnvStateByHome.get(home);
  const paths = servicePaths(home);
  const state = readJson(paths.stateFile);
  if (!state || state.enabled !== true) {
    claudeEnvStateByHome.set(home, null);
    return null;
  }
  const master = readEnvFile(paths.envFile).LITELLM_MASTER_KEY || '';
  if (!master) {
    claudeEnvStateByHome.set(home, null);
    return null;
  }
  const snapshot = {
    baseUrl: state.base_url || `http://${DEFAULT_HOST}:${normalizePort(state.port)}`,
    authToken: master,
    model: normalizeModel(state.model),
  };
  claudeEnvStateByHome.set(home, snapshot);
  return snapshot;
}

async function stateForClaudeEnvAsync(home = os.homedir()) {
  const paths = servicePaths(home);
  const state = await readJsonAsync(paths.stateFile);
  if (!state || state.enabled !== true) {
    claudeEnvStateByHome.set(home, null);
    return null;
  }
  const master = (await readEnvFileAsync(paths.envFile)).LITELLM_MASTER_KEY || '';
  if (!master) {
    claudeEnvStateByHome.set(home, null);
    return null;
  }
  const snapshot = {
    baseUrl: state.base_url || `http://${DEFAULT_HOST}:${normalizePort(state.port)}`,
    authToken: master,
    model: normalizeModel(state.model),
  };
  claudeEnvStateByHome.set(home, snapshot);
  return snapshot;
}

function applyGlmProxyClaudeEnv(baseEnv = process.env, home = os.homedir()) {
  const state = stateForClaudeEnv(home);
  if (!state) return { ...baseEnv };
  return {
    ...baseEnv,
    ANTHROPIC_BASE_URL: state.baseUrl,
    ANTHROPIC_AUTH_TOKEN: state.authToken,
    ANTHROPIC_API_KEY: state.authToken,
    ANTHROPIC_MODEL: state.model,
    ANTHROPIC_SMALL_FAST_MODEL: state.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: state.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: state.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: state.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CHATCC_GLM_PROXY_ENABLED: '1',
    CHATCC_GLM_PROXY_SETTING_SOURCES: 'local,project',
  };
}

async function applyGlmProxyClaudeEnvAsync(baseEnv = process.env, home = os.homedir()) {
  const state = await stateForClaudeEnvAsync(home);
  if (!state) return { ...baseEnv };
  return {
    ...baseEnv,
    ANTHROPIC_BASE_URL: state.baseUrl,
    ANTHROPIC_AUTH_TOKEN: state.authToken,
    ANTHROPIC_API_KEY: state.authToken,
    ANTHROPIC_MODEL: state.model,
    ANTHROPIC_SMALL_FAST_MODEL: state.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: state.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: state.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: state.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CHATCC_GLM_PROXY_ENABLED: '1',
    CHATCC_GLM_PROXY_SETTING_SOURCES: 'local,project',
  };
}

function invalidateGlmProxyClaudeEnvCache(home = os.homedir()) {
  claudeEnvStateByHome.delete(home);
}

function isGlmProxyEnvEnabled(env = process.env) {
  return env.CHATCC_GLM_PROXY_ENABLED === '1'
    && /^https?:\/\/127\.0\.0\.1:\d+/.test(String(env.ANTHROPIC_BASE_URL || ''));
}

function applyGlmProxyClaudeArgs(args = [], env = process.env) {
  const next = [...args];
  if (!isGlmProxyEnvEnabled(env)) return next;
  const prefix = [];
  if (!next.includes('--setting-sources')) {
    prefix.push('--setting-sources', env.CHATCC_GLM_PROXY_SETTING_SOURCES || 'local,project');
  }
  if (!next.includes('--append-system-prompt')) {
    prefix.push('--append-system-prompt', GLM_PROXY_SYSTEM_PROMPT);
  }
  return [...prefix, ...next];
}

function glmProxySdkSettingSources(env = process.env) {
  return isGlmProxyEnvEnabled(env) ? ['local', 'project'] : undefined;
}

function glmProxySystemPrompt(env = process.env) {
  return isGlmProxyEnvEnabled(env) ? GLM_PROXY_SYSTEM_PROMPT : '';
}

class GlmProxyService {
  constructor(options = {}) {
    this.home = options.home || os.homedir();
    invalidateGlmProxyClaudeEnvCache(this.home);
    claudeEnvStateByHome.set(this.home, null);
    this.paths = servicePaths(this.home);
    this.child = null;
    this.spawn = options.spawn || spawn;
    this.commandExists = options.commandExists || commandExists;
    this.httpRequestJson = options.httpRequestJson || httpRequestJson;
    this.waitForLocalHttp = options.waitForLocalHttp || waitForLocalHttp;
    this.claudeCommand = options.claudeCommand || (() => process.env.CLAUDE_CODE_BIN || 'claude');
  }

  async initialize() {
    invalidateGlmProxyClaudeEnvCache(this.home);
    await stateForClaudeEnvAsync(this.home);
    return this.status();
  }

  async status() {
    const state = await readJsonAsync(this.paths.stateFile) || {};
    const configured = await pathExists(this.paths.envFile) && await pathExists(this.paths.configFile);
    const childRunning = !!this.child && !this.child.killed && this.child.exitCode === null;
    return {
      configured,
      enabled: state.enabled === true,
      proxy_running: childRunning,
      provider: state.provider || DEFAULT_PROVIDER,
      model: state.model || DEFAULT_MODEL,
      port: normalizePort(state.port),
      base_url: state.base_url || `http://${DEFAULT_HOST}:${normalizePort(state.port)}`,
      text_probe: state.text_probe || 'unknown',
      tool_probe: state.tool_probe || 'not_run',
      last_error_code: state.last_error_code || '',
      last_error: state.last_error || '',
      updated_at: state.updated_at || '',
    };
  }

  async writeState(next = {}) {
    const prev = await readJsonAsync(this.paths.stateFile) || {};
    const state = {
      ...prev,
      ...next,
      updated_at: new Date().toISOString(),
    };
    await writeSecureAsync(this.paths.stateFile, JSON.stringify(state, null, 2));
    await stateForClaudeEnvAsync(this.home);
    return state;
  }

  async validateKey({ apiKey, model, apiBase }) {
    const url = `${apiBase.replace(/\/$/, '')}/chat/completions`;
    const res = await this.httpRequestJson(url, {
      method: 'POST',
      timeoutMs: 45000,
      headers: { Authorization: `Bearer ${apiKey}` },
      body: {
        model,
        messages: [{ role: 'user', content: TEXT_PROBE_PROMPT }],
        stream: false,
        max_tokens: 256,
        temperature: 0,
      },
    });
    if (res.statusCode === 401 || res.json?.error?.code === '1000') {
      throw Object.assign(new Error('这个 Key 不能访问 Z.AI OpenAI-compatible 接口。'), { code: 'KEY_AUTH_FAILED' });
    }
    if (res.statusCode === 400 && /Unknown Model/i.test(JSON.stringify(res.json || {}))) {
      throw Object.assign(new Error('当前 Key 或服务不支持所选模型。'), { code: 'MODEL_UNKNOWN' });
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw Object.assign(new Error(`OpenAI-compatible 接口验证失败：HTTP ${res.statusCode}`), {
        code: 'KEY_VALIDATE_FAILED',
        detail: redactError(res.body),
      });
    }
    return true;
  }

  async configure(data = {}) {
    const apiKey = String(data.api_key || data.apiKey || '').trim();
    if (!apiKey || apiKey.length < 16) {
      throw Object.assign(new Error('API Key 为空或格式不正确。'), { code: 'KEY_REQUIRED' });
    }
    if (!(await this.commandExists('uvx'))) {
      throw Object.assign(new Error('缺少 uvx，无法自动启动 GLM 兼容代理。'), { code: 'UVX_NOT_FOUND' });
    }

    const provider = String(data.provider || DEFAULT_PROVIDER).trim() || DEFAULT_PROVIDER;
    const model = normalizeModel(data.model);
    const port = normalizePort(data.port);
    const apiBase = String(data.api_base || data.apiBase || DEFAULT_API_BASE).trim() || DEFAULT_API_BASE;
    const masterKey = `sk-chatcc-${crypto.randomBytes(16).toString('hex')}`;

    await this.validateKey({ apiKey, model, apiBase });
    await this.killManagedProcesses(port);

    await fs.promises.mkdir(this.paths.dir, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(this.paths.dir, 0o700).catch(() => {});
    await writeSecureAsync(this.paths.envFile, [
      `BIGMODEL_API_KEY=${escapeEnvValue(apiKey)}`,
      `LITELLM_MASTER_KEY=${masterKey}`,
      '',
    ].join('\n'));
    await writeSecureAsync(this.paths.configFile, litellmConfig({ model, apiBase }));
    await this.writeState({
      enabled: true,
      configured: true,
      provider,
      model,
      port,
      base_url: `http://${DEFAULT_HOST}:${port}`,
      api_base_host: (() => {
        try { return new URL(apiBase).hostname; } catch { return ''; }
      })(),
      text_probe: 'not_run',
      tool_probe: 'not_run',
      last_error_code: '',
      last_error: '',
    });

    try {
      await this.ensureStarted();
    } catch (e) {
      await this.writeState({
        enabled: false,
        proxy_running: false,
        last_error_code: e.code || 'PROXY_START_FAILED',
        last_error: e.message || '代理启动失败。',
      });
      throw e;
    }

    let textProbe = 'not_run';
    if (data.run_text_probe !== false && data.runTextProbe !== false) {
      const probe = await this.runTextProbe({ model, port, masterKey });
      textProbe = probe.ok ? 'passed' : 'failed';
      await this.writeState({
        text_probe: textProbe,
        last_error_code: probe.ok ? '' : probe.code,
        last_error: probe.ok ? '' : probe.error,
      });
      if (!probe.ok) {
        await this.stop();
        await this.writeState({
          text_probe: 'failed',
          last_error_code: probe.code || 'TEXT_PROBE_FAILED',
          last_error: probe.error || '文本探针失败，未启用兼容模式。',
        });
        throw Object.assign(new Error(probe.error || '文本探针失败，未启用兼容模式。'), {
          code: probe.code || 'TEXT_PROBE_FAILED',
        });
      }
    }

    return {
      status: 'ok',
      success: true,
      proxy_running: true,
      base_url: `http://${DEFAULT_HOST}:${port}`,
      model,
      text_probe: textProbe,
      tool_probe: 'not_run',
    };
  }

  async start(data = {}) {
    const state = await readJsonAsync(this.paths.stateFile) || {};
    const configured = await pathExists(this.paths.envFile) && await pathExists(this.paths.configFile);
    if (!configured) {
      throw Object.assign(new Error('GLM 兼容模式尚未配置 Key。'), { code: 'GLM_PROXY_NOT_CONFIGURED' });
    }
    if (!(await this.commandExists('uvx'))) {
      await this.writeState({ last_error_code: 'UVX_NOT_FOUND', last_error: '缺少 uvx，无法自动启动 GLM 兼容代理。' });
      throw Object.assign(new Error('缺少 uvx，无法自动启动 GLM 兼容代理。'), { code: 'UVX_NOT_FOUND' });
    }

    const model = normalizeModel(data.model || state.model);
    const port = normalizePort(data.port || state.port);
    const provider = String(state.provider || DEFAULT_PROVIDER).trim() || DEFAULT_PROVIDER;
    await this.writeState({
      enabled: true,
      configured: true,
      provider,
      model,
      port,
      base_url: `http://${DEFAULT_HOST}:${port}`,
      text_probe: 'not_run',
      last_error_code: '',
      last_error: '',
    });

    await this.killManagedProcesses(port);
    this.child = null;

    try {
      const started = await this.ensureStarted();
      if (!started) {
        throw Object.assign(new Error('代理启动失败或超时。'), { code: 'PROXY_START_FAILED' });
      }
    } catch (e) {
      await this.writeState({
        enabled: false,
        proxy_running: false,
        last_error_code: e.code || 'PROXY_START_FAILED',
        last_error: e.message || '代理启动失败。',
      });
      throw e;
    }

    let textProbe = 'not_run';
    if (data.run_text_probe !== false && data.runTextProbe !== false) {
      const probe = await this.runTextProbe({ model, port });
      textProbe = probe.ok ? 'passed' : 'failed';
      await this.writeState({
        text_probe: textProbe,
        last_error_code: probe.ok ? '' : probe.code,
        last_error: probe.ok ? '' : probe.error,
      });
      if (!probe.ok) {
        await this.stop();
        await this.writeState({
          text_probe: 'failed',
          last_error_code: probe.code || 'TEXT_PROBE_FAILED',
          last_error: probe.error || '文本探针失败，未启用兼容模式。',
        });
        throw Object.assign(new Error(probe.error || '文本探针失败，未启用兼容模式。'), {
          code: probe.code || 'TEXT_PROBE_FAILED',
        });
      }
    }

    return {
      status: 'ok',
      success: true,
      proxy_running: true,
      base_url: `http://${DEFAULT_HOST}:${port}`,
      model,
      text_probe: textProbe,
      tool_probe: state.tool_probe || 'not_run',
    };
  }

  async ensureStarted() {
    const state = await readJsonAsync(this.paths.stateFile);
    if (!state || state.enabled !== true) return false;
    if (this.child && !this.child.killed && this.child.exitCode === null) return true;
    if (!(await pathExists(this.paths.envFile)) || !(await pathExists(this.paths.configFile))) return false;
    if (!(await this.commandExists('uvx'))) {
      await this.writeState({ last_error_code: 'UVX_NOT_FOUND', last_error: '缺少 uvx，无法自动启动 GLM 兼容代理。' });
      return false;
    }

    const envFile = await readEnvFileAsync(this.paths.envFile);
    const port = normalizePort(state.port);
    let stderrText = '';
    const child = this.spawn('uvx', [
      '--from',
      'litellm[proxy]',
      'litellm',
      '--config',
      this.paths.configFile,
      '--host',
      DEFAULT_HOST,
      '--port',
      String(port),
    ], {
      cwd: this.paths.dir,
      env: {
        ...process.env,
        BIGMODEL_API_KEY: envFile.BIGMODEL_API_KEY || '',
        LITELLM_MASTER_KEY: envFile.LITELLM_MASTER_KEY || '',
      },
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.child = child;
    child.stderr?.on('data', (chunk) => {
      const text = redactError(chunk.toString('utf8'));
      stderrText = (stderrText + text).slice(-4000);
      if (/ERROR|Traceback|Exception/i.test(text)) console.warn('[GLMProxy]', text.slice(0, 500));
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      this.writeState({
        proxy_running: false,
        last_exit_code: code === null || code === undefined ? '' : String(code),
        last_exit_signal: signal || '',
      }).catch(error => console.error('[GLMProxy] Failed to persist child exit:', error.message));
    });

    const startTimeoutMs = Number(process.env.CHATCC_GLM_PROXY_START_TIMEOUT_MS) || DEFAULT_START_TIMEOUT_MS;
    const ready = await this.waitForLocalHttp(port, startTimeoutMs);
    await this.writeState({
      proxy_running: ready,
      last_error_code: ready ? '' : 'PROXY_START_TIMEOUT',
      last_error: ready ? '' : (stderrText ? `代理启动超时：${stderrText.slice(-800)}` : '代理启动超时。'),
    });
    if (!ready) {
      await this.killManagedProcesses(port);
      if (this.child === child) this.child = null;
      throw Object.assign(new Error(stderrText ? `代理启动失败或超时：${stderrText.slice(-800)}` : '代理启动失败或超时。'), {
        code: 'PROXY_START_FAILED',
      });
    }
    return true;
  }

  async killManagedProcesses(port = DEFAULT_PORT) {
    const normalizedPort = String(normalizePort(port));
    const configFile = this.paths.configFile;
    const rows = await processRows();
    for (const row of rows) {
      if (row.pid === process.pid) continue;
      const command = row.command || '';
      const isManaged = command.includes('litellm')
        && command.includes(configFile)
        && command.includes('--port')
        && command.includes(normalizedPort);
      if (!isManaged) continue;
      await terminateProcessTree(row.pid);
    }
  }

  async runTextProbe(options = {}) {
    const state = await readJsonAsync(this.paths.stateFile) || {};
    const envFile = await readEnvFileAsync(this.paths.envFile);
    const model = normalizeModel(options.model || state.model);
    const port = normalizePort(options.port || state.port);
    const masterKey = options.masterKey || envFile.LITELLM_MASTER_KEY || '';
    const command = this.claudeCommand();

    return new Promise((resolve) => {
      const probeEnv = {
        ...process.env,
        ANTHROPIC_BASE_URL: `http://${DEFAULT_HOST}:${port}`,
        ANTHROPIC_AUTH_TOKEN: masterKey,
        ANTHROPIC_API_KEY: masterKey,
        ANTHROPIC_MODEL: model,
        ANTHROPIC_SMALL_FAST_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CHATCC_GLM_PROXY_ENABLED: '1',
        CHATCC_GLM_PROXY_SETTING_SOURCES: 'local,project',
      };
      const proc = this.spawn(command, applyGlmProxyClaudeArgs([
        '--output-format', 'stream-json',
        '--verbose',
        '--input-format', 'stream-json',
        '--dangerously-skip-permissions',
      ], probeEnv), {
        cwd: os.tmpdir(),
        env: probeEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let text = '';
      let error = '';
      let settled = false;
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { proc.kill(); } catch {}
        resolve(payload);
      };
      const timer = setTimeout(() => finish({
        ok: false,
        code: 'TEXT_PROBE_TIMEOUT',
        error: error ? `文本探针超时：${error}` : '文本探针超时。',
      }), 90000);

      proc.stdout?.on('data', (chunk) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/)) {
          if (!line.trim()) continue;
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event.type === 'assistant') {
            const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
            for (const block of blocks) {
              if (block?.type === 'text') text += block.text || '';
            }
          }
          if (event.type === 'system' && event.subtype === 'api_retry') {
            error = `api_retry status=${event.error_status || ''} error=${event.error || ''}`;
          }
          if (event.type === 'result') {
            const resultText = String(event.result || text || '').trim();
            finish({
              ok: event.is_error !== true && /OK|DONE/i.test(resultText || text),
              code: event.is_error === true ? 'TEXT_PROBE_FAILED' : '',
              error: event.is_error === true ? (event.result || error || '文本探针失败。') : '',
            });
          }
        }
      });
      proc.stderr?.on('data', (chunk) => { error += redactError(chunk.toString('utf8')); });
      proc.on('error', (err) => finish({ ok: false, code: 'TEXT_PROBE_FAILED', error: err.message }));
      proc.on('exit', (code) => {
        if (!settled && code !== 0) finish({ ok: false, code: 'TEXT_PROBE_FAILED', error: error || `Claude exited with ${code}` });
      });
      proc.stdin?.write(JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: TEXT_PROBE_PROMPT }] },
      }) + '\n');
    });
  }

  async stop() {
    if (this.child && !this.child.killed) await terminateProcessTree(this.child.pid);
    await this.killManagedProcesses();
    this.child = null;
    await this.writeState({ enabled: false, proxy_running: false });
    return { status: 'ok', success: true, proxy_running: false };
  }

  async killRuntime() {
    if (this.child && !this.child.killed) await terminateProcessTree(this.child.pid);
    this.child = null;
    await this.writeState({ proxy_running: false });
    return { status: 'ok', success: true, proxy_running: false };
  }

  async deleteConfig() {
    await this.stop();
    for (const file of [this.paths.envFile, this.paths.configFile, this.paths.stateFile]) {
      await fs.promises.unlink(file).catch(() => {});
    }
    return { status: 'ok', success: true, configured: false, proxy_running: false };
  }
}

module.exports = {
  GlmProxyService,
  applyGlmProxyClaudeEnv,
  applyGlmProxyClaudeEnvAsync,
  applyGlmProxyClaudeArgs,
  isGlmProxyEnvEnabled,
  glmProxySdkSettingSources,
  glmProxySystemPrompt,
  stateForClaudeEnv,
  stateForClaudeEnvAsync,
  invalidateGlmProxyClaudeEnvCache,
  litellmConfig,
  servicePaths,
  redactError,
};
