const { textHasVisibleContent } = require('./claude-adapter');

const CODEX_EVENT_TYPES = Object.freeze({
  THREAD_STARTED: 'thread.started',
  TURN_STARTED: 'turn.started',
  ITEM_STARTED: 'item.started',
  ITEM_COMPLETED: 'item.completed',
  TURN_COMPLETED: 'turn.completed',
  TURN_FAILED: 'turn.failed',
  ERROR: 'error',
});

const NO_FINAL_TEXT_MESSAGE = 'Codex 本次运行已结束，但没有返回可见的最终正文。请查看命令/文件卡片或 Agent 日志中的 Codex JSONL 事件。';

function stringifyErrorMessage(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value.message === 'string') return value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parsePossiblyJsonError(message) {
  const raw = stringifyErrorMessage(message).trim();
  if (!raw) return 'Unknown Codex error';
  try {
    const parsed = JSON.parse(raw);
    return parsed?.error?.message || parsed?.message || raw;
  } catch {
    return raw;
  }
}

function trimText(text, max = 4000) {
  const raw = String(text || '');
  if (raw.length <= max) return raw;
  return raw.slice(-max);
}

function normalizeCommandItem(item = {}) {
  return {
    id: String(item.id || ''),
    command: String(item.command || ''),
    output: String(item.aggregated_output || ''),
    exit_code: item.exit_code ?? null,
    status: String(item.status || ''),
  };
}

function normalizeFileChangeItem(item = {}) {
  return {
    id: String(item.id || ''),
    status: String(item.status || ''),
    changes: Array.isArray(item.changes)
      ? item.changes.map(change => ({
        path: String(change?.path || ''),
        kind: String(change?.kind || ''),
      }))
      : [],
  };
}

class CodexJsonlParser {
  constructor(options = {}) {
    this.onUsageEvent = options.onUsageEvent;
    this.runtime = options.runtime || 'codex';
    this.runtimeVersion = options.runtimeVersion || '';
    this.model = options.model || '';
    this.runtimeSessionId = '';
    this.textParts = [];
    this.sawVisibleText = false;
    this.sawTurnStarted = false;
    this.terminal = false;
    this.endPayload = null;
    this.errors = [];
    this.parseErrors = [];
    this.stderrTail = '';
  }

  consumeLine(line) {
    const rawLine = String(line || '');
    if (!rawLine.trim()) return [];
    let event;
    try {
      event = JSON.parse(rawLine);
    } catch (error) {
      const parseError = {
        line: rawLine,
        message: error.message,
      };
      this.parseErrors.push(parseError);
      return [{
        type: 'parse_error',
        message: `Failed to parse Codex JSONL: ${error.message}`,
        line: rawLine,
      }];
    }
    return this.consumeEvent(event);
  }

