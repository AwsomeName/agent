const http = require('http');
const { randomUUID } = require('crypto');
const { CCLinkStudioRemoteRuntime, createCCLinkStudioRemoteServer } = require('../src/cclink-studio-remote');
const { RuntimeRegistry } = require('../src/runtime-registry');
const { createRuntime } = require('../src/runtimes');
const { discoverCodexHost } = require('../src/runtimes/codexhost');

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

function control(url, client, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url + '/cclink-studio/v1/runtime/control', {
      method: 'POST', agent: false,
      headers: { authorization: 'Bearer ' + client, 'content-type': 'application/json' },
    }, res => {
      let text = '';
      res.on('data', part => { text += part; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('Studio streams change-only notifications and routes controls to the same principal and request', async () => {
  const cursor = { epoch: randomUUID(), sequence: 0 };
  const threadId = 'thread';
  const turnId = 'turn';
  const requests = [];
  let channel;
  let step = 0;
  let submitted = false;
  const text = 'ready\n' + '\x01"😀'.repeat(4200);
  function notify(method) {
    channel.write(JSON.stringify({ type: 'changed', threadId, cursor, method }) + '\n');
  }
  const host = http.createServer(async (req, res) => {
    if (req.url.endsWith('/events')) {
      channel = res;
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ type: 'hello', version: 1, cursor, reset: true }) + '\n');
      return;
    }
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    const reply = result => res.end(JSON.stringify({ result }));
    if (body.method === 'thread/resume') return reply({ thread: { id: threadId } });
    if (body.method === 'turn/start') {
      submitted = true;
      notify('item/agentMessage/delta');
      return reply({ turn: { id: turnId } });
    }
    if (req.url.endsWith('/snapshot')) {
      const interactions = step === 1 ? [{
        threadId, requestId: 42, kind: 'question',
        request: { method: 'item/tool/requestUserInput', params: { turnId } },
        interaction: { type: 'question', questions: [{ type: 'text', id: 'name', prompt: 'Name?' }] },
      }] : [];
      const current = {
        id: turnId, status: step === 2 ? 'completed' : 'inProgress',
        items: [{ id: 'a', type: 'agentMessage', text: step ? text : 'ready' }],
      };
      reply({
        cursor, activeTurnId: turnId, thread: { id: threadId, cwd: process.cwd(), turns: [] }, interactions,
        turnsPage: { data: [
          { id: 'old', items: [{ type: 'agentMessage', id: 'a', text: 'old history' }] }, current,
        ] },
      });
      if (step === 0 && submitted) {
        step++;
        notify('item/tool/requestUserInput');
      }
      return;
    }
    if (req.url.endsWith('/respond')) {
      requests.push(body);
      step++;
      reply({ resolved: true });
      notify('turn/completed');
      return;
    }
    res.writeHead(400).end();
  });
  const env = {
    HOME: '/nonexistent', CHATCC_CODEXHOST_WEB_URL: await listen(host),
    CHATCC_CODEXHOST_WEB_TOKEN: 'web-credential',
  };
  const registry = new RuntimeRegistry({
    runtimeIDs: ['codexhost'], defaultRuntimeID: 'codexhost',
    loadDiscovery: async () => [await discoverCodexHost({ env })],
    runtimeFactory: (id, discovery) => createRuntime(id, { env, discovery }),
  });
  await registry.refresh();
  const studio = new CCLinkStudioRemoteRuntime({
    runtimeRegistry: registry, autoRefresh: false, usageStore: {},
  });
  const principal = { clientId: 'client', subject: 'owner', scopes: ['runtime:run'], workspaceRoots: [process.cwd()] };
  studio.authenticate = token => ({ ...principal, subject: token });
  const { server } = createCCLinkStudioRemoteServer({ runtime: studio });
  const url = await listen(server);
  const results = [];
  try {
    const output = await studio.runRuntimeSession(principal, {
      runtime: 'codexhost', session_id: 's', request_id: 'r', runtime_session_id: threadId, prompt: 'hello',
    }, 'trace', async event => {
      if (event.subtype !== 'question') return;
      const body = {
        control: 'answer', target_request_id: 'r', session_id: 's',
        tool_use_id: event.tool_use_id, answers: { 'Name?': 'test' },
      };
      results.push(await control(url, 'other', body));
      results.push(await control(url, 'owner', { ...body, target_request_id: 'wrong' }));
      results.push(await control(url, 'owner', body));
    });
    expect(results.map(r => r.status)).toEqual([404, 404, 200]);
    expect(results[2].body).toMatchObject({ ok: true, delivered: true });
    expect(requests).toEqual([{
      epoch: cursor.epoch, threadId, requestId: 42, result: { answers: { name: { answers: ['test'] } } },
    }]);
    const parts = output.events.filter(e => e.type === 'text').map(e => e.delta || e.text);
    expect(parts[0]).toBe('ready');
    expect(parts.join('') === text).toBe(true);
    expect(output.events.at(-1)).toMatchObject({ state: 'completed', final: true });
    expect(studio.codexHostTurns.size).toBe(0);
  } finally {
    await studio.shutdown();
    await Promise.all([server, host].map(s => new Promise(resolve => s.close(resolve))));
  }
});
