const fs = require('fs').promises;
const path = require('path');
const http = require('http');
const { createRuntime, knownRuntimeIDs, CODEXHOST_RUNTIME_ID } = require('../src/runtimes');
const { discoverCodexHost, discoverEndpoints } = require('../src/runtimes/codexhost');
const { RuntimeRegistry, loadRuntimeDiscovery } = require('../src/runtime-registry');

let home, server, url;
const files = () => path.join(home, '.codexhost');
const write = (name, record) => fs.writeFile(path.join(files(), name), JSON.stringify(record), { mode: 0o600 });
const env = () => ({
  HOME: home,
  CHATCC_CODEXHOST_WEB_URL: url, CHATCC_CODEXHOST_WEB_TOKEN: 'private-web',
  CHATCC_CODEXHOST_EXTERNAL_URL: url, CHATCC_CODEXHOST_EXTERNAL_TOKEN: 'private-cli',
});

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(__dirname, '.codexhost-fixture-'));
  await fs.mkdir(path.join(files(), 'web'), { recursive: true });
  server = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/api/ch/v1/events' && req.headers.authorization === 'Bearer private-web') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write('{"type":"hello","version":1,"cursor":{"epoch":"epoch","sequence":0}}\n');
    } else if (req.url === '/v1/harness/list' && req.headers.authorization === 'Bearer private-cli') {
      res.end(JSON.stringify({ harnesses: ['codex'] }));
    } else res.writeHead(401).end('private-cli');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + server.address().port;
});

afterEach(async () => {
  await new Promise(resolve => server.close(resolve));
  await fs.rm(home, { recursive: true, force: true });
});

test('prefers the top-level Web ready record and keeps authentication under web/', async () => {
  await write('web/auth.json', { token: 'private-web' });
  await write('web-service-ready.json', { address: url, pid: process.pid });
  const options = { env: { HOME: home } };
  expect((await discoverCodexHost(options)).preflight.mode).toBe('interactive');
  await write('web/web-service-ready.json', { address: 'http://127.0.0.1:1' });
  expect((await discoverEndpoints(options.env)).web?.url).toBe(url);
});

test.each([
  { address: 'https://example.invalid' },
  { address: 'http://127.0.0.1:1', pid: -1 },
  { loginUrl: 'http://127.0.0.1:1' },
])('falls back to the legacy Web address for an invalid top-level record %#', async record => {
  await write('web-service-ready.json', record);
  await write('web/web-service-ready.json', { address: url });
  const { HOME, CHATCC_CODEXHOST_WEB_TOKEN } = env();
  expect((await discoverEndpoints({ HOME, CHATCC_CODEXHOST_WEB_TOKEN })).web?.url).toBe(url);
});

test('discovers legacy private records without retaining credentials in metadata or bridge keys', async () => {
  await write('web/web-service-ready.json', { address: url + '/', loginUrl: url + '/?token=ignore-me' });
  await write('web/auth.json', { token: 'private-web' });
  await write('web/access-token.json', { id: 'other', secret: 'secondary' });
  await write('external-client-endpoint.json', { schemaVersion: 1, endpoint: url });
  await write('cli-credentials.json', { schemaVersion: 1, endpoint: url, token: 'private-cli', pid: process.pid });
  const descriptor = await discoverCodexHost({ env: { HOME: home } });
  expect(descriptor.preflight).toMatchObject({ ok: true, web_ready: true, external_ready: true });
  const registry = new RuntimeRegistry({
    defaultRuntimeID: CODEXHOST_RUNTIME_ID, runtimeIDs: [CODEXHOST_RUNTIME_ID],
    loadDiscovery: async () => [descriptor],
  });
  const snapshot = await registry.refresh();
  expect(snapshot.availableRuntimes[0]).toMatchObject({
    id: 'codexhost', capabilities: { streaming: true, approvals: true, files: false, terminal: false },
  });
  expect(JSON.stringify([snapshot, descriptor, registry.get()])).not.toMatch(/private-|secondary|ignore-me/);
  const redirected = await discoverEndpoints({ HOME: home, CHATCC_CODEXHOST_EXTERNAL_URL: 'http://127.0.0.1:1' });
  expect(redirected.external).toBeNull();
  expect((await discoverEndpoints({ HOME: home, CHATCC_CODEXHOST_WEB_URL: 'http://127.0.0.1:1' })).web).toBeNull();
  await fs.unlink(path.join(files(), 'web/auth.json'));
  expect((await discoverEndpoints({ HOME: home })).web.token).toBe('secondary');
  await fs.unlink(path.join(files(), 'cli-credentials.json'));
  const fromDescriptor = await discoverCodexHost({ env: { HOME: home, CHATCC_CODEXHOST_EXTERNAL_TOKEN: 'private-cli' } });
  expect(fromDescriptor.preflight.external_ready).toBe(true);
});

