const { createRuntime, getDefaultRuntime } = require('./runtimes');
const {
  controlRejected,
  normalizeControlResult,
} = require('./control-result');

class RuntimeBridge {
  constructor(imClient, options = {}) {
    const { runtime, runtimeRegistry = null, bridgeOptions, ...restOptions } = options;
    this.imClient = imClient;
    this.runtimeRegistry = runtimeRegistry;
    this.defaultRuntime = runtime
      || runtimeRegistry?.get?.(runtimeRegistry.defaultRuntimeID)
      || (runtimeRegistry ? null : getDefaultRuntime());
    this.runtimeInstances = new Map();
    if (this.defaultRuntime) this.runtimeInstances.set(this.defaultRuntime.id, this.defaultRuntime);
    this.bridgeOptions = bridgeOptions || restOptions;
    this.bridges = new Map();
    this.runtimeBridgeKeys = new Map();
    this.sessionBridgeBindings = new Map();
    this.sessionLifecycleBindings = new Map();
    this.bridge = this.defaultRuntime ? this._bridgeForRuntime(this.defaultRuntime) : null;
  }

  getQueueStatus() {
    const statuses = [...this.bridges.values()].map((bridge) => bridge.getQueueStatus?.() || {});
    if (statuses.length === 0) return {};
    return statuses.reduce((acc, status) => {
      for (const [key, value] of Object.entries(status)) {
        acc[key] = typeof value === 'number' ? (acc[key] || 0) + value : value;
      }
      return acc;
    }, {});
  }

  activeSummary(limit = 5) {
    const summaries = [];
    const seen = new Set();
    for (const bridge of this.bridges.values()) {
      if (!bridge || seen.has(bridge) || typeof bridge.activeSummary !== 'function') continue;
      seen.add(bridge);
      summaries.push(...bridge.activeSummary(Math.max(0, limit - summaries.length)));
      if (summaries.length >= limit) break;
    }
    return summaries.slice(0, limit);
  }

  getActiveTurn(context = {}) {
    const sessionID = String(context.sessionID || '').trim();
    const runtimeID = String(context.runtimeID || '').trim();
    if (!sessionID) return null;
    const binding = this.sessionBridgeBindings.get(sessionID);
    if (!binding || (runtimeID && binding.runtimeID !== runtimeID)) return null;
    const bridge = this.bridges.get(binding.bridgeKey);
    if (!bridge?.getActiveTurn) return null;
    return bridge.getActiveTurn(sessionID, context.from || '');
  }

  async killAll() {
    await Promise.all([...this.bridges.values()].map((bridge) => bridge.killAll?.()));
    this.sessionBridgeBindings.clear();
    this.sessionLifecycleBindings.clear();
  }

  async closeSession(options = {}) {
    const sessionID = String(options.sessionID || '').trim();
    const runtimeID = String(options.runtimeID || '').trim();
    if (!sessionID || !runtimeID) return false;

    const binding = this.sessionBridgeBindings.get(sessionID);
    if (binding && binding.runtimeID !== runtimeID) {
      throw new Error(
        `Session runtime mismatch while closing: ${binding.runtimeID} vs ${runtimeID}`
      );
    }
    const lifecycle = this.sessionLifecycleBindings.get(sessionID);
    if (lifecycle?.runtimeID && lifecycle.runtimeID !== runtimeID) {
      throw new Error(
        `Session lifecycle runtime mismatch while closing: ${lifecycle.runtimeID} vs ${runtimeID}`
      );
    }
    const bridgeKeys = new Set([
      ...(lifecycle?.bridgeKeys || []),
      binding?.bridgeKey,
      this.runtimeBridgeKeys.get(runtimeID),
    ].filter(Boolean));

    let closed = false;
    for (const bridgeKey of bridgeKeys) {
      const concreteBridge = this.bridges.get(bridgeKey);
      if (!concreteBridge?.closeSession) continue;
      closed = await concreteBridge.closeSession(sessionID, {
        from: options.from,
        reason: options.reason,
      }) || closed;
    }
    this.sessionBridgeBindings.delete(sessionID);
    this.sessionLifecycleBindings.delete(sessionID);
    return closed;
  }

  hasControlRoute(controlContext) {
    return Boolean(this._bridgeForControl(controlContext));
  }

  controlRouteInfo(controlContext = {}) {
    const bridge = this._bridgeForControl(controlContext);
    if (!bridge) return { available: false, bridgeID: '' };
    const binding = this.sessionBridgeBindings.get(controlContext.sessionID);
    const bridgeKey = binding?.bridgeKey ?? this.runtimeBridgeKeys.get(controlContext.runtimeID);
    return {
      available: true,
      bridgeID: typeof bridgeKey === 'string' ? bridgeKey : String(controlContext.runtimeID || ''),
    };
  }

