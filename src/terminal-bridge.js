const { spawn } = require('child_process');
const crypto = require('crypto');
const { parseTerminalCommand, summarizeTerminalCommand } = require('./security');
const logUploader = require('./log-uploader');
const { loadNodePty } = require('./terminal-capabilities');

// node-pty is independently installed and optional. Agent only discovers and
// probes it; core startup must remain available when PTY is unavailable.
let pty = loadNodePty();

const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_PTY_OUTPUT_BYTES = 200 * 1024;
const COMMAND_TIMEOUT_MS = 120 * 1000;
const PTY_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function buildSafeSpawn(command, args) {
  if (command !== 'git') return { command, args };
  const gitArgs = [
    '--no-pager',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'diff.external=',
    ...args,
  ];
  const subcmd = args[0];
  if (['diff', 'show', 'log'].includes(subcmd)) {
    gitArgs.splice(gitArgs.indexOf(subcmd) + 1, 0, '--no-ext-diff', '--no-textconv');
  }
  return { command, args: gitArgs };
}

function sanitizeOutput(content) {
  return String(content || '').replace(ANSI_RE, '');
}

function shellCommandSummary(input) {
  const first = String(input || '').trim().split(/\s+/)[0] || '[empty]';
  return `${first} argc~${Math.max(String(input || '').trim().split(/\s+/).length - 1, 0)}`;
}

class TerminalBridge {
  constructor(imClient) {
    this.imClient = imClient;
    this._active = new Map(); // sessionID -> { proc, timeout, mode, ... }
  }

  async _sendState(to, sessionID, requestID, state, content = '') {
    await this.imClient.sendCustomMessage(to, 'terminal_state', {
      msg_id: crypto.randomUUID(),
      session_id: sessionID,
      request_id: requestID,
      state,
      content,
    });
  }

  async _sendOutput(to, sessionID, requestID, content, exitCode = 0, extra = {}) {
    await this.imClient.sendCustomMessage(to, 'terminal_output', {
      msg_id: crypto.randomUUID(),
      session_id: sessionID,
      request_id: requestID,
      content,
      exit_code: exitCode,
      ...extra,
    });
  }

  async handleCommand(from, content, sessionID, options = {}) {
    if (options.advancedMode === true) {
      return this._handleAdvancedCommand(from, content, sessionID, options);
    }
    return this._handleSafeCommand(from, content, sessionID, options);
  }