test('missing, malformed, symlinked, insecure or nonlocal records fail closed', async () => {
  expect(knownRuntimeIDs()).toContain('codexhost');
  const runtime = createRuntime('codexhost', { env: { HOME: home } });
  expect(runtime.preflight().ok).toBe(false);
  expect(await runtime.protocolPreflight()).toMatchObject({ ok: false, code: 'CODEXHOST_UNAVAILABLE' });
  await write('web/auth.json', { token: 'private-web' });
  await fs.chmod(path.join(files(), 'web/auth.json'), 0o644);
  await fs.symlink(path.join(files(), 'web/auth.json'), path.join(files(), 'cli-credentials.json'));
  await fs.writeFile(path.join(files(), 'web/web-service-ready.json'), '{');
  if (process.getuid) expect(await discoverEndpoints({ HOME: home })).toEqual({ web: null, external: null });
  const invalid = await discoverEndpoints({
    ...env(), CHATCC_CODEXHOST_WEB_URL: 'http://example.invalid', CHATCC_CODEXHOST_EXTERNAL_URL: url + '/?token=bad',
  });
  expect(invalid).toEqual({ web: null, external: null });
});

test('explicit overrides select external only when Web authentication fails', async () => {
  await write('web/auth.json', { token: 'private-web' });
  const descriptor = await discoverCodexHost({ env: { ...env(), CHATCC_CODEXHOST_WEB_TOKEN: 'invalid' } });
  expect(descriptor.preflight).toMatchObject({ ok: true, web_ready: false, external_ready: true });
  expect(descriptor.metadata.capabilities).toMatchObject({ streaming: false, approvals: false, selectQuestions: true });
});

test('preflight bounds both silent channels and releases sockets', async () => {
  server.removeAllListeners('request');
  server.on('request', (_req, res) => { res.writeHead(200); res.flushHeaders(); });
  const start = Date.now();
  const descriptor = await discoverCodexHost({ env: env(), timeoutMs: 60 });
  expect(descriptor.preflight.ok).toBe(false);
  expect(Date.now() - start).toBeLessThan(1500);
});

test('production refresh keeps environment tokens out of worker parameters', async () => {
  const saved = { ...process.env };
  const supervisor = { run: jest.fn(async () => [{ id: 'other' }]) };
  try {
    Object.assign(process.env, env());
    const descriptors = await loadRuntimeDiscovery(supervisor);
    expect(descriptors.map(d => d.id)).toEqual(['other', 'codexhost']);
    expect(descriptors[1].preflight.ok).toBe(true);
    expect(JSON.stringify([supervisor.run.mock.calls, descriptors])).not.toContain('private-');
  } finally {
    for (const key of Object.keys(env())) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test('runtime CLI shows independent channel readiness without credentials', async () => {
  const { inspectRuntimes, formatRuntimesReport } = require('../src/runtime-cli');
  const report = await inspectRuntimes({
    buildDaemonEnv: () => ({ env: env() }),
    discoverRuntimeDescriptors: async options => [await discoverCodexHost(options)],
  });
  expect(report.runtimes[0]).toMatchObject({ web_ready: true, external_ready: true });
  const formatted = formatRuntimesReport(report);
  expect(formatted).toContain('Web (interactive): ready');
  expect(formatted).toContain('External HTTP (turn-based): ready');
  expect(formatted).not.toContain('private-');
});

test('closing after hello unblocks an idle iterator and releases the connection', async () => {
  const { openEvents } = require('../src/codexhost-http');
  const closed = new Promise(resolve => server.once('connection', socket => socket.once('close', resolve)));
  const controller = new AbortController();
  const stream = await openEvents({ url, token: 'private-web' }, controller.signal);
  const next = stream.events.next().then(result => result.done, () => true);
  controller.abort();
  stream.close();
  expect(await next).toBe(true);
  await closed;
});
