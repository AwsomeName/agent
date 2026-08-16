const path = require('path');
const { spawn } = require('child_process');
const { readPairedClients } = require('./config');

class AgentMaintenanceService {
  constructor(options = {}) {
    this.imClient = options.imClient;
    this.getVersion = options.getVersion;
    this.workerSupervisor = options.workerSupervisor;
    this.upgradeTimeoutMs = options.upgradeTimeoutMs || 5 * 60 * 1000;
    this.readPairedClients = options.readPairedClients || readPairedClients;
    this.spawn = options.spawn || spawn;
    this.execPath = options.execPath || process.execPath;
    this.cliPath = options.cliPath || path.join(__dirname, 'cli.js');
    this.schedule = options.schedule || ((callback, delay) => {
      const timer = setTimeout(callback, delay);
      timer.unref?.();
      return timer;
    });
    this.logger = options.logger || console;
    this.upgradeInProgress = false;
  }

  async handle(from, data = {}, context = {}) {
    if (data.cc_type === 'restart_agent') {
      await this._restart(from, data);
      return true;
    }
    if (data.cc_type === 'upgrade_agent') {
      await this._upgrade(from, data, context);
      return true;
    }
    return false;
  }

  _requesterRole(from) {
    const requester = this.readPairedClients().find(client => client.client_id === from);
    return requester?.role || 'paired';
  }

  _spawnRestart(delay = 0) {
    this.schedule(() => {
      const restarter = this.spawn(this.execPath, [this.cliPath, 'restart'], {
        detached: true,
        stdio: 'ignore',
      });
      restarter.unref();
    }, delay);
  }

  async _restart(from, data) {
    const version = this.getVersion();
    this.logger.log(`[Restart] Request from ${from} role=${this._requesterRole(from)}, current v${version}`);
    try {
      await this.imClient.sendCustomMessage(from, 'restart_response', {
        request_id: data.request_id,
        success: true,
        version,
      });
      this.logger.log('[Restart] Triggering restart...');
      this._spawnRestart(250);
    } catch (error) {
      this.logger.error('[Restart] Failed:', error.message, error.stack);
      await this.imClient.sendCustomMessage(from, 'restart_response', {
        request_id: data.request_id,
        success: false,
        version,
        error: error.message,
      }).catch(() => {});
    }
  }

  async _upgrade(from, data, context = {}) {
    const oldVersion = this.getVersion();
    const requestedTargetVersion = String(data.target_version || data.latest_version || '')
      .trim()
      .replace(/^[vV]/, '');
    const safeTargetVersion = /^\d+(?:\.\d+){1,2}(?:[-+][0-9A-Za-z.-]+)?$/.test(requestedTargetVersion)
      ? requestedTargetVersion
      : '';
    const packageSpec = safeTargetVersion ? `chatcc-agent@${safeTargetVersion}` : 'chatcc-agent@latest';
    const fallbackCommand = `npm install -g --include=optional --foreground-scripts ${packageSpec} && chatcc restart`;
    this.logger.log(
      `[Upgrade] Request from ${from} role=${this._requesterRole(from)}, current v${oldVersion}, `
      + `target=${safeTargetVersion || '(latest)'}`
    );
    if (this.upgradeInProgress) {
      await this.imClient.sendCustomMessage(from, 'upgrade_response', {
        request_id: data.request_id,
        success: false,
        old_version: oldVersion,
        target_version: safeTargetVersion,
        manual_command: fallbackCommand,
        error_code: 'UPGRADE_IN_PROGRESS',
        error: 'Agent 升级已在进行，请稍后刷新状态',
      }).catch(() => {});
      return;
    }

    this.upgradeInProgress = true;
    try {
      const result = await this.workerSupervisor.run('npm_upgrade', {
        oldVersion,
        targetVersion: safeTargetVersion,
      }, {
        timeoutMs: this.upgradeTimeoutMs,
        requestID: data.request_id || '',
        traceID: context.traceID || data.trace_id || data.traceId || data.request_id || '',
      });
      await this.imClient.sendCustomMessage(from, 'upgrade_response', {
        request_id: data.request_id,
        ...result,
      });
      if (!result.success || result.no_update) return;
      this.logger.log(`[Upgrade] Updated: v${oldVersion} -> v${result.new_version}`);
      if (result.capability_degraded) {
        this.logger.warn(
          `[Upgrade] Completed with degraded capabilities: ${result.degraded_capabilities?.join(',') || 'unknown'} `
          + `reason=${result.terminal_workspace_pty_reason || 'unknown'}`
        );
      }
      this.logger.log('[Upgrade] Triggering restart...');
      this._spawnRestart(0);
    } catch (error) {
      const errorCode = error.code || 'WORKER_JOB_FAILED';
      const message = errorCode === 'WORKER_TIMEOUT'
        ? 'Agent 升级任务超时，后台 npm 进程已终止，请稍后重试或在服务器终端手动升级'
        : `Agent 升级工作进程失败：${error.message}`;
      this.logger.error('[Upgrade] Worker failed:', message, error.stack);
      await this.imClient.sendCustomMessage(from, 'upgrade_response', {
        request_id: data.request_id,
        success: false,
        old_version: oldVersion,
        target_version: safeTargetVersion,
        manual_command: fallbackCommand,
        error_code: errorCode,
        error: message,
      }).catch(() => {});
    } finally {
      this.upgradeInProgress = false;
    }
  }
}

module.exports = { AgentMaintenanceService };