  async _handleSafeCommand(from, content, sessionID, options = {}) {
    const requestID = options.requestId || '';
    logUploader.collect('INFO', '[TerminalTrace] command_received', {
      tag: 'TerminalTrace',
      request_id: requestID,
      session_id: sessionID,
      mode: 'safe',
      command_summary: summarizeTerminalCommand(content || ''),
    });
    const cwd = options.cwd || process.cwd();
    const validation = parseTerminalCommand(content, { cwd });
    if (!validation.ok) {
      await this._sendOutput(from, sessionID, requestID, `⚠ 命令被拒绝: ${validation.reason}`, -1);
      logUploader.collect('WARN', '[TerminalTrace] command_rejected', {
        tag: 'TerminalTrace',
        request_id: requestID,
        session_id: sessionID,
        reason: validation.reason,
      });
      return;
    }

    if (this._active.has(sessionID)) {
      await this._sendOutput(from, sessionID, requestID, '上一个命令还在执行中，请稍后再试，或点击中断', -1);
      logUploader.collect('WARN', '[TerminalTrace] shell_busy', {
        tag: 'TerminalTrace',
        request_id: requestID,
        session_id: sessionID,
      });
      return;
    }

    const msgID = crypto.randomUUID();
    await this._sendState(from, sessionID, requestID, 'running', '命令执行中...');
    logUploader.collect('INFO', '[TerminalTrace] command_started', {
      tag: 'TerminalTrace',
      request_id: requestID,
      session_id: sessionID,
      msg_id: msgID,
      mode: 'safe',
      command_summary: `${validation.command} argc=${validation.args.length}`,
      cwd,
    });

    const result = await new Promise((resolve) => {
      let output = '';
      let settled = false;
      const finish = (finishedContent, exitCode) => {
        if (settled) return;
        settled = true;
        const active = this._active.get(sessionID);
        if (active?.timeout) clearTimeout(active.timeout);
        this._active.delete(sessionID);
        let cleanOutput = sanitizeOutput(finishedContent);
        if (Buffer.byteLength(cleanOutput, 'utf8') > MAX_OUTPUT_BYTES) {
          cleanOutput = cleanOutput.slice(0, MAX_OUTPUT_BYTES) + '\n... [输出已截断]';
        }
        resolve({ content: cleanOutput, exitCode });
      };

      const spawnSpec = buildSafeSpawn(validation.command, validation.args);
      const proc = spawn(spawnSpec.command, spawnSpec.args, {
        cwd,
        env: {
          ...process.env,
          TERM: 'dumb',
          PAGER: 'cat',
          GIT_PAGER: 'cat',
          GIT_TERMINAL_PROMPT: '0',
          GIT_EXTERNAL_DIFF: '',
        },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const timeout = setTimeout(() => {
        console.warn(`[Terminal] Command timeout (${COMMAND_TIMEOUT_MS}ms) for session ${sessionID}`);
        logUploader.collect('WARN', '[TerminalTrace] command_timeout', {
          tag: 'TerminalTrace',
          request_id: requestID,
          session_id: sessionID,
          msg_id: msgID,
        });
        try { proc.kill('SIGKILL'); } catch {}
        finish(output ? output + '\n[命令超时，已终止]' : '[命令超时，已终止]', -1);
      }, COMMAND_TIMEOUT_MS);
      timeout.unref();
      this._active.set(sessionID, { proc, timeout, mode: 'safe', from, requestID });

      proc.stdout.on('data', (chunk) => { output += chunk.toString(); });
      proc.stderr.on('data', (chunk) => { output += chunk.toString(); });
      proc.on('error', (e) => {
        logUploader.collect('ERROR', '[TerminalTrace] spawn_failed', {
          tag: 'TerminalTrace',
          request_id: requestID,
          session_id: sessionID,
          msg_id: msgID,
          error: e.message,
        });
        finish(`启动命令失败: ${e.message}`, -1);
      });
      proc.on('close', (code) => {
        finish(output, Number.isInteger(code) ? code : -1);
      });
    });

    try {
      await this._sendOutput(from, sessionID, requestID, result.content || '(无输出)', result.exitCode, { msg_id: msgID });
      await this._sendState(from, sessionID, requestID, 'idle', `命令结束，exit=${result.exitCode}`);
      logUploader.collect(result.exitCode === 0 ? 'INFO' : 'WARN', '[TerminalTrace] output_sent', {
        tag: 'TerminalTrace',
        request_id: requestID,
        session_id: sessionID,
        msg_id: msgID,
        exit_code: result.exitCode,
        output_bytes: Buffer.byteLength(result.content || '', 'utf8'),
      });
    } catch (e) {
      logUploader.collect('ERROR', '[TerminalTrace] output_send_failed', {
        tag: 'TerminalTrace',
        request_id: requestID,
        session_id: sessionID,
        msg_id: msgID,
        error: e.message,
      });
      throw e;
    }
  }

  async _handleAdvancedCommand(from, content, sessionID, options = {}) {
    const requestID = options.requestId || '';
    const cwd = options.cwd || process.cwd();
    const command = String(content || '').trim();
    if (!command) {
      await this._sendOutput(from, sessionID, requestID, '命令不能为空', -1);
      return;
    }
    if (/\x00/.test(command)) {
      await this._sendOutput(from, sessionID, requestID, '命令包含非法控制字符', -1);
      return;
    }
    if (this._active.has(sessionID)) {
      await this._sendOutput(from, sessionID, requestID, '已有交互命令在运行。请直接输入内容发送到该进程，或点击中断。', -1);
      return;
    }
    if (!pty) {
      await this._sendOutput(
        from,
        sessionID,
        requestID,
        '当前独立 PTY 能力不可用。请先在服务器运行 chatcc doctor pty 查看明确原因和修复命令，然后重启 Agent。',
        -1
      );
      return;
    }

    const msgID = crypto.randomUUID();
    const shell = process.env.SHELL || (process.platform === 'win32' ? 'powershell.exe' : '/bin/bash');
    await this._sendState(from, sessionID, requestID, 'running', '高级 Terminal 运行中，可输入 stdin，或点击中断');
    console.log(`[TerminalAudit] advanced_start session=${sessionID} request=${requestID} cwd=${cwd} command=${command.slice(0, 240)}`);
    logUploader.collect('WARN', '[TerminalTrace] advanced_command_started', {
      tag: 'TerminalTrace',
      request_id: requestID,
      session_id: sessionID,
      mode: 'advanced_pty',
      command_summary: shellCommandSummary(command),
      cwd,
    });

    let outputBytes = 0;
    let chunkBuffer = '';
    let flushTimer = null;
    let ended = false;

    const flush = async () => {
      if (!chunkBuffer) return;
      const chunk = chunkBuffer;
      chunkBuffer = '';
      try {
        await this._sendOutput(from, sessionID, requestID, chunk, 0, { is_chunk: true });
      } catch (e) {
        logUploader.collect('ERROR', '[TerminalTrace] pty_chunk_send_failed', {
          tag: 'TerminalTrace',
          request_id: requestID,
          session_id: sessionID,
          error: e.message,
        });
      }
    };

    const scheduleFlush = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flush();
      }, 80);
      flushTimer.unref?.();
    };

