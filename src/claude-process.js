const { redactCredentials } = require('./redact-credentials');
const { execFile } = require('child_process');
const path = require('path');
const { resolveClaudeCommand: resolveClaudeRuntimeCommand } = require('./runtimes/claude-code');
const logUploader = require('./log-uploader');
const { diagnosticFields } = require('./claude-diagnostics');

function envMs(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveClaudeCommand() {
  return resolveClaudeRuntimeCommand(process.env).command;
}

function safeExecFile(command, args = []) {
  return new Promise((resolve) => {
    if (typeof execFile !== 'function') {
      resolve('');
      return;
    }
    execFile(command, args, {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    }, (error, stdout = '') => {
      resolve(error ? '' : String(stdout || '').trim());
    });
  });
}

async function resolveCommandPath(command) {
  if (!command) return '';
  if (path.isAbsolute(command)) return command;
  return safeExecFile(process.platform === 'win32' ? 'where' : '/usr/bin/which', [command]);
}

function spawnProcessOptions(options = {}) {
  return {
    ...options,
    detached: process.platform !== 'win32',
  };
}

function killProcessGroup(proc, signal = 'SIGTERM') {
  if (!proc) return false;
  if (!proc.pid) {
    try {
      proc.kill(signal);
      return true;
    } catch {
      return false;
    }
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(-proc.pid, signal);
      return true;
    } catch (groupErr) {
      try {
        proc.kill(signal);
        return true;
      } catch {
        return false;
      }
    }
  }
  try {
    proc.kill(signal);
    return true;
  } catch {
    return false;
  }
}

function settleWithin(promise, timeoutMs) {
  const ms = Math.max(1, Number(timeoutMs) || 1);
  return new Promise((resolve) => {
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ status: 'timeout' }), ms);
    timer.unref?.();
    Promise.resolve(promise).then(
      value => finish({ status: 'fulfilled', value }),
      error => finish({ status: 'rejected', error })
    );
  });
}

function bestEffortStreamFD(stream) {
  const candidate = stream?.fd ?? stream?._handle?.fd;
  return Number.isInteger(candidate) && candidate >= 0 ? candidate : null;
}

