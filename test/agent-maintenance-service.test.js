const { AgentMaintenanceService } = require('../src/agent-maintenance-service');

function createIM() {
  const messages = [];
  return {
    messages,
    sendCustomMessage: jest.fn(async (to, ccType, payload) => {
      messages.push({ to, ccType, payload });
    }),
  };
}

function createService(overrides = {}) {
  const imClient = createIM();
  const schedule = jest.fn(() => ({ unref: jest.fn() }));
  const spawn = jest.fn(() => ({ unref: jest.fn() }));
  const dependencies = {
    imClient,
    getVersion: jest.fn(() => '0.8.11'),
    workerSupervisor: {
      run: jest.fn(async () => ({
        success: true,
        old_version: '0.8.11',
        new_version: '0.8.11',
        latest_version: '0.8.11',
        target_version: '',
        no_update: true,
        manual_command: 'npm install -g chatcc-agent@latest && chatcc restart',
        npm_prefix: '/opt/chatcc',
        npm_registry: '',
        npm_registry_retried: false,
      })),
    },
    readPairedClients: jest.fn(() => [{ client_id: 'ipad-client', role: 'owner' }]),
    spawn,
    schedule,
    logger: { log: jest.fn(), error: jest.fn(), warn: jest.fn() },
    ...overrides,
  };
  return {
    imClient,
    schedule,
    spawn,
    dependencies,
    service: new AgentMaintenanceService(dependencies),
  };
}

