const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { RuntimeBridge } = require('./runtime-bridge');
const { SessionStore } = require('./session-store');
const { createAgentMessageRouter } = require('./agent-message-router');
const { RuntimeRegistry } = require('./runtime-registry');
const { UtilityWorkerSupervisor } = require('./utility-worker-supervisor');
const { FileService } = require('./file-service');
const { TerminalBridge } = require('./terminal-bridge');
const { WorkspacePtyManager } = require('./workspace-pty-manager');
const { GlmProxyService } = require('./glm-proxy-service');
const { FileMutationService } = require('./file-mutation-route');
const { RecentToolApprovalCache } = require('./tool-approval-dedupe');

const BACKGROUND_MESSAGE_TYPES = new Set([
  'user_text',
  'user_text_chunk',
  'compact_request',
]);

function bridgeBusy(bridge) {
  const status = bridge?.getQueueStatus?.() || {};
  return (status.activeCount || 0) > 0 || (status.queuedCount || 0) > 0;
}

function terminalBusy(termBridge) {
  return (termBridge?._active?.size || 0) > 0;
}

function workspacePtyBusy(workspacePtyManager) {
  const status = workspacePtyManager?.resourceStatus?.() || {};
  return (status.active_terminals || 0) > 0 || (status.closing_terminals || 0) > 0;
}

class JsonlIMClient {
  constructor(stdout) {
    this.stdout = stdout;
    this.outbound = [];
    this.waiters = new Set();
  }

  async sendCustomMessage(to, ccType, payload = {}) {
    const event = {
      type: 'outbound',
      to,
      cc_type: ccType,
      payload,
    };
    this.outbound.push(event);
    if (this.outbound.length > 1000) this.outbound.shift();
    this.stdout.write(`${JSON.stringify(event)}\n`);
    for (const waiter of [...this.waiters]) {
      if (eventMatches(event, waiter.match)) {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        waiter.resolve(event);
      }
    }
    return `${ccType}-${Date.now()}`;
  }

  waitForOutbound(match = {}, timeoutMs = 5000) {
    const existing = this.outbound.find(event => eventMatches(event, match));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        match,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`Timed out waiting for outbound ${JSON.stringify(match)}`));
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      this.waiters.add(waiter);
    });
  }
}

function eventMatches(event = {}, match = {}) {
  if (match.to !== undefined && event.to !== match.to) return false;
  if (match.cc_type !== undefined && event.cc_type !== match.cc_type) return false;
  const payload = event.payload || {};
  for (const key of ['request_id', 'session_id', 'tool_use_id', 'state', 'requires_approval']) {
    if (match[key] !== undefined && payload[key] !== match[key]) return false;
  }
  return true;
}

function redirectConsoleToStderr(stderr = process.stderr) {
  const write = (level, args) => {
    stderr.write(`${JSON.stringify({
      type: 'log',
      level,
      message: args.map(item => {
        if (item instanceof Error) return item.stack || item.message;
        if (typeof item === 'string') return item;
        try { return JSON.stringify(item); } catch { return String(item); }
      }).join(' '),
    })}\n`);
  };
  console.log = (...args) => write('info', args);
  console.warn = (...args) => write('warn', args);
  console.error = (...args) => write('error', args);
}

function chatccDir(home = os.homedir()) {
  return process.env.CHATCC_TEST_DIR || path.join(home, '.chatcc-test-transport');
}

