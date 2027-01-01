const { labels, validId, owners, verify } = require('./directory');
const { fail, requireValue } = require('./thread-error');

async function plugins(client) {
  const result = await client.rpc('codexhost/harness/plugins/list');
  requireValue(Array.isArray(result?.plugins), 'HOST_UNSUPPORTED');
  const providers = new Map([['codex', 'Codex']]);
  for (const p of result.plugins) {
    if (p.kind === 'usage' || !validId(p.id) || client.clean(p.id) !== p.id) continue;
    providers.set(p.id, labels[p.id] || client.clean(p.name || p.id));
  }
  return providers;
}

function modelKey(ref) {
  if (!ref) return null;
  return ref.serviceTier ? JSON.stringify([ref.id, ref.serviceTier]) : ref.id;
}

async function inspect(client, id, label) {
  const result = await client.rpc('codexhost/harness/inspect', { harnessId: id });
  const ready = result?.status === 'ready';
  const catalog = result?.catalog;
  const permissions = result?.permissionModes;
  const refs = new Map();
  const models = [];
  for (const model of catalog?.models || []) {
    const key = modelKey(model.ref);
    if (!validId(key) || client.clean(key) !== key) continue;
    refs.set(key, model.ref);
    models.push({ id: key, label: client.clean(model.label || key) });
  }
  const modes = (permissions?.modes || []).filter(m => validId(m.id) && client.clean(m.id) === m.id)
    .map(m => ({ id: m.id, label: client.clean(m.label || m.id) }));
  return {
    refs,
    ai: {
      id, label, ready, reason: ready ? null : 'not_ready', models,
      default_model: client.clean(modelKey(catalog?.defaultModel)) || null,
      permission_modes: modes, default_permission_mode: client.clean(permissions?.defaultModeId) || null,
    },
  };
}

async function options(client) {
  const catalog = [...await plugins(client)];
  const ais = [];
  for (let i = 0; i < catalog.length; i += 4) {
    const group = await Promise.all(catalog.slice(i, i + 4).map(async ([id, label]) => {
      try {
        return (await inspect(client, id, label)).ai;
      } catch (error) {
        if (error.code === 'HOST_UNSUPPORTED') throw error;
        return { id, label, ready: false, reason: 'unavailable', models: [], default_model: null,
          permission_modes: [], default_permission_mode: null };
      }
    }));
    ais.push(...group);
  }
  return { ais };
}

async function create(client, cwd, spec) {
  requireValue(validId(spec?.ai));
  const { ai: id, model, permission_mode: mode } = spec;
  const providers = await plugins(client);
  if (!providers.has(id)) fail('UNSUPPORTED');
  const { refs, ai } = await inspect(client, id, providers.get(id));
  if (!ai.ready || (model != null && !refs.has(model)) ||
      (mode != null && !ai.permission_modes.some(m => m.id === mode))) fail('UNSUPPORTED');
  const params = { cwd, historyMode: 'paginated' };
  if (id === 'codex') {
    if (model != null) params.model = refs.get(model);
    if (mode != null) params.permissions = mode;
  } else {
    const route = { harnessId: id, model: refs.get(model), permissionModeId: mode ?? undefined };
    params.model = 'codexhost/plugin-v1@' + Buffer.from(JSON.stringify(route)).toString('hex');
  }
  const result = await client.rpc('thread/start', params, true);
  const threadId = result?.thread?.id;
  try {
    requireValue(validId(threadId) && client.clean(threadId) === threadId);
    verify(result.thread, threadId, cwd);
    requireValue((await owners(client, [threadId])).get(threadId) === id);
  } catch { fail('OUTCOME_UNKNOWN'); }
  return threadId;
}

module.exports = { options, create };
