const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { once } = require('events');
const { createCCLinkStudioRemoteServer } = require('../src/cclink-studio-remote');
const { WorkspacePtyManager } = require('../src/workspace-pty-manager');
const { probeNodePtySupport } = require('../src/terminal-capabilities');

const unixTest = process.platform === 'win32' ? test.skip : test;
const base = '/cclink-studio/v1/terminal/pty/';
const tick = () => new Promise(resolve => setImmediate(resolve));

function collectStream(res) {
  let buffer = '';
  const events = [];
  const ended = once(res, 'close');
  res.on('data', chunk => {
    buffer += chunk;
    const frames = buffer.split('\n\n');
    buffer = frames.pop();
    for (const frame of frames) {
      const [name, json] = frame.split('\n');
      const event = JSON.parse(json.slice(6));
      events.push({ ...event, type: name.slice(7) });
    }
  });
  async function until(predicate) {
    const deadline = Date.now() + 5000;
    while (!predicate(events)) {
      if (res.destroyed || Date.now() >= deadline) {
        throw new Error(`Missing SSE event, received ${JSON.stringify(events).slice(-1500)}`);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
  return {
    events, ended, until,
    output: pattern => until(list => pattern.test(list.map(event => event.data || '').join(''))),
    disconnect: () => res.destroy(),
  };
}

describe('Studio persistent workspace PTY', () => {
  let root, outside, server, runtime, shell;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.homedir(), '.studio-pty-'));
    outside = fs.mkdtempSync(path.join(os.homedir(), '.studio-other-'));
    shell = process.env.SHELL;
    process.env.SHELL = '/bin/sh';
  });

  async function start(options = {}) {
    ({ server, runtime } = createCCLinkStudioRemoteServer({
      agentID: 'test-agent', workspaceRoot: root, autoRefresh: false, allowMockToken: true,
      utilityWorkerSupervisor: { run: async () => [] },
      ...options,
    }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }

  function stop() {
    return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }

  afterEach(async () => {
    if (server?.listening) await stop();
    if (shell === undefined) delete process.env.SHELL;
    else process.env.SHELL = shell;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }, 12000);

  function request(action, body = {}, { client = 'a', scope = 'terminal:pty', roots = root, sse = true } = {}) {
    const get = action === 'events';
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: server.address().port, agent: false,
        method: get ? 'GET' : 'POST',
        path: base + action + (get ? '?' + new URLSearchParams(body) : ''),
        headers: {
          authorization: client ? `Bearer mock:${client}:${scope}:${roots}` : '',
          accept: get && sse ? 'text/event-stream' : 'application/json',
          'x-trace-id': 'studio-pty-test',
        },
      }, res => {
        res.setEncoding('utf8');
        if (res.headers['content-type'].startsWith('text/event-stream')) {
          resolve(collectStream(res));
          return;
        }
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ http: res.statusCode, ...JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end(get ? undefined : JSON.stringify(body));
    });
  }

  test('requires authentication and terminal:pty on every route before probing or streaming', async () => {
    const probe = jest.fn();
    await start({ probeNodePtySupport: probe });
    await expect(request('events', {}, { client: '' })).resolves.toMatchObject({ http: 401 });
    for (const action of ['open', 'input', 'resize', 'signal', 'keepalive', 'close', 'attach', 'events']) {
      await expect(request(action, {}, { scope: 'terminal:exec' })).resolves.toMatchObject({
        http: 403, ok: false, error: { code: 'REMOTE_SCOPE_DENIED' },
      });
    }
    await expect(request('events', {}, { sse: false })).resolves.toMatchObject({ http: 406 });
    await expect(request('events', { after_seq: 1 })).resolves.toMatchObject({ http: 400 });
    expect(probe).not.toHaveBeenCalled();
  });

  test('rejects non-directories, narrower token roots and escapes even for broader tokens', async () => {
    await start();
    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'file'), 'text');
    fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
    const roots = [root, outside].join('|');
    for (const cwd of [outside, 'escape']) {
      await expect(request('open', { cwd }, { roots })).resolves.toMatchObject({
        http: 403, error: { code: 'REMOTE_PATH_DENIED' },
      });
    }
    await expect(request('open', { path: 'file' })).resolves.toMatchObject({ http: 400 });
    await expect(request('open', { path: 'missing' })).resolves.toMatchObject({ http: 404 });
    await expect(request('open', {}, { roots: path.join(root, 'sub') })).resolves.toMatchObject({ http: 403 });
    expect(runtime.workspacePtyManager).toBeNull();
  });

  test('a failed probe disables only PTY and both discovery paths advertise the same API', async () => {
    const probe = jest.fn(async () => ({ available: false, reason: 'node_pty_disabled' }));
    await start({ probeNodePtySupport: probe });
    await expect(request('open')).resolves.toMatchObject({
      http: 503, error: { code: 'REMOTE_TERMINAL_PTY_UNAVAILABLE', details: { pty_code: 'TERMINAL_PTY_UNAVAILABLE' } },
    });
    await expect(request('events')).resolves.toMatchObject({ http: 503 });
    const principal = runtime.authenticate(`mock:a:server:meta:${root}`);
    const report = runtime.capabilityProbe(principal);
    expect(report.capabilities).toMatchObject({ terminal_command: true, terminal_pty: false });
    expect(report.terminal_pty_api).toMatchObject({ base_path: base.slice(0, -1), get: ['events'] });
    expect(report.pty_api).toEqual(report.terminal_pty_api);
    expect(runtime.serverMeta(principal).server_meta.cclink_studio_remote).toMatchObject({
      pty_api: report.pty_api, terminal_pty_api: report.pty_api,
    });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(runtime.workspacePtyManager).toBeNull();
  });

  unixTest('bundled shell persists, resizes, replays to one consumer, interrupts and exits', async () => {
    const probe = await probeNodePtySupport({ env: {} });
    expect(probe).toMatchObject({ available: true, bundled: true });
    await start({ probeNodePtySupport: async () => probe });
    fs.mkdirSync(path.join(root, 'work'));
    const opened = await request('open', { path: 'work', cols: 93, rows: 27, request_id: 'first' });
    expect(opened).toMatchObject({
      http: 200, ok: true, cols: 93, rows: 27, pty_protocol_version: 1,
      terminal_id: expect.any(String), session_id: expect.any(String),
      workspace_path: path.join(root, 'work'), trace_id: 'studio-pty-test', request_id: 'first',
    });
    expect(opened.session_id).toBe(opened.terminal_id);
    const id = { terminal_id: opened.terminal_id };
    const live = await request('events', id);
    const input = data => request('input', { ...id, data });
    await live.until(list => list.some(event => event.type === 'terminal_pty_state'));
    await expect(input("STUDIO_TEST=orange; printf 'a:%s\\n' \"$STUDIO_TEST\"\r"))
      .resolves.toMatchObject({ http: 200, input_seq: 1 });
    await live.output(/a:orange/);
    await expect(request('input', { ...id, input_seq: 1, data: 'STUDIO_TEST=wrong\r' }))
      .resolves.toMatchObject({ duplicate: true });
    await expect(request('resize', { ...id, cols: 117, rows: 39 })).resolves.toMatchObject({
      http: 200, cols: 117, rows: 39,
    });
    await input("printf 'b:%s\\n' \"$STUDIO_TEST\"; stty size\r");
    await live.output(/b:orange[\s\S]*39 117/);
    const cursor = live.events.at(-1).terminal_seq;
    live.disconnect();
    await live.ended;
    for (let i = 0; i < 20 && runtime.ptyTransport.subscribers.size; i++) await tick();
    expect(runtime.ptyTransport.subscribers.size).toBe(0);

    const observer = await request('events');
    await input("printf 'c:%s\\n' \"$STUDIO_TEST\"\r");
    await observer.output(/c:orange/);
    const attached = await request('attach', { ...id, last_seq: cursor });
    expect(attached).toMatchObject({ http: 200, replay_truncated: false, replay_from_seq: cursor + 1 });
    expect(attached.events.map(e => e.data).join('')).toContain('c:orange');
    expect(attached.events.every(e => e.replay && e.terminal_seq > cursor)).toBe(true);
    const again = await request('events', { ...id, after_seq: cursor });
    await again.output(/c:orange/);
    expect(again.events.some(e => e.replay === true)).toBe(true);
    expect(observer.events.some(e => e.replay)).toBe(false);
    await expect(request('keepalive', id)).resolves.toMatchObject({ http: 200, lease_timeout_ms: 90000 });
    await expect(request('signal', { ...id, signal: 'SIGINT' })).resolves.toMatchObject({ http: 200 });
    await input("printf 'd:%s\\n' \"$STUDIO_TEST\"\r");
    await again.output(/d:orange/);
    await expect(request('close', id)).resolves.toMatchObject({ http: 200 });
    await again.ended;
    expect(again.events.at(-1)).toMatchObject({ type: 'terminal_pty_exit', reason: 'client_close' });
    await expect(request('close', id)).resolves.toMatchObject({ already_closed: true });
    expect(runtime.workspacePtyManager.activeCount()).toBe(0);
    observer.disconnect();
  }, 20000);

  unixTest('another client cannot control or stream a terminal, including via unfiltered SSE', async () => {
    await start();
    const b = { client: 'b' };
    const stranger = await request('events', {}, b);
    const { terminal_id } = await request('open');
    const data = { terminal_id, data: 'echo bad\r', signal: 'SIGTERM', cols: 80, rows: 24, after_seq: 0 };
    for (const action of ['open', 'attach', 'input', 'resize', 'signal', 'keepalive', 'events', 'close']) {
      await expect(request(action, data, b)).resolves.toMatchObject({
        http: 403, error: { code: 'REMOTE_TERMINAL_DENIED' },
      });
    }
    const stream = await request('events', { terminal_id });
    await request('input', { terminal_id, data: "printf 'safe:%s\\n' ok\r" });
    await stream.output(/safe:ok/);
    await request('signal', { terminal_id, signal: 'SIGTERM' });
    await stream.ended;
    expect(stranger.events.map(e => e.type)).toEqual(['ready']);
    stranger.disconnect();
  }, 15000);

  unixTest('invalid parameters and missing terminals return protocol errors before SSE headers', async () => {
    await start();
    for (const action of ['input', 'keepalive', 'attach', 'events', 'close']) {
      await expect(request(action, { terminal_id: 'missing', data: 'x' })).resolves.toMatchObject({
        http: 404, error: { code: 'REMOTE_NOT_FOUND' },
      });
    }
    for (const [action, body] of [
      ['open', { cols: -1 }], ['input', {}], ['signal', { signal: 'SIGKILL' }],
      ['events', { after_seq: '-1' }], ['attach', { last_seq: 1.5 }],
    ]) {
      await expect(request(action, { terminal_id: 'missing', ...body })).resolves.toMatchObject({ http: 400 });
    }
  });

  unixTest('filtered replay reports truncation and runtime shutdown releases all streams', async () => {
    const { module: ptyModule } = await probeNodePtySupport({ env: {} });
    const manager = new WorkspacePtyManager({
      agentID: 'test-agent', pairedClientIDs: new Set(['a']), ptyModule,
      shutdownGraceMs: 100, replayMaxBytes: 1024,
    });
    await start({ workspacePtyManager: manager });
    const first = await request('open');
    const second = await request('open');
    const id = { terminal_id: first.terminal_id };
    const stream = await request('events', id);
    const all = await request('events');
    await request('input', { terminal_id: second.terminal_id, data: "printf 'second:%s\\n' only\r" });
    await all.output(/second:only/);
    await request('input', { ...id, data: "printf '%02048d\\n' 0\r" });
    await stream.output(/0{1024}/);
    await request('input', { ...id, data: "printf 'tail:%s\\n' retained\r" });
    await stream.output(/tail:retained/);
    expect(stream.events.every(event => event.terminal_id === id.terminal_id)).toBe(true);
    const replay = await request('events', { ...id, after_seq: 0 });
    await replay.output(/tail:retained/);
    const ready = replay.events[0];
    expect(ready).toMatchObject({ type: 'ready', replay_truncated: true });
    expect(ready.first_available_seq).toBeGreaterThan(1);
    expect(replay.events[1]).toMatchObject({ replay: true, terminal_seq: ready.first_available_seq });
    await runtime.shutdown();
    await Promise.all([stream.ended, all.ended, replay.ended]);
    await expect(request('events')).resolves.toMatchObject({ http: 503 });
    expect(runtime.ptyTransport.subscribers.size).toBe(0);
    expect(manager.activeCount()).toBe(0);
  }, 12000);

  unixTest('server.close awaits the shell exit, terminates open SSE and releases all manager resources', async () => {
    const { module: ptyModule } = await probeNodePtySupport({ env: {} });
    const manager = new WorkspacePtyManager({
      agentID: 'test-agent', pairedClientIDs: new Set(['a']), ptyModule, shutdownGraceMs: 100,
    });
    await start({ workspacePtyManager: manager });
    const principal = runtime.authenticate(`mock:a:terminal:pty:${root}`);
    const { terminal_id } = await runtime.handleAction('terminal.pty.open', {}, principal);
    const stream = await request('events', { terminal_id });
    await request('input', { terminal_id, data: "printf 'shell:%s\\n' $$\r" });
    await stream.output(/shell:\d+/);
    const pid = Number(stream.events.map(e => e.data).join('').match(/shell:(\d+)/)[1]);
    await stop();
    await stream.ended;
    await runtime.close();
    expect(runtime.ptyTransport.subscribers.size).toBe(0);
    expect(Object.values(manager.resourceStatus()).every(value => value === 0)).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  }, 12000);
});
