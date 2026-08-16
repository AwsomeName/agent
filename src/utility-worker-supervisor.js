const path = require('path');
const crypto = require('crypto');
const { fork } = require('child_process');

const SAFE_NPM_CONFIG_KEYS = new Set([
  'registry', 'proxy', 'httpsproxy', 'noproxy', 'strictssl', 'cafile',
  'fetchretries', 'fetchretryfactor', 'fetchretrymaxtimeout',
  'fetchretrymintimeout', 'fetchtimeout', 'maxsockets',
  'preferoffline', 'preferonline', 'offline', 'loglevel', 'color', 'unicode',
]);

function normalizedNpmConfigKey(key) {
  return String(key || '')
    .replace(/^npm_config_/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function isScopedRegistryKey(key) {
  const raw = String(key || '').replace(/^npm_config_/i, '').toLowerCase();
  return /^@[a-z0-9][a-z0-9._-]*(?::|_+)registry$/.test(raw);
}

function isSensitiveUrlParameter(key) {
  const raw = String(key || '').toLowerCase();
  const normalized = raw.replace(/[^a-z0-9]/g, '');
  const pieces = raw.split(/[^a-z0-9]+/).filter(Boolean);
  const sensitive = new Set([
    'auth', 'authtoken', 'token', 'password', 'passwd', 'username', 'email',
    'privatekey', 'key', 'keyfile', 'cert', 'certfile', 'userconfig', 'globalconfig',
  ]);
  return sensitive.has(normalized) || pieces.some(piece => sensitive.has(piece));
}

function decodedUrlVariants(value) {
  const variants = [];
  let current = String(value || '');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!variants.includes(current)) variants.push(current);
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      current = decoded;
    } catch {
      break;
    }
  }
  return variants;
}

function urlCandidateContainsCredentials(candidate) {
  const value = String(candidate || '').trim();
  if (!value) return false;
  const authorityMatch = value.match(/^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#\s]+)/i);
  if (authorityMatch?.[1]?.includes('@')) return true;
  if (/^[^/\s@]+(?::[^/\s@]*)?@[^/\s]+/.test(value)) return true;

  try {
    const parsed = value.startsWith('//')
      ? new URL(`https:${value}`)
      : new URL(value, 'https://utility-worker.invalid');
    if (parsed.username || parsed.password) return true;
    for (const key of parsed.searchParams.keys()) {
      if (isSensitiveUrlParameter(key)) return true;
    }
  } catch {}
  return false;
}

function containsUrlCredentials(value) {
  for (const item of String(value || '').split(',')) {
    for (const candidate of decodedUrlVariants(item.trim())) {
      if (urlCandidateContainsCredentials(candidate)) return true;
    }
  }
  return false;
}

function isSafeNpmConfig(key, value) {
  const normalized = normalizedNpmConfigKey(key);
  const isRegistry = normalized === 'registry' || isScopedRegistryKey(key);
  if (!isRegistry && !SAFE_NPM_CONFIG_KEYS.has(normalized)) return false;
  if ((isRegistry || normalized === 'proxy' || normalized === 'httpsproxy') && containsUrlCredentials(value)) {
    return false;
  }
  return true;
}

function utilityWorkerEnv(source = process.env) {
  const allowedExact = new Set([
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP',
    'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE',
    'HOMEDRIVE', 'HOMEPATH', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'WINDIR',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'LC_MESSAGES',
    'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME',
    'TERM', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'CHATCC_NPM_REGISTRY_FALLBACKS',
    'CHATCC_RUNTIME', 'CHATCC_CLAUDE_ADAPTER', 'CLAUDE_CODE_BIN',
    'CHATCC_CODEX_BIN', 'CODEX_BIN', 'CODEX_HOME', 'CHATCC_CODEX_MODEL',
    'CODEX_MODEL', 'CHATCC_CODEX_SANDBOX', 'CHATCC_CODEX_PROFILE',
    'CHATCC_KIMI_BIN', 'CHATCC_QWEN_BIN', 'CHATCC_CODEBUDDY_BIN',
    'CHATCC_GEMINI_BIN', 'CHATCC_OPENCODE_BIN',
  ]);
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => {
    const upperKey = key.toUpperCase();
    const npmConfig = key.toLowerCase().startsWith('npm_config_');
    if (npmConfig) return isSafeNpmConfig(key, value);
    if (!allowedExact.has(upperKey)) return false;
    if (['HTTP_PROXY', 'HTTPS_PROXY', 'CHATCC_NPM_REGISTRY_FALLBACKS'].includes(upperKey)) {
      return !containsUrlCredentials(value);
    }
    return true;
  }));
}

function workerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

class UtilityWorkerSupervisor {
  constructor(options = {}) {
    this.workerPath = options.workerPath || path.join(__dirname, 'utility-worker.js');
    this.defaultTimeoutMs = options.defaultTimeoutMs || 60000;
    this.logger = options.logger || console;
    this.forkImpl = options.forkImpl || fork;
    this.envSource = options.envSource || (() => process.env);
    this.workerFactory = options.workerFactory || ((workerPath, args, forkOptions) => (
      this.forkImpl(workerPath, args, forkOptions)
    ));
    this.worker = null;
    this.pending = new Map();
    this.queue = [];
    this.activeJobID = null;
    this.closed = false;
    this.restartCount = 0;
  }

  _spawn() {
    if (this.closed) throw workerError('WORKER_CLOSED', 'Utility worker supervisor is closed');
    if (this.worker?.connected) return this.worker;

    const worker = this.workerFactory(this.workerPath, [], {
      env: utilityWorkerEnv(this.envSource()),
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    this.worker = worker;
    this.logger.log?.(`[UtilityWorker] started pid=${worker.pid || ''}`);
    worker.on('message', message => this._handleMessage(worker, message));
    worker.once('error', error => {
      this._handleFailure(worker, 'WORKER_CRASHED', `Utility worker error: ${error.message}`);
    });
    worker.once('exit', (code, signal) => {
      this._handleFailure(
        worker,
        'WORKER_CRASHED',
        `Utility worker exited code=${code ?? ''} signal=${signal || ''}`
      );
    });
    return worker;
  }

  _handleMessage(worker, message = {}) {
    if (message.type !== 'result' && message.type !== 'error') return;
    const pending = this.pending.get(message.job_id);
    if (!pending || pending.worker !== worker) return;
    this.pending.delete(message.job_id);
    clearTimeout(pending.timer);
    if (this.activeJobID === message.job_id) this.activeJobID = null;
    if (message.type === 'result') {
      pending.resolve(message.result);
    } else {
      const error = workerError(
        message.error?.code || 'WORKER_JOB_FAILED',
        message.error?.message || 'Utility worker job failed'
      );
      if (message.error?.stack) error.workerStack = message.error.stack;
      pending.reject(error);
    }
    this._dispatchNext();
  }

  _handleFailure(worker, code, message) {
    if (this.worker === worker) {
      this.worker = null;
      if (!this.closed) this.restartCount += 1;
    }
    for (const [jobID, pending] of this.pending.entries()) {
      if (pending.worker !== worker) continue;
      this.pending.delete(jobID);
      clearTimeout(pending.timer);
      if (this.activeJobID === jobID) this.activeJobID = null;
      this.logger.error?.(
        `[UtilityWorker] failed code=${code} job=${jobID} kind=${pending.kind} `
        + `request=${pending.requestID} trace=${pending.traceID} message=${message}`
      );
      pending.reject(workerError(code, message));
    }
    this._dispatchNext();
  }

  run(kind, payload = {}, options = {}) {
    if (this.closed) {
      return Promise.reject(workerError('WORKER_CLOSED', 'Utility worker supervisor is closed'));
    }
    const jobID = crypto.randomUUID();
    const timeoutMs = Math.max(1, Number(options.timeoutMs || this.defaultTimeoutMs));
    const requestID = String(options.requestID || '');
    const traceID = String(options.traceID || requestID || '');

    return new Promise((resolve, reject) => {
      this.pending.set(jobID, {
        resolve,
        reject,
        timer: null,
        worker: null,
        kind,
        payload,
        timeoutMs,
        requestID,
        traceID,
        queuedAt: Date.now(),
        startedAt: null,
      });
      this.queue.push(jobID);
      this._dispatchNext();
    });
  }

  _dispatchNext() {
    if (this.closed || this.activeJobID) return;
    let jobID;
    let pending;
    while (this.queue.length > 0 && !pending) {
      jobID = this.queue.shift();
      pending = this.pending.get(jobID);
    }
    if (!pending) return;

    let worker;
    try {
      worker = this._spawn();
    } catch (error) {
      this.pending.delete(jobID);
      pending.reject(error);
      this._dispatchNext();
      return;
    }
    this.activeJobID = jobID;
    pending.worker = worker;
    pending.startedAt = Date.now();
    pending.timer = setTimeout(() => {
      const active = this.pending.get(jobID);
      if (!active) return;
      this.pending.delete(jobID);
      this.activeJobID = null;
      this.logger.error?.(
        `[UtilityWorker] timeout job=${jobID} kind=${pending.kind} request=${pending.requestID} `
        + `trace=${pending.traceID} timeout_ms=${pending.timeoutMs}`
      );
      active.reject(workerError(
        'WORKER_TIMEOUT',
        `Utility worker job timed out kind=${pending.kind} timeout_ms=${pending.timeoutMs}`
      ));
      this._handleFailure(
        worker,
        'WORKER_RESTARTED_AFTER_TIMEOUT',
        `Utility worker restarted after timed out job kind=${pending.kind}`
      );
      try { worker.kill('SIGKILL'); } catch {}
    }, pending.timeoutMs);
    pending.timer.unref?.();

    const message = {
      type: 'job',
      job_id: jobID,
      kind: pending.kind,
      request_id: pending.requestID,
      trace_id: pending.traceID,
      payload: pending.payload,
    };
    const handleSendError = (error) => {
      if (!error) return;
      const active = this.pending.get(jobID);
      if (!active) return;
      this.pending.delete(jobID);
      clearTimeout(active.timer);
      this.activeJobID = null;
      active.reject(workerError('WORKER_SEND_FAILED', `Failed to send utility job: ${error.message}`));
      this._handleFailure(worker, 'WORKER_SEND_FAILED', `Utility worker IPC failed: ${error.message}`);
      try { worker.kill('SIGKILL'); } catch {}
    };
    try {
      worker.send(message, handleSendError);
    } catch (error) {
      handleSendError(error);
    }
  }

  snapshot() {
    return {
      running: Boolean(this.worker?.connected),
      pending_jobs: this.pending.size,
      queued_jobs: this.queue.filter(jobID => this.pending.has(jobID)).length,
      active_job: this.activeJobID || '',
      restart_count: this.restartCount,
      closed: this.closed,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.activeJobID = null;
    const worker = this.worker;
    this.worker = null;
    for (const [jobID, pending] of this.pending.entries()) {
      this.pending.delete(jobID);
      clearTimeout(pending.timer);
      pending.reject(workerError('WORKER_CLOSED', 'Utility worker supervisor closed'));
    }
    if (worker) {
      try { worker.kill('SIGTERM'); } catch {}
    }
  }
}

module.exports = {
  UtilityWorkerSupervisor,
  containsUrlCredentials,
  isScopedRegistryKey,
  isSafeNpmConfig,
  normalizedNpmConfigKey,
  utilityWorkerEnv,
  workerError,
};