async function createTestContext({
  stdout = process.stdout,
  utilityWorkerSupervisor: providedUtilityWorkerSupervisor = null,
  runtimeRegistry: providedRuntimeRegistry = null,
  runtimeRegistryOptions = {},
} = {}) {
  const home = process.env.HOME || os.homedir();
  const stateDir = chatccDir(home);
  const agentID = process.env.CHATCC_TEST_AGENT_ID || 'chatcc-test-agent';
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const imClient = new JsonlIMClient(stdout);
  imClient.userID = agentID;
  const runtimeProbeDelayMs = Math.max(0, Number(process.env.CHATCC_TEST_RUNTIME_PROBE_DELAY_MS || 0));
  const utilityWorkerSupervisor = providedUtilityWorkerSupervisor || new UtilityWorkerSupervisor();
  const loadDiscovery = async () => {
    if (runtimeProbeDelayMs > 0) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, runtimeProbeDelayMs);
        timer.unref?.();
      });
    }
    return utilityWorkerSupervisor.run('runtime_discovery', {}, { timeoutMs: 15000 });
  };
  const runtimeRegistry = providedRuntimeRegistry || new RuntimeRegistry({
    ...runtimeRegistryOptions,
    defaultRuntimeID: runtimeRegistryOptions.defaultRuntimeID
      || process.env.CHATCC_RUNTIME
      || 'claude_code',
    loadDiscovery: runtimeRegistryOptions.loadDiscovery || loadDiscovery,
  });
  const runtime = {
    id: runtimeRegistry.defaultRuntimeID,
    meta: () => runtimeRegistry.status(runtimeRegistry.defaultRuntimeID)
      || runtimeRegistry.snapshot()?.defaultRuntime
      || { id: runtimeRegistry.defaultRuntimeID, capabilities: {} },
    createBridge: (...args) => {
      const instance = runtimeRegistry.get(runtimeRegistry.defaultRuntimeID);
      if (!instance) throw new Error(`Runtime unavailable: ${runtimeRegistry.defaultRuntimeID}`);
      return instance.createBridge(...args);
    },
  };
  const recentToolApprovals = new RecentToolApprovalCache();
  const bridge = new RuntimeBridge(imClient, {
    runtimeRegistry,
    maxConcurrency: Number(process.env.CHATCC_TEST_MAX_CONCURRENT || 1),
    queueTimeout: Number(process.env.CHATCC_TEST_QUEUE_TIMEOUT_MS || 30000),
    onToolApprovalTerminal: receipt => recentToolApprovals.markTerminal(receipt),
  });
  const sessions = new SessionStore(path.join(stateDir, 'sessions.json'), {
    maxSessions: Number(process.env.CHATCC_TEST_MAX_SESSIONS || 50),
    ttlDays: 30,
  });
  const fileService = new FileService(imClient, {
    getAllowedRoots: () => Object.values(sessions.getAll())
      .map(session => session.workspacePath)
      .filter(Boolean),
  });
  const termBridge = new TerminalBridge(imClient);
  const pairedClientIDs = new Set(['test-client']);
  const testPtyModulePath = String(process.env.CHATCC_TEST_NODE_PTY_MODULE || '').trim();
  const testPtyModule = testPtyModulePath && path.isAbsolute(testPtyModulePath)
    ? require(testPtyModulePath)
    : null;
  const workspacePtyManager = new WorkspacePtyManager({
    imClient,
    sessions,
    pairedClientIDs,
    agentID: process.env.CHATCC_TEST_AGENT_ID || 'chatcc-test-agent',
    workspaceDiscoveryOptions: { stateDir },
    ...(testPtyModule ? { ptyModule: testPtyModule } : {}),
  });
  const fileMutationService = await FileMutationService.create({
    imClient,
    agentID,
    pairedClientIDs,
    sessions,
    fileService,
    stateDir: path.join(stateDir, 'file-mutation-receipts'),
    transferStateDir: path.join(stateDir, 'file-mutation-transfers'),
    identityBindingPath: path.join(stateDir, 'file-mutation-identity-binding.json'),
  });
  const glmProxyService = new GlmProxyService();
  const router = createAgentMessageRouter({
    workerSupervisor: utilityWorkerSupervisor,
    imClient,
    bridge,
    sessions,
    runtime,
    fileService,
    termBridge,
    workspacePtyManager,
    fileMutationService,
    config: {
      agentUserID: agentID,
    },
    sessionsWithTitles: new Set(),
    tempFiles: new Set(),
    workspaceDiscoveryOptions: { stateDir },
    runtimeRegistry,
    pairedClientIDs,
    recentToolApprovals,
    glmProxyService,
    maintenanceService: {
      async handle(from, data) {
        const responseType = data.cc_type === 'restart_agent'
          ? 'restart_response'
          : 'upgrade_response';
        await imClient.sendCustomMessage(from, responseType, {
          request_id: data.request_id || '',
          success: false,
          code: 'TEST_TRANSPORT_MAINTENANCE_DISABLED',
          error: 'Maintenance actions are disabled in test transport',
        });
        return true;
      },
    },
  });
  return {
    imClient,
    bridge,
    sessions,
    termBridge,
    workspacePtyManager,
    fileMutationService,
    router,
    runtimeRegistry,
    utilityWorkerSupervisor,
  };
}