function createClaudeProcessLifecycle(activeEntry) {
  const {
    proc, requestID: requestId, traceID: traceId, sessionID, msgID, usePermissionControl, sendStreamEnd,
  } = activeEntry;

  const recordStreamLifecycle = (level, channel, event, error = null) => {
    logUploader.collect(level, '[ChatTrace] claude_stream_lifecycle', {
      tag: 'ChatTrace',
      request_id: requestId,
      trace_id: traceId,
      session_id: sessionID,
      msg_id: msgID,
      pid: proc.pid || '',
      channel,
      event,
      fd: bestEffortStreamFD(proc[channel]),
      close_reason: channel === 'stdin' && event !== 'created'
        ? activeEntry.stdinCloseReason || 'unexpected'
        : '',
      error: redactCredentials(error?.message),
      critical: true,
      flushSoon: true,
    });
  };
  for (const channel of ['stdin', 'stdout', 'stderr']) {
    recordStreamLifecycle('INFO', channel, 'created');
  }

  let transportGraceTimer = null;
  let exitGraceTimer = null;
  let killGraceTimer = null;
  const clearLifecycleTimers = () => {
    if (transportGraceTimer) clearTimeout(transportGraceTimer);
    if (exitGraceTimer) clearTimeout(exitGraceTimer);
    if (killGraceTimer) clearTimeout(killGraceTimer);
    transportGraceTimer = null;
    exitGraceTimer = null;
    killGraceTimer = null;
  };
  const endStdin = (reason) => {
    if (!proc.stdin?.writable) return false;
    activeEntry.stdinCloseReason = reason;
    recordStreamLifecycle('INFO', 'stdin', 'agent_end');
    try {
      proc.stdin.end();
      return true;
    } catch (error) {
      recordStreamLifecycle('WARN', 'stdin', 'agent_end_error', error);
      return false;
    }
  };
  const requestTermination = (reason, signal = 'SIGTERM') => {
    if (activeEntry.processCloseSeen) return;
    activeEntry.cleanupReason = activeEntry.cleanupReason || reason;
    activeEntry.stdinCloseReason = activeEntry.stdinCloseReason || 'failure_cleanup';
    try { killProcessGroup(proc, signal); } catch {}
    if (signal === 'SIGKILL' || killGraceTimer) return;
    const killGraceMs = envMs('CHATCC_CLAUDE_KILL_GRACE_MS', 2000);
    killGraceTimer = setTimeout(() => {
      if (activeEntry.processCloseSeen) return;
      try { killProcessGroup(proc, 'SIGKILL'); } catch {}
    }, killGraceMs);
    killGraceTimer.unref?.();
  };
  const scheduleProcessExitCleanup = (reason) => {
    if (activeEntry.processExitSeen || activeEntry.processCloseSeen || exitGraceTimer || killGraceTimer) return;
    const exitGraceMs = envMs('CHATCC_CLAUDE_PROCESS_EXIT_GRACE_MS', 2000);
    exitGraceTimer = setTimeout(() => {
      if (activeEntry.processCloseSeen) return;
      requestTermination(reason, 'SIGTERM');
    }, exitGraceMs);
    exitGraceTimer.unref?.();
  };
  activeEntry.requestTermination = requestTermination;
  activeEntry.endStdin = endStdin;

  // Recheck after the grace period since exit or a protocol terminal may win the race.
  const turnEnding = () => activeEntry.processCloseSeen
    || activeEntry.processExitSeen
    || activeEntry.protocolTerminalSeen
    || activeEntry.terminalSettlement
    || activeEntry.cancelled;

  const triggerTransportFailure = (channel, event, error = null) => {
    recordStreamLifecycle('WARN', channel, event, error);
    if (turnEnding() || transportGraceTimer) return;
    const graceMs = envMs('CHATCC_CLAUDE_TRANSPORT_EXIT_GRACE_MS', 150);
    transportGraceTimer = setTimeout(() => {
      transportGraceTimer = null;
      if (turnEnding()) return;
      const detail = error?.message ? `: ${redactCredentials(error.message)}` : '';
      const failure = {
        exit_code: 1,
        code: 'CLAUDE_RUNTIME_TRANSPORT_CLOSED',
        error: `Claude ${channel} ${event} before protocol terminal${detail}`,
        ...diagnosticFields(activeEntry),
      };
      activeEntry.acceptRuntimeEvents = false;
      activeEntry.stdinCloseReason = activeEntry.stdinCloseReason || 'failure_cleanup';
      void sendStreamEnd(failure);
      requestTermination(`transport_${channel}_${event}`, 'SIGTERM');
    }, graceMs);
    transportGraceTimer.unref?.();
  };

  function watchTransport(rl) {
    proc.on('exit', (code, signal) => {
      activeEntry.processExitSeen = true;
      activeEntry.processExitCode = code;
      activeEntry.processExitSignal = signal || '';
      clearLifecycleTimers();
      recordStreamLifecycle('INFO', 'process', 'exit');
    });
    proc.stdout?.on?.('end', () => triggerTransportFailure('stdout', 'end'));
    proc.stdout?.on?.('close', () => triggerTransportFailure('stdout', 'close'));
    proc.stdout?.on?.('error', error => triggerTransportFailure('stdout', 'error', error));
    proc.stdin?.on?.('close', () => {
      if (usePermissionControl && !activeEntry.stdinCloseReason) {
        triggerTransportFailure('stdin', 'close');
      } else {
        recordStreamLifecycle('INFO', 'stdin', 'close');
      }
    });
    proc.stdin?.on?.('error', error => {
      if (usePermissionControl && !activeEntry.stdinCloseReason) {
        triggerTransportFailure('stdin', 'error', error);
      } else {
        recordStreamLifecycle('WARN', 'stdin', 'error', error);
      }
    });
    proc.stderr?.on?.('end', () => recordStreamLifecycle('INFO', 'stderr', 'end'));
    proc.stderr?.on?.('close', () => recordStreamLifecycle('INFO', 'stderr', 'close'));
    proc.stderr?.on?.('error', error => recordStreamLifecycle('WARN', 'stderr', 'error', error));
    rl.on('error', error => triggerTransportFailure('stdout', 'readline_error', error));
  }

  return {
    endStdin,
    requestTermination,
    scheduleProcessExitCleanup,
    watchTransport,
    clearLifecycleTimers,
    recordStreamLifecycle,
  };
}

module.exports = {
  envMs,
  resolveClaudeCommand,
  safeExecFile,
  resolveCommandPath,
  spawnProcessOptions,
  killProcessGroup,
  settleWithin,
  bestEffortStreamFD,
  createClaudeProcessLifecycle,
};
