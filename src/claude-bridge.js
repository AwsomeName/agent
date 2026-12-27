const { spawn } = require('child_process');
const readline = require('readline');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { StreamBuffer, splitByUTF8Bytes } = require('./stream-buffer');
const { ProcessQueue, QUEUE_CANCELLED } = require('./process-queue');
const { PERMISSION_MODES } = require('./constants');
const { startTrace, getTraceId } = require('./trace');
const logUploader = require('./log-uploader');
const {
  applyGlmProxyClaudeArgs,
  applyGlmProxyClaudeEnv,
} = require('./glm-proxy-service');
const { streamEndPushOptions } = require('./push-options');
const {
  CHATCC_EVENT_TYPES,
  CLAUDE_CODE_PROTOCOL_PROFILES,
  MISSING_FINAL_AFTER_TOOL_TEXT,
  normalizeClaudeError,
  isClaudeResultError,
  createReplyState,
  noteAssistantText,
  noteToolUse,
  noteToolResult,
  noteFinalResult,
  missingPostToolFinal,
  finalTextForClose,
  normalizeClaudeEvent,
  toolResultText,
} = require('./claude-adapter');
const { getVersion } = require('./version');
const { controlAccepted, controlRejected } = require('./control-result');
const { buildPermissions, buildRuntimePermissionProfile } = require('./runtime-permission-profile');
const { RuntimeToolIDMap } = require('./runtime-tool-id-map');
const {
  collectClaudeEnvDiagnostics, claudeRouteDiagnostics, formatClaudeRouteDiagnostics,
  redactDiagnosticText, summarizeToolInput, summarizeClaudeEvent,
  diagnosticFields, diagnosticSuffix, enrichStreamEndPayload,
} = require('./claude-diagnostics');
const {
  envMs, resolveClaudeCommand, safeExecFile, resolveCommandPath, spawnProcessOptions,
  killProcessGroup, settleWithin, bestEffortStreamFD, createClaudeProcessLifecycle,
} = require('./claude-process');
const {
  parseClaudeEventLine, writeToStdin, controlResponseEvent, sendControlResponseCommitted,
} = require('./claude-stream-json');
const {
  firstOutputTimeoutMs, inferBashMaxRuntimeMs, toolIdleTimeoutMsForEntry, startClaudeTurnMonitor,
} = require('./claude-turn-monitor');

function normalizeBridgePermissions(permissions = null) {
  return buildPermissions(permissions);
}

function questionAnswerTimeoutMs() {
  return envMs('CHATCC_QUESTION_ANSWER_TIMEOUT_MS', 5 * 60 * 1000);
}

function expiredQuestionTtlMs() {
  return envMs('CHATCC_EXPIRED_QUESTION_TTL_MS', 24 * 60 * 60 * 1000);
}

function textInputMode() {
  return 'stream';
}

function shouldUseStreamInputForText() {
  return true;
}

function toolInputCorrelationFingerprint(input = {}) {
  const normalize = (value) => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort()
        .filter(key => value[key] !== undefined)
        .map(key => [key, normalize(value[key])]));
    }
    return value;
  };
  try {
    return crypto.createHash('sha256')
      .update(JSON.stringify(normalize(input)))
      .digest('hex');
  } catch {
    return '';
  }
}

