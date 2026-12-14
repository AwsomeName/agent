const { spawn: childProcessSpawn } = require('child_process');
const path = require('path');
const { StreamBuffer } = require('./stream-buffer');
const { ProcessQueue, QUEUE_CANCELLED } = require('./process-queue');
const { CodexJsonlParser } = require('./codex-jsonl');
const { getTraceId } = require('./trace');
const { getVersion } = require('./version');
const logUploader = require('./log-uploader');
const { runtimeEnvSummary, formatRuntimeEnvSummary } = require('./runtime-env-diagnostics');
const {
  DEFAULT_CODEX_MODEL,
  resolveCodexCommand,
  resolveCodexSandbox,
  resolveCodexSettings,
} = require('./runtimes/codex');
const { streamEndPushOptions } = require('./push-options');

function envMs(name) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function codexTimeoutMs(options = {}) {
  if (options.timeoutMs !== undefined && options.timeoutMs !== null) {
    const value = Number(options.timeoutMs);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  return envMs('CHATCC_CODEX_TIMEOUT_MS');
}

function codexExecArgs({
  prompt,
  cwd,
  model = process.env.CHATCC_CODEX_MODEL || process.env.CODEX_MODEL || DEFAULT_CODEX_MODEL,
  sandbox = resolveCodexSettings(process.env).sandbox,
  allowUnsafeSandbox = false,
  runtimeSessionId = '',
  ephemeral = false,
  images = [],
  skipGitRepoCheck = true,
} = {}) {
  const args = ['exec', '--json'];
  const sandboxEnv = allowUnsafeSandbox
    ? { ...process.env, CHATCC_CODEX_ALLOW_UNSAFE_SANDBOX: '1' }
    : process.env;
  const effectiveSandbox = resolveCodexSandbox(sandbox, sandboxEnv).sandbox;
  if (ephemeral && !runtimeSessionId) args.push('--ephemeral');
  if (skipGitRepoCheck) args.push('--skip-git-repo-check');
  if (effectiveSandbox) args.push('--sandbox', effectiveSandbox);
  if (model) args.push('--model', model);
  if (cwd) args.push('-C', cwd);
  if (runtimeSessionId) {
    args.push('resume', runtimeSessionId, prompt || '');
  } else {
    args.push(prompt || '');
  }
  for (const image of images || []) {
    args.push('--image', image);
  }
  return args;
}

function trimTail(text, max = 4000) {
  const raw = String(text || '');
  if (raw.length <= max) return raw;
  return raw.slice(-max);
}

function codexToolPayload(action, basePayload = {}) {
  const item = action.item || {};
  if (action.type === 'command_started' || action.type === 'command_completed' || action.type === 'command_failed') {
    return {
      ...basePayload,
      tool: 'command_execution',
      tool_name: 'command_execution',
      tool_use_id: item.id || '',
      state: action.type === 'command_started'
        ? 'executing'
        : action.type === 'command_failed'
          ? 'failed'
          : 'completed',
      input: { command: item.command || '' },
      output: item.output || '',
      exit_code: item.exit_code,
      codex_item_type: 'command_execution',
    };
  }
  if (action.type === 'file_change_started' || action.type === 'file_change_completed') {
    return {
      ...basePayload,
      tool: 'file_change',
      tool_name: 'file_change',
      tool_use_id: item.id || '',
      state: action.type === 'file_change_started' ? 'executing' : 'completed',
      input: { changes: item.changes || [] },
      output: '',
      codex_item_type: 'file_change',
    };
  }
  return null;
}

class CodexBridge {
  constructor(imClient, options = {}) {
    this._usageStore = options.usageStore || null;
    this.imClient = imClient;
    this._queue = new ProcessQueue({
      maxConcurrency: options.maxConcurrency || 5,
      maxQueueSize: options.maxQueueSize || 50,
      queueTimeout: options.queueTimeout || 5 * 60 * 1000,
    });
    this._activeProcesses = new Map();
    this._codexRunner = typeof options.codexRunner === 'function' ? options.codexRunner : null;
    this._spawn = options.spawn || childProcessSpawn;
    this._codexCommand = options.codexCommand || null;
    this._model = options.model || process.env.CHATCC_CODEX_MODEL || process.env.CODEX_MODEL || DEFAULT_CODEX_MODEL;
    this._allowUnsafeSandbox = !!options.allowUnsafeSandbox;
    const sandboxEnv = this._allowUnsafeSandbox
      ? { ...process.env, CHATCC_CODEX_ALLOW_UNSAFE_SANDBOX: '1' }
      : process.env;
    this._sandbox = resolveCodexSandbox(options.sandbox || resolveCodexSettings(process.env).sandbox, sandboxEnv).sandbox;
    this._ephemeral = options.ephemeral === undefined ? false : !!options.ephemeral;
  }

  getQueueStatus() {
    return this._queue.getStatus();
  }

  activeSummary(limit = 5) {
    const now = Date.now();
    return [...this._activeProcesses.entries()].slice(0, limit).map(([msgID, entry]) => ({
      kind: 'runtime_turn',
      runtime: 'codex',
      msg_id: msgID,
      request_id: entry.requestId || '',
      trace_id: entry.traceId || '',
      session_id: entry.sessionID || '',
      pid: entry.proc?.pid || null,
      elapsed_ms: Math.max(0, now - (entry.startedAt || now)),
      last_event: entry.lastEvent || null,
      process_exit_seen: !!entry.processExitSeen,
      process_close_seen: !!entry.processCloseSeen,
      terminal_state: entry.streamEnded ? 'settled' : '',
    }));
  }

  async killAll() {
    this._queue.cancelAll('Cancelled by shutdown');
    for (const [, entry] of this._activeProcesses) {
      try { entry.proc?.kill?.('SIGTERM'); } catch {}
      try { entry.abort?.(); } catch {}
    }
  }

  cancelGeneration(sessionID, from, options = {}) {
    const targetRequestID = String(options.targetRequestID || '');
    let cancelled = false;
    let sawForbiddenActive = false;
    for (const [msgID, entry] of this._activeProcesses) {
      if (entry.sessionID !== sessionID) continue;
      if (targetRequestID && entry.requestId !== targetRequestID) continue;
      if (entry.replyTo && entry.replyTo !== from) {
        sawForbiddenActive = true;
        continue;
      }
      entry.cancelled = true;
      try { entry.proc?.kill?.('SIGTERM'); } catch {}
      try { entry.abort?.(); } catch {}
      this._sendStreamEnd(entry, {
        exit_code: 1,
        code: 'CODEX_CANCELLED',
        final_state: 'cancelled',
        error: 'Codex 本次回复已取消。',
      }).catch(() => {});
      this._activeProcesses.delete(msgID);
      cancelled = true;
    }
    if (sawForbiddenActive && !cancelled) return false;
    const cancelledQueued = targetRequestID
      ? this._queue.cancelRequest(sessionID, targetRequestID, 'Cancelled by user')
      : this._queue.cancelSession(sessionID, 'Cancelled by user');
    cancelled = cancelledQueued > 0 || cancelled;
    return cancelled;
  }

  async handleUserText(from, content, sessionID, options = {}) {
    const msgID = options.msgID || options.msgId || options.requestId || `codex-msg-${Date.now()}`;
    const requestId = options.requestId || msgID;
    const traceId = options.traceId || getTraceId() || requestId;
    const cwd = options.cwd || process.cwd();
    const taskFn = () => this._runCodex(msgID, from, content, sessionID, {
      ...options,
      cwd,
      requestId,
      traceId,
    });

    try {
      await this._queue.enqueue(sessionID, taskFn, { requestID: requestId });
    } catch (error) {
      const cancelled = error?.code === QUEUE_CANCELLED;
      const payload = {
        msg_id: msgID,
        request_id: requestId,
        session_id: sessionID,
        runtime: 'codex',
        exit_code: 1,
        final_state: cancelled ? 'cancelled' : 'queue_error',
        code: cancelled ? 'CODEX_CANCELLED' : 'CODEX_QUEUE_ERROR',
        error: cancelled ? 'Codex 本次回复已取消。' : error.message,
      };
      await this.imClient.sendCustomMessage(
        from,
        'stream_end',
        payload,
        streamEndPushOptions(payload, sessionID, from)
      );
    }
  }

  async handleCompact(from, _sessionID, options = {}) {
    await this.imClient.sendCustomMessage(from, 'compact_response', {
      request_id: options.requestId || options.request_id || '',
      success: false,
      runtime: 'codex',
      error: 'Codex runtime 暂不支持 /compact；请继续当前会话或新建会话。',
      code: 'CODEX_COMPACT_UNSUPPORTED',
    }).catch(() => {});
  }

  async _runCodex(msgID, replyTo, content, sessionID, options = {}) {
    const usageRun = require('./usage-collector').startUsageRun(this._usageStore, {
      runtime: 'codex', owner: replyTo, sessionID, cwd: options.cwd,
      runtimeSessionId: options.runtimeSessionId, requestId: options.requestId,
      taskID: options.usageMetadata?.task_id, taskCategory: options.usageMetadata?.task_category,
    });
    const cwd = options.cwd || process.cwd();
    const allowUnsafeSandbox = options.allowUnsafeSandbox ?? this._allowUnsafeSandbox;
    const sandboxEnv = allowUnsafeSandbox
      ? { ...process.env, CHATCC_CODEX_ALLOW_UNSAFE_SANDBOX: '1' }
      : process.env;
    const sandbox = resolveCodexSandbox(options.sandbox || this._sandbox, sandboxEnv).sandbox;
    const settings = resolveCodexSettings(process.env);
    const envSummary = runtimeEnvSummary(process.env);
    const resolvedCommand = this._codexCommand
      ? { command: this._codexCommand, source: 'bridge_option' }
      : resolveCodexCommand(process.env);
    const entry = {
      msgID,
      replyTo,
      sessionID,
      requestId: options.requestId || msgID,
      traceId: options.traceId || options.requestId || msgID,
      runtime: 'codex',
      startedAt: Date.now(),
      streamStarted: false,
      streamEnded: false,
      cancelled: false,
      runtimeVersion: options.runtimeVersion || '',
      model: options.model || this._model,
      allowUnsafeSandbox,
    };
    this._activeProcesses.set(msgID, entry);

    console.log(
      '[RuntimeConfig] Codex',
      `request=${entry.requestId}`,
      `session=${sessionID}`,
      `command=${resolvedCommand.command}`,
      `model=${entry.model}`,
      `sandbox=${sandbox}`,
      `cwd=${cwd}`,
      `allowUnsafeSandbox=${allowUnsafeSandbox ? 'true' : 'false'}`,
      formatRuntimeEnvSummary(envSummary)
    );
    logUploader.collect('INFO', '[RuntimeConfig] codex_query_prepare', {
      tag: 'RuntimeConfig',
      request_id: entry.requestId,
      trace_id: entry.traceId,
      session_id: sessionID,
      msg_id: msgID,
      runtime: 'codex',
      codex_command: resolvedCommand.command,
      codex_command_source: resolvedCommand.source || '',
      model: entry.model,
      model_source: settings.model_source,
      provider: settings.model_provider || '',
      sandbox,
      allow_unsafe_sandbox: allowUnsafeSandbox ? '1' : '0',
      sandbox_source: settings.sandbox_source,
      requested_sandbox: settings.requested_sandbox,
      config_path: settings.config_path,
      config_exists: settings.config_exists ? '1' : '0',
      config_model: settings.config_model || '',
      config_provider: settings.config_model_provider || '',
      config_sandbox: settings.config_sandbox || '',
      env_source: envSummary.env_source || '',
      env_file: envSummary.env_file || '',
      provider_env_keys_present: (envSummary.provider_env_keys_present || []).join(','),
      sensitive_env_keys_present: (envSummary.sensitive_env_keys_present || []).join(','),
      setting_warnings: (settings.warnings || []).join(','),
      cwd,
      image_count: (options.imagePaths || options.images || []).length,
      critical: true,
      flushSoon: true,
    });

    const parser = new CodexJsonlParser({
      onUsageEvent: event => usageRun?.observe(event),
      runtimeVersion: entry.runtimeVersion,
      model: entry.model,
    });
    const streamBuffer = new StreamBuffer(async (delta) => {
      await this.imClient.sendCustomMessage(replyTo, 'agent_text', {
        msg_id: msgID,
        session_id: sessionID,
        request_id: entry.requestId,
        runtime: 'codex',
        content: delta,
      });
    }, 0);

    try {
      await this._sendStreamStart(entry);
      const result = await this._consumeCodex({
        prompt: content || '',
        cwd,
        model: entry.model,
        sandbox,
        allowUnsafeSandbox,
        timeoutMs: codexTimeoutMs(options),
        runtimeSessionId: options.runtimeSessionId || '',
        ephemeral: options.ephemeral === undefined ? this._ephemeral : !!options.ephemeral,
        skipGitRepoCheck: options.skipGitRepoCheck !== false,
        images: options.imagePaths || options.images || [],
        entry,
        parser,
        streamBuffer,
        onRuntimeSessionId: options.onRuntimeSessionId || options.onClaudeSessionId,
      });
      const finalActions = parser.finish({
        exitCode: result.exitCode,
        stderrTail: result.stderrTail || result.error?.message || '',
        timedOut: result.timedOut,
        cancelled: entry.cancelled,
      });
      for (const action of finalActions) {
        await this._handleCodexAction(action, entry, parser, streamBuffer, options);
      }
    } catch (error) {
      await streamBuffer.flush();
      await this._sendStreamEnd(entry, {
        exit_code: 1,
        runtime: 'codex',
        final_state: entry.cancelled ? 'cancelled' : 'runtime_error',
        code: entry.cancelled ? 'CODEX_CANCELLED' : 'CODEX_BRIDGE_ERROR',
        error: entry.cancelled ? 'Codex 本次回复已取消。' : error.message,
      });
    } finally {
      usageRun?.finish(entry.cancelled ? 'interrupted' : parser.endPayload?.exit_code === 0 ? 'succeeded' : 'failed');
      await streamBuffer.end();
      this._activeProcesses.delete(msgID);
    }
  }

  async _consumeCodex({ prompt, cwd, model, sandbox, allowUnsafeSandbox, timeoutMs, runtimeSessionId, ephemeral, skipGitRepoCheck, images, entry, parser, streamBuffer, onRuntimeSessionId }) {
    if (this._codexRunner) {
      return this._codexRunner({
        prompt,
        cwd,
        model,
        sandbox,
        allowUnsafeSandbox,
        timeoutMs,
        runtimeSessionId,
        ephemeral,
        skipGitRepoCheck,
        images,
        emitLine: async (line) => {
          const actions = parser.consumeLine(line);
          for (const action of actions) {
            await this._handleCodexAction(action, entry, parser, streamBuffer, { onRuntimeSessionId });
          }
        },
        entry,
      });
    }
    return this._spawnCodexProcess({
      prompt,
      cwd,
      model,
      sandbox,
      allowUnsafeSandbox,
      timeoutMs,
      runtimeSessionId,
      ephemeral,
      skipGitRepoCheck,
      images,
      entry,
      parser,
      streamBuffer,
      onRuntimeSessionId,
    });
  }

  async _spawnCodexProcess({ prompt, cwd, model, sandbox, allowUnsafeSandbox, timeoutMs, runtimeSessionId, ephemeral, skipGitRepoCheck, images, entry, parser, streamBuffer, onRuntimeSessionId }) {
    const command = this._codexCommand || resolveCodexCommand().command;
    const args = codexExecArgs({
      prompt,
      cwd,
      model,
      sandbox,
      allowUnsafeSandbox,
      runtimeSessionId,
      ephemeral,
      skipGitRepoCheck,
      images,
    });
    return new Promise((resolve) => {
      let stderrTail = '';
      let stdoutRemainder = '';
      let timedOut = false;
      const proc = this._spawn(command, args, {
        cwd: cwd || process.cwd(),
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      entry.proc = proc;

      const timeout = timeoutMs > 0
        ? setTimeout(() => {
          timedOut = true;
          try { proc.kill('SIGTERM'); } catch {}
          setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch {}
          }, 2000).unref?.();
        }, timeoutMs)
        : null;
      timeout?.unref?.();

      const consumeLine = async (line) => {
        const actions = parser.consumeLine(line);
        for (const action of actions) {
          await this._handleCodexAction(action, entry, parser, streamBuffer, { onRuntimeSessionId });
        }
      };

      proc.stdout?.on('data', (chunk) => {
        stdoutRemainder += chunk.toString('utf8');
        const lines = stdoutRemainder.split(/\r?\n/);
        stdoutRemainder = lines.pop() || '';
        for (const line of lines) {
          consumeLine(line).catch(() => {});
        }
      });

      proc.stderr?.on('data', (chunk) => {
        stderrTail = trimTail(stderrTail + chunk.toString('utf8'));
      });

      proc.on('error', (error) => {
        entry.spawnError = error;
      });

      proc.on('close', (exitCode, signal) => {
        if (timeout) clearTimeout(timeout);
        const finish = async () => {
          if (stdoutRemainder.trim()) await consumeLine(stdoutRemainder);
          resolve({
            exitCode: typeof exitCode === 'number' ? exitCode : (entry.spawnError ? 1 : 0),
            signal,
            timedOut,
            stderrTail,
            error: entry.spawnError || null,
          });
        };
        finish().catch((error) => resolve({
          exitCode: 1,
          signal,
          timedOut,
          stderrTail,
          error,
        }));
      });
    });
  }

  async _handleCodexAction(action, entry, parser, streamBuffer, options = {}) {
    switch (action.type) {
      case 'runtime_session':
        entry.runtimeSessionId = action.runtime_session_id || '';
        if (entry.runtimeSessionId && typeof options.onRuntimeSessionId === 'function') {
          options.onRuntimeSessionId(entry.runtimeSessionId);
        }
        break;
      case 'stream_start':
        await this._sendStreamStart(entry);
        break;
      case 'agent_text':
        streamBuffer.append(action.text || '');
        await streamBuffer.flush();
        break;
      case 'command_started':
      case 'command_completed':
      case 'command_failed':
      case 'file_change_started':
      case 'file_change_completed': {
        const payload = codexToolPayload(action, {
          msg_id: entry.msgID,
          session_id: entry.sessionID,
          request_id: entry.requestId,
          runtime: 'codex',
        });
        if (payload) await this.imClient.sendCustomMessage(entry.replyTo, 'agent_tool', payload);
        break;
      }
      case 'runtime_error':
      case 'parse_error':
        streamBuffer.append(action.error || action.message || 'Codex runtime error');
        await streamBuffer.flush();
        break;
      case 'stream_end':
        await streamBuffer.flush();
        await this._sendStreamEnd(entry, action.payload || {});
        break;
      default:
        break;
    }
  }

  async _sendStreamStart(entry) {
    if (entry.streamStarted) return;
    entry.streamStarted = true;
    await this.imClient.sendCustomMessage(entry.replyTo, 'stream_start', {
      msg_id: entry.msgID,
      request_id: entry.requestId,
      session_id: entry.sessionID,
      runtime: 'codex',
      agent_version: getVersion(),
    });
  }

  async _sendStreamEnd(entry, payload = {}) {
    if (entry.streamEnded) return;
    entry.streamEnded = true;
    const streamEndPayload = {
      msg_id: entry.msgID,
      request_id: entry.requestId,
      session_id: entry.sessionID,
      runtime: 'codex',
      runtime_session_id: entry.runtimeSessionId || payload.runtime_session_id || '',
      agent_version: getVersion(),
      ...payload,
    };
    await this.imClient.sendCustomMessage(
      entry.replyTo,
      'stream_end',
      streamEndPayload,
      streamEndPushOptions(streamEndPayload, entry.sessionID, entry.replyTo)
    );
  }
}

module.exports = {
  CodexBridge,
  codexExecArgs,
  codexToolPayload,
  resolveCodexCommand,
};
