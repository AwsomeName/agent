describe('runtime construction from complete Worker discovery', () => {
  afterEach(() => {
    jest.dontMock('fs');
    jest.dontMock('child_process');
    jest.resetModules();
  });

  test('Claude and Codex construction does not read config, scan PATH, or execute probes', () => {
    const actualFs = jest.requireActual('fs');
    const actualChildProcess = jest.requireActual('child_process');
    const readFileSync = jest.fn(() => { throw new Error('readFileSync forbidden'); });
    const accessSync = jest.fn(() => { throw new Error('accessSync forbidden'); });
    const execFileSync = jest.fn(() => { throw new Error('execFileSync forbidden'); });
    jest.doMock('fs', () => ({ ...actualFs, readFileSync, accessSync }));
    jest.doMock('child_process', () => ({ ...actualChildProcess, execFileSync }));

    let createRuntime;
    jest.isolateModules(() => {
      ({ createRuntime } = require('../src/runtimes'));
    });
    const common = {
      commandSource: 'utility_worker',
      binaryCandidates: [],
      preflight: { ok: true, version: '1.0', resolved_path: '/worker/runtime' },
    };
    const claude = createRuntime('claude_code', {
      discovery: {
        ...common,
        id: 'claude_code',
        command: '/worker/claude',
        adapterInfo: {
          adapter: 'sdk',
          status: 'primary',
          reason: 'worker',
          legacyCli: false,
          deprecated: false,
        },
        envSummary: {},
      },
    });
    const codex = createRuntime('codex_cli_direct', {
      discovery: {
        ...common,
        id: 'codex_cli_direct',
        command: '/worker/codex',
        settings: { model: 'gpt-5.5', sandbox: 'read-only', warnings: [] },
      },
    });

    expect(claude.command).toBe('/worker/claude');
    expect(codex.command).toBe('/worker/codex');
    expect(readFileSync).not.toHaveBeenCalled();
    expect(accessSync).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
  });

  test('Worker descriptor building deduplicates preflight for runtime aliases sharing a command', () => {
    const { buildRuntimeDescriptors } = require('../src/runtimes');
    const makeRuntime = id => ({
      id,
      command: '/worker/shared-codex',
      preflight: jest.fn(() => ({
        ok: true,
        version: 'codex 1.0',
        resolved_path: '/worker/shared-codex',
      })),
      meta() {
        return {
          id,
          capabilities: {},
          preflight_ok: this._preflightResult?.ok ?? true,
        };
      },
      discoverySnapshot: () => ({
        id,
        command: '/worker/shared-codex',
        commandSource: 'worker_test',
        binaryCandidates: [],
        settings: {},
      }),
    });
    const sandbox = makeRuntime('codex_cli_sandbox');
    const direct = makeRuntime('codex_cli_direct');

    const result = buildRuntimeDescriptors([sandbox, direct]);

    expect(result).toHaveLength(2);
    expect(sandbox.preflight).toHaveBeenCalledTimes(1);
    expect(direct.preflight).not.toHaveBeenCalled();
    expect(direct._preflightResult).toEqual(expect.objectContaining({ ok: true }));
  });
});

describe('production Utility Worker discovery payload', () => {
  test('contains complete preflight and metadata for every runtime', async () => {
    const path = require('path');
    const { UtilityWorkerSupervisor } = require('../src/utility-worker-supervisor');
    const supervisor = new UtilityWorkerSupervisor({
      workerPath: path.join(__dirname, '..', '..', 'agent', 'src', 'utility-worker.js'),
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    try {
      const result = await supervisor.run('runtime_discovery', {}, { timeoutMs: 15000 });
      expect(result.length).toBeGreaterThan(0);
      for (const item of result) {
        expect(typeof item.id).toBe('string');
        expect(typeof item.command).toBe('string');
        expect(Array.isArray(item.binaryCandidates)).toBe(true);
        expect(typeof item.preflight?.ok).toBe('boolean');
        expect(item.metadata?.id).toBe(item.id);
        expect(item.metadata?.capabilities).toEqual(expect.any(Object));
      }
    } finally {
      supervisor.close();
    }
  });
});