  consumeEvent(event = {}) {
    // Observe before any UI/network adaptation; usage must survive disconnects.
    try { this.onUsageEvent?.(event); } catch {}
    const type = String(event.type || '');
    const item = event.item || {};
    const actions = [];

    switch (type) {
      case CODEX_EVENT_TYPES.THREAD_STARTED:
        this.runtimeSessionId = String(event.thread_id || '');
        actions.push({
          type: 'runtime_session',
          runtime: this.runtime,
          runtime_session_id: this.runtimeSessionId,
        });
        break;

      case CODEX_EVENT_TYPES.TURN_STARTED:
        this.sawTurnStarted = true;
        actions.push({ type: 'stream_start' });
        break;

      case CODEX_EVENT_TYPES.ITEM_STARTED:
        if (item.type === 'command_execution') {
          actions.push({ type: 'command_started', item: normalizeCommandItem(item) });
        } else if (item.type === 'file_change') {
          actions.push({ type: 'file_change_started', item: normalizeFileChangeItem(item) });
        } else {
          actions.push({
            type: 'diagnostic',
            code: 'CODEX_ITEM_STARTED',
            item_type: String(item.type || ''),
            item_id: String(item.id || ''),
          });
        }
        break;

      case CODEX_EVENT_TYPES.ITEM_COMPLETED:
        if (item.type === 'agent_message') {
          const text = String(item.text || '');
          if (textHasVisibleContent(text)) {
            this.sawVisibleText = true;
            this.textParts.push(text);
            actions.push({
              type: 'agent_text',
              item_id: String(item.id || ''),
              text,
            });
          } else {
            actions.push({
              type: 'diagnostic',
              code: 'CODEX_EMPTY_AGENT_MESSAGE',
              item_id: String(item.id || ''),
            });
          }
        } else if (item.type === 'command_execution') {
          const normalized = normalizeCommandItem(item);
          actions.push({
            type: normalized.status === 'failed' || (typeof normalized.exit_code === 'number' && normalized.exit_code !== 0)
              ? 'command_failed'
              : 'command_completed',
            item: normalized,
          });
        } else if (item.type === 'file_change') {
          actions.push({ type: 'file_change_completed', item: normalizeFileChangeItem(item) });
        } else {
          actions.push({
            type: 'diagnostic',
            code: 'CODEX_ITEM_COMPLETED',
            item_type: String(item.type || ''),
            item_id: String(item.id || ''),
          });
        }
        break;

      case CODEX_EVENT_TYPES.ERROR: {
        const error = parsePossiblyJsonError(event.message || event.error);
        this.errors.push(error);
        actions.push({
          type: 'runtime_error',
          error,
          raw_error: stringifyErrorMessage(event.message || event.error),
        });
        break;
      }

      case CODEX_EVENT_TYPES.TURN_FAILED: {
        const error = parsePossiblyJsonError(event.error || event.message || this.errors[this.errors.length - 1]);
        this.errors.push(error);
        this.terminal = true;
        this.endPayload = this._streamEndPayload({
          exitCode: 1,
          finalState: 'runtime_error',
          error,
        });
        actions.push({ type: 'stream_end', payload: this.endPayload });
        break;
      }

      case CODEX_EVENT_TYPES.TURN_COMPLETED:
        this.terminal = true;
        if (!this.sawVisibleText) {
          actions.push({
            type: 'agent_text',
            text: NO_FINAL_TEXT_MESSAGE,
            diagnostic: true,
            code: 'CODEX_NO_FINAL_TEXT',
          });
        }
        this.endPayload = this._streamEndPayload({
          exitCode: 0,
          finalState: this.sawVisibleText ? 'final_text' : 'no_final_text',
          usage: event.usage || {},
        });
        actions.push({ type: 'stream_end', payload: this.endPayload });
        break;

      default:
        actions.push({
          type: 'unknown_event',
          event_type: type,
          event,
        });
        break;
    }

    return actions;
  }

  finish(options = {}) {
    this.stderrTail = trimText(options.stderrTail || this.stderrTail);
    if (this.terminal && this.endPayload) return [];

    const exitCode = options.exitCode;
    const timedOut = !!options.timedOut;
    const cancelled = !!options.cancelled;
    let error = '';
    let finalState = '';
    let code = '';

    if (timedOut) {
      code = 'CODEX_TIMEOUT';
      finalState = 'timeout';
      error = 'Codex 运行超时，已中止本次回复。';
    } else if (cancelled) {
      code = 'CODEX_CANCELLED';
      finalState = 'cancelled';
      error = 'Codex 本次回复已取消。';
    } else if (this.parseErrors.length > 0) {
      code = 'CODEX_JSONL_PARSE_ERROR';
      finalState = 'parse_error';
      error = this.parseErrors[0].message || 'Codex JSONL parse error';
    } else if (typeof exitCode === 'number' && exitCode !== 0) {
      code = 'CODEX_PROCESS_EXIT';
      finalState = 'process_error';
      error = this.errors[this.errors.length - 1]
        || this.stderrTail
        || `Codex process exited with code ${exitCode}`;
    } else {
      code = 'CODEX_MISSING_TURN_COMPLETED';
      finalState = 'missing_turn_completed';
      error = 'Codex 进程结束，但没有收到 turn.completed 或 turn.failed。';
    }

    this.terminal = true;
    this.endPayload = this._streamEndPayload({
      exitCode: 1,
      finalState,
      error,
      code,
    });

    return [
      { type: 'runtime_error', error, code },
      { type: 'stream_end', payload: this.endPayload },
    ];
  }

  _streamEndPayload({ exitCode, finalState, error = '', code = '', usage = {} }) {
    return {
      exit_code: exitCode,
      runtime: this.runtime,
      runtime_session_id: this.runtimeSessionId || '',
      runtime_version: this.runtimeVersion || '',
      model: this.model || '',
      final_state: finalState,
      final_text: this.sawVisibleText ? this.textParts.join('\n') : '',
      error,
      code,
      usage,
      stderr_tail: error ? this.stderrTail : '',
    };
  }
}

module.exports = {
  CODEX_EVENT_TYPES,
  NO_FINAL_TEXT_MESSAGE,
  CodexJsonlParser,
  parsePossiblyJsonError,
  normalizeCommandItem,
  normalizeFileChangeItem,
};
