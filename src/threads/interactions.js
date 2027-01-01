const { createHash } = require('crypto');
const { validId } = require('./directory');
const { fail, requireValue } = require('./thread-error');

const effects = new Map([
  ['allowOnce', 'allow_once'], ['allowForSession', 'allow_session'], ['allowAlways', 'allow_always'],
  ['allow_once', 'allow_once'], ['allow_session', 'allow_session'], ['allow_always', 'allow_always'],
  ['deny', 'deny'], ['cancel', 'cancel'],
]);

function project(client, raw, activeTurnId) {
  const { interaction: value, requestId, request } = raw;
  const params = request?.params || {};
  const turnId = params.turnId || raw.turnId || activeTurnId;
  const method = request?.method;
  const id = createHash('sha256').update(JSON.stringify([
    client.epoch, raw.threadId, turnId, requestId, method, value, params,
  ])).digest('hex');
  let safe = validId(turnId) && client.clean(turnId) === turnId && (validId(requestId) || Number.isSafeInteger(requestId));
  function display(input) {
    if (input == null) return '';
    const text = client.clean(input);
    if (input !== text || text.length > 8000) safe = false;
    return text.slice(0, 8000);
  }
  // Include hidden fields in the safety decision, never in the public card.
  JSON.stringify(raw, (key, field) => {
    if ((['secret', 'isSecret', 'truncated', 'codexhostTruncated'].includes(key) && field) ||
        (typeof field === 'string' && client.clean(field) !== field)) safe = false;
    return field;
  });
  const subject = value.subject || {};
  const command = params.command || subject.command;
  const card = {
    interaction_id: id, turn_id: client.clean(turnId) || null, kind: value.type,
    title: display(value.title), description: display(value.description),
    command: display(Array.isArray(command) ? command.join(' ') : command),
    cwd: display(params.cwd || subject.cwd),
    actions: (value.actions || []).map(a => ({
      id: display(a.id), label: display(a.label), effect: a.id === 'cancel' ? 'cancel' : effects.get(a.effect) || 'other',
    })),
    questions: (value.questions || []).map(q => ({
      id: display(q.id), header: display(q.header || value.title), question: display(q.prompt || q.question),
      multi_select: q.multiple === true || q.multiSelect === true,
      options: (q.options || []).map(o => ({
        label: display(typeof o === 'string' ? o : o.label), description: display(o.description),
      })),
    })),
  };
  const choices = value.type === 'approval' ? card.actions : card.questions;
  if (!choices.length || new Set(choices.map(a => a.id)).size !== choices.length ||
      choices.some(a => !a.id || !(a.label || a.question))) safe = false;
  if (method === 'item/commandExecution/requestApproval' && !card.command) safe = false;
  if (value.type === 'approval' && !['item/commandExecution/requestApproval',
    'item/fileChange/requestApproval', 'mcpServer/elicitation/request'].includes(method)) safe = false;
  if (card.questions.some(q => q.options.some(o => !o.label) ||
      new Set(q.options.map(o => o.label)).size !== q.options.length)) safe = false;
  if (method === 'item/fileChange/requestApproval') {
    const file = params.path || params.grantRoot || subject.path;
    if (file) card.description = [card.description, display(file)].filter(Boolean).join('\n');
    else safe = false;
  }
  if (Buffer.byteLength(JSON.stringify(card)) > 48000) {
    safe = false;
    card.questions = [];
    card.actions = [];
  }
  card.answerable = safe;
  card.blocked_reason = safe ? null : 'requires_host';
  return { card, raw };
}

function controls(client, snapshot) {
  return snapshot.interactions.filter(i => i?.threadId === snapshot.thread.id &&
    ['approval', 'question'].includes(i.interaction?.type) &&
    (!i.request?.params?.turnId || !snapshot.activeTurnId || i.request.params.turnId === snapshot.activeTurnId))
    .map(i => project(client, i, snapshot.activeTurnId));
}

function response({ card, raw }, actionId, answers) {
  if (!card.answerable) fail('UNSUPPORTED');
  if (card.kind === 'question') {
    requireValue(actionId == null && answers && typeof answers === 'object' && !Array.isArray(answers) &&
      Object.keys(answers).every(k => card.questions.some(q => q.id === k)));
    const entries = [];
    for (const [index, q] of card.questions.entries()) {
      const values = answers[q.id];
      const source = raw.interaction.questions[index];
      if (source.optional && values == null) continue;
      requireValue(Array.isArray(values) && values.length && (q.multi_select || values.length === 1));
      requireValue(values.every(v => typeof v === 'string' && v.trim() &&
        (!q.options.length || source.allowOther || q.options.some(o => o.label === v))));
      entries.push([q.id, { answers: values }]);
    }
    return { answers: Object.fromEntries(entries) };
  }
  const choice = card.actions.find(a => a.id === actionId);
  requireValue(choice && answers == null);
  const { method, params } = raw.request || {};
  if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method))
    return { decision: actionId };
  if (method !== 'mcpServer/elicitation/request') fail('UNSUPPORTED');
  if (params?.requestedSchema?.properties?.actionId) return { action: 'accept', content: { actionId } };
  if (choice.effect === 'deny') return { action: 'decline' };
  if (choice.effect === 'cancel') return { action: 'cancel' };
  if (choice.effect === 'allow_once') return { action: 'accept', content: {} };
  if (['allow_session', 'allow_always'].includes(choice.effect))
    return { action: 'accept', content: {}, _meta: { persist: choice.effect === 'allow_session' ? 'session' : 'always' } };
  fail('UNSUPPORTED');
}

module.exports = { controls, response };