function extractAbsolutePathsFromShell(command) {
  return [...String(command || '').matchAll(/(^|[\s"'=:(])((?:\/[^\s"'`|;&)]+)+)/g)]
    .map(match => match[2].replace(/[,\].}]+$/, ''))
    .filter(Boolean);
}

const BASH_PARSE_UNCERTAIN = '__BASH_PARSE_UNCERTAIN__';

function tokenizeRestrictedBash(command) {
  const text = String(command || '').trim();
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) return null;
  // This parser intentionally accepts only one simple command. Shell
  // expansion, redirection, pipelines, globbing, escapes and command chaining
  // remain fail-closed because their filesystem effects are context-dependent.
  if (/[;&|<>`$(){}*?[\]~!\\]/.test(text)) return null;
  const tokens = [];
  let token = '';
  let quote = '';
  let tokenStarted = false;
  for (const char of text) {
    if (quote) {
      if (char === quote) {
        quote = '';
      } else {
        token += char;
      }
      tokenStarted = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      tokenStarted = true;
      continue;
    }
    if (char === ' ' || char === '\t') {
      if (tokenStarted) {
        tokens.push(token);
        token = '';
        tokenStarted = false;
      }
      continue;
    }
    token += char;
    tokenStarted = true;
  }
  if (quote || !tokenStarted && tokens.length === 0) return null;
  if (tokenStarted) tokens.push(token);
  return tokens;
}

function analyzeRestrictedBashCommand(command, cwd) {
  const tokens = tokenizeRestrictedBash(command);
  if (!tokens || tokens.length === 0) {
    return { ok: false, code: 'BASH_PARSE_UNCERTAIN', paths: [] };
  }
  const commandName = tokens[0];
  if (!['pwd', 'hostname', 'ls', 'cat', 'stat'].includes(commandName)) {
    return { ok: false, code: 'BASH_PARSE_UNCERTAIN', paths: [] };
  }

  const args = tokens.slice(1);
  let pathArgs = [];
  if (commandName === 'pwd') {
    if (args.some(arg => !['-L', '-P'].includes(arg))) {
      return { ok: false, code: 'BASH_PARSE_UNCERTAIN', paths: [] };
    }
  } else if (commandName === 'hostname') {
    if (args.length !== 0) return { ok: false, code: 'BASH_PARSE_UNCERTAIN', paths: [] };
  } else if (commandName === 'ls') {
    let optionsEnded = false;
    for (const arg of args) {
      if (!optionsEnded && arg === '--') {
        optionsEnded = true;
      } else if (!optionsEnded && /^-[A-Za-z]+$/.test(arg)) {
        // ls short display/sort options do not introduce another executable.
      } else {
        pathArgs.push(arg);
      }
    }
  } else {
    let optionsEnded = false;
    for (const arg of args) {
      if (!optionsEnded && arg === '--') {
        optionsEnded = true;
      } else if (!optionsEnded && arg.startsWith('-')) {
        return { ok: false, code: 'BASH_PARSE_UNCERTAIN', paths: [] };
      } else {
        pathArgs.push(arg);
      }
    }
    if (pathArgs.length === 0) {
      return { ok: false, code: 'BASH_PARSE_UNCERTAIN', paths: [] };
    }
  }

  if (pathArgs.some(arg => !arg || arg === '-' || arg.includes('\0'))) {
    return { ok: false, code: 'BASH_PARSE_UNCERTAIN', paths: [] };
  }
  const root = path.resolve(cwd || process.cwd());
  return {
    ok: true,
    code: '',
    paths: pathArgs.map(candidate => path.resolve(root, candidate)),
  };
}

function isPathLexicallyInWorkspace(candidate, workspacePath) {
  if (!candidate || !workspacePath) return false;
  const normalized = path.resolve(candidate);
  const workspace = path.resolve(workspacePath);
  return normalized === workspace || normalized.startsWith(workspace + path.sep);
}

function isSafeReadOnlyBashCommand(command, cwd) {
  const text = String(command || '').trim();
  if (!text) return false;
  if (/[`$(){}]/.test(text.replace(/\{\}/g, ''))) return false;
  if (/(^|[^\d])>>?/.test(text.replace(/\b2>\s*\/dev\/null\b/g, ''))) return false;

  const lower = text.toLowerCase();
  const dangerous = /\b(sudo|su|chmod|chown|chgrp|rm|mv|cp|mkdir|rmdir|touch|tee|dd|truncate|install|ln|rsync|scp|curl|wget|python|python3|node|npm|pnpm|yarn|bash|sh|zsh|fish|perl|ruby)\b|\bsed\s+-i\b|\bfind\b[\s\S]*\s-delete\b/;
  if (dangerous.test(lower)) return false;

  const allowedCommands = new Set([
    'cat', 'cd', 'du', 'echo', 'find', 'grep', 'head', 'ls', 'printf', 'pwd',
    'sort', 'stat', 'tail', 'test', 'uniq', 'wc',
  ]);
  const allowedFindExec = new Set(['echo', 'grep', 'head', 'ls', 'printf', 'sort', 'stat', 'tail', 'uniq', 'wc']);

  const execRegex = /\b-exec\s+([^\s;]+)/g;
  for (const match of text.matchAll(execRegex)) {
    const execName = path.basename(match[1]);
    if (!allowedFindExec.has(execName)) return false;
  }

  const segments = text
    .split(/\s*(?:&&|\|\||\||(?<!\\);)\s*/)
    .map(part => part.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;

  for (const segment of segments) {
    const first = segment.match(/^([A-Za-z0-9_./-]+)/)?.[1];
    const commandName = path.basename(first || '');
    if (!allowedCommands.has(commandName)) return false;
  }

  for (const candidate of extractAbsolutePathsFromShell(text)) {
    if (candidate === '/dev/null') continue;
    if (!isPathLexicallyInWorkspace(candidate, cwd || process.cwd())) return false;
  }

  return true;
}

function classifyToolPolicy(toolName, input = {}, cwd = process.cwd()) {
  const name = String(toolName || '');
  if (['Read', 'read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'].includes(name)) {
    return {
      toolCategory: 'file_read',
      riskLevel: 'medium',
      approvalReason: '',
    };
  }
  if (['Edit', 'Write', 'MultiEdit'].includes(name)) {
    return {
      toolCategory: 'file_edit',
      riskLevel: 'medium',
      approvalReason: '',
    };
  }
  if (name === 'Bash') {
    return {
      toolCategory: 'code_exec',
      riskLevel: 'medium',
      approvalReason: '',
    };
  }
  return {
    toolCategory: 'code_exec',
    riskLevel: 'medium',
    approvalReason: '',
  };
}

class ClaudeBridge {

  _extractToolPaths(toolName, input, cwd) {
    const paths = [];
    switch (toolName) {
      case 'Read':
      case 'Write':
      case 'Edit':
        if (input.file_path) {
          paths.push(path.resolve(cwd, input.file_path));
        }
        break;
      case 'Glob':
        if (input.path) {
          paths.push(path.resolve(cwd, input.path));
        } else if (input.pattern && path.isAbsolute(input.pattern)) {
          paths.push(path.resolve(input.pattern));
        }
        break;
      case 'Grep':
        if (input.path) {
          paths.push(path.resolve(cwd, input.path));
        }
        break;
      case 'Bash':
        {
          const analysis = analyzeRestrictedBashCommand(input.command, cwd);
          if (!analysis.ok) paths.push(BASH_PARSE_UNCERTAIN);
          else paths.push(...analysis.paths);
        }
        break;
      default:
        if (input.file_path) paths.push(path.resolve(cwd, input.file_path));
        if (input.path) paths.push(path.resolve(cwd, input.path));
        break;
    }
    return paths;
  }

  _resolvedToolPaths(toolName, input, cwd) {
    if (!cwd) return [];
    return this._extractToolPaths(toolName, input || {}, cwd)
      .filter(candidate => candidate && candidate !== BASH_PARSE_UNCERTAIN);
  }

  async _validateToolWorkspace(toolName, input, cwd) {
    const toolPaths = this._extractToolPaths(toolName, input || {}, cwd);
    if (toolPaths.includes(BASH_PARSE_UNCERTAIN)) {
      return {
        ok: false,
        code: 'BASH_PARSE_UNCERTAIN',
        message: 'Tool blocked: Bash syntax cannot be proven safe inside the workspace',
        workspaceViolation: false,
        paths: [],
      };
    }
    for (const toolPath of toolPaths) {
      if (!(await this._isPathInWorkspace(toolPath, cwd))) {
        return {
          ok: false,
          code: toolName === 'Bash' ? 'BASH_WORKSPACE_VIOLATION' : 'TOOL_WORKSPACE_VIOLATION',
          message: 'Tool blocked: workspace restriction',
          workspaceViolation: true,
          paths: toolPaths,
        };
      }
    }
    return { ok: true, code: '', message: '', workspaceViolation: false, paths: toolPaths };
  }

  async _isPathInWorkspace(resolvedPath, workspacePath) {
    try {
      const realWorkspace = await fs.promises.realpath(workspacePath);
      const rawWorkspace = path.resolve(workspacePath);
      const isInside = (candidate) => candidate === realWorkspace
        || candidate.startsWith(realWorkspace + path.sep)
        || candidate === rawWorkspace
        || candidate.startsWith(rawWorkspace + path.sep);
      try {
        const realPath = await fs.promises.realpath(resolvedPath);
        return isInside(realPath);
      } catch {
        // For new files, resolve the nearest existing parent first. This avoids
        // false negatives like /var vs /private/var and false positives through
        // symlinked child directories that point outside the workspace.
        const target = path.resolve(resolvedPath);
        const missingParts = [];
        let current = target;
        while (true) {
          try {
            await fs.promises.lstat(current);
            break;
          } catch (error) {
            if (error?.code !== 'ENOENT') return false;
          }
          const parent = path.dirname(current);
          if (parent === current) return false;
          missingParts.unshift(path.basename(current));
          current = parent;
        }
        const realParent = await fs.promises.realpath(current);
        const reconstructed = path.join(realParent, ...missingParts);
        return isInside(reconstructed);
      }
    } catch {
      return false;
    }
  }
  constructor(imClient, options = {}) {
    this._usageStore = options.usageStore || null;
    this.imClient = imClient;
    this._spawn = options.spawn || spawn;
    this._onToolApprovalTerminal = typeof options.onToolApprovalTerminal === 'function'
      ? options.onToolApprovalTerminal
      : null;
    this._activeProcesses = new Map();
    this._pendingPermissionRequests = new Map();
    this._toolUseBlockQueue = new Map();
    this._askedQuestionIds = new Map(); // msgID → Set<tool_use_id>
    this._pendingQuestionRequests = new Map(); // tool_use_id → { requestId, msgID, replyTo, sessionID, questions }
    this._terminalQuestionRequests = new Map(); // session/tool_use_id → terminal question tombstone
    this._earlyQuestionAnswers = new Map(); // tool_use_id → { answers, from, timer }
    this._terminalReceipts = new Map(); // Agent msg_id → settled turn receipt
    this._terminalReceiptTtlMs = Number.isFinite(options.terminalReceiptTtlMs)
      ? Math.max(1, options.terminalReceiptTtlMs)
      : envMs('CHATCC_CLAUDE_TERMINAL_RECEIPT_TTL_MS', 5 * 60 * 1000);
    this._terminalReceiptMaxEntries = Number.isFinite(options.terminalReceiptMaxEntries)
      ? Math.max(1, options.terminalReceiptMaxEntries)
      : 1000;
    this._queue = new ProcessQueue({
      maxConcurrency: options.maxConcurrency || 5,
      queueTimeout: options.queueTimeout || 5 * 60 * 1000,
    });
  }

  getQueueStatus() {
    return this._queue.getStatus();
  }

  _canEmitTurn(msgID, expectedEntry = null) {
    const entry = this._activeProcesses.get(msgID);
    if (!expectedEntry) return !entry || entry.acceptRuntimeEvents !== false;
    return entry === expectedEntry && entry.acceptRuntimeEvents !== false;
  }

  activeSummary(limit = 5) {
    const now = Date.now();
    return [...this._activeProcesses.entries()].slice(0, limit).map(([msgID, entry]) => ({
      kind: 'runtime_turn',
      runtime: 'claude_code',
      adapter: entry.adapter || 'cli',
      msg_id: msgID,
      request_id: entry.requestID || '',
      trace_id: entry.traceID || '',
      session_id: entry.sessionID || '',
      pid: entry.proc?.pid || null,
      elapsed_ms: Math.max(0, now - (entry.startedAt || entry.lastEventAt || now)),
      last_event: entry.lastClaudeEvent || null,
      protocol_terminal_seen: !!entry.protocolTerminalSeen,
      process_exit_seen: !!entry.processExitSeen,
      process_close_seen: !!entry.processCloseSeen,
      terminal_state: entry.terminalSettlement?.outcome || '',
      stdin_writable: !!entry.proc?.stdin?.writable,
      stdin_fd: bestEffortStreamFD(entry.proc?.stdin),
      stdout_fd: bestEffortStreamFD(entry.proc?.stdout),
      stderr_fd: bestEffortStreamFD(entry.proc?.stderr),
      stdout_destroyed: !!entry.proc?.stdout?.destroyed,
      stderr_destroyed: !!entry.proc?.stderr?.destroyed,
    }));
  }

  _pruneTerminalReceipts(now = Date.now()) {
    const cutoff = now - this._terminalReceiptTtlMs;
    for (const [msgID, receipt] of this._terminalReceipts) {
      if (receipt.cachedAt < cutoff) this._terminalReceipts.delete(msgID);
    }
  }

  _cacheTerminalReceipt(entry) {
    const settlement = entry?.terminalSettlement;
    const msgID = entry?.msgID || '';
    if (!msgID || !settlement?.payload) return null;
    this._pruneTerminalReceipts();
    const receipt = {
      msgID,
      sessionID: entry.sessionID || '',
      requestID: entry.requestID || msgID,
      traceID: entry.traceID || '',
      outcome: settlement.outcome,
      payload: settlement.payload,
      deliveryState: settlement.deliveryState,
      cachedAt: Date.now(),
    };
    settlement.receipt = receipt;
    this._terminalReceipts.delete(msgID);
    this._terminalReceipts.set(msgID, receipt);
    while (this._terminalReceipts.size > this._terminalReceiptMaxEntries) {
      const oldest = this._terminalReceipts.keys().next().value;
      if (!oldest) break;
      this._terminalReceipts.delete(oldest);
    }
    return receipt;
  }

  _getTerminalReceipt(msgID, sessionID, requestID) {
    this._pruneTerminalReceipts();
    const receipt = this._terminalReceipts.get(msgID);
    if (!receipt) return null;
    if (receipt.sessionID !== sessionID || receipt.requestID !== requestID) {
      logUploader.collect('ERROR', '[ChatTrace] terminal_receipt_correlation_mismatch', {
        tag: 'ChatTrace',
        msg_id: msgID,
        session_id: sessionID,
        request_id: requestID,
        receipt_session_id: receipt.sessionID,
        receipt_request_id: receipt.requestID,
        critical: true,
        flushSoon: true,
      });
      return null;
    }
    return receipt;
  }

  _resolveClaudeInputMode(images = [], permissions = null) {
    const hasImages = Array.isArray(images) && images.length > 0;
    const normalizedPermissions = normalizeBridgePermissions(permissions);
    const usePermissionControl = normalizedPermissions.defaultMode !== PERMISSION_MODES.AUTO_ALL;
    const useStreamInputForText = shouldUseStreamInputForText();
    return {
      hasImages,
      usePermissionControl,
      useStreamInputForText,
      // Always use stream-json stdin for chat prompts. Do not fall back to
      // Claude print mode: compatible providers can behave differently there,
      // making production failures much harder to compare.
      useStreamInput: useStreamInputForText || usePermissionControl || hasImages,
    };
  }

  _clearPendingPermissionRequest(key) {
    const pending = this._pendingPermissionRequests.get(key);
    if (pending?.timer) clearTimeout(pending.timer);
    pending?.abortSignal?.removeEventListener?.('abort', pending.abortListener);
    this._pendingPermissionRequests.delete(key);
    const entry = pending?.msgID ? this._activeProcesses.get(pending.msgID) : null;
    if (entry?.unmatchedPermissionRequests && pending?.requestId) {
      entry.unmatchedPermissionRequests = entry.unmatchedPermissionRequests
        .filter(item => item.requestId !== pending.requestId);
    }
    return pending || null;
  }

  _toolIDMap(msgID) {
    const entry = this._activeProcesses.get(msgID);
    if (!entry) return null;
    if (!entry.toolIDs) entry.toolIDs = new RuntimeToolIDMap();
    return entry.toolIDs;
  }

  _appToolUseID(msgID, runtimeToolID, runtimeRequestID = '') {
    return this._toolIDMap(msgID)?.appIDFor({ runtimeToolID, runtimeRequestID }) || '';
  }

  _takeUnmatchedToolUse(entry, toolName, toolInput = {}) {
    const items = entry?.unmatchedToolUses;
    if (!Array.isArray(items)) return null;
    const normalizedName = String(toolName || '').toLowerCase();
    const nameIndexes = items
      .map((item, index) => ({ item, index }))
      .filter(candidate => String(candidate.item.toolName || '').toLowerCase() === normalizedName);
    const inputFingerprint = toolInputCorrelationFingerprint(toolInput);
    const exact = nameIndexes.filter(candidate => (
      inputFingerprint && candidate.item.inputFingerprint === inputFingerprint
    ));
    if (nameIndexes.length === 0) return null;
    if (exact.length !== 1) {
      return { ambiguous: true, candidateCount: nameIndexes.length, exactCount: exact.length };
    }
    return items.splice(exact[0].index, 1)[0];
  }

  _removeUnmatchedToolUse(entry, runtimeToolID) {
    if (!Array.isArray(entry?.unmatchedToolUses) || !runtimeToolID) return;
    entry.unmatchedToolUses = entry.unmatchedToolUses
      .filter(item => item.runtimeToolID !== runtimeToolID);
  }

  _takeUnmatchedPermissionRequest(entry, toolName, toolInput = {}) {
    const items = entry?.unmatchedPermissionRequests;
    if (!Array.isArray(items)) return null;
    const normalizedName = String(toolName || '').toLowerCase();
    const nameIndexes = items
      .map((item, index) => ({ item, index }))
      .filter(candidate => String(candidate.item.toolName || '').toLowerCase() === normalizedName);
    const inputFingerprint = toolInputCorrelationFingerprint(toolInput);
    const exact = nameIndexes.filter(candidate => (
      inputFingerprint && candidate.item.inputFingerprint === inputFingerprint
    ));
    if (nameIndexes.length === 0) return null;
    if (exact.length !== 1) {
      return { ambiguous: true, candidateCount: nameIndexes.length, exactCount: exact.length };
    }
    return items.splice(exact[0].index, 1)[0];
  }

  async _failPermissionCorrelation({
    entry,
    replyTo,
    msgID,
    sessionID,
    runtimeRequestID = '',
    toolName = '',
    candidateCount = 0,
    exactCount = 0,
    sendStreamEnd = null,
  }) {
    if (!entry || !this._canEmitTurn(msgID, entry)) return;
    const code = 'CLAUDE_PERMISSION_CORRELATION_AMBIGUOUS';
    const error = 'Claude Code 权限请求缺少可唯一关联的 tool_use_id，Agent 已拒绝请求并安全终止本次回复。';

    if (entry.protocolFailure) {
      if (runtimeRequestID) {
        await this._sendControlResponseCommitted(entry.proc, runtimeRequestID, {
          behavior: 'deny',
          message: 'Permission request correlation is ambiguous',
        });
      }
      return;
    }
    entry.protocolFailure = true;
    entry.lastControlRequest = {
      requestId: runtimeRequestID,
      toolName,
      behavior: 'correlation_ambiguous',
      at: Date.now(),
    };

    const pending = [...this._pendingPermissionRequests.values()]
      .filter(item => item.msgID === msgID);
    const runtimeRequestIDs = new Set([
      runtimeRequestID,
      ...pending.map(item => item.requestId),
    ].filter(Boolean));
    await Promise.all([...runtimeRequestIDs].map(requestID => (
      this._sendControlResponseCommitted(entry.proc, requestID, {
        behavior: 'deny',
        message: 'Permission request correlation is ambiguous',
      })
    )));
    if (!this._canEmitTurn(msgID, entry)) return;

    const terminalCards = new Map();
    for (const [runtimeToolID, meta] of entry.toolMeta || []) {
      const appToolUseID = this._appToolUseID(msgID, runtimeToolID);
      if (appToolUseID) {
        terminalCards.set(appToolUseID, {
          tool: meta?.toolName || toolName,
          input: meta?.input || {},
        });
      }
    }
    for (const item of pending) {
      if (item.toolUseID) {
        terminalCards.set(item.toolUseID, {
          tool: item.toolName || toolName,
          input: item.toolInput || {},
        });
      }
    }
    this._settlePendingControlsForMessage(msgID, { reason: error, attemptDeny: false });

    if (!this._canEmitTurn(msgID, entry)) return;
    await Promise.all([...terminalCards].map(([appToolUseID, meta]) => (
      this.imClient.sendCustomMessage(replyTo, 'agent_tool', {
        msg_id: msgID,
        session_id: sessionID,
        request_id: entry.requestID || msgID,
        trace_id: entry.traceID || '',
        tool_use_id: appToolUseID,
        tool: meta.tool,
        input: meta.input,
        state: 'failed',
        requires_approval: false,
        error_code: code,
        output: error,
      }).catch(() => {})
    )));
    if (!this._canEmitTurn(msgID, entry)) return;

    logUploader.collect('ERROR', '[ChatTrace] permission_correlation_ambiguous', {
      tag: 'ChatTrace',
      request_id: entry.requestID || msgID,
      trace_id: entry.traceID || '',
      session_id: sessionID,
      msg_id: msgID,
      runtime_request_id: runtimeRequestID,
      tool_name: toolName,
      candidate_count: candidateCount,
      exact_count: exactCount,
      code,
      critical: true,
      flushSoon: true,
    });

    if (sendStreamEnd) {
      await sendStreamEnd({ exit_code: 1, code, error, ...diagnosticFields(entry) }).catch(() => {});
    } else {
      const payload = enrichStreamEndPayload({
        exit_code: 1,
        code,
        error,
        ...diagnosticFields(entry),
      }, entry);
      await this.imClient.sendCustomMessage(replyTo, 'stream_end', {
        msg_id: msgID,
        session_id: sessionID,
        request_id: entry.requestID || msgID,
        ...payload,
      }, streamEndPushOptions(payload, sessionID, replyTo)).catch(() => {});
    }
    try { killProcessGroup(entry.proc, 'SIGTERM'); } catch {}
  }

  _releaseToolIDs(entry) {
    entry?.toolIDs?.clear();
  }

  _rememberTerminalToolApproval(pending, code, message) {
    if (!this._onToolApprovalTerminal || !pending?.toolUseID) return;
    this._onToolApprovalTerminal({
      from: pending.replyTo || '',
      sessionID: pending.sessionID || '',
      toolUseID: pending.toolUseID,
      result: controlRejected(code, message, false),
    });
  }

  _writeToStdin(proc, msg) {
    return writeToStdin(proc, msg);
  }

  _sendControlResponse(proc, requestId, response) {
    if (!requestId) return false;
    return this._writeToStdin(proc, controlResponseEvent(requestId, response));
  }

  _sendControlResponseCommitted(proc, requestId, response) {
    return sendControlResponseCommitted(proc, requestId, response);
  }

  async _failControlDelivery(pending, result, controlType) {
    const msgID = pending?.msgID || '';
    const entry = msgID ? this._activeProcesses.get(msgID) : null;
    const failure = {
      ...result,
      ok: false,
      delivered: false,
      retryable: false,
    };
    const reason = failure.message || 'Failed to deliver runtime control response.';

    if (entry) {
      entry.protocolFailure = true;
      entry.lastControlRequest = {
        requestId: pending?.requestId || '',
        toolName: pending?.toolName || entry.lastControlRequest?.toolName || '',
        behavior: 'write_failed',
        at: Date.now(),
      };
    }
    this._settlePendingControlsForMessage(msgID, {
      reason,
      attemptDeny: false,
    });

    logUploader.collect('ERROR', '[ChatTrace] control_response_delivery_failed', {
      tag: 'ChatTrace',
      request_id: entry?.requestID || '',
      trace_id: entry?.traceID || '',
      session_id: pending?.sessionID || entry?.sessionID || '',
      msg_id: msgID,
      runtime_request_id: pending?.requestId || '',
      app_tool_use_id: pending?.toolUseID || '',
      runtime_tool_id: pending?.runtimeToolID || '',
      control_type: controlType,
      code: failure.code,
      error: reason,
      critical: true,
      flushSoon: true,
    });

    if (entry) {
      const streamEndPromise = entry.sendStreamEnd?.({
        exit_code: 1,
        code: failure.code,
        error: `Agent 无法把${controlType === 'question_answer' ? '问题回答' : '工具审批'}提交给 Claude，已安全终止本次回复：${reason}`,
        ...diagnosticFields(entry),
      });
      try { killProcessGroup(entry.proc, 'SIGTERM'); } catch {}
      await Promise.resolve(streamEndPromise).catch(() => {});
    }
    return failure;
  }

  _toolApprovalKeyCandidates(toolUseID) {
    const raw = String(toolUseID || '').trim();
    return raw ? [raw] : [];
  }

  _controlKey(sessionID, controlID) {
    return `${String(sessionID || '').trim()}\u0000${String(controlID || '').trim()}`;
  }

  _findPendingControlKey(map, controlID, sessionID) {
    const raw = String(controlID || '').trim();
    if (!raw) return '';
    if (sessionID) {
      const scopedKey = this._controlKey(sessionID, raw);
      if (map.has(scopedKey)) return scopedKey;
    }
    const pending = map.get(raw);
    if (pending && (!sessionID || !pending.sessionID || pending.sessionID === sessionID)) return raw;
    if (!sessionID) {
      const suffix = `\u0000${raw}`;
      const matches = [...map.keys()].filter(key => (
        typeof key === 'string' && key.endsWith(suffix)
      ));
      if (matches.length === 1) return matches[0];
    }
    return '';
  }

  _findPendingApprovalKey(map, toolUseID, sessionID) {
    for (const candidate of this._toolApprovalKeyCandidates(toolUseID)) {
      const key = this._findPendingControlKey(map, candidate, sessionID);
      if (key) return key;
    }
    return '';
  }

  _formatClientHistory(history) {
    if (!Array.isArray(history) || history.length === 0) return '';

    const lines = [];
    let totalChars = 0;
    for (const item of history.slice(-12)) {
      if (!item || typeof item !== 'object') continue;
      const role = ['user', 'assistant', 'system'].includes(item.role) ? item.role : 'assistant';
      const content = typeof item.content === 'string' ? item.content.trim() : '';
      if (!content) continue;

      const clipped = content.length > 1200 ? content.slice(0, 1200) + '...[truncated]' : content;
      totalChars += clipped.length;
      if (totalChars > 8000) break;
      lines.push(`${role}: ${clipped}`);
    }

    if (lines.length === 0) return '';
    return [
      '[System: The native Claude resume session is currently unavailable. Use the recent conversation below as continuity context. Do not mention this context unless the user asks.]',
      '<recent_conversation>',
      ...lines,
      '</recent_conversation>',
    ].join('\n');
  }

  async resolveToolApproval(toolUseID, approved, from, sessionID) {
    // Control protocol (new flow — respond via stdin)
    const permKey = this._findPendingApprovalKey(this._pendingPermissionRequests, toolUseID, sessionID);
    const permReq = permKey ? this._pendingPermissionRequests.get(permKey) : null;
    if (permReq) {
      // Only the client who owns this session may approve/deny
      if (permReq.replyTo && permReq.replyTo !== from) {
        console.warn(`[Security] tool_approval rejected: ${from} is not the session owner (${permReq.replyTo})`);
        return controlRejected('CONTROL_SESSION_OWNER_MISMATCH');
      }
      if (sessionID && permReq.sessionID && permReq.sessionID !== sessionID) {
        console.warn(`[Security] tool_approval rejected: session does not own tool_use_id=${toolUseID}`);
        return controlRejected('CONTROL_SESSION_MISMATCH');
      }
      const entry = this._activeProcesses.get(permReq.msgID);
      if (!entry) {
        return this._failControlDelivery(
          permReq,
          controlRejected(
            'CONTROL_PROCESS_NOT_ACTIVE',
            'Claude process is no longer active.'
          ),
          'tool_approval'
        );
      }
      if (!entry.proc?.stdin?.writable) {
        return this._failControlDelivery(
          permReq,
          controlRejected(
            'CONTROL_STDIN_NOT_WRITABLE',
            'Claude stdin is not writable.'
          ),
          'tool_approval'
        );
      }
      const delivered = await this._sendControlResponseCommitted(
        entry.proc,
        permReq.requestId,
        approved
          ? { behavior: 'allow' }
          : { behavior: 'deny', message: 'Tool execution denied by user' }
      );
      if (!delivered.ok) {
        return this._failControlDelivery(permReq, delivered, 'tool_approval');
      }
      this._clearPendingPermissionRequest(permKey);
      entry.lastControlRequest = {
        requestId: permReq.requestId,
        toolName: entry.lastControlRequest?.toolName || '',
        behavior: approved ? 'allow_sent' : 'deny_sent',
        at: Date.now(),
      };
      logUploader.collect('INFO', '[ChatTrace] runtime_permission_response_committed', {
        tag: 'ChatTrace',
        request_id: entry.requestID || '',
        trace_id: entry.traceID || '',
        session_id: permReq.sessionID || '',
        msg_id: permReq.msgID || '',
        app_tool_use_id: permReq.toolUseID || '',
        runtime_tool_id: permReq.runtimeToolID || '',
        runtime_request_id: permReq.requestId || '',
        approved,
      });
      return controlAccepted();
    }

    return controlRejected('CONTROL_NOT_PENDING');
  }

  async resolveQuestionAnswer(toolUseID, answers, from, sessionID, options = {}) {
    const questionKey = this._findPendingControlKey(this._pendingQuestionRequests, toolUseID, sessionID);
    const req = questionKey ? this._pendingQuestionRequests.get(questionKey) : null;
    if (!req) {
      const terminalResult = this._terminalQuestionAnswerResult(toolUseID, from, sessionID);
      if (terminalResult) return terminalResult;
      console.warn(`[Bridge] resolveQuestionAnswer: no pending question for tool_use_id=${toolUseID}`);
      return controlRejected('CONTROL_NOT_PENDING');
    }
    // Only the client who owns this session may answer
    if (req.replyTo && req.replyTo !== from) {
      console.warn(`[Security] question_answer rejected: ${from} is not the session owner (${req.replyTo})`);
      return controlRejected('CONTROL_SESSION_OWNER_MISMATCH');
    }
    if (req.sessionID && req.sessionID !== sessionID) {
      console.warn(`[Security] question_answer rejected: session does not own tool_use_id=${toolUseID}`);
      return controlRejected('CONTROL_SESSION_MISMATCH');
    }

    const entry = this._activeProcesses.get(req.msgID);
    if (!entry) {
      console.warn(`[Bridge] resolveQuestionAnswer: process gone for tool_use_id=${toolUseID}`);
      return this._failControlDelivery(
        req,
        controlRejected(
          'CONTROL_PROCESS_NOT_ACTIVE',
          'Claude process is no longer active.'
        ),
        'question_answer'
      );
    }

    // Write the answer back to the waiting Claude process as a control_response.
    // The SDK maps updatedInput.answers (keyed by question text) into the tool_result.
    const delivered = await this._sendControlResponseCommitted(entry.proc, req.requestId, {
      behavior: 'allow',
      updatedInput: {
        questions: req.questions,
        answers: answers || {},
        annotations: {},
      },
    });
    if (!delivered.ok) {
      return this._failControlDelivery(req, delivered, 'question_answer');
    }
    this._pendingQuestionRequests.delete(questionKey);
    if (req.timer) clearTimeout(req.timer);
    this._rememberTerminalQuestion(req, 'resolved', 'QUESTION_ANSWER_RESOLVED');
    this._sendQuestionStatus(req, 'resolved', {
      reason_code: 'QUESTION_ANSWER_RESOLVED',
      resolution: 'original_turn',
      answer_request_id: options.requestID || '',
    });
    return controlAccepted();
  }

  _pruneTerminalQuestions() {
    const currentTime = Date.now();
    for (const [key, terminal] of this._terminalQuestionRequests) {
      if (terminal.expiresAt <= currentTime) this._terminalQuestionRequests.delete(key);
    }
    while (this._terminalQuestionRequests.size > 256) {
      this._terminalQuestionRequests.delete(this._terminalQuestionRequests.keys().next().value);
    }
  }

  _rememberTerminalQuestion(pending, status, reasonCode) {
    if (!pending?.toolUseID || !pending?.sessionID) return;
    this._pruneTerminalQuestions();
    this._terminalQuestionRequests.set(this._controlKey(pending.sessionID, pending.toolUseID), {
      toolUseID: pending.toolUseID,
      sessionID: pending.sessionID,
      replyTo: pending.replyTo,
      questions: pending.questions || [],
      permissions: pending.permissions || null,
      turnRequestID: pending.turnRequestID || pending.msgID || '',
      status,
      reasonCode,
      expiresAt: Date.now() + expiredQuestionTtlMs(),
    });
    this._pruneTerminalQuestions();
  }

  _terminalQuestion(toolUseID, sessionID) {
    this._pruneTerminalQuestions();
    const exact = this._terminalQuestionRequests.get(this._controlKey(sessionID, toolUseID));
    if (exact) return exact;
    for (const terminal of this._terminalQuestionRequests.values()) {
      if (terminal.toolUseID === toolUseID) return terminal;
    }
    return null;
  }

  _terminalQuestionAnswerResult(toolUseID, from, sessionID) {
    const terminal = this._terminalQuestion(toolUseID, sessionID);
    if (!terminal) return null;
    if (terminal.replyTo && terminal.replyTo !== from) {
      console.warn(`[Security] terminal question_answer rejected: ${from} is not the session owner (${terminal.replyTo})`);
      return controlRejected('CONTROL_SESSION_OWNER_MISMATCH');
    }
    if (terminal.sessionID !== sessionID) return controlRejected('CONTROL_SESSION_MISMATCH');
    if (terminal.status === 'expired') {
      return controlRejected(
        'QUESTION_ANSWER_EXPIRED',
        '原问题已超时，Agent 将把该答案作为同一会话的新消息继续处理。',
        false,
        {
          question_status: 'expired',
          fallback_action: 'start_new_turn',
          expired_question: {
            questions: terminal.questions,
            permissions: terminal.permissions,
            source_request_id: terminal.turnRequestID,
          },
        }
      );
    }
    return controlRejected(
      terminal.status === 'cancelled' ? 'QUESTION_CANCELLED' : 'CONTROL_ALREADY_RESOLVED',
      terminal.status === 'cancelled'
        ? '该问题已取消，不会再提交答案。'
        : '该问题已经处理。',
      false,
      { question_status: terminal.status }
    );
  }

  _sendQuestionStatus(pending, status, extra = {}) {
    if (!pending?.replyTo || !pending?.toolUseID || !pending?.sessionID) return;
    this.imClient.sendCustomMessage(pending.replyTo, 'question_status', {
      session_id: pending.sessionID,
      request_id: pending.turnRequestID || pending.msgID || '',
      tool_use_id: pending.toolUseID,
      status,
      ...extra,
    }).catch((error) => {
      console.warn(`[Question] failed to send status=${status} tool_use_id=${pending.toolUseID}: ${error.message}`);
    });
  }

  _settlePendingControlsForMessage(msgID, options = {}) {
    const {
      reason = 'Control request ended before it was answered',
      attemptDeny = false,
    } = options;
    const entry = this._activeProcesses.get(msgID);
    let permissions = 0;
    let questions = 0;

    for (const [key, pending] of this._pendingPermissionRequests) {
      if (pending.msgID !== msgID) continue;
      if (attemptDeny && entry?.proc?.stdin?.writable) {
        this._sendControlResponse(entry.proc, pending.requestId, {
          behavior: 'deny',
          message: reason,
        });
      }
      const cancelled = reason === 'Cancelled by user';
      this._rememberTerminalToolApproval(
        pending,
        cancelled ? 'CONTROL_REQUEST_CANCELLED' : 'CONTROL_REQUEST_ENDED',
        cancelled ? '该工具审批请求已取消。' : '该工具审批请求已经结束。'
      );
      this._clearPendingPermissionRequest(key);
      permissions += 1;
    }

    for (const [key, pending] of this._pendingQuestionRequests) {
      if (pending.msgID !== msgID) continue;
      if (attemptDeny && entry?.proc?.stdin?.writable) {
        this._sendControlResponse(entry.proc, pending.requestId, {
          behavior: 'deny',
          message: reason,
        });
      }
      if (pending.timer) clearTimeout(pending.timer);
      this._pendingQuestionRequests.delete(key);
      const cancelled = reason === 'Cancelled by user';
      this._rememberTerminalQuestion(
        pending,
        cancelled ? 'cancelled' : 'ended',
        cancelled ? 'QUESTION_CANCELLED' : 'QUESTION_ENDED'
      );
      this._sendQuestionStatus(pending, cancelled ? 'cancelled' : 'ended', {
        reason_code: cancelled ? 'QUESTION_CANCELLED' : 'QUESTION_ENDED',
        resolution: 'none',
      });
      questions += 1;
    }

    if (permissions || questions) {
      logUploader.collect('INFO', '[ControlRoute] settled pending controls', {
        tag: 'ControlRoute',
        msg_id: msgID,
        session_id: entry?.sessionID || '',
        request_id: entry?.requestID || '',
        reason,
        permissions,
        questions,
      });
    }
    return { permissions, questions };
  }

  async _handlePermissionRequest(event, replyTo, msgID, sessionID, cwd, workspaceRestricted, permissions, sendStreamEnd = null) {
    const req = event.request || {};
    const requestId = event.request_id || req.request_id;
    const toolName = req.tool_name;
    const toolInput = req.tool_input || req.input || {};

    const entry = this._activeProcesses.get(msgID);
    if (!this._canEmitTurn(msgID, entry)) return;
    entry.lastControlRequest = {
      requestId,
      toolName: toolName || '',
      behavior: 'received',
      at: Date.now(),
    };
    if (!requestId) {
      console.error(
        `[Bridge] Permission request missing request_id: subtype=${String(req.subtype || '')} `
        + `tool=${String(toolName || '')} runtime_tool_id=${String(req.tool_use_id || toolInput.tool_use_id || '')}`
      );
      logUploader.collect('ERROR', '[ChatTrace] control_request_missing_id', {
        tag: 'ChatTrace',
        request_id: entry.requestID || msgID,
        session_id: sessionID,
        msg_id: msgID,
        tool_name: toolName || '',
        critical: true,
        flushSoon: true,
      });
      const error = 'Claude Code 控制事件缺少 request_id，Agent 无法安全回写 control_response，已中止本次回复。';
      if (sendStreamEnd) {
        sendStreamEnd({ exit_code: 1, code: 'CLAUDE_CONTROL_REQUEST_MISSING_ID', error }).catch(() => {});
      } else {
        const payload = enrichStreamEndPayload({
          exit_code: 1,
          code: 'CLAUDE_CONTROL_REQUEST_MISSING_ID',
          error,
        }, entry);
        this.imClient.sendCustomMessage(replyTo, 'stream_end', {
          msg_id: msgID,
          session_id: sessionID,
          request_id: entry.requestID || msgID,
          ...payload,
        }, streamEndPushOptions(payload, sessionID, replyTo)).catch(() => {});
      }
      try { killProcessGroup(entry.proc, 'SIGTERM'); } catch {}
      return;
    }

    if (toolName === 'AskUserQuestion') {
      const toolUseID = req.tool_use_id || toolInput.tool_use_id || requestId;
      await this._handleQuestionPermissionRequest({
        toolUseID,
        controlRequestID: requestId,
        questions: toolInput.questions || req.questions || [],
      }, replyTo, msgID, sessionID, sendStreamEnd, entry.requestID || msgID, permissions);
      return;
    }

    if (entry.protocolFailure) {
      await this._sendControlResponseCommitted(entry.proc, requestId, {
        behavior: 'deny',
        message: 'Permission request correlation is ambiguous',
      });
      return;
    }

    // Runtime asked, so Agent must ask the App. It does not reinterpret the
    // command, path, risk, or App preference at this point.
    let runtimeToolID = req.tool_use_id || toolInput.tool_use_id || '';
    if (runtimeToolID) {
      this._removeUnmatchedToolUse(entry, runtimeToolID);
    } else {
      const unmatchedTool = this._takeUnmatchedToolUse(entry, toolName, toolInput);
      if (unmatchedTool?.ambiguous) {
        await this._failPermissionCorrelation({
          entry,
          replyTo,
          msgID,
          sessionID,
          runtimeRequestID: requestId,
          toolName,
          candidateCount: unmatchedTool.candidateCount,
          exactCount: unmatchedTool.exactCount,
          sendStreamEnd,
        });
        return;
      }
      if (!this._canEmitTurn(msgID, entry)) return;
      runtimeToolID = unmatchedTool?.runtimeToolID || '';
    }
    if (!runtimeToolID) {
      await this._failPermissionCorrelation({
        entry,
        replyTo,
        msgID,
        sessionID,
        runtimeRequestID: requestId,
        toolName,
        candidateCount: 0,
        exactCount: 0,
        sendStreamEnd,
      });
      return;
    }
    if (!this._canEmitTurn(msgID, entry)) return;
    const clientKey = this._appToolUseID(msgID, runtimeToolID, requestId);
    const pendingKey = this._controlKey(sessionID, clientKey);
    const pendingRequest = {
      requestId,
      toolUseID: clientKey,
      runtimeToolID,
      toolName,
      toolInput,
      msgID,
      replyTo,
      sessionID,
    };
    if (!this._canEmitTurn(msgID, entry)) return;
    this._pendingPermissionRequests.set(pendingKey, pendingRequest);
    entry.lastControlRequest = {
      requestId,
      toolName: toolName || '',
      behavior: 'waiting_client_approval',
      at: Date.now(),
    };

    try {
      if (!this._canEmitTurn(msgID, entry)) {
        this._clearPendingPermissionRequest(pendingKey);
        return;
      }
      await this.imClient.sendCustomMessage(replyTo, 'agent_tool', {
        msg_id: msgID, session_id: sessionID,
        request_id: entry.requestID || msgID,
        trace_id: entry.traceID || '',
        traceId: entry.traceID || '',
        tool: toolName, input: toolInput,
        tool_use_id: clientKey,
        state: 'pending', requires_approval: true,
      });
      if (!this._canEmitTurn(msgID, entry)) return;
      logUploader.collect('INFO', '[ChatTrace] runtime_permission_forwarded', {
        tag: 'ChatTrace',
        request_id: entry.requestID || msgID,
        trace_id: entry.traceID || '',
        session_id: sessionID,
        msg_id: msgID,
        app_tool_use_id: clientKey,
        runtime_tool_id: runtimeToolID,
        runtime_request_id: requestId,
        tool_name: toolName || '',
      });
    } catch (error) {
      const pending = this._clearPendingPermissionRequest(pendingKey);
      if (!pending) return;
      const active = this._activeProcesses.get(msgID);
      if (active) {
        active.lastControlRequest = {
          requestId,
          toolName: toolName || '',
          behavior: 'approval_request_send_failed',
          at: Date.now(),
        };
      }
      const message = `工具授权请求发送失败，已中止本次回复：${error?.message || String(error)}`;
      this._sendControlResponse(entry.proc, requestId, {
        behavior: 'deny',
        message: 'Tool approval request send failed',
      });
      if (sendStreamEnd) {
        await sendStreamEnd({
          exit_code: 1,
          code: 'TOOL_APPROVAL_REQUEST_SEND_FAILED',
          error: message,
          ...diagnosticFields(active),
        }).catch(() => {});
      } else {
        const payload = enrichStreamEndPayload({
          exit_code: 1,
          code: 'TOOL_APPROVAL_REQUEST_SEND_FAILED',
          error: message,
          ...diagnosticFields(active),
        }, active);
        await this.imClient.sendCustomMessage(replyTo, 'stream_end', {
          msg_id: msgID,
          session_id: sessionID,
          request_id: entry.requestID || msgID,
          ...payload,
        }, streamEndPushOptions(payload, sessionID, replyTo)).catch(() => {});
      }
      try { killProcessGroup(entry.proc, 'SIGTERM'); } catch {}
      return;
    }
  }

  _denyUnsupportedControlRequest(normalized, msgID, sessionID, requestId = msgID) {
    const entry = this._activeProcesses.get(msgID);
    if (!entry) return;

    const controlRequestID = normalized.controlRequestID;
    if (!controlRequestID) {
      console.error('[Bridge] Unsupported control request missing request_id:');
      return;
    }

    const subtype = normalized.controlSubtype || normalized.request?.subtype || 'unknown';
    this._sendControlResponse(entry.proc, controlRequestID, {
      behavior: 'deny',
      message: `Unsupported Claude control request subtype: ${subtype}`,
    });
    logUploader.collect('WARN', '[ChatTrace] unsupported_control_request_denied', {
      tag: 'ChatTrace',
      request_id: entry.requestID || requestId || msgID,
      session_id: sessionID,
      msg_id: msgID,
      control_request_id: controlRequestID,
      control_subtype: subtype,
      tool_name: normalized.request?.tool_name || '',
      control_response_behavior: 'deny',
      fallback_reason: 'unsupported_control_request',
      critical: true,
      flushSoon: true,
    });
  }

  cancelGeneration(sessionID, from, options = {}) {
    const targetRequestID = String(options.targetRequestID || '');
    let found = null;
    for (const [msgID, entry] of this._activeProcesses) {
      if (entry.sessionID === sessionID
          && (!targetRequestID || entry.requestID === targetRequestID)) {
        found = { msgID, entry };
        break;
      }
    }

    if (found?.entry?.replyTo && found.entry.replyTo !== from) {
      console.warn(`[Security] cancel_generation rejected: ${from} is not the session owner (${found.entry.replyTo})`);
      return false;
    }

    if (found) {
      this._settlePendingControlsForMessage(found.msgID, {
        reason: 'Cancelled by user',
        attemptDeny: true,
      });
    }

    const cancelledQueued = targetRequestID
      ? this._queue.cancelRequest(sessionID, targetRequestID, 'Cancelled by user')
      : this._queue.cancelSession(sessionID, 'Cancelled by user');

    if (!found) {
      console.log('[Bridge] cancelGeneration: no active process for session', sessionID);
      logUploader.collect('WARN', '[ChatTrace] cancel no active process', {
        tag: 'ChatTrace',
        session_id: sessionID,
        from: from || '',
        queued_cancelled: cancelledQueued,
      });
      return cancelledQueued > 0;
    }

    console.log('[Bridge] Cancel generation for session', sessionID, 'msgID', found.msgID);
    logUploader.collect('INFO', '[ChatTrace] cancel requested', {
      tag: 'ChatTrace',
      session_id: sessionID,
      msg_id: found.msgID,
      request_id: found.entry.requestID || '',
      from: from || '',
      queued_cancelled: cancelledQueued,
    });
    const protocolOutcomeFixed = !!found.entry.protocolTerminalSeen;
    if (!protocolOutcomeFixed) found.entry.cancelled = true;
    if (found.entry.kind === 'compact' && typeof found.entry.requestTermination === 'function') {
      found.entry.requestTermination('SIGTERM');
    } else if (typeof found.entry.requestTermination === 'function') {
      found.entry.stdinCloseReason = found.entry.stdinCloseReason || 'user_stop';
      if (!protocolOutcomeFixed && typeof found.entry.sendStreamEnd === 'function') {
        void found.entry.sendStreamEnd({
          exit_code: 1,
          final_state: 'cancelled',
          code: 'CLAUDE_CANCELLED',
          error: 'Claude 本次回复已取消。',
        });
      }
      found.entry.requestTermination('user_cancel', 'SIGTERM');
    } else {
      try { killProcessGroup(found.entry.proc, 'SIGTERM'); } catch {}
    }
    setTimeout(() => {
      if (this._activeProcesses.has(found.msgID)) {
        logUploader.collect('WARN', '[ChatTrace] cancel process still active after SIGTERM', {
          tag: 'ChatTrace',
          session_id: sessionID,
          msg_id: found.msgID,
          request_id: found.entry.requestID || '',
        });
      }
    }, 5000).unref();
    return true;
  }

  killAll() {
    this._queue.cancelAll('Agent shutting down');
    for (const [msgID, entry] of this._activeProcesses) {
      this._settlePendingControlsForMessage(msgID, {
        reason: 'Agent shutting down',
        attemptDeny: true,
      });
      try { killProcessGroup(entry.proc, 'SIGTERM'); } catch {}
    }
    return new Promise((resolve) => {
      if (this._activeProcesses.size === 0) { resolve(); return; }
      const timeout = setTimeout(() => {
        clearInterval(check);
        for (const [msgID, entry] of this._activeProcesses) {
          try { killProcessGroup(entry.proc, 'SIGKILL'); } catch {}
        }
        this._activeProcesses.clear();
        resolve();
      }, 5000);
      const check = setInterval(() => {
        if (this._activeProcesses.size === 0) {
          clearInterval(check);
          clearTimeout(timeout);
          resolve();
        }
      }, 200);
    });
  }

  async handleUserText(from, content, sessionID, options = {}) {
    const { cwd, claudeSessionId, imagePaths, onClaudeSessionId, onResumeFailed, onSessionTitle, onImagesConsumed, workspaceRestricted, permissions, clientHistory = [] } = options;
    const msgID = crypto.randomUUID();
    const replyTo = from;
    const images = imagePaths || [];
    const requestID = options.requestId || msgID;
    const traceID = options.traceId || getTraceId() || requestID;
    const queuedAt = Date.now();
    let handedOffTerminalReceipt = null;
    if (!cwd) {
      const error = '会话缺少工作区路径，Agent 已拒绝执行以避免串会话。';
      console.warn(`[Bridge] Rejecting user_text without cwd session=${sessionID} request=${requestID}`);
      const payload = enrichStreamEndPayload({
        exit_code: 1,
        error,
        code: 'WORKSPACE_PATH_MISSING',
      });
      await this.imClient.sendCustomMessage(replyTo, 'stream_end', {
        msg_id: msgID,
        request_id: requestID,
        session_id: sessionID,
        ...payload,
      }, streamEndPushOptions(payload, sessionID, replyTo)).catch(() => {});
      logUploader.collect('ERROR', '[ChatTrace] user_text_missing_cwd', {
        tag: 'ChatTrace',
        request_id: requestID,
        trace_id: traceID,
        session_id: sessionID,
        msg_id: msgID,
        critical: true,
        flushSoon: true,
      });
      if (onImagesConsumed) {
        try { onImagesConsumed(); }
        catch (e) { console.error('[Image] Cleanup failed:', e.message, e.stack); }
      }
      return;
    }
    const queueStatus = this.getQueueStatus();
    logUploader.collect('INFO', '[ChatTrace] queued user_text', {
      tag: 'ChatTrace',
      request_id: requestID,
      trace_id: traceID,
      session_id: sessionID,
      msg_id: msgID,
      queue_active: queueStatus.activeCount,
      queue_waiting: queueStatus.queuedCount,
      critical: true,
      flushSoon: true,
    });

    // Send stream_start when the task actually starts (not on message receipt),
    // so that rapid-fire messages don't have their stream_start ignored
    // by the client's StreamManager which keys on sessionID.
    const taskFn = async () => {
      return startTrace(traceID, async () => {
        const queueWaitMs = Date.now() - queuedAt;
        const startQueueStatus = this.getQueueStatus();
        logUploader.collect(queueWaitMs > 1000 ? 'WARN' : 'INFO', '[ChatTrace] queue_dequeued', {
          tag: 'ChatTrace',
          request_id: requestID,
          trace_id: traceID,
          session_id: sessionID,
          msg_id: msgID,
          queue_wait_ms: queueWaitMs,
          queue_active: startQueueStatus.activeCount,
          queue_waiting: startQueueStatus.queuedCount,
          critical: true,
          flushSoon: true,
        });
        logUploader.collect('INFO', '[ChatTrace] started claude', {
          tag: 'ChatTrace',
          request_id: requestID,
          trace_id: traceID,
          session_id: sessionID,
          msg_id: msgID,
          critical: true,
          flushSoon: true,
        });
        try {
          logUploader.collect('INFO', '[ChatTrace] stream_start_sending', {
            tag: 'ChatTrace',
            request_id: requestID,
            trace_id: traceID,
            session_id: sessionID,
            msg_id: msgID,
            critical: true,
            flushSoon: true,
          });
          await this.imClient.sendCustomMessage(replyTo, 'stream_start', {
            msg_id: msgID,
            session_id: sessionID,
            request_id: requestID,
          });
          logUploader.collect('INFO', '[ChatTrace] stream_start_sent', {
            tag: 'ChatTrace',
            request_id: requestID,
            trace_id: traceID,
            session_id: sessionID,
            msg_id: msgID,
            critical: true,
            flushSoon: true,
          });
        } catch (err) {
          logUploader.collect('ERROR', '[ChatTrace] stream_start_failed', {
            tag: 'ChatTrace',
            request_id: requestID,
            trace_id: traceID,
            session_id: sessionID,
            msg_id: msgID,
            error: err.message,
            critical: true,
            flushSoon: true,
          });
          throw err;
        }
        logUploader.collect('INFO', '[ChatTrace] claude_spawn_call', {
          tag: 'ChatTrace',
          request_id: requestID,
          trace_id: traceID,
          session_id: sessionID,
          msg_id: msgID,
          critical: true,
          flushSoon: true,
        });
        const firstExitCode = await this._spawnWithUsage(msgID, replyTo, content, sessionID, {
          usageMetadata: options.usageMetadata,
          cwd, claudeSessionId, images, onClaudeSessionId, onResumeFailed, onSessionTitle,
          workspaceRestricted, permissions, clientHistory, requestId: requestID, traceId: traceID,
          suppressResumeFailureStreamEnd: !!claudeSessionId,
          onTerminalReceipt: receipt => { handedOffTerminalReceipt = receipt; },
        });
        if (
          firstExitCode !== 0
          && claudeSessionId
          && typeof this.consumeSuppressedResumeFailure === 'function'
          && this.consumeSuppressedResumeFailure(msgID)
        ) {
          console.warn(`[Session] Resume failed for ${sessionID}; retrying request without runtimeSessionId`);
          await this.imClient.sendCustomMessage(replyTo, 'agent_status', {
            msg_id: msgID,
            session_id: sessionID,
            request_id: requestID,
            status: 'retrying',
            code: 'RUNTIME_SESSION_RESUME_FAILED_RETRYING',
            message: '旧运行时会话恢复失败，Agent 已丢弃旧会话并自动重试本次消息。',
          }).catch(() => {});
          logUploader.collect('WARN', '[ChatTrace] resume_failed_retrying_without_runtime_session', {
            tag: 'ChatTrace',
            request_id: requestID,
            trace_id: traceID,
            session_id: sessionID,
            msg_id: msgID,
            critical: true,
            flushSoon: true,
          });
          return this._spawnWithUsage(msgID, replyTo, content, sessionID, {
            usageMetadata: options.usageMetadata,
            cwd,
            claudeSessionId: null,
            images,
            onClaudeSessionId,
            onResumeFailed,
            onSessionTitle,
            workspaceRestricted,
            permissions,
            clientHistory,
            requestId: requestID,
            traceId: traceID,
            onTerminalReceipt: receipt => { handedOffTerminalReceipt = receipt; },
          });
        }
        return firstExitCode;
      });
    };

    try {
      await this._queue.enqueue(sessionID, taskFn, { requestID: requestID });
    } catch (err) {
      const terminalReceipt = handedOffTerminalReceipt
        || this._getTerminalReceipt(msgID, sessionID, requestID);
      if (
        terminalReceipt
        && terminalReceipt.msgID === msgID
        && terminalReceipt.sessionID === sessionID
        && terminalReceipt.requestID === requestID
      ) {
        logUploader.collect('WARN', '[ChatTrace] outer_catch_terminal_already_settled', {
          tag: 'ChatTrace',
          request_id: requestID,
          trace_id: traceID,
          session_id: sessionID,
          msg_id: msgID,
          error: err?.message || '',
          delivery_state: terminalReceipt.deliveryState || '',
          critical: true,
          flushSoon: true,
        });
        return;
      }
      const cancelled = err?.code === QUEUE_CANCELLED;
      const errorMessage = cancelled ? 'Claude 本次回复已取消。' : err.message;
      if (!cancelled) console.error('[Bridge] Queue error:', err.message, err.stack);
      const payload = enrichStreamEndPayload({
        exit_code: 1,
        error: errorMessage,
        ...(cancelled ? {
          final_state: 'cancelled',
          code: 'CLAUDE_CANCELLED',
        } : {}),
      });
      await this.imClient.sendCustomMessage(replyTo, 'stream_end', {
        msg_id: msgID,
        request_id: requestID,
        session_id: sessionID,
        ...payload,
      }, streamEndPushOptions(payload, sessionID, replyTo));
      logUploader.collect(cancelled ? 'INFO' : 'ERROR', cancelled
        ? '[ChatTrace] queued_request_cancelled'
        : '[ChatTrace] queue_or_start_failed', {
        tag: 'ChatTrace',
        request_id: requestID,
        trace_id: traceID,
        session_id: sessionID,
        msg_id: msgID,
        error: errorMessage,
        critical: true,
        flushSoon: true,
      });
    } finally {
      if (onImagesConsumed) {
        try { onImagesConsumed(); }
        catch (e) { console.error('[Image] Cleanup failed:', e.message, e.stack); }
      }
    }
  }

  async handleCompact(from, sessionID, options) {
    const { cwd, claudeSessionId, workspaceRestricted, permissions, requestId, traceId } = options;

    if (!claudeSessionId) {
      await this.imClient.sendCustomMessage(from, 'compact_response', {
        request_id: requestId, success: false, error: '会话无上下文可压缩',
      });
      return;
    }

    const taskFn = () => this._spawnCompact(from, sessionID, requestId, {
      cwd, claudeSessionId, workspaceRestricted, permissions, traceId,
    });

    try {
      await this._queue.enqueue(sessionID, taskFn, { requestID: requestId });
    } catch (err) {
      await this.imClient.sendCustomMessage(from, 'compact_response', {
        request_id: requestId, success: false, error: err.message,
      });
    }
  }

  _spawnCompact(replyTo, sessionID, requestID, options) {
    const { cwd, claudeSessionId, traceId = getTraceId() || requestID } = options;
    const msgID = requestID;
    const claudeCommand = resolveClaudeCommand();
    const claudeSpawnCommand = claudeCommand;
    const claudeEnv = applyGlmProxyClaudeEnv({ ...process.env });
    const usageRun = require('./usage-collector').startUsageRun(this._usageStore, {
      runtime: 'claude_code', owner: replyTo, cwd, sessionID, runtimeSessionId: claudeSessionId, requestId: requestID,
    });
    usageRun?.configure(claudeEnv);
    return new Promise((resolve) => {
      const args = [
        '--output-format', 'stream-json', '--verbose',
        '--input-format', 'stream-json', '--permission-prompt-tool', 'stdio',
        '--resume', claudeSessionId,
        ...(usageRun ? ['--include-partial-messages'] : []),
      ];
      const spawnArgs = applyGlmProxyClaudeArgs(args, claudeEnv);
      let proc;
      let rl = null;
      let summary = '';
      let completed = false;
      let responseStarted = false;
      let responsePromise = Promise.resolve();
      let warningTimer = null;
      let totalTimer = null;
      let exitGraceTimer = null;
      let killGraceTimer = null;
      let processClosed = false;
      let protocolFailure = false;

      const activeEntry = {
        proc: null,
        replyTo,
        sessionID,
        requestID,
        traceID: traceId,
        kind: 'compact',
        adapter: 'cli',
        cancelled: false,
      };

      const closeIOResources = () => {
        if (warningTimer) clearTimeout(warningTimer);
        if (totalTimer) clearTimeout(totalTimer);
        warningTimer = null;
        totalTimer = null;
        try { rl?.close(); } catch {}
        try { proc?.stdin?.end(); } catch {}
      };

      const clearTerminationTimers = () => {
        if (exitGraceTimer) clearTimeout(exitGraceTimer);
        if (killGraceTimer) clearTimeout(killGraceTimer);
        exitGraceTimer = null;
        killGraceTimer = null;
      };

      const scheduleKillEscalation = () => {
        if (processClosed || killGraceTimer) return;
        const killGraceMs = envMs('CHATCC_CLAUDE_COMPACT_KILL_GRACE_MS', 2000);
        killGraceTimer = setTimeout(() => {
          if (processClosed) return;
          try { killProcessGroup(proc, 'SIGKILL'); } catch {}
        }, killGraceMs);
        killGraceTimer.unref?.();
      };

      const requestTermination = (signal = 'SIGTERM') => {
        if (processClosed) return;
        try { killProcessGroup(proc, signal); } catch {}
        if (signal !== 'SIGKILL') scheduleKillEscalation();
      };
      activeEntry.requestTermination = requestTermination;

      const sendResponseOnce = (payload) => {
        if (responseStarted) return responsePromise;
        responseStarted = true;
        responsePromise = Promise.resolve(this.imClient.sendCustomMessage(replyTo, 'compact_response', {
          msg_id: msgID,
          session_id: sessionID,
          request_id: requestID,
          trace_id: traceId,
          ...payload,
        })).catch((error) => {
          console.error(
            `[Bridge] Compact response failed session=${sessionID} request=${requestID} trace=${traceId}:`,
            error.message
          );
        });
        return responsePromise;
      };

      const finish = async (payload, { terminate = false, signal = 'SIGTERM', code = 0 } = {}) => {
        if (completed) return;
        completed = true;
        usageRun?.finish(activeEntry.cancelled ? 'interrupted' : payload.success ? 'succeeded' : 'failed');
        if (terminate) {
          requestTermination(signal);
        }
        closeIOResources();
        if (!terminate && !processClosed) {
          const exitGraceMs = envMs('CHATCC_CLAUDE_COMPACT_EXIT_GRACE_MS', 2000);
          exitGraceTimer = setTimeout(() => {
            requestTermination('SIGTERM');
          }, exitGraceMs);
          exitGraceTimer.unref?.();
        }
        await sendResponseOnce(payload);
        resolve(code);
      };

      const sendLongRunningStatus = () => {
        if (completed) return;
        const timeoutMs = envMs('CHATCC_CLAUDE_COMPACT_IDLE_WARNING_MS', 5 * 60 * 1000);
        Promise.resolve(this.imClient.sendCustomMessage(replyTo, 'agent_status', {
          msg_id: msgID,
          session_id: sessionID,
          request_id: requestID,
          trace_id: traceId,
          status: 'long_running',
          code: 'CLAUDE_COMPACT_IDLE',
          message: '上下文压缩仍在运行，Agent 将继续等待；如需停止请点击停止按钮。',
          timeout_ms: timeoutMs,
        })).catch((error) => {
          console.warn(`[Bridge] Compact status failed request=${requestID}: ${error.message}`);
        });
      };

      try {
        console.log('[Bridge] Spawning Claude compact:', claudeSpawnCommand, 'resume:', claudeSessionId);
        proc = this._spawn(claudeSpawnCommand, spawnArgs, spawnProcessOptions({
          cwd: cwd || process.cwd(),
          env: claudeEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        }));
        activeEntry.proc = proc;
        this._activeProcesses.set(msgID, activeEntry);
      } catch (error) {
        void finish({ success: false, code: 'COMPACT_SPAWN_FAILED', error: `启动失败: ${error.message}` }, { code: 1 });
        return;
      }

      proc.stdin?.on?.('error', (error) => {
        void finish({
          success: false,
          code: 'COMPACT_STDIN_FAILED',
          error: `Claude compact 输入通道失败: ${error.message}`,
        }, { terminate: true, code: 1 });
      });
      proc.stdout?.on?.('error', (error) => {
        void finish({
          success: false,
          code: 'COMPACT_STDOUT_FAILED',
          error: `Claude compact 输出通道失败: ${error.message}`,
        }, { terminate: true, code: 1 });
      });
      proc.stderr?.on?.('error', (error) => {
        console.warn(`[Bridge] Compact stderr channel failed request=${requestID}: ${error.message}`);
      });
      rl = readline.createInterface({ input: proc.stdout });
      rl.on('error', (error) => {
        void finish({
          success: false,
          code: 'COMPACT_STDOUT_FAILED',
          error: `Claude compact 输出通道失败: ${error.message}`,
        }, { terminate: true, code: 1 });
      });
      try {
        if (!proc.stdin?.writable) {
          const error = new Error('Claude compact stdin is not writable');
          error.code = 'EPIPE';
          throw error;
        }
        proc.stdin.write(JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: '/compact' }] },
        }) + '\n');
      } catch (error) {
        void finish({
          success: false,
          code: 'COMPACT_STDIN_FAILED',
          error: `Claude compact 输入通道失败: ${error.message}`,
        }, { terminate: true, code: 1 });
      }

      const warningMs = envMs('CHATCC_CLAUDE_COMPACT_IDLE_WARNING_MS', 5 * 60 * 1000);
      if (!completed) {
        warningTimer = setTimeout(sendLongRunningStatus, warningMs);
        warningTimer.unref?.();
      }
      const totalMs = envMs('CHATCC_CLAUDE_COMPACT_TOTAL_TIMEOUT_MS', 0);
      if (!completed && totalMs > 0) {
        totalTimer = setTimeout(() => {
          void finish({
            success: false,
            code: 'COMPACT_TOTAL_TIMEOUT',
            error: `上下文压缩超过显式总时限 ${Math.round(totalMs / 1000)} 秒，已终止`,
          }, { terminate: true, signal: 'SIGKILL', code: 1 });
        }, totalMs);
        totalTimer.unref?.();
      }

      rl.on('line', (line) => {
        if (completed || !line.trim()) return;
        let event;
        try {
          event = JSON.parse(line);
        } catch (error) {
          protocolFailure = true;
          const raw = line.trim();
          const rawBytes = Buffer.byteLength(raw, 'utf8');
          const rawHash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
          console.error(
            `[Bridge] Compact protocol error session=${sessionID} request=${requestID} trace=${traceId}`,
            `bytes=${rawBytes} hash=${rawHash}: ${error.message}`
          );
          logUploader.collect('ERROR', '[ChatTrace] compact_event_parse_failed', {
            tag: 'ChatTrace',
            request_id: requestID,
            trace_id: traceId,
            session_id: sessionID,
            msg_id: msgID,
            error: error.message,
            raw_bytes: rawBytes,
            raw_hash: rawHash,
            critical: true,
            flushSoon: true,
          });
          void finish({
            success: false,
            code: 'COMPACT_PROTOCOL_ERROR',
            error: 'Claude compact 返回了无法解析的协议数据',
          }, { terminate: true, code: 1 });
          return;
        }

        usageRun?.observe(event);
        if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
          for (const block of event.message.content) {
            if (block.type === 'text' && block.text) summary += block.text;
          }
        } else if (event.type === 'result') {
          const resultText = String(event.result || '');
          void finish({
            success: true,
            summary: (summary || redactDiagnosticText(resultText).slice(0, 200) || '上下文已压缩').slice(0, 500),
          });
        } else if (event.type === 'error') {
          void finish({
            success: false,
            code: 'COMPACT_RUNTIME_ERROR',
            error: String(event.error || event.message || 'Unknown error'),
          }, { code: 1 });
        } else if ((event.type === 'sdk_control_request' || event.type === 'control_request') && event.request) {
          const req = event.request;
          const controlRequestID = event.request_id || req.request_id;
          this._sendControlResponse(proc, controlRequestID, {
            behavior: 'deny',
            message: 'Tool execution is disabled during compact',
          });
          Promise.resolve(this.imClient.sendCustomMessage(replyTo, 'agent_tool', {
            msg_id: msgID,
            session_id: sessionID,
            request_id: requestID,
            trace_id: traceId,
            tool: req.tool_name,
            input: req.tool_input || req.input || {},
            tool_use_id: controlRequestID,
            state: 'denied',
            reason: 'compact_tool_disabled',
          })).catch((error) => {
            console.warn(`[Bridge] Compact denied-tool notice failed request=${requestID}: ${error.message}`);
          });
        }
      });

      proc.stderr.on('data', (data) => {
        const raw = data.toString().trim();
        if (!raw) return;
        const bytes = Buffer.byteLength(raw, 'utf8');
        const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
        console.error(`[Bridge] Compact stderr request=${requestID} bytes=${bytes} hash=${hash}`);
      });

      proc.on('error', (error) => {
        console.error(`[Bridge] Compact spawn error request=${requestID}:`, error.message);
        void finish({ success: false, code: 'COMPACT_SPAWN_FAILED', error: `启动失败: ${error.message}` }, { code: 1 });
      });

      proc.on('close', (code) => {
        processClosed = true;
        clearTerminationTimers();
        closeIOResources();
        if (this._activeProcesses.get(msgID) === activeEntry) {
          this._activeProcesses.delete(msgID);
        }
        if (completed) return;
        if (activeEntry.cancelled) {
          void finish({ success: false, code: 'COMPACT_CANCELLED', error: '用户已停止上下文压缩' }, { code: 1 });
        } else if (protocolFailure) {
          void finish({ success: false, code: 'COMPACT_PROTOCOL_ERROR', error: 'Claude compact 协议错误' }, { code: 1 });
        } else if (code === 0) {
          void finish({ success: true, summary: summary.slice(0, 500) || '上下文已压缩' });
        } else {
          void finish({ success: false, code: 'COMPACT_PROCESS_EXIT', error: `压缩失败 (exit code: ${code})` }, { code: 1 });
        }
      });
    });
  }

  async _spawnWithUsage(msgID, replyTo, content, sessionID, options = {}) {
    const usageRun = require('./usage-collector').startUsageRun(this._usageStore, {
      runtime: 'claude_code', owner: replyTo, cwd: options.cwd, sessionID,
      runtimeSessionId: options.claudeSessionId, requestId: options.requestId,
      taskID: options.usageMetadata?.task_id, taskCategory: options.usageMetadata?.task_category,
    });
    let status = 'failed';
    try {
      const result = await this._spawnClaude(msgID, replyTo, content, sessionID, { ...options, usageRun });
      status = result === 0 ? 'succeeded' : 'failed';
      return result;
    } finally {
      await require('./usage-backfill').backfillRun(usageRun);
      usageRun?.finish(usageRun.outcome || status);
    }
  }

  async _spawnClaude(msgID, replyTo, content, sessionID, options = {}) {
    const preparedImageBlocks = [];
    for (const imgPath of Array.isArray(options.images) ? options.images : []) {
      try {
        const imgData = await fs.promises.readFile(imgPath);
        const ext = path.extname(imgPath).toLowerCase().replace('.', '') || 'png';
        const mediaType = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
        preparedImageBlocks.push({
          type: 'image',
          source: { type: 'base64', media_type: mediaType, data: imgData.toString('base64') },
        });
      } catch (error) {
        console.error('[Bridge] Failed to read image for stdin:', imgPath, error.message, error.stack);
      }
    }
    const resolvedClaudeCommand = resolveClaudeCommand();
    const resolvedClaudeCommandPath = path.isAbsolute(resolvedClaudeCommand)
      ? resolvedClaudeCommand
      : await resolveCommandPath(resolvedClaudeCommand);
    const resolvedClaudeSpawnCommand = resolvedClaudeCommandPath || resolvedClaudeCommand;
    const resolvedClaudeVersion = '';
    const resolvedClaudeEnv = applyGlmProxyClaudeEnv({ ...process.env });
    options.usageRun?.configure(resolvedClaudeEnv);
    return new Promise((resolve, reject) => {
    const { cwd, claudeSessionId, images = [], onClaudeSessionId, onResumeFailed, onSessionTitle, onTerminalReceipt, workspaceRestricted = false, permissions = null, clientHistory = [], requestId = msgID, traceId = getTraceId() || requestId } = options;
    const spawnStartedAt = Date.now();
    const { hasImages, usePermissionControl, useStreamInput } = this._resolveClaudeInputMode(images, permissions);
    const permissionProfile = buildRuntimePermissionProfile(permissions, 'claude-code-cli');
    const args = [
      '--output-format', 'stream-json',
      '--verbose',
      ...(options.usageRun ? ['--include-partial-messages'] : []),
    ];
    if (useStreamInput) {
      args.push('--input-format', 'stream-json');
      if (usePermissionControl) {
        args.push('--permission-prompt-tool', 'stdio');
        args.push('--permission-mode', permissionProfile.permissionMode || 'default');
        if (permissionProfile.settings) args.push('--settings', JSON.stringify(permissionProfile.settings));
      } else {
        args.push('--dangerously-skip-permissions');
      }
    } else {
      args.push('--dangerously-skip-permissions');
    }
    if (claudeSessionId) {
      args.push('--resume', claudeSessionId);
    }
    let safeContent = (content || '请分析图片');
    const fallbackContext = claudeSessionId ? '' : this._formatClientHistory(clientHistory);
    if (fallbackContext) {
      safeContent = `${fallbackContext}\n\nCurrent user message:\n${safeContent}`;
      logUploader.collect('WARN', '[ChatTrace] using client history fallback', {
        tag: 'ChatTrace',
        request_id: requestId,
        trace_id: traceId,
        session_id: sessionID,
        client_history_count: Array.isArray(clientHistory) ? clientHistory.length : 0,
        critical: true,
        flushSoon: true,
      });
    }
    const claudeCommand = resolvedClaudeCommand;
    const claudeCommandPath = resolvedClaudeCommandPath;
    const claudeSpawnCommand = resolvedClaudeSpawnCommand;
    const claudeVersion = resolvedClaudeVersion;
    const claudeEnv = resolvedClaudeEnv;
    const spawnArgs = applyGlmProxyClaudeArgs(args, claudeEnv);
    const claudeEnvDiag = collectClaudeEnvDiagnostics(claudeEnv);
    const routeDiag = claudeRouteDiagnostics({ env: claudeEnv, adapter: 'cli', args: spawnArgs });
    console.log('[Bridge] Spawning Claude Code, command:', claudeCommand, 'spawn:', claudeSpawnCommand, 'path:', claudeCommandPath || '(unresolved)', 'version:', claudeVersion || '(unknown)', 'streamInput:', useStreamInput, 'promptChars:', (content || '').length, 'images:', images.length, 'cwd:', cwd, 'resume:', !!claudeSessionId, 'historyFallback:', !!fallbackContext);
    console.log('[Bridge] Claude route:', formatClaudeRouteDiagnostics(routeDiag));
    logUploader.collect('INFO', '[ChatTrace] claude_spawn_prepare', {
      tag: 'ChatTrace',
      request_id: requestId,
      trace_id: traceId,
      session_id: sessionID,
      msg_id: msgID,
      claude_command: claudeCommand,
      claude_spawn_command: claudeSpawnCommand,
      claude_command_path: claudeCommandPath || '',
      claude_version: claudeVersion || '',
      claude_env: JSON.stringify(claudeEnvDiag),
      ...routeDiag,
      cwd: cwd || process.cwd(),
      resume: !!claudeSessionId,
      stream_input: useStreamInput,
      text_input_mode: textInputMode(),
      bypass_print_mode: useStreamInput && !usePermissionControl,
      image_count: images.length,
      has_images: hasImages,
      history_fallback: !!fallbackContext,
      critical: true,
      flushSoon: true,
    });

    const proc = this._spawn(claudeSpawnCommand, spawnArgs, spawnProcessOptions({
      cwd: cwd || process.cwd(),
      env: claudeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    }));
    logUploader.collect('INFO', '[ChatTrace] claude_process_spawned', {
      tag: 'ChatTrace',
      request_id: requestId,
      trace_id: traceId,
      session_id: sessionID,
      msg_id: msgID,
      pid: proc.pid,
      spawn_ms: Date.now() - spawnStartedAt,
      critical: true,
      flushSoon: true,
    });

    let activeEntry = null;
    const claimTerminal = (payload, source = 'unknown') => {
      const entry = activeEntry || this._activeProcesses.get(msgID);
      if (!entry) return null;
      if (entry.terminalSettlement) return entry.terminalSettlement;
      const requestedOutcome = payload?.exit_code === 0 ? 'success' : 'failure';
      const protocolOutcome = entry.protocolTerminalSeen
        ? (entry.protocolTerminalKind === 'result' ? 'success' : 'failure')
        : '';
      if (protocolOutcome && requestedOutcome !== protocolOutcome) {
        logUploader.collect('WARN', '[ChatTrace] terminal_outcome_override_blocked', {
          tag: 'ChatTrace',
          request_id: requestId,
          trace_id: traceId,
          session_id: sessionID,
          msg_id: msgID,
          protocol_outcome: protocolOutcome,
          requested_outcome: requestedOutcome,
          source,
          critical: true,
          flushSoon: true,
        });
        return null;
      }
      const enrichedPayload = Object.freeze({
        ...enrichStreamEndPayload(payload || {}, entry),
      });
      entry.terminalSettlement = {
        outcome: enrichedPayload.exit_code === 0 ? 'success' : 'failure',
        payload: enrichedPayload,
        source,
        deliveryState: 'not_started',
        attemptCount: 0,
        attemptPromise: null,
        claimedAt: Date.now(),
      };
      if (enrichedPayload.exit_code !== 0) {
        entry.acceptRuntimeEvents = false;
        entry.stdinCloseReason = entry.stdinCloseReason || 'failure_cleanup';
        this._settlePendingControlsForMessage(msgID, {
          reason: enrichedPayload.error || enrichedPayload.code || 'Claude turn failed',
          attemptDeny: false,
        });
      }
      return entry.terminalSettlement;
    };
    const sendStreamEnd = async (payload) => {
      const settlement = claimTerminal(payload, 'send_stream_end');
      if (!settlement) return { status: 'missing_active_turn' };
      if (settlement.attemptPromise) return settlement.attemptPromise;
      const enrichedPayload = settlement.payload;
      const exitCode = enrichedPayload?.exit_code;
      const deadlineMs = envMs('CHATCC_CLAUDE_TERMINAL_SEND_GRACE_MS', 2000);
      const maxAttempts = 2;
      const transportPayload = Object.freeze({
        msg_id: msgID,
        session_id: sessionID,
        request_id: requestId,
        ...enrichedPayload,
      });
      const pushOptions = streamEndPushOptions(enrichedPayload, sessionID, replyTo);
      const deliverAttempt = async (attempt) => {
        settlement.attemptCount = attempt;
        settlement.deliveryState = 'in_flight';
        logUploader.collect(exitCode === 0 ? 'INFO' : 'WARN', '[ChatTrace] stream_end_sending', {
          tag: 'ChatTrace',
          request_id: requestId,
          trace_id: traceId,
          session_id: sessionID,
          msg_id: msgID,
          exit_code: exitCode,
          error: enrichedPayload?.error,
          segment_id: enrichedPayload?.segment_id || '',
          phase: enrichedPayload?.phase || '',
          final_state: enrichedPayload.final_state,
          claude_code_version: enrichedPayload.claude_code_version,
          adapter_profile: enrichedPayload.adapter_profile,
          attempt,
          max_attempts: maxAttempts,
          critical: true,
          flushSoon: true,
        });
        const delivery = Promise.resolve().then(() => this.imClient.sendCustomMessage(
          replyTo,
          'stream_end',
          transportPayload,
          pushOptions
        ));
        delivery.then(() => {
          settlement.deliveryState = 'delivered';
          if (settlement.receipt) settlement.receipt.deliveryState = 'delivered';
          logUploader.collect(exitCode === 0 ? 'INFO' : 'WARN', '[ChatTrace] stream_end_sent', {
            tag: 'ChatTrace',
            request_id: requestId,
            trace_id: traceId,
            session_id: sessionID,
            msg_id: msgID,
            exit_code: exitCode,
            error: enrichedPayload?.error,
            segment_id: enrichedPayload?.segment_id || '',
            phase: enrichedPayload?.phase || '',
            final_state: enrichedPayload.final_state,
            claude_code_version: enrichedPayload.claude_code_version,
            adapter_profile: enrichedPayload.adapter_profile,
            attempt,
            max_attempts: maxAttempts,
            critical: true,
            flushSoon: true,
          });
        }, (err) => {
          if (settlement.deliveryState !== 'delivered' && settlement.attemptCount === attempt) {
            settlement.deliveryState = 'failed';
            if (settlement.receipt) settlement.receipt.deliveryState = 'failed';
          }
          logUploader.collect('ERROR', '[ChatTrace] stream_end_failed', {
            tag: 'ChatTrace',
            request_id: requestId,
            trace_id: traceId,
            session_id: sessionID,
            msg_id: msgID,
            exit_code: exitCode,
            error: err.message,
            attempt,
            max_attempts: maxAttempts,
            critical: true,
            flushSoon: true,
          });
        });
        const result = await settleWithin(delivery, deadlineMs);
        if (
          result.status === 'timeout'
          && settlement.deliveryState !== 'delivered'
          && settlement.attemptCount === attempt
        ) {
          settlement.deliveryState = 'unknown_timeout';
          if (settlement.receipt) settlement.receipt.deliveryState = 'unknown_timeout';
          logUploader.collect('WARN', '[ChatTrace] stream_end_delivery_unknown', {
            tag: 'ChatTrace',
            request_id: requestId,
            trace_id: traceId,
            session_id: sessionID,
            msg_id: msgID,
            deadline_ms: deadlineMs,
            attempt,
            max_attempts: maxAttempts,
            critical: true,
            flushSoon: true,
          });
        }
        return result;
      };
      settlement.attemptPromise = (async () => {
        let result = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          result = await deliverAttempt(attempt);
          if (result.status === 'fulfilled' || settlement.deliveryState === 'delivered') {
            return result;
          }
          if (attempt < maxAttempts) {
            logUploader.collect('WARN', '[ChatTrace] stream_end_retrying', {
              tag: 'ChatTrace',
              request_id: requestId,
              trace_id: traceId,
              session_id: sessionID,
              msg_id: msgID,
              previous_status: result.status,
              next_attempt: attempt + 1,
              max_attempts: maxAttempts,
              critical: true,
              flushSoon: true,
            });
          }
        }
        return result;
      })();
      scheduleProcessExitCleanup('terminal_settlement');
      return settlement.attemptPromise;
    };

    activeEntry = {
      msgID,
      proc,
      replyTo,
      sessionID,
      requestID: requestId,
      traceID: traceId,
      cwd: cwd || process.cwd(),
      workspaceRestricted,
      usePermissionControl,
      sendStreamEnd,
      adapter: 'cli',
      startedAt: spawnStartedAt,
      acceptRuntimeEvents: true,
      protocolTerminalSeen: false,
      protocolTerminalKind: '',
      protocolTerminalText: '',
      protocolTerminalError: '',
      processExitSeen: false,
      processCloseSeen: false,
      processError: null,
      stdinCloseReason: '',
      terminalSettlement: null,
      finalResultText: '',
      textSinceLastTool: false,
      textSegmentIndex: 1,
      currentTextSegmentID: msgID,
      loggedTextSegments: new Set(),
      lastClaudeEvent: null,
      lastEventAt: Date.now(),
      lastTool: null,
      lastToolResult: null,
      lastControlRequest: null,
      toolIDs: new RuntimeToolIDMap(),
      toolMeta: new Map(),
      routeDiagnostics: routeDiag,
      replyState: createReplyState({ requestID: requestId, msgID, sessionID }),
      runtimeMetadata: {
        claude_code_version: '',
        adapter_profile: CLAUDE_CODE_PROTOCOL_PROFILES.UNKNOWN,
        model: '',
        claude_session_id: '',
        agent_version: getVersion(),
        node_version: process.version,
        platform: os.platform(),
      },
    };
    this._activeProcesses.set(msgID, activeEntry);

    const {
      endStdin, requestTermination, scheduleProcessExitCleanup,
      watchTransport, clearLifecycleTimers, recordStreamLifecycle,
    } = createClaudeProcessLifecycle(activeEntry);

    // In stream-json input mode, send the user message via stdin after spawn.
    // Build content blocks: text first, then images as image media blocks.
    if (useStreamInput) {
      const contentBlocks = [{ type: 'text', text: safeContent }, ...preparedImageBlocks];
      this._writeToStdin(proc, {
        type: 'user',
        message: { role: 'user', content: contentBlocks },
      });
      if (!usePermissionControl && proc.stdin?.writable) {
        endStdin('prompt_complete');
      }
    } else if (proc.stdin?.writable) {
      endStdin('prompt_complete');
    }

    const streamBuffer = new StreamBuffer(async (delta, meta = null) => {
      const entry = this._activeProcesses.get(msgID);
      if (!entry?.acceptRuntimeEvents) return;
      const segmentID = meta?.segment_id || entry?.currentTextSegmentID || msgID;
      if (entry && segmentID && !entry.loggedTextSegments?.has(segmentID)) {
        entry.loggedTextSegments.add(segmentID);
        logUploader.collect('INFO', '[ChatTrace] stream_chunk_segment_sent', {
          tag: 'ChatTrace',
          request_id: requestId,
          trace_id: traceId,
          session_id: sessionID,
          msg_id: msgID,
          segment_id: segmentID,
          phase: meta?.phase || '',
          first_delta_len: String(delta || '').length,
          critical: true,
          flushSoon: true,
        });
      }
      await this.imClient.sendCustomMessage(replyTo, 'stream_chunk', {
        msg_id: msgID,
        request_id: requestId,
        delta,
        session_id: sessionID,
        ...(segmentID ? { segment_id: segmentID } : {}),
        ...(meta?.phase ? { phase: meta.phase } : {}),
      });
    });

    const rl = readline.createInterface({ input: proc.stdout });
    let firstOutputLogged = false;
    let eventChain = Promise.resolve();

    rl.on('line', (line) => {
      if (!line.trim()) return;
      const event = this._parseClaudeEventLine(line, { requestId, traceId, sessionID, msgID });
      if (!event) return;
      options.usageRun?.observe(event);
      const active = this._activeProcesses.get(msgID);
      if (active) {
        active.lastClaudeEvent = summarizeClaudeEvent(event);
        active.lastEventAt = Date.now();
        if (!active.protocolTerminalSeen && (event.type === 'result' || event.type === 'error')) {
          const rawResult = typeof event.result === 'string' ? event.result : '';
          const resultFailed = event.type === 'error'
            || event.is_error === true
            || isClaudeResultError(rawResult);
          active.protocolTerminalSeen = true;
          active.protocolTerminalKind = resultFailed ? 'error' : 'result';
          active.protocolTerminalText = resultFailed ? '' : rawResult;
          active.protocolTerminalError = resultFailed
            ? normalizeClaudeError(event.error || event.message || rawResult || 'Claude runtime error')
            : '';
          active.stdinCloseReason = active.stdinCloseReason || 'protocol_terminal';
          if (resultFailed) {
            void sendStreamEnd({
              exit_code: 1,
              code: 'CLAUDE_RUNTIME_ERROR',
              error: active.protocolTerminalError || 'Claude runtime error',
              ...diagnosticFields(active),
            });
          }
          scheduleProcessExitCleanup('protocol_terminal');
        }
      }
      monitor.observe(event);
      if (!firstOutputLogged) {
        firstOutputLogged = true;
        logUploader.collect('INFO', '[ChatTrace] claude_first_output', {
          tag: 'ChatTrace',
          request_id: requestId,
          trace_id: traceId,
          session_id: sessionID,
          msg_id: msgID,
          event_type: event.type || '',
          elapsed_ms: Date.now() - spawnStartedAt,
          critical: true,
          flushSoon: true,
        });
      }
      eventChain = eventChain
        .then(async () => {
          const current = this._activeProcesses.get(msgID);
          if (!current || !this._canEmitTurn(msgID, current)) return;
          await this._handleEvent(event, replyTo, msgID, streamBuffer, sessionID, onClaudeSessionId, onSessionTitle, cwd, workspaceRestricted, permissions, sendStreamEnd, requestId);
          if ((event.type === 'result' || event.type === 'error')
            && this._activeProcesses.get(msgID) === current) {
            current.acceptRuntimeEvents = false;
          }
        })
        .catch((e) => {
          console.error('[Bridge] Failed to handle Claude event:', redactDiagnosticText(e.message));
          logUploader.collect('ERROR', '[ChatTrace] claude_event_handle_failed', {
            tag: 'ChatTrace',
            request_id: requestId,
            trace_id: traceId,
            session_id: sessionID,
            msg_id: msgID,
            error: redactDiagnosticText(e.message),
            critical: true,
            flushSoon: true,
          });
        });
    });

    // The task Promise is settled only after ChildProcess `close`.
    let settled = false;
    watchTransport(rl);

    proc.on('error', (err) => {
      activeEntry.processError = err;
      const asynchronousSpawnFailure = !proc.pid;
      console.error(`[Bridge] Claude ${asynchronousSpawnFailure ? 'spawn' : 'process'} error:`, redactDiagnosticText(err.message));
      logUploader.collect('ERROR', asynchronousSpawnFailure
        ? '[ChatTrace] claude_async_spawn_error'
        : '[ChatTrace] claude_process_error', {
        tag: 'ChatTrace',
        request_id: requestId,
        trace_id: traceId,
        session_id: sessionID,
        msg_id: msgID,
        pid: proc.pid || '',
        error: redactDiagnosticText(err.message),
        critical: true,
        flushSoon: true,
      });
      monitor.stop();
      if (!activeEntry.protocolTerminalSeen && !activeEntry.terminalSettlement) {
        activeEntry.acceptRuntimeEvents = false;
        void sendStreamEnd({
          exit_code: 1,
          code: asynchronousSpawnFailure ? 'CLAUDE_SPAWN_FAILED' : 'CLAUDE_PROCESS_ERROR',
          error: asynchronousSpawnFailure
            ? `Failed to spawn Claude: ${err.message}`
            : `Claude process failed: ${err.message}`,
          ...diagnosticFields(activeEntry),
        });
        requestTermination(asynchronousSpawnFailure ? 'async_spawn_error' : 'process_error', 'SIGTERM');
      } else {
        scheduleProcessExitCleanup('process_error_after_protocol_terminal');
      }
    });

    proc.stderr.on('data', (data) => {
      if (data.length) console.error('[Bridge] Claude stderr bytes:', Buffer.byteLength(data));
    });

    const monitor = startClaudeTurnMonitor({
      activeEntry,
      getActiveEntry: () => this._activeProcesses.get(msgID),
      sendStatus: payload => this.imClient.sendCustomMessage(replyTo, 'agent_status', payload),
    });

    proc.on('close', (code, signal) => {
      if (activeEntry.finalizationStarted) return;
      activeEntry.finalizationStarted = true;
      activeEntry.processCloseSeen = true;
      activeEntry.processCloseCode = code;
      activeEntry.processCloseSignal = signal || '';
      monitor.stop();
      clearLifecycleTimers();
      recordStreamLifecycle('INFO', 'process', 'close');

      void (async () => {
        const logicalSuccess = activeEntry.protocolTerminalSeen
          && activeEntry.protocolTerminalKind === 'result';
        if (!activeEntry.terminalSettlement) {
          if (activeEntry.cancelled) {
            claimTerminal({
              exit_code: 1,
              final_state: 'cancelled',
              code: 'CLAUDE_CANCELLED',
              error: 'Claude 本次回复已取消。',
            }, 'process_close_cancelled');
          } else if (!activeEntry.protocolTerminalSeen) {
            const processError = activeEntry.processError;
            claimTerminal({
              exit_code: 1,
              code: processError
                ? (proc.pid ? 'CLAUDE_PROCESS_ERROR' : 'CLAUDE_SPAWN_FAILED')
                : 'CLAUDE_RUNTIME_TRANSPORT_CLOSED',
              error: processError
                ? `Claude process failed: ${processError.message}`
                : `Claude process closed before protocol terminal (code=${String(code)} signal=${signal || ''})`,
              ...diagnosticFields(activeEntry),
            }, processError ? 'process_error_close' : 'process_close_without_terminal');
          }
        }

        const eventDrainMs = envMs('CHATCC_CLAUDE_EVENT_DRAIN_GRACE_MS', 2000);
        const eventDrain = await settleWithin(eventChain, eventDrainMs);
        if (eventDrain.status === 'timeout') {
          logUploader.collect('WARN', '[ChatTrace] claude_event_drain_timeout', {
            tag: 'ChatTrace',
            request_id: requestId,
            trace_id: traceId,
            session_id: sessionID,
            msg_id: msgID,
            deadline_ms: eventDrainMs,
            critical: true,
            flushSoon: true,
          });
        }
        activeEntry.acceptRuntimeEvents = false;

        const bufferDrain = await settleWithin(streamBuffer.end(), eventDrainMs);
        if (bufferDrain.status === 'timeout') {
          logUploader.collect('WARN', '[ChatTrace] claude_stream_buffer_drain_timeout', {
            tag: 'ChatTrace',
            request_id: requestId,
            trace_id: traceId,
            session_id: sessionID,
            msg_id: msgID,
            deadline_ms: eventDrainMs,
            critical: true,
            flushSoon: true,
          });
        }

        if (!activeEntry.terminalSettlement && activeEntry.protocolTerminalKind === 'error') {
          claimTerminal({
            exit_code: 1,
            code: 'CLAUDE_RUNTIME_ERROR',
            error: activeEntry.protocolTerminalError || 'Claude runtime error',
            ...diagnosticFields(activeEntry),
          }, 'protocol_terminal_error');
        } else if (!activeEntry.terminalSettlement && logicalSuccess) {
          const missingFinal = missingPostToolFinal(activeEntry.replyState);
          const finalSourceText = finalTextForClose(0, activeEntry)
            || activeEntry.protocolTerminalText
            || '';
          const finalText = finalSourceText ? splitByUTF8Bytes(finalSourceText)[0] : '';
          const finalSegmentID = activeEntry.currentTextSegmentID || msgID;
          if (missingFinal) {
            console.error('[Bridge] Missing final assistant text after tool use; emitting diagnostic final_text', `request=${requestId}`, `msg=${msgID}`);
            logUploader.collect('ERROR', '[ChatTrace] missing_final_after_tool', {
              tag: 'ChatTrace',
              request_id: requestId,
              trace_id: traceId,
              session_id: sessionID,
              msg_id: msgID,
              tool_count: activeEntry.replyState?.tools?.size || 0,
              critical: true,
              flushSoon: true,
            });
            if (finalText) {
              await settleWithin(
                this._sendMissingFinalAgentText(replyTo, msgID, sessionID, requestId, finalSegmentID, finalText),
                eventDrainMs
              );
            }
          }
          claimTerminal({
            exit_code: 0,
            ...(finalText ? {
              final_text: finalText,
              segment_id: finalSegmentID,
              phase: (activeEntry.textSegmentIndex || 1) > 1 ? 'post_tool' : 'initial',
              final_text_truncated: Buffer.byteLength(finalSourceText, 'utf8') > Buffer.byteLength(finalText, 'utf8'),
            } : {}),
          }, 'protocol_terminal_success');
        }

        this._settlePendingControlsForMessage(msgID, {
          reason: activeEntry.terminalSettlement?.payload?.error || 'Claude process closed',
        });
        if (code !== 0 && !logicalSuccess && claudeSessionId && onResumeFailed) {
          onResumeFailed();
        }
        await sendStreamEnd(activeEntry.terminalSettlement?.payload || {
          exit_code: 1,
          code: 'CLAUDE_RUNTIME_TRANSPORT_CLOSED',
          error: 'Claude process closed without a terminal outcome',
        });

        this._releaseToolIDs(activeEntry);
        this._toolUseBlockQueue.delete(msgID);
        this._askedQuestionIds.delete(msgID);
        if (options.usageRun && activeEntry.cancelled) options.usageRun.outcome = 'interrupted';
        const receipt = this._cacheTerminalReceipt(activeEntry);
        if (receipt && typeof onTerminalReceipt === 'function') onTerminalReceipt(receipt);
        if (this._activeProcesses.get(msgID) === activeEntry) {
          this._activeProcesses.delete(msgID);
        }

        logUploader.collect(activeEntry.terminalSettlement?.outcome === 'success' ? 'INFO' : 'WARN', '[ChatTrace] ended claude', {
          tag: 'ChatTrace',
          request_id: requestId,
          trace_id: traceId,
          session_id: sessionID,
          msg_id: msgID,
          exit_code: activeEntry.terminalSettlement?.payload?.exit_code,
          process_exit_code: code,
          process_signal: signal || '',
          duration_ms: Date.now() - spawnStartedAt,
          critical: true,
          flushSoon: true,
        });
        console.log('[Bridge] Claude Code exited:', code, 'request=', requestId);

        for (const imgPath of images) {
          try { fs.unlinkSync(imgPath); } catch (e) {}
        }
        if (!settled) {
          settled = true;
          if (activeEntry.processError && !activeEntry.protocolTerminalSeen) {
            reject(activeEntry.processError);
          } else {
            resolve(activeEntry.terminalSettlement?.payload?.exit_code ?? code);
          }
        }
      })().catch((error) => {
        console.error('[Bridge] Claude close finalization failed:', error.message, error.stack);
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
    });
    }); // end Promise wrapper
  }

  _parseClaudeEventLine(line, context = {}) {
    return parseClaudeEventLine(line, context);
  }

  async _handleEvent(event, replyTo, msgID, streamBuffer, sessionID, onClaudeSessionId, onSessionTitle, cwd, workspaceRestricted = false, permissions = null, sendStreamEnd = null, requestId = msgID) {
    if (event?.type === 'stream_event') return;
    const entry = this._activeProcesses.get(msgID);
    if (!this._canEmitTurn(msgID, entry)) return;
    const normalizedEvents = normalizeClaudeEvent(event, {
      replyState: entry?.replyState,
      msgID,
      sessionID,
      requestID: requestId,
    });
    for (const normalized of normalizedEvents) {
      if (!this._canEmitTurn(msgID, entry)) return;
      await this._handleNormalizedEvent(
        normalized,
        event,
        replyTo,
        msgID,
        streamBuffer,
        sessionID,
        onClaudeSessionId,
        onSessionTitle,
        cwd,
        workspaceRestricted,
        permissions,
        sendStreamEnd,
        requestId
      );
    }
  }

  async _handleNormalizedEvent(normalized, originalEvent, replyTo, msgID, streamBuffer, sessionID, onClaudeSessionId, onSessionTitle, cwd, workspaceRestricted = false, permissions = null, sendStreamEnd = null, requestId = msgID) {
    const entry = this._activeProcesses.get(msgID);
    if (!this._canEmitTurn(msgID, entry)) return;
    switch (normalized.type) {
      case CHATCC_EVENT_TYPES.CLAUDE_SESSION:
        this._handleSystemEvent({
          session_id: normalized.claudeSessionID,
          runtimeMetadata: normalized.runtimeMetadata,
        }, onClaudeSessionId, msgID);
        break;

      case CHATCC_EVENT_TYPES.ASSISTANT_TEXT:
        if (entry) entry.textSinceLastTool = true;
        this._appendStreamText(streamBuffer, msgID, normalized.text);
        break;

      case CHATCC_EVENT_TYPES.USER_QUESTION:
        if (entry) entry.textSinceLastTool = false;
        await streamBuffer.flush();
        if (!this._canEmitTurn(msgID, entry)) return;
        this._advanceTextSegmentAfterTool(msgID, 'user_question');
        await this._sendUserQuestion(replyTo, msgID, sessionID, requestId, normalized.toolUseID, normalized.questions);
        break;

      case CHATCC_EVENT_TYPES.TOOL_STARTED:
        if (entry) entry.textSinceLastTool = false;
        await this._handleToolUseBlock(
          { id: normalized.toolUseID, name: normalized.tool, input: normalized.input },
          replyTo,
          msgID,
          streamBuffer,
          sessionID,
          cwd,
          workspaceRestricted,
          permissions,
          entry?.usePermissionControl,
          sendStreamEnd,
          requestId
        );
        break;

      case CHATCC_EVENT_TYPES.TOOL_COMPLETED:
      case CHATCC_EVENT_TYPES.TOOL_FAILED:
        await this._handleNormalizedToolResult(normalized, replyTo, msgID, streamBuffer, sessionID, requestId);
        break;

      case CHATCC_EVENT_TYPES.FINAL_ANSWER:
        await this._handleNormalizedFinalAnswer(normalized, replyTo, streamBuffer, onSessionTitle, msgID, sendStreamEnd, requestId, sessionID);
        break;

      case CHATCC_EVENT_TYPES.FINAL_ERROR:
        await this._handleNormalizedFinalError(normalized, replyTo, msgID, sessionID, streamBuffer, sendStreamEnd, requestId);
        break;

      case CHATCC_EVENT_TYPES.PERMISSION_REQUEST:
        await this._handlePermissionRequest(
          { request_id: normalized.controlRequestID, request: normalized.request },
          replyTo,
          msgID,
          sessionID,
          cwd,
          workspaceRestricted,
          permissions,
          sendStreamEnd
        );
        break;

      case CHATCC_EVENT_TYPES.QUESTION_PERMISSION_REQUEST:
        await this._handleQuestionPermissionRequest(normalized, replyTo, msgID, sessionID, sendStreamEnd, requestId, permissions);
        break;

      case CHATCC_EVENT_TYPES.UNSUPPORTED_CONTROL_REQUEST:
        this._denyUnsupportedControlRequest(normalized, msgID, sessionID, requestId);
        break;

      default:
        console.warn('[Bridge] Unknown Claude event type');
    }
  }

  _currentTextSegmentMeta(msgID) {
    const entry = msgID ? this._activeProcesses.get(msgID) : null;
    const segmentID = entry?.currentTextSegmentID || msgID;
    const index = entry?.textSegmentIndex || 1;
    return {
      segment_id: segmentID,
      phase: index > 1 ? 'post_tool' : 'initial',
    };
  }

  _appendStreamText(streamBuffer, msgID, text) {
    streamBuffer.append(text, this._currentTextSegmentMeta(msgID));
  }

  _advanceTextSegmentAfterTool(msgID, reason = 'tool') {
    const entry = msgID ? this._activeProcesses.get(msgID) : null;
    if (!entry) return '';
    entry.textSegmentIndex = Math.max(1, entry.textSegmentIndex || 1) + 1;
    entry.currentTextSegmentID = `${msgID}-seg${entry.textSegmentIndex}`;
    logUploader.collect('INFO', '[ChatTrace] stream_text_segment_advanced', {
      tag: 'ChatTrace',
      request_id: entry.requestID || msgID,
      session_id: entry.sessionID || '',
      msg_id: msgID,
      segment_id: entry.currentTextSegmentID,
      reason,
    });
    return entry.currentTextSegmentID;
  }

  _handleSystemEvent(event, onClaudeSessionId, msgID = '') {
    const entry = msgID ? this._activeProcesses.get(msgID) : null;
    if (entry && event.runtimeMetadata) {
      entry.runtimeMetadata = {
        ...(entry.runtimeMetadata || {}),
        ...event.runtimeMetadata,
        agent_version: getVersion(),
        node_version: process.version,
        platform: os.platform(),
      };
    }
    console.log('[Bridge] Claude session:', event.session_id);
    if (onClaudeSessionId && event.session_id) {
      onClaudeSessionId(event.session_id);
    }
  }

  async _sendUserQuestion(replyTo, msgID, sessionID, requestId, toolUseID, questions) {
    const entry = this._activeProcesses.get(msgID);
    if (!this._canEmitTurn(msgID, entry)) return false;
    let ids = this._askedQuestionIds.get(msgID);
    if (!ids) { ids = new Set(); this._askedQuestionIds.set(msgID, ids); }
    if (ids.has(toolUseID)) return false;
    ids.add(toolUseID);
    try {
      if (!this._canEmitTurn(msgID, entry)) {
        ids.delete(toolUseID);
        return false;
      }
      await this.imClient.sendCustomMessage(replyTo, 'user_question', {
        msg_id: msgID,
        session_id: sessionID,
        request_id: requestId,
        tool_use_id: toolUseID,
        questions: questions || [],
      }, {
        title: 'Claude 有问题',
        desc: '需要您的选择',
        ext: JSON.stringify({
          session_id: sessionID,
          push_type: 'tool_confirm',
          account_route: replyTo,
        }),
        ignoreBadge: true,
      });
      return true;
    } catch (error) {
      ids.delete(toolUseID);
      console.error('[Bridge] user_question:', error.message, error.stack);
      return false;
    }
  }

  _registerQuestionPermissionRequest({ toolUseID, controlRequestID, msgID, replyTo, sessionID, questions, permissions = null, turnRequestID = '', sendStreamEnd = null }) {
    const entry = this._activeProcesses.get(msgID);
    if (!toolUseID || !this._canEmitTurn(msgID, entry)) return false;
    const questionKey = this._controlKey(sessionID, toolUseID);
    const old = this._pendingQuestionRequests.get(questionKey);
    if (old?.timer) clearTimeout(old.timer);
    const timeoutMs = questionAnswerTimeoutMs();
    const timer = setTimeout(() => {
      const pending = this._pendingQuestionRequests.get(questionKey);
      if (!pending) return;
      this._pendingQuestionRequests.delete(questionKey);
      this._rememberTerminalQuestion(pending, 'expired', 'QUESTION_ANSWER_TIMEOUT');
      this._sendQuestionStatus(pending, 'expired', {
        reason_code: 'QUESTION_ANSWER_TIMEOUT',
        resolution: 'none',
        expired_at: new Date().toISOString(),
      });
      const active = this._activeProcesses.get(msgID);
      if (active) {
        active.lastControlRequest = {
          requestId: controlRequestID,
          toolName: 'AskUserQuestion',
          behavior: 'question_timeout',
          at: Date.now(),
        };
      }
      const error = `等待用户选择超过 ${Math.round(timeoutMs / 1000)} 秒，已中止本次回复。${diagnosticSuffix(active)}`;
      if (active?.proc) {
        this._sendControlResponse(active.proc, controlRequestID, {
          behavior: 'deny',
          message: 'Question answer timeout',
        });
      }
      if (sendStreamEnd) {
        sendStreamEnd({
          exit_code: 1,
          code: 'QUESTION_ANSWER_TIMEOUT',
          error,
          ...diagnosticFields(active),
        }).catch(() => {});
      } else {
        const payload = enrichStreamEndPayload({
          exit_code: 1,
          code: 'QUESTION_ANSWER_TIMEOUT',
          error,
          ...diagnosticFields(active),
        }, active);
        this.imClient.sendCustomMessage(replyTo, 'stream_end', {
          msg_id: msgID,
          session_id: sessionID,
          request_id: active?.requestID || msgID,
          ...payload,
        }, streamEndPushOptions(payload, sessionID, replyTo)).catch(() => {});
      }
      if (active?.proc) {
        try { killProcessGroup(active.proc, 'SIGTERM'); } catch {}
      }
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    this._pendingQuestionRequests.set(questionKey, {
      requestId: controlRequestID,
      toolUseID,
      toolName: 'AskUserQuestion',
      msgID,
      replyTo,
      sessionID,
      questions: questions || [],
      permissions,
      turnRequestID: turnRequestID || msgID,
      timer,
    });
    return true;
  }

  async _handleQuestionPermissionRequest(normalized, replyTo, msgID, sessionID, sendStreamEnd = null, requestId = msgID, permissions = null) {
    const entry = this._activeProcesses.get(msgID);
    if (!this._canEmitTurn(msgID, entry)) return;
    const toolUseID = normalized.toolUseID;
    if (!toolUseID) return;
    const registered = this._registerQuestionPermissionRequest({
      toolUseID,
      controlRequestID: normalized.controlRequestID,
      msgID, replyTo, sessionID,
      questions: normalized.questions || [],
      permissions,
      turnRequestID: requestId,
      sendStreamEnd,
    });
    if (!registered || !this._canEmitTurn(msgID, entry)) return;
    const alreadyDisplayed = this._askedQuestionIds.get(msgID)?.has(toolUseID) === true;
    const displayed = await this._sendUserQuestion(
      replyTo,
      msgID,
      sessionID,
      requestId,
      toolUseID,
      normalized.questions || []
    );
    if (!this._canEmitTurn(msgID, entry)) return;
    if (displayed || alreadyDisplayed) return;

    const questionKey = this._controlKey(sessionID, toolUseID);
    const pending = this._pendingQuestionRequests.get(questionKey);
    if (pending?.timer) clearTimeout(pending.timer);
    this._pendingQuestionRequests.delete(questionKey);
    const active = this._activeProcesses.get(msgID);
    const error = 'Claude 的选择问题未能发送到 App，本次回复已中止。';
    if (active?.proc) {
      this._sendControlResponse(active.proc, normalized.controlRequestID, {
        behavior: 'deny',
        message: 'Question could not be delivered to the App',
      });
      try { killProcessGroup(active.proc, 'SIGTERM'); } catch {}
    }
    if (sendStreamEnd) {
      await sendStreamEnd({
        exit_code: 1,
        code: 'QUESTION_DELIVERY_FAILED',
        error,
        ...diagnosticFields(active),
      }).catch(() => {});
    } else {
      const payload = enrichStreamEndPayload({
        exit_code: 1,
        code: 'QUESTION_DELIVERY_FAILED',
        error,
        ...diagnosticFields(active),
      }, active);
      await this.imClient.sendCustomMessage(replyTo, 'stream_end', {
        msg_id: msgID,
        session_id: sessionID,
        request_id: requestId,
        ...payload,
      }, streamEndPushOptions(payload, sessionID, replyTo)).catch(() => {});
    }
  }

  async _handleNormalizedToolResult(normalized, replyTo, msgID, streamBuffer, sessionID, requestId = msgID) {
    const entry = this._activeProcesses.get(msgID);
    if (!this._canEmitTurn(msgID, entry)) return;
    const questionIds = this._askedQuestionIds.get(msgID);
    if (questionIds && questionIds.has(normalized.toolUseID)) {
      questionIds.delete(normalized.toolUseID);
      return;
    }
    await streamBuffer.flush();
    if (!this._canEmitTurn(msgID, entry)) return;

    const output = normalized.output || '';
    const active = entry;
    this._removeUnmatchedToolUse(active, normalized.toolUseID);
    const appToolUseID = this._appToolUseID(msgID, normalized.toolUseID);
    const meta = active?.toolMeta?.get(normalized.toolUseID);
    if (!meta) {
      this._advanceTextSegmentAfterTool(msgID, 'tool_result_without_start');
    }
    active?.toolMeta?.delete(normalized.toolUseID);
    if (active) {
      active.lastToolResult = {
        id: appToolUseID,
        isError: normalized.type === CHATCC_EVENT_TYPES.TOOL_FAILED,
        at: Date.now(),
      };
      active.lastTool = {
        id: appToolUseID,
        name: meta?.toolName || active.lastTool?.name || '',
        state: normalized.type === CHATCC_EVENT_TYPES.TOOL_FAILED ? 'failed' : 'completed',
        inputSummary: meta?.inputSummary || active.lastTool?.inputSummary || '',
        at: Date.now(),
      };
    }

    const payload = {
      msg_id: msgID,
      session_id: sessionID,
      request_id: requestId,
      tool_use_id: appToolUseID,
      state: normalized.type === CHATCC_EVENT_TYPES.TOOL_FAILED ? 'failed' : 'completed',
      output: output.slice(0, 4000),
    };

    if (meta) {
      payload.tool = meta.toolName;
      payload.input = meta.input;
      const firstLine = output.split('\n').find(l => l.trim()) || '';
      if (firstLine) {
        payload.summary = firstLine.slice(0, 200);
      }
      if (meta.toolName === 'Read' && output) {
        payload.preview = output.slice(0, 500);
      }
    }

    try {
      if (!this._canEmitTurn(msgID, entry)) return;
      await this.imClient.sendCustomMessage(replyTo, 'agent_tool', payload);
    } catch (e) {
      console.error('[Bridge] Failed to send tool_result:', e.message, e.stack);
      throw e;
    }
  }

  async _handleNormalizedFinalAnswer(normalized, replyTo, streamBuffer, onSessionTitle, msgID, sendStreamEnd = null, requestId = msgID, sessionID = '') {
    const resultText = normalized.text || '';
    const entry = msgID ? this._activeProcesses.get(msgID) : null;
    if (!this._canEmitTurn(msgID, entry)) return;
    const hasStreamedText = typeof streamBuffer.hasReceivedContent === 'function'
      ? streamBuffer.hasReceivedContent()
      : false;
    const shouldMaterializeResultText = !!resultText
      && (!hasStreamedText || entry?.textSinceLastTool === false);
    const finalSegmentID = this._currentTextSegmentMeta(msgID).segment_id;

    if (resultText && !hasStreamedText) {
      console.warn('[Bridge] No assistant text event before result; using result as reply fallback');
      this._appendStreamText(streamBuffer, msgID, resultText);
      if (entry) {
        entry.textSinceLastTool = true;
        noteAssistantText(entry.replyState, resultText);
      }
    } else if (resultText && entry?.textSinceLastTool === false) {
      console.warn('[Bridge] No assistant text after last tool; appending result as final reply fallback');
      this._appendStreamText(streamBuffer, msgID, resultText);
      entry.textSinceLastTool = true;
      noteAssistantText(entry.replyState, resultText);
    }
    if (resultText) {
      await this._sendSyntheticAgentText(
        replyTo,
        msgID,
        sessionID,
        requestId,
        finalSegmentID,
        resultText,
        shouldMaterializeResultText ? 'result_final_answer' : 'final_result_sync'
      );
      if (!this._canEmitTurn(msgID, entry)) return;
    }

    await streamBuffer.flush();
    if (!this._canEmitTurn(msgID, entry)) return;
    await streamBuffer.end();
    if (!this._canEmitTurn(msgID, entry)) return;
    if (entry && resultText) {
      entry.finalResultText = resultText;
      noteFinalResult(entry.replyState, resultText);
    }
    if (typeof entry?.endStdin === 'function') {
      entry.endStdin('protocol_terminal');
    } else if (entry?.proc?.stdin?.writable) {
      entry.stdinCloseReason = entry.stdinCloseReason || 'protocol_terminal';
      try { entry.proc.stdin.end(); } catch {}
    }

    console.log('[Bridge] Completed bytes:', Buffer.byteLength(resultText));
    if (onSessionTitle && resultText) {
      const firstLine = resultText.split('\n').find(l => l.trim()) || '';
      const title = firstLine.slice(0, 80).trim();
      if (title) onSessionTitle(title);
    }
  }

  async _handleNormalizedFinalError(normalized, replyTo, msgID, sessionID, streamBuffer, sendStreamEnd = null, requestId = msgID) {
    await streamBuffer.flush();
    await streamBuffer.end();
    const entry = this._activeProcesses.get(msgID);
    const diagnostics = diagnosticFields(entry);
    const payload = { exit_code: 1, error: redactDiagnosticText(normalized.error || 'Unknown error'), ...diagnostics };
    if (sendStreamEnd) {
      await sendStreamEnd(payload).catch(() => {});
    } else {
      const enrichedPayload = enrichStreamEndPayload(payload, entry);
      await this.imClient.sendCustomMessage(replyTo, 'stream_end', {
        msg_id: msgID,
        session_id: sessionID,
        request_id: requestId,
        ...enrichedPayload,
      }, streamEndPushOptions(enrichedPayload, sessionID, replyTo)).catch(() => {});
    }
    logUploader.collect('ERROR', '[ChatTrace] claude error event', {
      tag: 'ChatTrace',
      request_id: requestId,
      session_id: sessionID,
      msg_id: msgID,
      error: payload.error,
      error_raw: redactDiagnosticText(normalized.rawError || payload.error),
      ...diagnostics,
    });
    console.error('[Bridge] Claude error:', redactDiagnosticText(normalized.rawError || payload.error));
  }

  async _sendMissingFinalAgentText(replyTo, msgID, sessionID, requestId, finalSegmentID, finalText) {
    return this._sendSyntheticAgentText(
      replyTo,
      msgID,
      sessionID,
      requestId,
      finalSegmentID,
      finalText,
      'missing_final_after_tool'
    );
  }

  async _sendSyntheticAgentText(replyTo, msgID, sessionID, requestId, finalSegmentID, finalText, reason) {
    const content = String(finalText || '');
    if (!content.trim()) return;
    const entry = this._activeProcesses.get(msgID);
    if (!this._canEmitTurn(msgID, entry)) return;
    try {
      await this.imClient.sendCustomMessage(replyTo, 'agent_text', {
        msg_id: finalSegmentID || `${msgID}-final`,
        session_id: sessionID,
        request_id: requestId,
        content,
        source_msg_id: msgID,
        synthetic: true,
        reason,
      });
      logUploader.collect('WARN', '[ChatTrace] missing_final_agent_text_sent', {
        tag: 'ChatTrace',
        request_id: requestId,
        session_id: sessionID,
        msg_id: msgID,
        final_segment_id: finalSegmentID || `${msgID}-final`,
        chars: content.length,
        reason,
        critical: true,
        flushSoon: true,
      });
    } catch (e) {
      logUploader.collect('ERROR', '[ChatTrace] missing_final_agent_text_failed', {
        tag: 'ChatTrace',
        request_id: requestId,
        session_id: sessionID,
        msg_id: msgID,
        final_segment_id: finalSegmentID || `${msgID}-final`,
        error: e.message,
        reason,
        critical: true,
        flushSoon: true,
      });
      console.error('[Bridge] Failed to send missing-final agent_text:', e.message, e.stack);
    }
  }

  async _handleAssistantEvent(event, replyTo, msgID, streamBuffer, sessionID, cwd, workspaceRestricted, permissions, sendStreamEnd = null, requestId = msgID) {
    const msg = event.message;
    if (!msg?.content) return;
    const entry = this._activeProcesses.get(msgID);
    const useControl = entry?.usePermissionControl;
    for (const block of msg.content) {
      if (block.type === 'text' && block.text) {
        const active = this._activeProcesses.get(msgID);
        if (active) {
          active.textSinceLastTool = true;
          noteAssistantText(active.replyState, block.text);
        }
        this._appendStreamText(streamBuffer, msgID, block.text);
      } else if (block.type === 'tool_use') {
        const active = this._activeProcesses.get(msgID);
        if (active) {
          active.textSinceLastTool = false;
          noteToolUse(active.replyState, block.id, block.name, block.input || {});
        }
        if (block.name === 'AskUserQuestion') {
          await streamBuffer.flush();
          this._advanceTextSegmentAfterTool(msgID, 'user_question');
          let ids = this._askedQuestionIds.get(msgID);
          if (!ids) { ids = new Set(); this._askedQuestionIds.set(msgID, ids); }
          ids.add(block.id);
          await this.imClient.sendCustomMessage(replyTo, 'user_question', {
            msg_id: msgID,
            session_id: sessionID,
            request_id: requestId,
            tool_use_id: block.id,
            questions: block.input?.questions || [],
          }, {
            title: 'Claude 有问题',
            desc: '需要您的选择',
            ext: JSON.stringify({
              session_id: sessionID,
              push_type: 'tool_confirm',
              account_route: replyTo,
            }),
            ignoreBadge: true,
          }).catch(e => console.error('[Bridge] user_question:', e.message, e.stack));
        } else {
          await this._handleToolUseBlock(block, replyTo, msgID, streamBuffer, sessionID, cwd, workspaceRestricted, permissions, useControl, sendStreamEnd, requestId);
        }
      }
    }
  }

  async _handleToolUseBlock(block, replyTo, msgID, streamBuffer, sessionID, cwd, workspaceRestricted, permissions, useControl, sendStreamEnd = null, requestId = msgID) {
    const entry = this._activeProcesses.get(msgID);
    if (!this._canEmitTurn(msgID, entry)) return;
    await streamBuffer.flush();
    if (!this._canEmitTurn(msgID, entry)) return;
    this._advanceTextSegmentAfterTool(msgID, `tool_${block.name || 'unknown'}`);

    const inputSummary = summarizeToolInput(block.name, block.input || {});
    const resolvedPaths = this._resolvedToolPaths(block.name, block.input || {}, cwd);
    const policy = classifyToolPolicy(block.name, block.input || {}, cwd);
    const unmatchedPermission = this._takeUnmatchedPermissionRequest(entry, block.name, block.input || {});
    if (unmatchedPermission?.ambiguous) {
      await this._failPermissionCorrelation({
        entry,
        replyTo,
        msgID,
        sessionID,
        toolName: block.name,
        candidateCount: unmatchedPermission.candidateCount,
        exactCount: unmatchedPermission.exactCount,
        sendStreamEnd,
      });
      return;
    }
    if (!this._canEmitTurn(msgID, entry)) return;
    const appToolUseID = this._appToolUseID(
      msgID,
      block.id,
      unmatchedPermission?.requestId || ''
    );
    if (unmatchedPermission?.pending) {
      unmatchedPermission.pending.runtimeToolID = block.id;
    } else if (entry) {
      if (!Array.isArray(entry.unmatchedToolUses)) entry.unmatchedToolUses = [];
      entry.unmatchedToolUses.push({
        runtimeToolID: block.id,
        toolName: block.name,
        inputFingerprint: toolInputCorrelationFingerprint(block.input || {}),
      });
    }

    // Store tool meta for use in completion message
    entry?.toolMeta?.set(block.id, { toolName: block.name, input: block.input || {}, inputSummary, policy });
    if (entry) {
      entry.lastTool = {
        id: appToolUseID,
        name: block.name || '',
        state: 'started',
        inputSummary,
        resolvedPaths,
        at: Date.now(),
      };
    }
    logUploader.collect('INFO', '[ChatTrace] claude_tool_started', {
      tag: 'ChatTrace',
      request_id: requestId,
      session_id: sessionID,
      msg_id: msgID,
      tool_name: block.name || '',
      app_tool_use_id: appToolUseID,
      runtime_tool_id: block.id || '',
      tool_category: policy.toolCategory,
      risk_level: policy.riskLevel,
      use_control: !!useControl,
      flushSoon: true,
    });

    const buildPayload = () => {
      const payload = {
        msg_id: msgID,
        session_id: sessionID,
        request_id: requestId,
        tool: block.name,
        input: block.input,
        tool_use_id: appToolUseID,
        state: 'executing',
        tool_category: policy.toolCategory,
        risk_level: policy.riskLevel,
        approval_reason: policy.approvalReason,
      };
      if (resolvedPaths.length > 0) payload.resolved_paths = resolvedPaths;

      // Generate diff preview for Edit tool
      if (block.name === 'Edit' && block.input?.old_string != null && block.input?.new_string != null) {
        payload.diff = this._buildEditDiff(block.input.old_string, block.input.new_string);
      }

      // Generate content preview for Write tool
      if (block.name === 'Write' && block.input?.content) {
        payload.preview = block.input.content.slice(0, 500);
      }

      return payload;
    };

    const payload = buildPayload();
    if (entry) entry.lastTool = { ...(entry.lastTool || {}), inputSummary, state: 'executing', at: Date.now() };
    try {
      if (!this._canEmitTurn(msgID, entry)) return;
      await this.imClient.sendCustomMessage(replyTo, 'agent_tool', payload);
    } catch (e) {
      console.error('[Bridge] Failed to send agent_tool:', e.message, e.stack);
      throw e;
    }
  }

  _buildEditDiff(oldString, newString) {
    const oldLines = oldString.split('\n');
    const newLines = newString.split('\n');
    const diff = [];
    const maxLines = 80;
    let count = 0;
    for (let i = 0; i < oldLines.length && count < maxLines; i++, count++) {
      diff.push({ type: 'removed', content: oldLines[i].slice(0, 500), line: i + 1 });
    }
    for (let i = 0; i < newLines.length && count < maxLines + oldLines.length; i++, count++) {
      diff.push({ type: 'added', content: newLines[i].slice(0, 500), line: i + 1 });
    }
    return diff;
  }

  _handleUserEvent(event, replyTo, msgID, streamBuffer, sessionID, requestId = msgID) {
    const msg = event.message;
    if (!msg?.content) return;
    for (const block of msg.content) {
      if (block.type === 'tool_result') {
        const questionIds = this._askedQuestionIds.get(msgID);
        if (questionIds && questionIds.has(block.tool_use_id)) {
          questionIds.delete(block.tool_use_id);
          continue;
        }
        streamBuffer.flush();

        // Parse output: handle both string and array content formats
        let output;
        if (typeof block.content === 'string') {
          output = block.content;
        } else if (Array.isArray(block.content)) {
          output = block.content
            .filter(b => b.type === 'text')
            .map(b => b.text)
            .join('\n');
        } else {
          output = '';
        }

        const active = this._activeProcesses.get(msgID);
        this._removeUnmatchedToolUse(active, block.tool_use_id);
        const appToolUseID = this._appToolUseID(msgID, block.tool_use_id);
        const meta = active?.toolMeta?.get(block.tool_use_id);
        if (!meta) {
          this._advanceTextSegmentAfterTool(msgID, 'tool_result_without_start');
        }
        active?.toolMeta?.delete(block.tool_use_id);
        if (active) {
          noteToolResult(active.replyState, block.tool_use_id, !!block.is_error);
          active.lastToolResult = {
            id: appToolUseID,
            isError: !!block.is_error,
            at: Date.now(),
          };
          active.lastTool = {
            id: appToolUseID,
            name: meta?.toolName || active.lastTool?.name || '',
            state: block.is_error ? 'failed' : 'completed',
            inputSummary: meta?.inputSummary || active.lastTool?.inputSummary || '',
            at: Date.now(),
          };
        }

        const payload = {
          msg_id: msgID,
          session_id: sessionID,
          request_id: requestId,
          tool_use_id: appToolUseID,
          state: block.is_error ? 'failed' : 'completed',
          output: output.slice(0, 4000),
        };

        // Include tool name and input for fallback (if executing message was lost)
        if (meta) {
          payload.tool = meta.toolName;
          payload.input = meta.input;

          // Extract summary: first non-empty line of output
          const firstLine = output.split('\n').find(l => l.trim()) || '';
          if (firstLine) {
            payload.summary = firstLine.slice(0, 200);
          }

          // For Read tool, send file content preview
          if (meta.toolName === 'Read' && output) {
            payload.preview = output.slice(0, 500);
          }
        }

        this.imClient.sendCustomMessage(replyTo, 'agent_tool', payload)
          .catch(e => console.error('[Bridge] Failed to send tool_result:', e.message, e.stack));
      }
    }
  }

  _handleResultEvent(event, streamBuffer, onSessionTitle, msgID, sendStreamEnd = null, requestId = msgID, sessionID = '') {
    const resultText = typeof event.result === 'string' ? event.result : '';
    const entry = msgID ? this._activeProcesses.get(msgID) : null;
    const hasStreamedText = typeof streamBuffer.hasReceivedContent === 'function'
      ? streamBuffer.hasReceivedContent()
      : false;
    const resultIsError = isClaudeResultError(resultText);
    if (resultText && !hasStreamedText) {
      if (resultIsError) {
        const error = normalizeClaudeError(resultText);
        console.warn('[Bridge] Claude result contains API error:', redactDiagnosticText(resultText).slice(0, 200));
        if (sendStreamEnd) {
          sendStreamEnd({ exit_code: 1, error }).catch(() => {});
        }
      } else {
        console.warn('[Bridge] No assistant text event before result; using result as reply fallback');
        this._appendStreamText(streamBuffer, msgID, resultText);
        if (entry) {
          entry.textSinceLastTool = true;
          noteAssistantText(entry.replyState, resultText);
        }
      }
    } else if (resultText && !resultIsError && entry?.textSinceLastTool === false) {
      // Claude sometimes updates the session title from `result` but does not
      // emit a final assistant text block after the last tool. Without this,
      // the App shows completed tool cards but no final summary bubble.
      console.warn('[Bridge] No assistant text after last tool; appending result as final reply fallback');
      this._appendStreamText(streamBuffer, msgID, resultText);
      entry.textSinceLastTool = true;
      noteAssistantText(entry.replyState, resultText);
    }
    streamBuffer.flush();
    streamBuffer.end();
    // Close stdin so Claude exits instead of waiting for more stream-json input
    if (msgID) {
      if (entry && resultText && !resultIsError) {
        entry.finalResultText = resultText;
        noteFinalResult(entry.replyState, resultText);
      }
      if (typeof entry?.endStdin === 'function') {
        entry.endStdin('protocol_terminal');
      } else if (entry?.proc?.stdin?.writable) {
        entry.stdinCloseReason = entry.stdinCloseReason || 'protocol_terminal';
        try { entry.proc.stdin.end(); } catch {}
      }
    }
    console.log('[Bridge] Completed bytes:', Buffer.byteLength(resultText));
    if (onSessionTitle && resultText && !resultIsError) {
      const firstLine = resultText.split('\n').find(l => l.trim()) || '';
      const title = firstLine.slice(0, 80).trim();
      if (title) onSessionTitle(title);
    }
    if (resultIsError) {
      logUploader.collect('ERROR', '[ChatTrace] claude result error', {
        tag: 'ChatTrace',
        request_id: requestId,
        session_id: sessionID,
        msg_id: msgID,
        error: resultText.slice(0, 500),
        critical: true,
        flushSoon: true,
      });
    }
  }

  _handleErrorEvent(event, replyTo, msgID, sessionID, streamBuffer, sendStreamEnd = null, requestId = msgID) {
    streamBuffer.flush();
    streamBuffer.end();
    const rawError = event.error || event.message || 'Unknown error';
    const payload = { exit_code: 1, error: redactDiagnosticText(normalizeClaudeError(rawError)) };
    if (sendStreamEnd) {
      sendStreamEnd(payload).catch(() => {});
    } else {
      const enrichedPayload = enrichStreamEndPayload(payload, this._activeProcesses.get(msgID));
      this.imClient.sendCustomMessage(replyTo, 'stream_end', {
        msg_id: msgID,
        session_id: sessionID,
        request_id: requestId,
        ...enrichedPayload,
      }, streamEndPushOptions(enrichedPayload, sessionID, replyTo)).catch(() => {});
    }
    logUploader.collect('ERROR', '[ChatTrace] claude error event', {
      tag: 'ChatTrace',
      request_id: requestId,
      session_id: sessionID,
      msg_id: msgID,
      error: payload.error,
      error_raw: redactDiagnosticText(rawError),
    });
    console.error('[Bridge] Claude error:', redactDiagnosticText(rawError));
  }
}

module.exports = {
  ClaudeBridge,
  __internal: {
    collectClaudeEnvDiagnostics,
    claudeRouteDiagnostics,
    classifyToolPolicy,
    diagnosticFields,
    diagnosticSuffix,
    enrichStreamEndPayload,
    firstOutputTimeoutMs,
    formatClaudeRouteDiagnostics,
    killProcessGroup,
    normalizeBridgePermissions,
    resolveClaudeCommand,
    resolveCommandPath,
    redactDiagnosticText,
    safeExecFile,
    summarizeToolInput,
    inferBashMaxRuntimeMs,
    toolIdleTimeoutMsForEntry,
  },
  __testing: {
    createReplyState,
    noteAssistantText,
    noteToolUse,
    noteToolResult,
    noteFinalResult,
    missingPostToolFinal,
    finalTextForClose,
    MISSING_FINAL_AFTER_TOOL_TEXT,
  },
};
