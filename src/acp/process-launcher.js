const { spawn: childProcessSpawn } = require('child_process');
const { Readable, Writable } = require('stream');
const { acpError, loadAcpSdk } = require('./sdk');

const BASE_ENV_KEYS = Object.freeze([
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LOGNAME',
  'PATH',
  'SHELL',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USER',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
]);

function copyAllowedEnvironment(source = process.env, additionalKeys = []) {
  const result = {};
  for (const key of new Set([...BASE_ENV_KEYS, ...additionalKeys])) {
    if (typeof source[key] === 'string') result[key] = source[key];
  }
  return result;
}

function trimTail(text, maxBytes = 16 * 1024) {
  const value = String(text || '');
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let tail = value;
  while (tail && Buffer.byteLength(tail, 'utf8') > maxBytes) {
    tail = tail.slice(Math.max(1, Math.floor(tail.length / 8)));
  }
  return tail;
}

function sanitizeDiagnosticSummary(value, limit = 200) {
  return String(value || '')
    .replace(/\b(authorization|api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
    .replace(/\bBearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/https?:\/\/[^\s]+/gi, '[url]')
    .replace(/[A-Za-z]:\\[^\s]+/g, '[path]')
    .replace(/\/(?:Users|home|private|tmp|var|opt|etc)\/[^\s]+/g, '[path]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function summarizeStderrTail(value) {
  const text = String(value || '');
  if (!text) return '';
  const lines = text.split(/\r?\n/).filter(Boolean);
  const tail = sanitizeDiagnosticSummary(lines.slice(-2).join(' | '));
  return `bytes=${Buffer.byteLength(text, 'utf8')} lines=${lines.length}${tail ? ` tail=${tail}` : ''}`;
}

function withTimeout(promise, timeoutMs, onTimeout, failure = {}) {
  if (!(timeoutMs > 0)) return promise;
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { onTimeout?.(); } catch {}
        reject(acpError(
          failure.code || 'ACP_INITIALIZE_TIMEOUT',
          failure.message || `ACP initialize exceeded ${timeoutMs}ms.`
        ));
      }, timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function waitForProcessExit(proc, timeoutMs = 100) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let timer;
    const finish = (exited) => {
      clearTimeout(timer);
      proc.removeListener('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    proc.once('exit', onExit);
    timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
  });
}

class AcpProcessConnection {
  constructor(descriptor, options = {}) {
    if (!descriptor?.id || !descriptor?.command) {
      throw new TypeError('ACP runtime descriptor requires id and command.');
    }
    this.descriptor = {
      args: [],
      envKeys: [],
      ...descriptor,
    };
    this._spawn = options.spawn || childProcessSpawn;
    this._sdkLoader = options.sdkLoader || loadAcpSdk;
    this._sourceEnv = options.env || process.env;
    this._nodeVersion = options.nodeVersion;
    this._initializeTimeoutMs = options.initializeTimeoutMs || 10_000;
    this._sessionStartTimeoutMs = options.sessionStartTimeoutMs || this._initializeTimeoutMs;
    this._shutdownGraceMs = options.shutdownGraceMs || 2_000;
    this._shutdownKillWaitMs = options.shutdownKillWaitMs || 1_000;
    this._onSessionUpdate = options.onSessionUpdate || (async () => {});
    this._onPermissionRequest = options.onPermissionRequest || (async () => ({
      outcome: { outcome: 'cancelled' },
    }));
    this._onLifecycleEvent = typeof options.onLifecycleEvent === 'function'
      ? options.onLifecycleEvent
      : () => {};
    this._process = null;
    this._connection = null;
    this._sdk = null;
    this._sessionID = '';
    this._stderrTail = '';
    this._exitInfo = null;
    this._closed = false;
    this._outboundWriteSequence = 0;
    this._outboundWriteError = null;
    this._outboundWriteWaiters = new Set();
    this._lifecycleFailure = null;
    this._lifecycleSignal = new Promise(resolve => { this._resolveLifecycleFailure = resolve; });
    this._closePromise = null;
  }

  get process() {
    return this._process;
  }

  get sessionID() {
    return this._sessionID;
  }

  get stderrTail() {
    return this._stderrTail;
  }

  async start({ cwd, runtimeSessionId = '', onRuntimeSessionId = null } = {}) {
    if (this._connection) return {
      sessionId: this._sessionID,
      initialize: this._initializeResult,
    };
    if (this._closed) {
      throw acpError('ACP_CONNECTION_CLOSED', 'ACP connection is already closed.');
    }

    const sdk = await this._sdkLoader({ nodeVersion: this._nodeVersion });
    this._sdk = sdk;
    const childEnv = {
      ...copyAllowedEnvironment(this._sourceEnv, this.descriptor.envKeys),
      ...(this.descriptor.env || {}),
    };
    const proc = this._spawn(this.descriptor.command, [...this.descriptor.args], {
      cwd: cwd || process.cwd(),
      env: childEnv,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this._process = proc;
    this._emitLifecycleEvent('process_spawn', { pid: proc.pid });
    proc.once('exit', (code, signal) => {
      this._exitInfo = { code, signal };
      this._emitLifecycleEvent('process_exit', {
        pid: proc.pid,
        code,
        signal,
        stderrSummary: summarizeStderrTail(this._stderrTail),
      });
      this._markLifecycleFailure(acpError(
        'ACP_RUNTIME_EXITED',
        `ACP runtime ${this.descriptor.id} exited. code=${code ?? ''} signal=${signal || ''}`
      ));
    });
    proc.stdout?.once('end', () => {
      this._emitLifecycleEvent('stdout_end', {
        pid: proc.pid,
        stderrSummary: summarizeStderrTail(this._stderrTail),
      });
      this._markLifecycleFailure(acpError(
        'ACP_TRANSPORT_CLOSED',
        `ACP runtime ${this.descriptor.id} closed stdout.`
      ));
    });
    proc.stdout?.once('close', () => {
      this._emitLifecycleEvent('stdout_close', {
        pid: proc.pid,
        stderrSummary: summarizeStderrTail(this._stderrTail),
      });
      this._markLifecycleFailure(acpError(
        'ACP_TRANSPORT_CLOSED',
        `ACP runtime ${this.descriptor.id} closed its stdout transport.`
      ));
    });
    proc.stderr?.on('data', (chunk) => {
      this._stderrTail = trimTail(this._stderrTail + chunk.toString('utf8'));
    });

    const spawnFailure = new Promise((_, reject) => {
      proc.once('error', (error) => {
        const failure = acpError(
          error?.code === 'ENOENT' ? 'ACP_BINARY_NOT_FOUND' : 'ACP_START_FAILED',
          `Failed to start ACP runtime ${this.descriptor.id}.`,
          error
        );
        this._markLifecycleFailure(failure);
        this._emitLifecycleEvent('process_error', {
          pid: proc.pid,
          code: error?.code || '',
          stderrSummary: summarizeStderrTail(this._stderrTail),
        });
        reject(failure);
      });
    });

    try {
      if (!proc.stdin || !proc.stdout) {
        throw acpError('ACP_START_FAILED', 'ACP runtime did not expose piped stdio.');
      }
      const stream = sdk.ndJsonStream(
        this._trackedWritable(proc.stdin),
        Readable.toWeb(proc.stdout)
      );
      const client = sdk.client({ name: 'ChatCC Agent' })
        .onRequest(sdk.methods.client.session.requestPermission, async ({ params, requestId }) => {
          const writeSequence = this._outboundWriteSequence;
          return this._onPermissionRequest(params, {
            requestId,
            waitForResponseCommit: () => this._waitForOutboundWriteAfter(writeSequence),
          });
        })
        .onNotification(sdk.methods.client.session.update, async ({ params }) => {
          await this._onSessionUpdate(params);
        });
      const connection = client.connect(stream);
      this._connection = connection;
      if (connection?.closed) {
        void Promise.resolve(connection.closed).then(() => {
          this._markLifecycleFailure(acpError(
            'ACP_TRANSPORT_CLOSED',
            `ACP runtime ${this.descriptor.id} closed the ACP connection.`
          ));
        }, error => {
          this._markLifecycleFailure(acpError(
            'ACP_TRANSPORT_CLOSED',
            `ACP runtime ${this.descriptor.id} failed the ACP connection.`,
            error
          ));
        });
      }

      this._initializeResult = await withTimeout(
        Promise.race([
          connection.agent.request(sdk.methods.agent.initialize, {
            protocolVersion: sdk.PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: {
              name: 'ChatCC Agent',
              version: require('../version').getVersion(),
            },
          }),
          spawnFailure,
        ]),
        this._initializeTimeoutMs,
        () => this._terminateProcess()
      );
      if (this._initializeResult.protocolVersion !== sdk.PROTOCOL_VERSION) {
        throw acpError(
          'ACP_PROTOCOL_MISMATCH',
          `Runtime negotiated ACP ${this._initializeResult.protocolVersion}; expected ${sdk.PROTOCOL_VERSION}.`
        );
      }

      let sessionResult;
      if (runtimeSessionId) {
        if (this._initializeResult.agentCapabilities?.loadSession !== true) {
          throw acpError(
            'ACP_SESSION_RESUME_UNSUPPORTED',
            `ACP runtime ${this.descriptor.id} does not advertise session/load.`
          );
        }
        sessionResult = await withTimeout(
          connection.agent.request(sdk.methods.agent.session.load, {
            sessionId: runtimeSessionId,
            cwd: cwd || process.cwd(),
            mcpServers: [],
          }),
          this._sessionStartTimeoutMs,
          () => this._terminateProcess(),
          {
            code: 'ACP_SESSION_START_TIMEOUT',
            message: `ACP session/load exceeded ${this._sessionStartTimeoutMs}ms.`,
          }
        );
        this._sessionID = runtimeSessionId;
      } else {
        sessionResult = await withTimeout(
          connection.agent.request(sdk.methods.agent.session.new, {
            cwd: cwd || process.cwd(),
            mcpServers: [],
          }),
          this._sessionStartTimeoutMs,
          () => this._terminateProcess(),
          {
            code: 'ACP_SESSION_START_TIMEOUT',
            message: `ACP session/new exceeded ${this._sessionStartTimeoutMs}ms.`,
          }
        );
        this._sessionID = sessionResult.sessionId;
      }
      if (!this._sessionID) {
        throw acpError('ACP_PROTOCOL_MISMATCH', 'ACP runtime returned an empty session id.');
      }
      // A loaded session already owns its runtime configuration. ACP load responses may
      // legitimately omit the configOptions returned by session/new, so only re-apply a
      // descriptor mode when the loaded response explicitly advertises those options.
      if (!runtimeSessionId || (Array.isArray(sessionResult?.configOptions)
        && sessionResult.configOptions.length > 0)) {
        sessionResult = await this._applyPermissionMode(sessionResult);
      }
      if (typeof onRuntimeSessionId === 'function') onRuntimeSessionId(this._sessionID);
      return {
        initialize: this._initializeResult,
        sessionId: this._sessionID,
        session: sessionResult,
      };
    } catch (error) {
      await this.close(error).catch(() => {});
      if (typeof error?.code === 'string' && error.code.startsWith('ACP_')) throw error;
      throw acpError(
        'ACP_PROTOCOL_ERROR',
        `ACP runtime ${this.descriptor.id} failed during protocol startup.`,
        error
      );
    }
  }

  async _applyPermissionMode(sessionResult) {
    const permissionMode = this.descriptor.permissionMode;
    if (!permissionMode) return sessionResult;

    const configId = String(permissionMode.configId || '').trim();
    const manualValue = String(permissionMode.manualValue || '').trim();
    if (!configId || !manualValue) {
      throw acpError(
        'ACP_PERMISSION_MODE_INVALID',
        `ACP runtime ${this.descriptor.id} has an invalid permission-mode descriptor.`
      );
    }

    const advertised = Array.isArray(sessionResult?.configOptions)
      ? sessionResult.configOptions.find(option => option?.id === configId)
      : null;
    const advertisedValues = Array.isArray(advertised?.options)
      ? advertised.options.map(option => String(option?.value || ''))
      : [];
    if (!advertised || !advertisedValues.includes(manualValue)) {
      throw acpError(
        'ACP_PERMISSION_MODE_UNSUPPORTED',
        `ACP runtime ${this.descriptor.id} did not advertise the required manual permission mode.`
      );
    }

    let modeResult;
    try {
      modeResult = await withTimeout(
        this._connection.agent.request(this._sdk.methods.agent.session.setConfigOption, {
          sessionId: this._sessionID,
          configId,
          value: manualValue,
        }),
        this._sessionStartTimeoutMs,
        () => this._terminateProcess(),
        {
          code: 'ACP_PERMISSION_MODE_TIMEOUT',
          message: `ACP permission-mode setup exceeded ${this._sessionStartTimeoutMs}ms.`,
        }
      );
    } catch (error) {
      if (typeof error?.code === 'string' && error.code.startsWith('ACP_')) throw error;
      throw acpError(
        'ACP_PERMISSION_MODE_UNSUPPORTED',
        `ACP runtime ${this.descriptor.id} could not enter manual permission mode.`,
        error
      );
    }

    const confirmed = Array.isArray(modeResult?.configOptions)
      ? modeResult.configOptions.find(option => option?.id === configId)
      : null;
    if (String(confirmed?.currentValue || '') !== manualValue) {
      throw acpError(
        'ACP_PERMISSION_MODE_UNVERIFIED',
        `ACP runtime ${this.descriptor.id} did not confirm manual permission mode.`
      );
    }
    return {
      ...sessionResult,
      configOptions: modeResult.configOptions,
    };
  }

  async prompt(text) {
    if (!this._connection || !this._sessionID) {
      throw acpError('ACP_CONNECTION_NOT_READY', 'ACP session has not started.');
    }
    try {
      return await Promise.race([
        this._connection.agent.request(this._sdk.methods.agent.session.prompt, {
          sessionId: this._sessionID,
          prompt: [{ type: 'text', text: String(text || '') }],
        }),
        this._lifecycleSignal.then(error => Promise.reject(error)),
      ]);
    } catch (error) {
      if (error?.code === 'ACP_CONNECTION_CLOSED' || error?.code === 'ACP_RUNTIME_EXITED') {
        throw error;
      }
      const exited = this._exitInfo
        || await waitForProcessExit(this._process);
      if (exited) {
        throw acpError(
          'ACP_RUNTIME_EXITED',
          `ACP runtime ${this.descriptor.id} exited during the prompt.`,
          error
        );
      }
      if (typeof error?.code === 'string' && error.code.startsWith('ACP_')) throw error;
      // The SDK can reject the pending request before the child's stdout 'end'
      // event is delivered (observed on Node 24). By now the bounded exit wait
      // has elapsed, so prefer a transport failure already recorded by the
      // lifecycle listeners over the generic protocol error.
      if (this._lifecycleFailure?.code === 'ACP_TRANSPORT_CLOSED') {
        throw this._lifecycleFailure;
      }
      throw acpError(
        'ACP_PROTOCOL_ERROR',
        `ACP runtime ${this.descriptor.id} transport failed during the prompt.`,
        error
      );
    }
  }

  diagnostics() {
    return {
      pid: this._process?.pid ?? null,
      exitCode: this._exitInfo?.code ?? this._process?.exitCode ?? null,
      signal: this._exitInfo?.signal ?? this._process?.signalCode ?? null,
      stderrSummary: summarizeStderrTail(this._stderrTail),
    };
  }

  async cancel() {
    if (!this._connection || !this._sessionID) return false;
    await this._connection.agent.notify(this._sdk.methods.agent.session.cancel, {
      sessionId: this._sessionID,
    });
    return true;
  }

  async close(error = null) {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    const closeError = error || acpError(
      'ACP_CONNECTION_CLOSED',
      'ACP connection closed before the pending response was committed.'
    );
    this._markLifecycleFailure(closeError);
    this._failOutboundWriteWaiters(closeError);
    let closeAttempt;
    closeAttempt = Promise.resolve().then(() => this._closeProcess(closeError)).catch((closeFailure) => {
      if (this._closePromise === closeAttempt) this._closePromise = null;
      throw closeFailure;
    });
    this._closePromise = closeAttempt;
    return closeAttempt;
  }

  async _closeProcess(error) {
    try { this._connection?.close(error); } catch {}
    try { this._process?.stdin?.end?.(); } catch {}
    if (!this._process
        || this._process.exitCode !== null
        || this._process.signalCode !== null) return;

    const proc = this._process;
    const exited = new Promise(resolve => proc.once('exit', resolve));
    this._terminateProcess('SIGTERM');
    let timer;
    await Promise.race([
      exited,
      new Promise(resolve => {
        timer = setTimeout(resolve, this._shutdownGraceMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    if (proc.exitCode === null && proc.signalCode === null) {
      this._terminateProcess('SIGKILL');
      const killed = await waitForProcessExit(proc, this._shutdownKillWaitMs);
      if (!killed) {
        throw acpError(
          'ACP_PROCESS_TERMINATION_FAILED',
          `ACP runtime ${this.descriptor.id} did not exit after SIGKILL.`
        );
      }
    }
  }

  _trackedWritable(nodeWritable) {
    const { WritableStream } = require('stream/web');
    const writer = Writable.toWeb(nodeWritable).getWriter();
    return new WritableStream({
      write: async (chunk) => {
        try {
          await writer.write(chunk);
          this._outboundWriteSequence += 1;
          this._flushOutboundWriteWaiters();
        } catch (error) {
          this._markLifecycleFailure(acpError(
            'ACP_TRANSPORT_CLOSED',
            `ACP runtime ${this.descriptor.id} stdin transport failed.`,
            error
          ));
          this._failOutboundWriteWaiters(error);
          throw error;
        }
      },
      close: async () => writer.close(),
      abort: async reason => writer.abort(reason),
    });
  }

  _waitForOutboundWriteAfter(sequence) {
    if (this._outboundWriteError) return Promise.reject(this._outboundWriteError);
    if (this._outboundWriteSequence > sequence) {
      return Promise.resolve(this._outboundWriteSequence);
    }
    return new Promise((resolve, reject) => {
      this._outboundWriteWaiters.add({ sequence, resolve, reject });
    });
  }

  _flushOutboundWriteWaiters() {
    for (const waiter of [...this._outboundWriteWaiters]) {
      if (this._outboundWriteSequence <= waiter.sequence) continue;
      this._outboundWriteWaiters.delete(waiter);
      waiter.resolve(this._outboundWriteSequence);
    }
  }

  _failOutboundWriteWaiters(error) {
    this._outboundWriteError = error instanceof Error ? error : new Error(String(error));
    for (const waiter of this._outboundWriteWaiters) waiter.reject(this._outboundWriteError);
    this._outboundWriteWaiters.clear();
  }

  _markLifecycleFailure(error) {
    if (this._lifecycleFailure) return;
    this._lifecycleFailure = error instanceof Error ? error : new Error(String(error));
    this._resolveLifecycleFailure(this._lifecycleFailure);
  }

  _emitLifecycleEvent(kind, extra = {}) {
    try {
      this._onLifecycleEvent({ kind, ...extra });
    } catch {}
  }

  _terminateProcess(signal = 'SIGTERM') {
    try {
      if (this._process?.exitCode === null) this._process.kill(signal);
    } catch {}
  }
}

module.exports = {
  AcpProcessConnection,
  BASE_ENV_KEYS,
  copyAllowedEnvironment,
  trimTail,
  summarizeStderrTail,
  waitForProcessExit,
  withTimeout,
};
