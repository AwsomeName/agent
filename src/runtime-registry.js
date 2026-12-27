const {
  createRuntime,
  knownRuntimeIDs,
  CLAUDE_CODE_RUNTIME_ID,
  CODEXHOST_RUNTIME_ID,
} = require('./runtimes');
const { discoverCodexHost } = require('./runtimes/codexhost');
const { runtimeAllowed } = require('./platform-profile');

// Probe HTTP alongside binary discovery without giving bearer tokens to
// the utility worker or the CLI processes that it spawns.
async function loadRuntimeDiscovery(supervisor, timeoutMs = 15000) {
  const [descriptors, host] = await Promise.all([
    supervisor.run('runtime_discovery', { includeCodexHost: false }, { timeoutMs }),
    runtimeAllowed(CODEXHOST_RUNTIME_ID) ? discoverCodexHost({ timeoutMs }) : null,
  ]);
  return host ? [...descriptors, host] : descriptors;
}

const DEFAULT_STALE_AFTER_MS = 5 * 60 * 1000;

function pendingPreflight() {
  return {
    ok: false,
    pending: true,
    code: 'RUNTIME_STATUS_PENDING',
    version: '',
    message: 'Runtime status check is still running',
  };
}

function annotateMeta(meta, preflight, checkedAt, stale = false) {
  const pending = preflight.pending === true;
  return {
    ...meta,
    runtime_state: pending ? 'checking' : preflight.ok ? 'available' : 'unavailable',
    checked_at: checkedAt || null,
    stale: !!stale,
    preflight_ok: preflight.ok === true,
    preflight_error: preflight.ok ? '' : preflight.message || meta.preflight_error || '',
    preflight_pending: pending,
    preflight_code: preflight.code || meta.preflight_code || '',
  };
}

function cloneAndFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return Object.freeze(value.map(cloneAndFreeze));
  const copy = {};
  for (const [key, item] of Object.entries(value)) copy[key] = cloneAndFreeze(item);
  return Object.freeze(copy);
}

function pendingDiagnostic(runtimeID, runtime = null) {
  const preflight = pendingPreflight();
  return annotateMeta({
    id: runtimeID,
    label: runtime?.label || runtimeID,
    command: runtime?.command || '',
    command_resolved_path: runtime?.command || '',
    version: runtime?.version || '',
    preflight_ok: false,
    preflight_error: preflight.message,
    capabilities: {},
  }, preflight, null, false);
}

function unavailableDiagnostic(runtimeID, descriptor, code, message, checkedAt) {
  return annotateMeta({
    id: runtimeID,
    label: descriptor?.metadata?.label || runtimeID,
    command: descriptor?.command || '',
    command_source: descriptor?.commandSource || '',
    command_resolved_path: descriptor?.resolvedPath || descriptor?.command || '',
    version: descriptor?.preflight?.version || '',
    capabilities: descriptor?.metadata?.capabilities || {},
    preflight_ok: false,
    preflight_error: message,
  }, {
    ok: false,
    pending: false,
    code,
    message,
  }, checkedAt, false);
}

function completeDiscovery(descriptor = {}) {
  if (!descriptor || typeof descriptor !== 'object') return false;
  if (!descriptor.id || !descriptor.preflight || !descriptor.metadata) return false;
  if (!Array.isArray(descriptor.binaryCandidates)) return false;
  if (descriptor.id === CLAUDE_CODE_RUNTIME_ID) {
    return !!descriptor.adapterInfo && !!descriptor.envSummary;
  }
  if (descriptor.id === CODEXHOST_RUNTIME_ID) {
    return descriptor.adapterInfo?.adapter === 'codexhost'
      && (!descriptor.preflight.ok || descriptor.preflight.web_ready === true || descriptor.preflight.external_ready === true);
  }
  if (String(descriptor.id).startsWith('codex')) return !!descriptor.settings;
  return true;
}

function createRuntimeFromDiscovery(runtimeID, descriptor) {
  if (!completeDiscovery(descriptor)) {
    const error = new Error(`Incomplete worker discovery for runtime: ${runtimeID}`);
    error.code = 'RUNTIME_DISCOVERY_INCOMPLETE';
    throw error;
  }
  return createRuntime(runtimeID, {
    discovery: descriptor,
    preflightResult: descriptor.preflight,
    version: descriptor.preflight?.version || descriptor.metadata?.version || '',
  });
}

function runtimeBridgeConfigKey(descriptor = {}) {
  return JSON.stringify({
    id: descriptor.id || '',
    command: descriptor.command || '',
    resolvedPath: descriptor.resolvedPath || '',
    adapterInfo: descriptor.adapterInfo || null,
    settings: descriptor.settings || null,
  });
}

