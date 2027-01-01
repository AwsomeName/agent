const path = require('path');
const fs = require('fs');
const { resolveRemoteWorkspace } = require('../workspace-discovery');
const { UUID, failure } = require('./wire');

function check(value) {
  if (!value) throw failure('BAD_REQUEST');
}

function string(value) {
  check(typeof value === 'string' && value.trim());
  return value;
}

function sendArgs(body) {
  if (['images', 'attachments', 'files', 'image', 'attachment'].some(key =>
    Array.isArray(body[key]) ? body[key].length : body[key] != null)) throw failure('UNSUPPORTED');
  const { thread_id, new_thread, confirm_takeover, client_message_id } = body;
  check(UUID.test(string(client_message_id)));
  check(confirm_takeover === undefined || typeof confirm_takeover === 'boolean');
  const args = {
    threadId: thread_id,
    clientMessageId: client_message_id,
    text: string(body.text),
    confirmTakeover: confirm_takeover === true,
  };
  if (thread_id === null) {
    check(new_thread && !args.confirmTakeover);
    args.newThread = {
      ai: string(new_thread.ai),
      model: new_thread.model == null ? null : string(new_thread.model),
      permission_mode: new_thread.permission_mode == null ? null : string(new_thread.permission_mode),
    };
  } else {
    string(thread_id);
    check(new_thread == null);
  }
  return args;
}

async function workspace(value, options) {
  string(value);
  check(path.isAbsolute(value) || value === '~' || value.startsWith('~/'));
  const resolved = await resolveRemoteWorkspace(value, options);
  if (!resolved.ok) throw failure('WORKSPACE_DENIED');
  try {
    await (options.fsPromises || fs.promises).access(resolved.workspacePath, fs.constants.R_OK | fs.constants.X_OK);
  } catch { throw failure('WORKSPACE_DENIED'); }
  return resolved.workspacePath;
}

async function argumentsFor(op, body, options) {
  const args = { workspacePath: await workspace(body.workspace_path, options) };
  if (op === 'options') return args;
  if (op === 'list') {
    const limit = body.limit === undefined ? 30 : body.limit;
    check(Number.isInteger(limit) && limit > 0 && limit <= 50);
    if (body.cursor != null) string(body.cursor);
    return { ...args, cursor: body.cursor, limit };
  }
  if (op === 'send') return { ...args, ...sendArgs(body) };
  args.threadId = string(body.thread_id);
  if (op === 'interrupt' || op === 'item') args.turnId = string(body.turn_id);
  if (op === 'history') args.cursor = string(body.cursor);
  if (op === 'rename') args.title = string(body.title);
  if (op === 'item') {
    args.itemId = string(body.item_id);
    check(Number.isSafeInteger(body.offset) && body.offset >= 0);
    args.offset = body.offset;
  }
  if (op === 'respond') {
    args.interactionId = string(body.interaction_id);
    if (body.action_id != null) {
      check(body.answers == null);
      args.actionId = string(body.action_id);
    } else {
      const { answers } = body;
      check(answers && typeof answers === 'object' && !Array.isArray(answers) && Object.keys(answers).length);
      for (const [id, values] of Object.entries(answers)) {
        check(id.trim() && Array.isArray(values) && values.every(v => typeof v === 'string'));
      }
      args.answers = answers;
    }
  }
  return args;
}

module.exports = { argumentsFor, string, workspace };