async function runJsonlTestTransport({
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  redirectConsoleToStderr(stderr);
  const context = await createTestContext({ stdout });
  const runtimeRefresh = context.runtimeRegistry.refresh();
  if (process.env.CHATCC_TEST_RUNTIME_REFRESH_BACKGROUND !== '1') {
    await runtimeRefresh;
  } else {
    runtimeRefresh.catch(error => {
      console.warn(`[TestTransport] Background runtime refresh failed: ${error.message}`);
    });
  }
  const inFlight = new Set();
  stdout.write(`${JSON.stringify({
    type: 'ready',
    transport: 'jsonl',
    agent_id: process.env.CHATCC_TEST_AGENT_ID || 'chatcc-test-agent',
  })}\n`);

  const dispatch = (message) => {
    const from = message.from || 'test-client';
    const data = message.data || {};
    const task = (async () => {
      try {
        const handled = await context.router.handle(from, data, {
          traceID: message.trace_id || data.trace_id || data.request_id || '',
        });
        stdout.write(`${JSON.stringify({
          type: 'handled',
          request_id: data.request_id || '',
          cc_type: data.cc_type || '',
          handled,
        })}\n`);
      } catch (error) {
        stdout.write(`${JSON.stringify({
          type: 'error',
          request_id: data.request_id || '',
          cc_type: data.cc_type || '',
          code: 'ROUTER_ERROR',
          error: error.message,
        })}\n`);
      }
    })();
    inFlight.add(task);
    task.finally(() => inFlight.delete(task));
    return task;
  };

  const rl = readline.createInterface({ input: stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      stdout.write(`${JSON.stringify({
        type: 'error',
        code: 'INVALID_JSON',
        error: error.message,
      })}\n`);
      continue;
    }
    if (message.type === 'shutdown') break;
    if (message.type === 'sleep') {
      const sleepMs = Math.max(0, Math.min(Number(message.ms || 0), 5000));
      await new Promise(resolve => setTimeout(resolve, sleepMs));
      stdout.write(`${JSON.stringify({
        type: 'slept',
        ms: sleepMs,
      })}\n`);
      continue;
    }
    if (message.type === 'wait_for_outbound') {
      const timeoutMs = Math.max(1, Math.min(Number(message.timeout_ms || 5000), 30000));
      try {
        const event = await context.imClient.waitForOutbound(message.match || {}, timeoutMs);
        stdout.write(`${JSON.stringify({
          type: 'wait_result',
          ok: true,
          match: message.match || {},
          event,
        })}\n`);
      } catch (error) {
        stdout.write(`${JSON.stringify({
          type: 'wait_result',
          ok: false,
          match: message.match || {},
          error: error.message,
        })}\n`);
      }
      continue;
    }
    if (message.type === 'tool_approval_for_outbound') {
      const timeoutMs = Math.max(1, Math.min(Number(message.timeout_ms || 5000), 30000));
      try {
        const event = await context.imClient.waitForOutbound(message.match || {}, timeoutMs);
        const approvalData = {
          ...(message.data || {}),
          cc_type: 'tool_approval_response',
          session_id: event.payload?.session_id || message.data?.session_id || '',
          tool_use_id: event.payload?.tool_use_id || '',
        };
        await dispatch({ from: message.from, data: approvalData });
      } catch (error) {
        stdout.write(`${JSON.stringify({
          type: 'error',
          code: 'OUTBOUND_TOOL_APPROVAL_FAILED',
          error: error.message,
        })}\n`);
      }
      continue;
    }
    const data = message.data || {};
    const task = dispatch(message);
    if (!BACKGROUND_MESSAGE_TYPES.has(data.cc_type)) {
      await task;
    }
  }

  const drainMs = Number(process.env.CHATCC_TEST_TRANSPORT_DRAIN_MS || 500);
  const deadline = Date.now() + (Number.isFinite(drainMs) ? drainMs : 500);
  while ((inFlight.size > 0
      || bridgeBusy(context.bridge)
      || terminalBusy(context.termBridge)
      || workspacePtyBusy(context.workspacePtyManager))
      && Date.now() < deadline) {
    if (inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise(resolve => setTimeout(resolve, 25)),
      ]);
    } else {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  if (inFlight.size > 0
      || bridgeBusy(context.bridge)
      || terminalBusy(context.termBridge)
      || workspacePtyBusy(context.workspacePtyManager)) {
    stdout.write(`${JSON.stringify({
      type: 'drain_timeout',
      pending: inFlight.size,
      queue: context.bridge.getQueueStatus?.() || {},
      terminal_active: context.termBridge?._active?.size || 0,
      workspace_pty_active: context.workspacePtyManager?.activeCount?.() || 0,
    })}\n`);
  }
  await context.sessions.flush();
  await context.bridge.killAll?.();
  await context.termBridge?.killAll?.();
  await context.workspacePtyManager?.shutdown?.();
  await context.fileMutationService?.shutdown?.();
  await context.router.shutdown();
  context.utilityWorkerSupervisor?.close();
}

module.exports = {
  JsonlIMClient,
  createTestContext,
  runJsonlTestTransport,
};