class RuntimeRegistry {
  constructor(options = {}) {
    this.runtimeFactory = options.runtimeFactory || createRuntimeFromDiscovery;
    this.runtimeIDs = [...new Set(options.runtimeIDs || knownRuntimeIDs())];
    this.defaultRuntime = options.defaultRuntime || null;
    this.defaultRuntimeID = options.defaultRuntimeID
      || this.defaultRuntime?.id
      || process.env.CHATCC_RUNTIME
      || CLAUDE_CODE_RUNTIME_ID;
    if (!this.runtimeIDs.includes(this.defaultRuntimeID)) this.runtimeIDs.unshift(this.defaultRuntimeID);
    this.loadDiscovery = options.loadDiscovery || null;
    this.staleAfterMs = options.staleAfterMs || DEFAULT_STALE_AFTER_MS;
    this.now = options.now || Date.now;
    this.logger = options.logger || console;
    this.runtimes = new Map();
    if (this.defaultRuntime) this.runtimes.set(this.defaultRuntime.id, this.defaultRuntime);
    this._refreshPromise = null;
    this._snapshot = null;
    this._staleTimer = null;
    this._publishSnapshot({
      refreshState: 'pending',
      checkedAt: null,
      diagnostics: this.runtimeIDs.map(runtimeID => pendingDiagnostic(
        runtimeID,
        this.runtimes.get(runtimeID)
      )),
    });
  }

  _createSnapshot({ refreshState, checkedAt, diagnostics, error = '', stale = false }) {
    const frozenDiagnostics = cloneAndFreeze(diagnostics);
    const defaultMeta = frozenDiagnostics.find(meta => meta.id === this.defaultRuntimeID)
      || frozenDiagnostics[0]
      || cloneAndFreeze(pendingDiagnostic(this.defaultRuntimeID));
    return Object.freeze({
      version: 1,
      refresh_state: refreshState,
      checked_at: checkedAt,
      stale,
      error,
      defaultRuntime: defaultMeta,
      availableRuntimes: Object.freeze(
        frozenDiagnostics.filter(meta => (
          meta.preflight_ok === true
          && meta.preflight_pending !== true
          && meta.selectable !== false
        ))
      ),
      diagnostics: frozenDiagnostics,
    });
  }

  _installSnapshot(snapshot) {
    this._snapshot = snapshot;
    this._scheduleStaleTransition(snapshot.checked_at);
    return snapshot;
  }

  _publishSnapshot(options) {
    return this._installSnapshot(this._createSnapshot(options));
  }

  _scheduleStaleTransition(checkedAt) {
    if (this._staleTimer) clearTimeout(this._staleTimer);
    this._staleTimer = null;
    if (!checkedAt || this.staleAfterMs <= 0) return;
    const delay = Math.max(1, this.staleAfterMs - Math.max(0, this.now() - checkedAt));
    this._staleTimer = setTimeout(() => {
      const current = this._snapshot;
      if (!current || current.checked_at !== checkedAt || current.stale) return;
      this._publishSnapshot({
        refreshState: current.refresh_state,
        checkedAt,
        diagnostics: current.diagnostics.map(meta => ({ ...meta, stale: true })),
        error: current.error,
        stale: true,
      });
    }, delay);
    this._staleTimer.unref?.();
  }

  snapshot() {
    return this._snapshot;
  }

  refreshIfStale() {
    const snapshot = this.snapshot();
    if (!snapshot || snapshot.refresh_state === 'pending' || snapshot.refresh_state === 'error' || snapshot.stale) {
      this.refresh().catch((error) => {
        this.logger.warn?.(`[RuntimeRegistry] Background refresh failed: ${error.message}`);
      });
    }
    return snapshot;
  }

  async refresh() {
    if (this._refreshPromise) return this._refreshPromise;
    const previous = this.snapshot();
    this._publishSnapshot({
      refreshState: 'refreshing',
      checkedAt: previous?.checked_at || null,
      error: previous?.error || '',
      stale: previous?.stale || false,
      diagnostics: previous?.diagnostics || [],
    });
    this._refreshPromise = this._performRefresh()
      .catch((error) => {
        this._publishSnapshot({
          refreshState: 'error',
          checkedAt: previous?.checked_at || null,
          error: error.message || 'Runtime refresh failed',
          stale: true,
          diagnostics: (previous?.diagnostics || []).map(meta => ({ ...meta, stale: true })),
        });
        throw error;
      })
      .finally(() => {
        this._refreshPromise = null;
      });
    return this._refreshPromise;
  }

