const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter, once } = require('events');
const { fork } = require('child_process');
const {
  UtilityWorkerSupervisor,
  isSafeNpmConfig,
  utilityWorkerEnv,
} = require('../src/utility-worker-supervisor');

const fixturePath = path.join(__dirname, 'fixtures', 'utility-worker-fixture.js');

function createSupervisor(options = {}) {
  return new UtilityWorkerSupervisor({
    workerPath: fixturePath,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    ...options,
  });
}

async function withProcessEnv(overrides, callback) {
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
    return await callback();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('UtilityWorkerSupervisor', () => {
  test('does not pass application credentials into the worker environment', () => {
    const env = utilityWorkerEnv({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      HTTPS_PROXY: 'http://proxy.example',
      npm_config_registry: 'https://registry.example',
      npm_config__authToken: 'npm-secret',
      NPM_CONFIG_TOKEN: 'npm-secret-uppercase',
      npm_config_proxy_password: 'proxy-secret',
      CHATCC_NPM_REGISTRY_FALLBACKS: 'https://registry.npmmirror.com',
      CHATCC_KIMI_BIN: '/opt/kimi/bin/kimi',
      CHATCC_QWEN_BIN: '/opt/qwen/bin/qwen',
      CHATCC_CODEBUDDY_BIN: '/opt/codebuddy/bin/codebuddy',
      CHATCC_GEMINI_BIN: '/opt/gemini/bin/gemini',
      CHATCC_OPENCODE_BIN: '/opt/opencode/bin/opencode',
      ANTHROPIC_API_KEY: 'secret',
      AGENT_IM_USER_SIG: 'secret-sig',
      RENEW_TOKEN: 'secret-token',
    });

    expect(env).toEqual(expect.objectContaining({
      PATH: '/usr/bin',
      HOME: '/tmp/home',
      HTTPS_PROXY: 'http://proxy.example',
      npm_config_registry: 'https://registry.example',
      CHATCC_NPM_REGISTRY_FALLBACKS: 'https://registry.npmmirror.com',
      CHATCC_KIMI_BIN: '/opt/kimi/bin/kimi',
      CHATCC_QWEN_BIN: '/opt/qwen/bin/qwen',
      CHATCC_CODEBUDDY_BIN: '/opt/codebuddy/bin/codebuddy',
      CHATCC_GEMINI_BIN: '/opt/gemini/bin/gemini',
      CHATCC_OPENCODE_BIN: '/opt/opencode/bin/opencode',
    }));
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(env).not.toHaveProperty('AGENT_IM_USER_SIG');
    expect(env).not.toHaveProperty('RENEW_TOKEN');
    expect(env).not.toHaveProperty('npm_config__authToken');
    expect(env).not.toHaveProperty('NPM_CONFIG_TOKEN');
    expect(env).not.toHaveProperty('npm_config_proxy_password');
  });

  test.each([
    ['npm_config__auth', 'secret'],
    ['npm_config_//registry.npmjs.org/:_authToken', 'secret'],
    ['NPM_CONFIG_AUTH-TOKEN', 'secret'],
    ['npm_config_password', 'secret'],
    ['npm_config_passwd', 'secret'],
    ['npm_config_username', 'secret'],
    ['npm_config_email', 'secret@example.com'],
    ['npm_config_key', '/tmp/client.key'],
    ['npm_config_keyfile', '/tmp/client.key'],
    ['npm_config_private-key', 'PRIVATE KEY'],
    ['npm_config_cert', '/tmp/client.crt'],
    ['npm_config_certfile', '/tmp/client.crt'],
    ['npm_config_userconfig', '/tmp/secret-npmrc'],
    ['npm_config_globalconfig', '/tmp/secret-global-npmrc'],
    ['npm_config_registry', 'https://user:password@registry.example'],
    ['npm_config_registry', 'https%3A%2F%2Fencoded-user%3Aencoded-pass%40registry.example'],
    ['npm_config_@scope:registry', 'https://scope-user%40example:scope-pass%3Avalue@registry.example'],
    ['npm_config_https_proxy', 'http://user:password@proxy.example'],
    ['npm_config_proxy', 'proxy-user%3Aproxy-pass%40proxy.example'],
  ])('filters credential-bearing npm setting %s', (key, value) => {
    const env = utilityWorkerEnv({ [key]: value, MARKER_SECRET: value });
    expect(env).not.toHaveProperty(key);
    expect(Object.values(env)).not.toContain(value);
    expect(isSafeNpmConfig(key, value)).toBe(false);
  });

  test.each([
    ['npm_config_registry', 'https://registry.npmjs.org'],
    ['npm_config_@scope:registry', 'https://registry.example'],
    ['npm_config_@scope_name__registry', 'https://registry.example/underscore-scope'],
    ['npm_config_proxy', 'http://proxy.example'],
    ['npm_config_https-proxy', 'http://proxy.example'],
    ['npm_config_no_proxy', 'localhost,127.0.0.1'],
    ['npm_config_strict_ssl', 'true'],
    ['npm_config_cafile', '/etc/ssl/certs/ca.pem'],
    ['npm_config_fetch_retries', '3'],
  ])('keeps non-credential npm network setting %s', (key, value) => {
    expect(utilityWorkerEnv({ [key]: value })).toEqual({ [key]: value });
    expect(isSafeNpmConfig(key, value)).toBe(true);
  });

  test('drops generic proxy variables when their URL embeds credentials', () => {
    const secretProxy = 'http://proxy-user:proxy-pass@proxy.example';
    const env = utilityWorkerEnv({
      HTTP_PROXY: secretProxy,
      HTTPS_PROXY: 'https://proxy.example',
      CHATCC_NPM_REGISTRY_FALLBACKS: 'https://token:secret@registry.example',
    });
    expect(Object.values(env)).not.toContain(secretProxy);
    expect(env).not.toHaveProperty('HTTP_PROXY');
    expect(env).not.toHaveProperty('CHATCC_NPM_REGISTRY_FALLBACKS');
    expect(env.HTTPS_PROXY).toBe('https://proxy.example');
  });

  test('filters credential-bearing npm key punctuation and embedded URL credentials case-insensitively', () => {
    const source = {
      NpM_CoNfIg_Auth_Registry: 'credential-marker-one',
      NPM_CONFIG_TOKEN_REGISTRY: 'credential-marker-two',
      'npm_config_//registry.example/:_AUTH-TOKEN': 'credential-marker-three',
      npm_config_proxy: '//encoded%2Duser:encoded%2Dpassword@proxy.example',
      npm_config_registry: 'https://registry.example/?username=encoded%40user',
      npm_config_https_proxy: 'https://proxy.example/?password=encoded%3Apassword',
    };

    const env = utilityWorkerEnv(source);

    expect(Object.keys(env)).toEqual([]);
  });

  test('passes only credential-free npm network configuration', () => {
    const source = {
      npm_config_registry: 'https://registry.npmjs.org',
      'NPM_CONFIG_@scope-name:REGISTRY': 'https://registry.example/scope',
      npm_config_proxy: 'http://proxy.example',
      NPM_CONFIG_HTTPS_PROXY: 'https://proxy.example',
      npm_config_no_proxy: 'localhost,127.0.0.1',
      NPM_CONFIG_STRICT_SSL: 'true',
      npm_config_cafile: '/etc/ssl/certs/ca.pem',
    };

    expect(utilityWorkerEnv(source)).toEqual(source);
  });

  test('allows only explicit standard LC locale keys', () => {
    const safeKeys = [
      'LC_ALL',
      'LC_CTYPE',
      'LC_COLLATE',
      'LC_MESSAGES',
      'LC_MONETARY',
      'LC_NUMERIC',
      'LC_TIME',
    ];
    const blockedKeys = [
      'LC_API_KEY',
      'LC_AUTH_TOKEN',
      'LC_PASSWORD',
      'LC_SECRET',
      'LC_CREDENTIALS',
      'LC_ARBITRARY_NAME',
    ];
    const source = Object.fromEntries([
      ...safeKeys.map(key => [key, 'C']),
      ...blockedKeys.map(key => [key, `credential-marker-${key.toLowerCase()}`]),
    ]);

    expect(Object.keys(utilityWorkerEnv(source))).toEqual(safeKeys);
  });

  test('filters non-standard LC keys from actual worker and descendant on first start and crash restart', async () => {
    const safeKeys = ['LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'LC_MESSAGES', 'LC_MONETARY', 'LC_NUMERIC', 'LC_TIME'];
    const blockedKeys = ['LC_API_KEY', 'LC_AUTH_TOKEN', 'LC_PASSWORD', 'LC_SECRET', 'LC_CREDENTIALS'];
    const overrides = Object.fromEntries([
      ...safeKeys.map(key => [key, 'C']),
      ...blockedKeys.map(key => [key, `credential-marker-${key.toLowerCase()}`]),
    ]);

    await withProcessEnv(overrides, async () => {
      const forkEnvs = [];
      const supervisor = createSupervisor({
        forkImpl: (workerPath, args, options) => {
          forkEnvs.push(options.env);
          return fork(workerPath, args, options);
        },
      });
      const requestedKeys = [...safeKeys, ...blockedKeys];
      try {
        const first = await supervisor.run('env_snapshot', { keys: requestedKeys }, { timeoutMs: 2000 });
        await expect(supervisor.run('crash', {}, { timeoutMs: 2000 }))
          .rejects.toMatchObject({ code: 'WORKER_CRASHED' });
        const restarted = await supervisor.run('env_snapshot', { keys: requestedKeys }, { timeoutMs: 2000 });

        expect(first.visible_keys).toEqual(safeKeys);
        expect(first.descendant_visible_keys).toEqual(safeKeys);
        expect(restarted).toEqual(first);
        expect(forkEnvs).toHaveLength(2);
        for (const childEnv of forkEnvs) {
          expect(safeKeys.filter(key => Object.hasOwn(childEnv, key))).toEqual(safeKeys);
          expect(blockedKeys.filter(key => Object.hasOwn(childEnv, key))).toEqual([]);
        }
      } finally {
        supervisor.close();
      }
    });
  });

  test('filters non-standard LC keys after timeout-driven worker relaunch', async () => {
    const overrides = {
      LC_ALL: 'C',
      LC_CTYPE: 'C',
      LC_API_KEY: 'credential-marker-timeout-lc-api-key',
      LC_AUTH_TOKEN: 'credential-marker-timeout-lc-auth-token',
    };
    await withProcessEnv(overrides, async () => {
      const forkEnvs = [];
      const supervisor = createSupervisor({
        forkImpl: (workerPath, args, options) => {
          forkEnvs.push(options.env);
          return fork(workerPath, args, options);
        },
      });
      try {
        await expect(supervisor.run('block', {}, { timeoutMs: 30 }))
          .rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });
        const restarted = await supervisor.run('env_snapshot', {
          keys: Object.keys(overrides),
        }, { timeoutMs: 2000 });

        expect(restarted).toEqual({
          visible_keys: ['LC_ALL', 'LC_CTYPE'],
          descendant_visible_keys: ['LC_ALL', 'LC_CTYPE'],
          descendant_status: 0,
        });
        expect(forkEnvs).toHaveLength(2);
      } finally {
        supervisor.close();
      }
    });
  });

  test('sanitizes the actual fork env and worker-visible env on first start and crash restart', async () => {
    const sensitiveKeys = [
      'NpM_CoNfIg_Auth_Registry',
      'NPM_CONFIG_PROXY',
      'npm_config_//registry.example/:_authToken',
      'AGENT_IM_USER_SIG',
      'RENEW_TOKEN',
      'ANTHROPIC_API_KEY',
    ];
    const safeKeys = [
      'npm_config_registry',
      'NPM_CONFIG_@scope:registry',
      'npm_config_no_proxy',
      'npm_config_https_proxy',
      'npm_config_strict_ssl',
      'npm_config_cafile',
    ];
    const overrides = {
      NpM_CoNfIg_Auth_Registry: 'credential-marker-auth-registry',
      NPM_CONFIG_PROXY: '//worker-user:worker-password@proxy.example',
      'npm_config_//registry.example/:_authToken': 'credential-marker-auth-token',
      AGENT_IM_USER_SIG: 'credential-marker-user-sig',
      RENEW_TOKEN: 'credential-marker-renew-token',
      ANTHROPIC_API_KEY: 'credential-marker-model-key',
      npm_config_registry: 'https://registry.npmjs.org',
      'NPM_CONFIG_@scope:registry': 'https://registry.example/scope',
      npm_config_no_proxy: 'localhost,127.0.0.1',
      npm_config_https_proxy: 'https://proxy.example',
      npm_config_strict_ssl: 'true',
      npm_config_cafile: '/etc/ssl/certs/ca.pem',
    };

    await withProcessEnv(overrides, async () => {
      const forkEnvs = [];
      const supervisor = createSupervisor({
        forkImpl: (workerPath, args, options) => {
          forkEnvs.push(options.env);
          return fork(workerPath, args, options);
        },
      });
      const requestedKeys = [...sensitiveKeys, ...safeKeys];
      try {
        const first = await supervisor.run('env_snapshot', { keys: requestedKeys }, { timeoutMs: 2000 });
        await expect(supervisor.run('crash', {}, { timeoutMs: 2000 }))
          .rejects.toMatchObject({ code: 'WORKER_CRASHED' });
        const restarted = await supervisor.run('env_snapshot', { keys: requestedKeys }, { timeoutMs: 2000 });

        expect(first.visible_keys).toEqual(safeKeys);
        expect(first.descendant_visible_keys).toEqual(safeKeys);
        expect(restarted.visible_keys).toEqual(safeKeys);
        expect(restarted.descendant_visible_keys).toEqual(safeKeys);
        expect(forkEnvs).toHaveLength(2);
        for (const childEnv of forkEnvs) {
          expect(sensitiveKeys.filter(key => Object.hasOwn(childEnv, key))).toEqual([]);
          expect(safeKeys.filter(key => Object.hasOwn(childEnv, key))).toEqual(safeKeys);
        }
        expect(first).toEqual({
          visible_keys: safeKeys,
          descendant_visible_keys: safeKeys,
          descendant_status: 0,
        });
        expect(restarted).toEqual(first);
      } finally {
        supervisor.close();
      }
    });
  });

  test('reapplies sanitization after timeout-driven worker relaunch', async () => {
    const overrides = {
      NPM_CONFIG_TOKEN_REGISTRY: 'credential-marker-timeout',
      npm_config_registry: 'https://registry.npmjs.org',
    };
    await withProcessEnv(overrides, async () => {
      const forkEnvs = [];
      const supervisor = createSupervisor({
        forkImpl: (workerPath, args, options) => {
          forkEnvs.push(options.env);
          return fork(workerPath, args, options);
        },
      });
      try {
        await expect(supervisor.run('block', {}, { timeoutMs: 30 }))
          .rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });
        const restarted = await supervisor.run('env_snapshot', {
          keys: ['NPM_CONFIG_TOKEN_REGISTRY', 'npm_config_registry'],
        }, { timeoutMs: 2000 });

        expect(restarted.visible_keys).toEqual(['npm_config_registry']);
        expect(restarted.descendant_visible_keys).toEqual(['npm_config_registry']);
        expect(forkEnvs).toHaveLength(2);
        expect(restarted).toEqual({
          visible_keys: ['npm_config_registry'],
          descendant_visible_keys: ['npm_config_registry'],
          descendant_status: 0,
        });
      } finally {
        supervisor.close();
      }
    });
  });

  test('keeps the parent event loop responsive while the child is synchronously blocked', async () => {
    const gate = fs.mkdtempSync(path.join(os.tmpdir(), 'utility-block-'));
    const supervisor = createSupervisor();
    try {
      const job = supervisor.run('block', { gate }, { timeoutMs: 4000 });
      const [signal] = await Promise.race([once(supervisor.worker, 'message'), job]);
      expect(signal).toEqual({ type: 'blocking', job_id: supervisor.snapshot().active_job });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(supervisor.snapshot().pending_jobs).toBe(1);
      fs.rmdirSync(gate);
      await expect(job).resolves.toEqual({ kind: 'block', payload: { gate } });
    } finally {
      supervisor.close();
      fs.rmSync(gate, { recursive: true, force: true });
    }
  });

  test('starts a queued job deadline only when that job reaches the worker', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const supervisor = createSupervisor();
    try {
      const first = supervisor.run('echo', { first: true }, { timeoutMs: 1000 });
      const second = supervisor.run('echo', { queued: true }, { timeoutMs: 30 });

      // Advance before yielding to IPC. A deadline started at enqueue would expire.
      jest.advanceTimersByTime(150);
      expect(supervisor.snapshot()).toMatchObject({ pending_jobs: 2, queued_jobs: 1 });
      await expect(first).resolves.toEqual({ kind: 'echo', payload: { first: true } });
      expect(supervisor.snapshot()).toMatchObject({ pending_jobs: 1, queued_jobs: 0 });
      jest.advanceTimersByTime(29);
      await expect(second).resolves.toEqual({ kind: 'echo', payload: { queued: true } });

      const next = supervisor.run('echo');
      const timeout = expect(supervisor.run('block', {}, { timeoutMs: 30 }))
        .rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });
      jest.advanceTimersByTime(150);
      await next;
      jest.advanceTimersByTime(29);
      expect(supervisor.snapshot().pending_jobs).toBe(1);
      jest.advanceTimersByTime(1);
      await timeout;
      expect(supervisor.snapshot().pending_jobs).toBe(0);
    } finally {
      supervisor.close();
      jest.useRealTimers();
    }
  });

  test('runs skill inventory in the production utility worker', async () => {
    const supervisor = new UtilityWorkerSupervisor({
      workerPath: path.join(__dirname, '..', 'src', 'utility-worker.js'),
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    try {
      const result = await supervisor.run('skill_inventory', {}, { timeoutMs: 5000 });
      expect(result.version).toBe(1);
      expect(Array.isArray(result.roots)).toBe(true);
      expect(Array.isArray(result.skills)).toBe(true);
    } finally {
      supervisor.close();
    }
  });

  test('discovers runtime PATH and config in the production worker', async () => {
    const supervisor = new UtilityWorkerSupervisor({
      workerPath: path.join(__dirname, '..', 'src', 'utility-worker.js'),
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    try {
      const result = await supervisor.run('runtime_discovery', {}, { timeoutMs: 15000 });
      expect(Array.isArray(result)).toBe(true);
      expect(result).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'claude_code', command: expect.any(String) }),
        expect.objectContaining({
          id: 'kimi_code',
          command: expect.any(String),
          metadata: expect.objectContaining({ selectable: true }),
        }),
      ]));
    } finally {
      supervisor.close();
    }
  }, 30000);

  test('kills a timed out worker and respawns for the next job', async () => {
    const supervisor = createSupervisor();
    try {
      const job = supervisor.run('block', {}, { timeoutMs: 30 });
      const timedOut = supervisor.worker;
      const exited = once(timedOut, 'exit');
      await expect(job).rejects.toMatchObject({ code: 'WORKER_TIMEOUT' });
      await exited;
      expect(timedOut.killed).toBe(true);

      await expect(
        supervisor.run('echo', { value: 42 }, { timeoutMs: 2000 })
      ).resolves.toEqual({ kind: 'echo', payload: { value: 42 } });
      expect(supervisor.worker).not.toBe(timedOut);
      expect(supervisor.snapshot().restart_count).toBeGreaterThanOrEqual(1);
    } finally {
      supervisor.close();
    }
  });

  test('reports a crash and respawns for the next job', async () => {
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const supervisor = createSupervisor({ logger });
    try {
      await expect(
        supervisor.run('crash', {}, {
          timeoutMs: 2000,
          requestID: 'req-crash',
          traceID: 'trace-crash',
        })
      ).rejects.toMatchObject({ code: 'WORKER_CRASHED' });

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('request=req-crash'));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('trace=trace-crash'));

      await expect(
        supervisor.run('echo', { recovered: true }, { timeoutMs: 2000 })
      ).resolves.toEqual({ kind: 'echo', payload: { recovered: true } });
    } finally {
      supervisor.close();
    }
  });

  test('cleans pending state when IPC send throws synchronously', async () => {
    const worker = new EventEmitter();
    worker.connected = true;
    worker.pid = 123;
    worker.send = jest.fn(() => { throw new Error('IPC channel closed'); });
    worker.kill = jest.fn();
    const supervisor = createSupervisor({ workerFactory: () => worker });
    try {
      await expect(supervisor.run('echo')).rejects.toMatchObject({
        code: 'WORKER_SEND_FAILED',
      });
      expect(supervisor.snapshot().pending_jobs).toBe(0);
    } finally {
      supervisor.close();
    }
  });
});
