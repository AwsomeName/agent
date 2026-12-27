const fs = require('fs');
const path = require('path');
const requestLifecycle = require('../src/request-lifecycle');
const { EventLoopMonitor, nanosToMillis } = require('../src/event-loop-monitor');

describe('Agent architecture guardrails', () => {
  test('request lifecycle records transport, dispatch, send, and completion stages', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    let clock = 1000;
    try {
      await requestLifecycle.runInbound({
        from: 'client-a',
        data: {
          cc_type: 'ping',
          request_id: 'req-lifecycle',
          trace_id: 'trace-lifecycle',
          session_id: 'session-a',
        },
        now: () => clock,
      }, async () => {
        clock += 5;
        requestLifecycle.mark('dispatch_started');
        clock += 7;
        requestLifecycle.mark('send_started', { outbound_cc_type: 'pong' });
        clock += 11;
        requestLifecycle.mark('send_acked', { outbound_cc_type: 'pong' });
      });

      const output = log.mock.calls.map(call => call.join(' ')).join('\n');
      expect(output).toContain('stage=transport_received');
      expect(output).toContain('stage=dispatch_started');
      expect(output).toContain('stage=send_started');
      expect(output).toContain('stage=send_acked');
      expect(output).toContain('stage=handler_completed');
      expect(output).toContain('request=req-lifecycle');
      expect(output).toContain('trace=trace-lifecycle');
      expect(requestLifecycle.activeSummary()).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  test('request lifecycle does not record payload content or secrets', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await requestLifecycle.runInbound({
        from: 'client-a',
        data: {
          cc_type: 'user_text',
          request_id: 'req-redaction',
          content: 'private prompt body',
          api_key: 'sk-secret-value',
          user_sig: 'secret-user-sig',
        },
      }, async () => {
        requestLifecycle.mark('dispatch_started');
      });
      const output = log.mock.calls.map(call => call.join(' ')).join('\n');
      expect(output).not.toContain('private prompt body');
      expect(output).not.toContain('sk-secret-value');
      expect(output).not.toContain('secret-user-sig');
    } finally {
      log.mockRestore();
    }
  });

  test('event loop monitor classifies warning and critical samples', () => {
    const logger = { warn: jest.fn(), error: jest.fn() };
    const histogram = {
      max: 400 * 1e6,
      mean: 30 * 1e6,
      percentile: () => 300 * 1e6,
      reset: jest.fn(),
    };
    const monitor = new EventLoopMonitor({
      histogram,
      warnMs: 250,
      criticalMs: 1000,
      logger,
      activeSummary: () => [{ cc_type: 'server_meta_request', elapsed_ms: 400 }],
    });

    expect(monitor.sample()).toEqual(expect.objectContaining({
      level: 'warn',
      max_ms: 400,
      p99_ms: 300,
      mean_ms: 30,
    }));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('server_meta_request'));

    histogram.max = 1500 * 1e6;
    expect(monitor.sample().level).toBe('critical');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('level=critical'));
    expect(nanosToMillis(12.6 * 1e6)).toBe(13);
  });

  test('known synchronous blockers on inbound paths stay explicitly inventoried', () => {
    const root = path.join(__dirname, '..');
    const files = [
      'src/index.js',
      'src/server-info.js',
      'src/session-handler.js',
      'src/file-service.js',
      'src/seq-store.js',
      'src/runtimes/claude-code.js',
      'src/runtimes/codex.js',
      'src/runtimes/binary-discovery.js',
    ];
    const blockers = {};
    const pattern = /\b(execFileSync|spawnSync|readFileSync|writeFileSync|readdirSync|statSync)\s*\(/g;
    for (const file of files) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      const counts = {};
      for (const match of source.matchAll(pattern)) {
        counts[match[1]] = (counts[match[1]] || 0) + 1;
      }
      if (Object.keys(counts).length > 0) blockers[file] = counts;
    }

    expect(blockers).toEqual({
      'src/seq-store.js': { readFileSync: 1, writeFileSync: 1 },
      'src/runtimes/claude-code.js': { execFileSync: 1 },
      'src/runtimes/codex.js': { execFileSync: 1, readFileSync: 1 },
      'src/runtimes/binary-discovery.js': { execFileSync: 1 },
    });
  });

  test('production message and model hot paths avoid synchronous disk and process probes', () => {
    const root = path.join(__dirname, '..');
    const files = [
      'src/index.js',
      'src/agent-message-router.js',
      'src/user-text-route.js',
      'src/terminal-request-route.js',
      'src/claude-session-service.js',
      'src/claude-bridge.js',
      'src/claude-diagnostics.js',
      'src/claude-process.js',
      'src/claude-stream-json.js',
      'src/claude-turn-monitor.js',
      'src/redact-credentials.js',
      'src/subscription-probe.js',
      'src/codexhost-bridge.js',
      'src/codexhost-http.js',
      'src/runtimes/codexhost.js',
      'src/file-mutation-executor.js',
      'src/file-mutation-atomic.js',
      'src/file-mutation-outcome.js',
      'src/file-mutation-witness.js',
      'src/claude-sdk-bridge.js',
      'src/agent-probe.js',
      'src/glm-proxy-route.js',
    ];
    const pattern = /\b(execFileSync|spawnSync|readFileSync|readdirSync|statSync|realpathSync)\s*\(/;
    for (const file of files) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      expect(source).not.toMatch(pattern);
    }

    const glmService = fs.readFileSync(path.join(root, 'src/glm-proxy-service.js'), 'utf8');
    expect(glmService).not.toMatch(/\b(?:execFileSync|spawnSync)\s*\(/);
    expect(glmService).toContain('await stateForClaudeEnvAsync(this.home)');
  });

  test('workspace reachability is not a session deletion condition', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src/session-lifecycle.js'), 'utf8');
    expect(source).not.toMatch(/\b(?:exists|access|realpath|stat|lstat)Sync\s*\(/);
    expect(source).not.toContain('workspacePath');
  });

  test('mobile file requests do not perform synchronous filesystem I/O', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src/file-service.js'), 'utf8');
    expect(source).not.toMatch(/\b(?:access|close|exists|lstat|mkdir|open|read|readdir|readFile|realpath|stat)Sync\s*\(/);
  });

  test('server_meta reads asynchronous workspace snapshots without synchronous disk I/O', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src/server-info.js'), 'utf8');
    expect(source).not.toMatch(/\b(?:exists|mkdir|readFile|readdir|stat|writeFile)Sync\s*\(/);
    expect(source).toContain('class ServerWorkspaceCache');
    expect(source).toContain('workspaceSnapshot');
  });

  test('paired client authorization keeps one shared Set identity', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src/index.js'), 'utf8');
    expect(source).toContain('const pairedClientIDs = new Set()');
    expect(source.match(/\bpairedClientIDs\s*=/g)).toHaveLength(1);
    expect(source).toContain('replaceSetContents(pairedClientIDs, allowed)');
  });

  test('message dispatch uses the handler registry instead of a centralized switch', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src/agent-message-router.js'), 'utf8');
    expect(source).toContain('const routeHandlers = new Map()');
    expect(source).toContain('routeHandlers.get(data.cc_type)');
    expect(source).not.toContain('switch (data.cc_type)');
  });

  test('Studio remote file requests do not perform synchronous filesystem I/O', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src/cclink-studio-remote.js'), 'utf8');
    expect(source).not.toMatch(/\b(?:access|close|exists|lstat|mkdir|open|read|readdir|readFile|realpath|rename|rm|stat|unlink|writeFile)Sync\s*\(/);
  });

  test('session persistence uses an asynchronous single-writer chain', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src/session-store.js'), 'utf8');
    const writer = source.match(/async _writeSnapshot\([\s\S]*?\n  persistenceStatus\(/)?.[0] || '';
    expect(source).toContain('this._writeTail.then');
    expect(writer).toContain('await this._fs.rename');
    expect(writer).toContain('await this._syncParentDirectory(dir)');
    expect(writer).not.toMatch(/\b(?:close|mkdir|open|rename|writeFile)Sync\s*\(/);
  });

  test('outgoing IM sequences reserve durable ranges instead of writing every message', () => {
    const root = path.join(__dirname, '..');
    const source = fs.readFileSync(path.join(root, 'src/seq-store.js'), 'utf8');
    const nextBody = source.match(/next\(\) \{([\s\S]*?)\n  \}/)?.[1] || '';

    expect(nextBody).toContain('this._reserveBlock()');
    expect(nextBody).not.toMatch(/writeFileSync|renameSync|fsyncSync/);
    expect(source).toContain('high_water');
    expect(source).toContain('SEQ_RESERVATION_FAILED');
    expect(source).toContain('SEQ_STATE_CORRUPT');
  });

  test('npm maintenance blockers stay outside the Agent message process', () => {
    const root = path.join(__dirname, '..');
    const indexSource = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
    const serviceSource = fs.readFileSync(path.join(root, 'src/agent-maintenance-service.js'), 'utf8');
    const workerSource = fs.readFileSync(path.join(root, 'src/utility-worker.js'), 'utf8');
    const npmSource = fs.readFileSync(path.join(root, 'src/npm-maintenance.js'), 'utf8');

    expect(indexSource).not.toMatch(/\bexecFileSync\s*\(/);
    expect(serviceSource).not.toMatch(/\b(execFileSync|npmOutput|installPackageWithRenameRepair)\s*\(/);
    expect(indexSource).toContain("utilityWorkerSupervisor.run('npm_check_update'");
    expect(indexSource).toContain("'skill_inventory'");
    expect(indexSource).toContain("'skill_probe'");
    expect(serviceSource).toContain("this.workerSupervisor.run('npm_upgrade'");
    expect(workerSource).toContain("require('./npm-maintenance')");
    expect(npmSource).toContain("const { spawnSync } = require('child_process')");
    expect(npmSource).toContain('const run = options.spawnSync || spawnSync');
  });
});