  async _performRefresh() {
    if (typeof this.loadDiscovery !== 'function') {
      const error = new Error('Utility Worker runtime discovery is not configured');
      error.code = 'RUNTIME_DISCOVERY_UNAVAILABLE';
      throw error;
    }

    const discoveries = await this.loadDiscovery();
    if (!Array.isArray(discoveries)) {
      const error = new Error('Utility Worker returned an invalid runtime discovery payload');
      error.code = 'RUNTIME_DISCOVERY_INVALID';
      throw error;
    }

    const checkedAt = this.now();
    const byID = new Map(discoveries.map(descriptor => [descriptor?.id, descriptor]));
    const nextRuntimes = new Map();
    const diagnostics = [];

    for (const runtimeID of this.runtimeIDs) {
      const descriptor = byID.get(runtimeID);
      if (!descriptor) {
        diagnostics.push(unavailableDiagnostic(
          runtimeID,
          null,
          'RUNTIME_DISCOVERY_MISSING',
          `Utility Worker did not return runtime discovery for ${runtimeID}`,
          checkedAt
        ));
        continue;
      }
      if (!completeDiscovery(descriptor)) {
        diagnostics.push(unavailableDiagnostic(
          runtimeID,
          descriptor,
          'RUNTIME_DISCOVERY_INCOMPLETE',
          `Utility Worker returned incomplete runtime discovery for ${runtimeID}`,
          checkedAt
        ));
        continue;
      }
      if (descriptor.preflight.ok !== true) {
        diagnostics.push(annotateMeta(
          descriptor.metadata,
          descriptor.preflight,
          checkedAt,
          false
        ));
        continue;
      }

      try {
        const runtime = this.runtimeFactory(runtimeID, descriptor);
        if (!runtime || runtime.id !== runtimeID) {
          throw new Error(`Runtime factory returned an invalid instance for ${runtimeID}`);
        }
        runtime._preflightResult = { ...descriptor.preflight };
        runtime._registryBridgeKey = runtimeBridgeConfigKey(descriptor);
        nextRuntimes.set(runtimeID, runtime);
        diagnostics.push(annotateMeta(
          descriptor.metadata,
          descriptor.preflight,
          checkedAt,
          false
        ));
      } catch (error) {
        diagnostics.push(unavailableDiagnostic(
          runtimeID,
          descriptor,
          error.code || 'RUNTIME_CONSTRUCTION_FAILED',
          error.message || `Failed to construct runtime ${runtimeID}`,
          checkedAt
        ));
      }
    }

    const nextSnapshot = this._createSnapshot({
      refreshState: 'ready',
      checkedAt,
      diagnostics,
      error: '',
      stale: false,
    });

    this.runtimes = nextRuntimes;
    this.defaultRuntime = nextRuntimes.get(this.defaultRuntimeID) || null;
    return this._installSnapshot(nextSnapshot);
  }

  status(runtimeID, snapshot = this.snapshot()) {
    return snapshot?.diagnostics.find(meta => meta.id === runtimeID) || null;
  }

  get(runtimeID = this.defaultRuntimeID) {
    return this.runtimes.get(runtimeID) || null;
  }

  availability(runtimeID, snapshot = this.snapshot()) {
    const status = this.status(runtimeID, snapshot);
    if (!status) {
      return {
        ok: false,
        pending: false,
        code: 'UNSUPPORTED_RUNTIME',
        message: `Unsupported runtime: ${runtimeID}`,
      };
    }
    if (status.preflight_pending) {
      return {
        ok: false,
        pending: true,
        code: 'RUNTIME_STATUS_PENDING',
        message: status.preflight_error || 'Runtime status check is still running',
      };
    }
    if (status.selectable === false) {
      return {
        ok: false,
        pending: false,
        code: 'RUNTIME_NOT_SELECTABLE',
        message: `${status.label || runtimeID} is available for diagnostics but is not selectable yet.`,
        status,
      };
    }
    return {
      ok: status.preflight_ok === true,
      pending: false,
      code: status.preflight_ok === true ? '' : status.preflight_code || 'RUNTIME_UNAVAILABLE',
      message: status.preflight_error || '',
      status,
    };
  }
}

module.exports = {
  loadRuntimeDiscovery,
  DEFAULT_STALE_AFTER_MS,
  RuntimeRegistry,
  annotateMeta,
  completeDiscovery,
  createRuntimeFromDiscovery,
  runtimeBridgeConfigKey,
};