describe('AgentMaintenanceService', () => {
  test('acknowledges restart before scheduling the detached command', async () => {
    const { service, imClient, schedule, spawn } = createService();

    await expect(service.handle('ipad-client', {
      cc_type: 'restart_agent',
      request_id: 'req-restart',
    })).resolves.toBe(true);

    expect(imClient.messages[0]).toEqual({
      to: 'ipad-client',
      ccType: 'restart_response',
      payload: {
        request_id: 'req-restart',
        success: true,
        version: '0.8.11',
      },
    });
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), 250);
    schedule.mock.calls[0][0]();
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [expect.stringContaining('cli.js'), 'restart'],
      { detached: true, stdio: 'ignore' }
    );
  });

  test('returns no_update without installing or restarting', async () => {
    const { service, imClient, dependencies, schedule } = createService();

    await service.handle('ipad-client', {
      cc_type: 'upgrade_agent',
      request_id: 'req-no-update',
    });

    expect(dependencies.workerSupervisor.run).toHaveBeenCalledWith(
      'npm_upgrade',
      { oldVersion: '0.8.11', targetVersion: '' },
      {
        timeoutMs: 5 * 60 * 1000,
        requestID: 'req-no-update',
        traceID: 'req-no-update',
      }
    );
    expect(schedule).not.toHaveBeenCalled();
    expect(imClient.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-no-update',
      success: true,
      no_update: true,
      old_version: '0.8.11',
      new_version: '0.8.11',
    }));
    expect(service.upgradeInProgress).toBe(false);
  });

  test('installs a requested version and schedules restart after success', async () => {
    const workerSupervisor = {
      run: jest.fn(async () => ({
        success: true,
        old_version: '0.8.11',
        new_version: '0.8.12',
        latest_version: '0.8.12',
        target_version: '0.8.12',
        manual_command: 'npm install -g chatcc-agent@0.8.12 && chatcc restart',
        npm_prefix: '/opt/chatcc',
        npm_repair_applied: false,
        npm_registry: '',
        npm_registry_retried: false,
      })),
    };
    const { service, imClient, schedule } = createService({ workerSupervisor });

    await service.handle('ipad-client', {
      cc_type: 'upgrade_agent',
      request_id: 'req-upgrade',
      target_version: '0.8.12',
    }, { traceID: 'trace-upgrade' });

    expect(workerSupervisor.run).toHaveBeenCalledWith(
      'npm_upgrade',
      { oldVersion: '0.8.11', targetVersion: '0.8.12' },
      {
        timeoutMs: 5 * 60 * 1000,
        requestID: 'req-upgrade',
        traceID: 'trace-upgrade',
      }
    );
    expect(imClient.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-upgrade',
      success: true,
      old_version: '0.8.11',
      new_version: '0.8.12',
      target_version: '0.8.12',
    }));
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), 0);
    expect(service.upgradeInProgress).toBe(false);
  });

  test('forwards explicit PTY degradation and restarts the upgraded core Agent', async () => {
    const workerSupervisor = {
      run: jest.fn(async () => ({
        success: true,
        old_version: '0.8.14',
        new_version: '0.8.16',
        latest_version: '0.8.16',
        target_version: '0.8.16',
        manual_command: 'npm install -g chatcc-agent@0.8.16 && chatcc restart',
        npm_prefix: '/opt/chatcc',
        npm_repair_applied: false,
        npm_registry: '',
        npm_registry_retried: false,
        upgrade_status: 'degraded',
        capability_degraded: true,
        degraded_capabilities: ['terminal_workspace_pty'],
        terminal_workspace_pty: false,
        terminal_workspace_pty_reason: 'node_pty_unavailable',
      })),
    };
    const { service, imClient, schedule, spawn } = createService({
      getVersion: jest.fn(() => '0.8.14'),
      workerSupervisor,
    });

    await service.handle('ipad-client', {
      cc_type: 'upgrade_agent',
      request_id: 'req-upgrade-optional-pty',
      target_version: '0.8.16',
    }, { traceID: 'trace-upgrade-optional-pty' });

    expect(imClient.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-upgrade-optional-pty',
      success: true,
      old_version: '0.8.14',
      new_version: '0.8.16',
      capability_degraded: true,
      terminal_workspace_pty_reason: 'node_pty_unavailable',
    }));
    expect(schedule).toHaveBeenCalledWith(expect.any(Function), 0);
    schedule.mock.calls[0][0]();
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      [expect.stringContaining('cli.js'), 'restart'],
      { detached: true, stdio: 'ignore' }
    );
    expect(service.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('terminal_workspace_pty')
    );
  });

  test('rejects a second upgrade while one is already active', async () => {
    const { service, imClient, dependencies } = createService();
    service.upgradeInProgress = true;

    await service.handle('ipad-client', {
      cc_type: 'upgrade_agent',
      request_id: 'req-busy',
      target_version: '0.8.12',
    });

    expect(dependencies.workerSupervisor.run).not.toHaveBeenCalled();
    expect(imClient.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-busy',
      success: false,
      error: 'Agent 升级已在进行，请稍后刷新状态',
    }));
    expect(service.upgradeInProgress).toBe(true);
  });

  test('returns a visible failure and clears the upgrade lock', async () => {
    const workerError = Object.assign(new Error('worker exited'), { code: 'WORKER_CRASHED' });
    const { service, imClient } = createService({
      workerSupervisor: { run: jest.fn(async () => { throw workerError; }) },
    });

    await service.handle('ipad-client', {
      cc_type: 'upgrade_agent',
      request_id: 'req-upgrade-failed',
      target_version: '0.8.12',
    });

    expect(imClient.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-upgrade-failed',
      success: false,
      error_code: 'WORKER_CRASHED',
      error: 'Agent 升级工作进程失败：worker exited',
    }));
    expect(service.upgradeInProgress).toBe(false);
  });

  test('forwards a normal npm failure without restarting', async () => {
    const { service, imClient, schedule } = createService({
      workerSupervisor: {
        run: jest.fn(async () => ({
          success: false,
          old_version: '0.8.11',
          target_version: '0.8.12',
          error: '连接 npm registry 失败',
          manual_command: 'npm install -g chatcc-agent@0.8.12 && chatcc restart',
        })),
      },
    });

    await service.handle('ipad-client', {
      cc_type: 'upgrade_agent',
      request_id: 'req-npm-failed',
      target_version: '0.8.12',
    });

    expect(imClient.messages[0].payload).toEqual(expect.objectContaining({
      request_id: 'req-npm-failed',
      success: false,
      error: '连接 npm registry 失败',
    }));
    expect(schedule).not.toHaveBeenCalled();
  });

  test('leaves unrelated messages for another service', async () => {
    const { service } = createService();

    await expect(service.handle('ipad-client', { cc_type: 'ping' })).resolves.toBe(false);
  });
});
