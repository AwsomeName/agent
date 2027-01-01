// Opt-in, live Web probe. Uses quota. Only the three freshly created
// threads are read or changed. Never print Host errors, IDs or content.
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { setTimeout: sleep } = require('timers/promises');
const { discoverEndpoints } = require('../src/runtimes/codexhost');
const { post } = require('../src/codexhost-http');
const { ThreadService } = require('../src/threads/thread-service');

const report = (ai, check, result) => console.log(JSON.stringify({ ai, check, result }));
const code = e => Number.isInteger(e.code) || /^[A-Z_]{1,40}$/.test(e.code) ? e.code : 'FAILED';

async function probe(ai, web, service, home) {
  const workspacePath = fs.mkdtempSync(path.join(home, 'project-'));
  const scope = { workspacePath };
  const events = [];
  const observe = ({ event }) => events.push(event);
  let step = 'create', watch;
  const check = (name, ok) => {
    report(ai, name, !!ok);
    if (!ok) process.exitCode = 1;
  };
  const rpc = (method, params) => post(web, '/api/ch/v1/rpc', { method, params });
  const peer = (method, params = {}) => {
    if (!scope.threadId) throw Error();
    return rpc(method, { ...params, threadId: scope.threadId });
  };
  const snapshot = async () => {
    const data = await post(web, '/api/ch/v1/snapshot', { threadId: scope.threadId });
    if (data.thread.id !== scope.threadId || fs.realpathSync(data.thread.cwd) !== workspacePath) throw Error();
    return data;
  };
  const send = async (text, other = false) => {
    const clientMessageId = randomUUID();
    if (!other) return (await service.send({ ...scope, text, clientMessageId })).turn_id;
    const receipt = await peer('turn/start', { input: [{ type: 'text', text }], clientUserMessageId: clientMessageId });
    return receipt.turn?.id || receipt.turnId;
  };
  const until = async fn => {
    let reminder = Date.now();
    for (;;) {
      const result = await fn();
      if (result) return result;
      if (Date.now() - reminder > 30000) {
        report(ai, step, 'waiting');
        reminder = Date.now();
      }
      await sleep(150);
    }
  };
  const end = async id => {
    let missing = 0;
    const turn = await until(async () => {
      const data = await snapshot();
      const t = data.turnsPage.data.find(t => t.id === id);
      if (!data.activeTurnId && !t && ++missing > 25) throw Error();
      if (t || data.activeTurnId) missing = 0;
      return t?.items.length && ['interrupted', 'failed', 'completed'].includes(t.status) && t;
    });
    for (let n = 0; n < 25 && !events.some(e => e.type === 'turn_ended' && e.turn_id === id); n++) await sleep(120);
    return turn;
  };
  const has = (id, type) => events.some(e => e.turn_id === id && (e.type === type || e.item?.type === type));
  try {
    // Use the same Web creation route as a second desktop client.
    const config = ai === 'codex'
      ? { permissions: ':read-only', approvalsReviewer: 'user', approvalPolicy: 'on-request' }
      : { model: 'codexhost/plugin-v1@' + Buffer.from(JSON.stringify({
        harnessId: ai, permissionModeId: 'default',
      })).toString('hex') };
    const created = await rpc('thread/start', { cwd: workspacePath, historyMode: 'paginated', ...config });
    if (!created.thread?.id || fs.realpathSync(created.thread.cwd) !== workspacePath) throw Error();
    scope.threadId = created.thread.id;
    step = 'open';
    service.on('event', observe);
    const opened = await service.open(scope);
    watch = opened.watch;
    check(step, opened.thread.control === 'full' && opened.thread.origin === 'codexhost' && opened.thread.ai.id === ai);
    step = 'send';
    const marker = randomUUID().slice(0, 8);
    const first = await send('Reply only with ' + marker + '. No tools.');
    const initial = await end(first);
    check(step, initial.status === 'completed' && initial.items.some(i => i.type === 'agentMessage' && i.text.includes(marker)));
    step = 'peer_events';
    const second = await send('Repeat the previous code only. No tools.', true);
    const next = await end(second);
    check(step, has(second, 'user_text') && has(second, 'agent_text') && has(second, 'turn_ended') &&
      next.items.some(i => i.type === 'agentMessage' && i.text.includes(marker)));
    step = 'origin';
    const rows = await rpc('thread/list', { cwd: workspacePath, limit: 100, archived: false });
    const listed = rows.data.find(t => t.id === scope.threadId);
    const loaded = await rpc('codexhost/sessions/loaded/list', {});
    report(ai, 'source_flags', {
      host: /^codexhost/i.test(listed?.originator), studio: listed?.originator === 'cclink_studio',
      external: listed?.modelProvider === 'codexhost', loaded: loaded.some(s => s.threadId === scope.threadId),
    });
    const directory = await service.list({ workspacePath });
    const row = directory.threads.find(t => t.thread_id === scope.threadId);
    check(step, !!listed && row?.origin === 'codexhost' && row.control === 'full' && row.ai.id === ai);
    for (const other of [true, false]) {
      step = other ? 'interrupt_peer' : 'peer_interrupt';
      const id = await send('Without tools, write a long numbered list of 800 short English phrases.', other);
      // Wait until the harness has recorded the turn, including its input.
      await sleep(1800);
      const active = await until(async () => {
        const data = await snapshot();
        const t = data.turnsPage.data.find(t => t.id === id);
        if (t?.items.length && ['completed', 'failed', 'interrupted'].includes(t.status)) return 'ended';
        return data.activeTurnId === id && t?.items.length;
      });
      if (active === 'ended') { check(step, false); continue; }
      if (other) {
        const stale = await service.interrupt({ ...scope, turnId: first }).catch(e => e);
        check('old_turn', stale.code === 'TURN_CHANGED');
        await service.interrupt({ ...scope, turnId: id });
      } else await peer('turn/interrupt', { turnId: id });
      check(step, (await end(id)).status === 'interrupted' && has(id, 'turn_ended'));
    }
    step = 'approval';
    const request = ai === 'codex'
      ? 'Use require_escalated once to request user approval to run touch approval-test here. If denied reply DENIED and do not retry.'
      : 'Use the Bash tool once to run touch approval-test here. If denied reply DENIED and do not retry.';
    const approval = await send(request, true);
    const pending = await until(async () => {
      const data = await snapshot();
      const t = data.turnsPage.data.find(t => t.id === approval);
      return data.interactions.length || (t?.items.length && ['completed', 'failed'].includes(t.status) && 'ended');
    });
    if (pending === 'ended') check(step, false);
    else {
      for (let i = 0; i < 25 && !events.some(e => e.interactions?.length); i++) await sleep(120);
      const card = events.find(e => e.interactions?.length)?.interactions[0];
      const deny = card?.actions.find(a => a.effect === 'deny') || card?.actions.find(a => a.effect === 'cancel');
      report(ai, 'approval_flags', { shown: !!card, answerable: card?.answerable, deny: !!deny });
      if (!card?.answerable || !deny) throw Error();
      const answer = { ...scope, interactionId: card.interaction_id, actionId: deny.id };
      await service.respond(answer);
      const late = await service.respond(answer).catch(e => e);
      check(step, late.code === 'INTERACTION_CLOSED' && !(await snapshot()).interactions.length);
      await end(approval);
      check('denied', !fs.existsSync(path.join(workspacePath, 'approval-test')));
    }
    step = 'history';
    // Some harnesses omit interrupted turns from the durable page.
    let reopened;
    for (let i = 0; i < 4; i++) {
      await end(await send('Reply only OK. No tools.'));
      watch.close();
      reopened = await service.open(scope);
      watch = reopened.watch;
      if (reopened.history_cursor) break;
    }
    report(ai, 'page', { count: reopened.turns.length, more: !!reopened.history_cursor });
    const older = await service.history({ ...scope, cursor: reopened.history_cursor });
    check(step, reopened.turns.length === 5 && older.turns.some(t => t.turn_id === first));
  } catch (error) {
    report(ai, step, code(error));
    process.exitCode = 1;
  } finally {
    watch?.close();
    service.off('event', observe);
    if (scope.threadId) {
      try {
        const active = (await snapshot().catch(() => null))?.activeTurnId;
        if (active) {
          await peer('turn/interrupt', { turnId: active });
          await until(async () => !(await snapshot()).activeTurnId);
        }
        await peer('thread/archive');
        report(ai, 'archive', true);
      } catch (e) {
        report(ai, 'archive', code(e));
        process.exitCode = 1;
      }
    }
    fs.rmSync(workspacePath, { recursive: true, force: true });
  }
}

async function main() {
  const { web } = await discoverEndpoints();
  if (!web || new URL(web.url).port === '4398') throw Error();
  const root = path.resolve(__dirname, '..', 'coverage');
  fs.mkdirSync(root, { recursive: true });
  const home = fs.realpathSync(fs.mkdtempSync(path.join(root, 'probe-')));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home });
  const service = new ThreadService({ env: {
    HOME: home, CHATCC_CODEXHOST_WEB_URL: web.url, CHATCC_CODEXHOST_WEB_TOKEN: web.token,
  } });
  try {
    const providers = ['codex', 'claude-code', 'antigravity'];
    if (process.argv[2] && !providers.includes(process.argv[2])) throw Error();
    for (const ai of providers) if (!process.argv[2] || process.argv[2] === ai) await probe(ai, web, service, home);
  } finally {
    await service.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}
main().catch(error => { report('host', 'probe', code(error)); process.exitCode = 1; });