  async cancelGeneration(controlContext) {
    const route = this._controlRoute(controlContext);
    if (!route.bridge) return route.result;
    return normalizeControlResult(await route.bridge.cancelGeneration?.(
      controlContext.sessionID,
      controlContext.from,
      {
        cancelRequestID: controlContext.requestID || '',
        targetRequestID: controlContext.targetRequestID || '',
        runtimeSessionID: controlContext.runtimeSessionID || '',
        requestedRuntimeSessionID: controlContext.requestedRuntimeSessionID || '',
        traceID: controlContext.traceID || '',
      }
    ));
  }

  async resolveToolApproval(controlContext, approved, options = {}) {
    const route = this._controlRoute(controlContext);
    if (!route.bridge) {
      if (route.result?.code && route.result.code !== 'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE') {
        return route.result;
      }
      return controlRejected(
        'CONTROL_NOT_PENDING',
        'No pending Runtime permission request matches this App tool ID.',
        false
      );
    }
    const args = [
      controlContext.controlID,
      approved,
      controlContext.from,
      controlContext.sessionID,
    ];
    if (options && Object.keys(options).length > 0) args.push(options);
    return normalizeControlResult(await route.bridge.resolveToolApproval?.(...args));
  }

  async resolveQuestionAnswer(controlContext, answers) {
    const bridges = this._questionControlBridges(controlContext);
    if (bridges.length === 0) {
      return controlRejected(
        'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
        'No current or historical Bridge is available for this session.',
        true
      );
    }
    let notPending = controlRejected('CONTROL_NOT_PENDING');
    for (const bridge of bridges) {
      const args = [
        controlContext.controlID,
        answers,
        controlContext.from,
        controlContext.sessionID,
      ];
      if (controlContext.requestID || controlContext.traceID) {
        args.push({ requestID: controlContext.requestID || '', traceID: controlContext.traceID || '' });
      }
      const result = normalizeControlResult(await bridge.resolveQuestionAnswer?.(...args));
      if (result.code !== 'CONTROL_NOT_PENDING') return result;
      notPending = result;
    }
    return notPending;
  }

  hasQuestionAnswerRoute(controlContext) {
    return this._questionControlBridges(controlContext).length > 0;
  }

  _questionControlBridges(controlContext = {}) {
    const sessionID = String(controlContext.sessionID || '').trim();
    const runtimeID = String(controlContext.runtimeID || '').trim();
    if (!sessionID || !runtimeID) return [];
    const bridges = [];
    const seen = new Set();
    const add = (bridge) => {
      if (!bridge || seen.has(bridge)) return;
      seen.add(bridge);
      bridges.push(bridge);
    };
    const active = this.sessionBridgeBindings.get(sessionID);
    if (active?.runtimeID === runtimeID) add(this.bridges.get(active.bridgeKey));
    const lifecycle = this.sessionLifecycleBindings.get(sessionID);
    if (lifecycle?.runtimeID === runtimeID) {
      for (const key of [...lifecycle.bridgeKeys].reverse()) add(this.bridges.get(key));
    }
    add(this.bridges.get(this.runtimeBridgeKeys.get(runtimeID)));
    return bridges;
  }

  async handleUserText(from, content, sessionID, options = {}) {
    const acquired = this._acquireSessionBridge(options.runtime || options.runtimeID, sessionID);
    try {
      return await acquired.bridge.handleUserText(
        from,
        content,
        sessionID,
        this._toRuntimeOptions(options)
      );
    } finally {
      this._releaseSessionBridge(sessionID, acquired.binding);
    }
  }

  async handleCompact(from, sessionID, options = {}) {
    const acquired = this._acquireSessionBridge(options.runtime || options.runtimeID, sessionID);
    try {
      return await acquired.bridge.handleCompact(
        from,
        sessionID,
        this._toRuntimeOptions(options)
      );
    } finally {
      this._releaseSessionBridge(sessionID, acquired.binding);
    }
  }

  _bridgeForRuntime(runtimeRef) {
    const runtime = this._resolveRuntime(runtimeRef);
    const bridgeKey = this.runtimeRegistry
      ? runtime._registryBridgeKey || runtime
      : typeof runtime.bridgeCacheKey === 'function'
        ? runtime.bridgeCacheKey()
        : runtime.id;
    if (!this.bridges.has(bridgeKey)) {
      this.bridges.set(bridgeKey, runtime.createBridge(this.imClient, this.bridgeOptions));
    }
    this.runtimeBridgeKeys.set(runtime.id, bridgeKey);
    return this.bridges.get(bridgeKey);
  }

  _runtimeIDForRef(runtimeRef) {
    if (typeof runtimeRef === 'string') return runtimeRef;
    if (runtimeRef?.id) return runtimeRef.id;
    return this.defaultRuntime?.id || this.runtimeRegistry?.defaultRuntimeID || '';
  }