    const proc = pty.spawn(shell, ['-lc', command], {
      name: 'xterm-256color',
      cols: 120,
      rows: 32,
      cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        PAGER: 'cat',
        GIT_PAGER: 'cat',
      },
    });

    const finish = async (exitCode, signal = '') => {
      if (ended) return;
      ended = true;
      const active = this._active.get(sessionID);
      if (active?.timeout) clearTimeout(active.timeout);
      if (flushTimer) clearTimeout(flushTimer);
      this._active.delete(sessionID);
      await flush();
      await this._sendState(from, sessionID, requestID, 'idle', `高级 Terminal 已结束，exit=${Number.isInteger(exitCode) ? exitCode : -1}${signal ? ` signal=${signal}` : ''}`);
      console.log(`[TerminalAudit] advanced_end session=${sessionID} request=${requestID} exit=${exitCode} signal=${signal}`);
      logUploader.collect(Number(exitCode) === 0 ? 'INFO' : 'WARN', '[TerminalTrace] advanced_command_finished', {
        tag: 'TerminalTrace',
        request_id: requestID,
        session_id: sessionID,
        exit_code: Number.isInteger(exitCode) ? exitCode : -1,
        output_bytes: outputBytes,
      });
    };

    const timeout = setTimeout(() => {
      console.warn(`[Terminal] Advanced command timeout (${PTY_IDLE_TIMEOUT_MS}ms) for session ${sessionID}`);
      try { proc.kill('SIGKILL'); } catch {}
      chunkBuffer += '\n[高级 Terminal 超时，已终止]';
      finish(-1, 'timeout').catch(() => {});
    }, PTY_IDLE_TIMEOUT_MS);
    timeout.unref();
    this._active.set(sessionID, { proc, timeout, mode: 'advanced', from, requestID, msgID });

    proc.onData((data) => {
      if (outputBytes >= MAX_PTY_OUTPUT_BYTES) return;
      let clean = sanitizeOutput(data);
      const bytes = Buffer.byteLength(clean, 'utf8');
      if (outputBytes + bytes > MAX_PTY_OUTPUT_BYTES) {
        clean = clean.slice(0, Math.max(0, MAX_PTY_OUTPUT_BYTES - outputBytes)) + '\n... [输出已截断]';
      }
      outputBytes += Buffer.byteLength(clean, 'utf8');
      chunkBuffer += clean;
      scheduleFlush();
    });

    proc.onExit(({ exitCode, signal }) => {
      finish(exitCode, signal).catch((e) => {
        logUploader.collect('ERROR', '[TerminalTrace] advanced_finish_failed', {
          tag: 'TerminalTrace',
          request_id: requestID,
          session_id: sessionID,
          error: e.message,
        });
      });
    });
  }

  async handleInput(from, content, sessionID, options = {}) {
    const active = this._active.get(sessionID);
    const requestID = options.requestId || active?.requestID || '';
    if (!active) {
      await this._sendOutput(from, sessionID, requestID, '没有正在运行的交互命令', -1);
      return;
    }
    if (active.from && active.from !== from) {
      await this._sendOutput(from, sessionID, requestID, '无权向该会话的交互命令发送输入', -1);
      logUploader.collect('WARN', '[TerminalTrace] advanced_input_forbidden', {
        tag: 'TerminalTrace',
        request_id: requestID,
        session_id: sessionID,
        owner: active.from,
        from,
      });
      return;
    }
    if (active.mode !== 'advanced' || typeof active.proc?.write !== 'function') {
      await this._sendOutput(from, sessionID, requestID, '当前命令不支持交互输入', -1);
      return;
    }
    active.proc.write(String(content || '') + '\r');
    logUploader.collect('INFO', '[TerminalTrace] advanced_input_sent', {
      tag: 'TerminalTrace',
      request_id: requestID,
      session_id: sessionID,
      bytes: Buffer.byteLength(String(content || ''), 'utf8'),
    });
  }

  async handleCancel(from, sessionID, options = {}) {
    const active = this._active.get(sessionID);
    const requestID = options.requestId || active?.requestID || '';
    if (!active) {
      await this._sendState(from, sessionID, requestID, 'idle', '没有正在运行的命令');
      return;
    }
    if (active.from && active.from !== from) {
      await this._sendOutput(from, sessionID, requestID, '无权中断该会话的命令', -1);
      logUploader.collect('WARN', '[TerminalTrace] command_cancel_forbidden', {
        tag: 'TerminalTrace',
        request_id: requestID,
        session_id: sessionID,
        owner: active.from,
        from,
        mode: active.mode,
      });
      return;
    }
    if (active.timeout) clearTimeout(active.timeout);
    try { active.proc.kill('SIGTERM'); } catch {}
    this._active.delete(sessionID);
    await this._sendOutput(from, sessionID, requestID, '[命令已中断]', -1);
    await this._sendState(from, sessionID, requestID, 'idle', '命令已中断');
    console.log(`[TerminalAudit] cancel session=${sessionID} request=${requestID} mode=${active.mode}`);
    logUploader.collect('WARN', '[TerminalTrace] command_cancelled', {
      tag: 'TerminalTrace',
      request_id: requestID,
      session_id: sessionID,
      mode: active.mode,
    });
  }

  killShell(sessionID) {
    const active = this._active.get(sessionID);
    if (!active) return;
    if (active.timeout) clearTimeout(active.timeout);
    try { active.proc.kill('SIGTERM'); } catch {}
    this._active.delete(sessionID);
  }

  killAll() {
    for (const [, active] of this._active) {
      if (active.timeout) clearTimeout(active.timeout);
      try { active.proc.kill('SIGTERM'); } catch {}
    }

    if (this._active.size === 0) return Promise.resolve();

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        for (const [, active] of this._active) {
          try { active.proc.kill('SIGKILL'); } catch {}
        }
        this._active.clear();
        resolve();
      }, 5000);

      const check = setInterval(() => {
        if (this._active.size === 0) {
          clearInterval(check);
          clearTimeout(timeout);
          resolve();
        }
      }, 200);
    });
  }
}

module.exports = { TerminalBridge };
