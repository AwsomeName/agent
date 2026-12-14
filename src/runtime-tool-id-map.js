const { randomUUID } = require('crypto');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class RuntimeToolIDMap {
  constructor(options = {}) {
    this.createID = typeof options.createID === 'function' ? options.createID : randomUUID;
    this.runtimeToApp = new Map();
    this.appToRuntime = new Map();
  }

  appIDFor({ runtimeToolID = '', runtimeRequestID = '' } = {}) {
    const aliases = [
      runtimeToolID ? `tool:${String(runtimeToolID)}` : '',
      runtimeRequestID ? `request:${String(runtimeRequestID)}` : '',
    ].filter(Boolean);
    if (aliases.length === 0) throw new Error('Runtime tool or request ID is required');
    for (const alias of aliases) {
      const existing = this.runtimeToApp.get(alias);
      if (existing) {
        for (const next of aliases) this.runtimeToApp.set(next, existing);
        const identity = this.appToRuntime.get(existing) || {};
        this.appToRuntime.set(existing, {
          runtimeToolID: String(runtimeToolID || identity.runtimeToolID || ''),
          runtimeRequestID: String(runtimeRequestID || identity.runtimeRequestID || ''),
        });
        return existing;
      }
    }
    const appID = this.createID();
    if (!UUID_PATTERN.test(appID) || appID.startsWith('tool-') || appID.startsWith('msg-tool-')) {
      throw new Error('Generated App tool ID must be a bare RFC 4122 UUID v4');
    }
    for (const alias of aliases) this.runtimeToApp.set(alias, appID);
    this.appToRuntime.set(appID, {
      runtimeToolID: String(runtimeToolID || ''),
      runtimeRequestID: String(runtimeRequestID || ''),
    });
    return appID;
  }

  runtimeIdentity(appID) {
    return this.appToRuntime.get(String(appID || '')) || null;
  }

  clear() {
    this.runtimeToApp.clear();
    this.appToRuntime.clear();
  }

  get size() {
    return this.appToRuntime.size;
  }
}

module.exports = { RuntimeToolIDMap, UUID_PATTERN };