  _acquireSessionBridge(runtimeRef, sessionID) {
    const existing = this.sessionBridgeBindings.get(sessionID);
    const requestedRuntimeID = this._runtimeIDForRef(runtimeRef);
    if (existing) {
      if (requestedRuntimeID && requestedRuntimeID !== existing.runtimeID) {
        throw new Error(
          `Active session runtime mismatch: ${existing.runtimeID} vs ${requestedRuntimeID}`
        );
      }
      const bridge = this.bridges.get(existing.bridgeKey);
      if (!bridge) throw new Error(`Active session Bridge unavailable: ${sessionID}`);
      existing.inFlightCount += 1;
      return { bridge, binding: existing };
    }

    const runtime = this._resolveRuntime(runtimeRef);
    const bridge = this._bridgeForRuntime(runtime);
    const bridgeKey = this.runtimeBridgeKeys.get(runtime.id);
    const binding = {
      runtimeID: runtime.id,
      bridgeKey,
      inFlightCount: 1,
    };
    this.sessionBridgeBindings.set(sessionID, binding);
    const lifecycle = this.sessionLifecycleBindings.get(sessionID) || {
      runtimeID: runtime.id,
      bridgeKeys: new Set(),
    };
    if (lifecycle.runtimeID !== runtime.id) {
      throw new Error(
        `Session lifecycle runtime mismatch: ${lifecycle.runtimeID} vs ${runtime.id}`
      );
    }
    lifecycle.bridgeKeys.add(bridgeKey);
    this.sessionLifecycleBindings.set(sessionID, lifecycle);
    return { bridge, binding };
  }

  _releaseSessionBridge(sessionID, binding) {
    const current = this.sessionBridgeBindings.get(sessionID);
    if (current !== binding) return;
    current.inFlightCount = Math.max(0, current.inFlightCount - 1);
    if (current.inFlightCount === 0) this.sessionBridgeBindings.delete(sessionID);
  }

  _bridgeForControl(controlContext = {}) {
    return this._controlRoute(controlContext).bridge;
  }

  _controlRoute(controlContext = {}) {
    const sessionID = String(controlContext.sessionID || '').trim();
    const runtimeID = String(controlContext.runtimeID || '').trim();
    if (!sessionID || !runtimeID) {
      return {
        bridge: null,
        result: controlRejected(
          'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
          'Session or runtime id is missing.',
          false
        ),
      };
    }

    const binding = this.sessionBridgeBindings.get(sessionID);
    if (!binding) {
      return {
        bridge: null,
        result: controlRejected(
          'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
          'No active Bridge is bound to this session.',
          true
        ),
      };
    }
    if (binding.runtimeID !== runtimeID) {
      return {
        bridge: null,
        result: controlRejected(
          'CONTROL_RUNTIME_MISMATCH',
          `Active session uses runtime ${binding.runtimeID}, not ${runtimeID}.`,
          false
        ),
      };
    }
    const bridge = this.bridges.get(binding.bridgeKey) || null;
    return bridge
      ? { bridge, result: null }
      : {
        bridge: null,
        result: controlRejected(
          'CONTROL_RUNTIME_BRIDGE_UNAVAILABLE',
          'The active session Bridge is no longer available.',
          true
        ),
      };
  }

  _resolveRuntime(runtimeRef) {
    if (!runtimeRef) {
      if (this.runtimeRegistry) {
        const runtime = this.runtimeRegistry.get?.(this.runtimeRegistry.defaultRuntimeID);
        if (!runtime) {
          throw new Error(`Runtime unavailable: ${this.runtimeRegistry.defaultRuntimeID || '(default)'}`);
        }
        this.defaultRuntime = runtime;
        this.runtimeInstances.set(runtime.id, runtime);
        return runtime;
      }
      return this.defaultRuntime;
    }
    if (typeof runtimeRef === 'string') {
      if (this.runtimeRegistry) {
        const runtime = this.runtimeRegistry.get?.(runtimeRef);
        if (!runtime) throw new Error(`Unsupported runtime: ${runtimeRef}`);
        this.runtimeInstances.set(runtime.id, runtime);
        if (runtime.id === this.runtimeRegistry.defaultRuntimeID) this.defaultRuntime = runtime;
        return runtime;
      }
      if (this.runtimeInstances.has(runtimeRef)) return this.runtimeInstances.get(runtimeRef);
      const resolvedRuntime = createRuntime(runtimeRef);
      this.runtimeInstances.set(resolvedRuntime.id, resolvedRuntime);
      return resolvedRuntime;
    }
    if (runtimeRef.id) this.runtimeInstances.set(runtimeRef.id, runtimeRef);
    return runtimeRef;
  }

  _toRuntimeOptions(options = {}) {
    const mapped = { ...options };
    if (mapped.runtimeSessionId === undefined && mapped.runtimeSessionID !== undefined) {
      mapped.runtimeSessionId = mapped.runtimeSessionID;
    }
    if (mapped.runtimeSessionId !== undefined && mapped.claudeSessionId === undefined) {
      mapped.claudeSessionId = mapped.runtimeSessionId;
    }
    if (mapped.onRuntimeSessionId && !mapped.onClaudeSessionId) {
      mapped.onClaudeSessionId = mapped.onRuntimeSessionId;
    }
    return mapped;
  }
}

module.exports = { RuntimeBridge };
