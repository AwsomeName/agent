const {
  inspectNodePtySpawnHelper,
  inspectNodePtySpawnHelperAsync,
} = require('./node-pty-helper');
const { loadExternalNodePty } = require('./external-node-pty');
const os = require('os');

const DEFAULT_PTY_PROBE_TIMEOUT_MS = 5_000;
const PTY_PROBE_MARKER = 'CHATCC_PTY_PROBE_OK';

function safeErrorCode(error, fallback) {
  const value = String(error?.code || fallback || 'UNKNOWN');
  return /^[A-Z0-9_:-]{1,80}$/.test(value) ? value : String(fallback || 'UNKNOWN');
}

function loadNodePtyModule(options = {}) {
  const env = options.env || process.env;
  if (env.CHATCC_FORCE_TERMINAL_PTY === '0') {
    return { available: false, reason: 'node_pty_disabled', module: null };
  }
  if (!options.loadModule) return loadExternalNodePty(options);
  try {
    const nodePty = options.loadModule();
    if (!nodePty || typeof nodePty.spawn !== 'function') {
      return { available: false, reason: 'node_pty_external_api_invalid', module: null };
    }
    return { available: true, reason: '', module: nodePty };
  } catch (error) {
    const reason = `node_pty_external_load_failed:${safeErrorCode(error, 'UNKNOWN')}`;
    return { available: false, reason, module: null };
  }
}

function inspectNodePtySupport(options = {}) {
  const loaded = loadNodePtyModule(options);
  if (!loaded.available) return loaded;
  const helper = inspectNodePtySpawnHelper({
    ...options,
    packageRoot: options.packageRoot || loaded.packagePath,
  });
  if (!helper.available) {
    return { available: false, reason: helper.reason, module: null };
  }
  return loaded;
}

async function probeNodePtySupport(options = {}) {
  const loaded = loadNodePtyModule(options);
  if (!loaded.available) return loaded;
  const helper = await inspectNodePtySpawnHelperAsync({
    ...options,
    packageRoot: options.packageRoot || loaded.packagePath,
  });
  if (!helper.available) {
    return { available: false, reason: helper.reason, module: null };
  }
  const spawnProbe = await probeNodePtySpawn(loaded.module, options);
  if (!spawnProbe.available) return { ...spawnProbe, module: null };
  return loaded;
}

async function probeNodePtySpawn(nodePty, options = {}) {
  const platform = options.platform || process.platform;
  const timeoutMs = Math.max(100, Number(options.probeTimeoutMs || DEFAULT_PTY_PROBE_TIMEOUT_MS));
  const shell = options.probeShell
    || (platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh');
  const args = platform === 'win32' ? ['/d', '/q'] : [];
  const input = platform === 'win32'
    ? `echo ${PTY_PROBE_MARKER} & exit\r`
    : `printf '${PTY_PROBE_MARKER}\\n'; exit 0\r`;
  let proc;
  try {
    proc = nodePty.spawn(shell, args, {
      name: 'xterm-color',
      cols: 80,
      rows: 24,
      cwd: options.probeCwd || os.tmpdir(),
      env: options.probeEnv || process.env,
    });
  } catch (error) {
    return {
      available: false,
      reason: `node_pty_spawn_failed:${safeErrorCode(error, 'UNKNOWN')}`,
    };
  }
  if (!proc
      || typeof proc.onData !== 'function'
      || typeof proc.onExit !== 'function'
      || typeof proc.write !== 'function') {
    try { proc?.kill?.(); } catch {}
    return { available: false, reason: 'node_pty_spawn_invalid' };
  }

  return new Promise(resolve => {
    let output = '';
    let settled = false;
    let dataSubscription;
    let exitSubscription;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { dataSubscription?.dispose?.(); } catch {}
      try { exitSubscription?.dispose?.(); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      finish({ available: false, reason: 'node_pty_spawn_timeout' });
    }, timeoutMs);
    timer.unref?.();
    dataSubscription = proc.onData(chunk => {
      output = (output + String(chunk || '')).slice(-4_096);
    });
    exitSubscription = proc.onExit(event => {
      const exitCode = Number(event?.exitCode);
      if (exitCode === 0 && output.includes(PTY_PROBE_MARKER)) {
        finish({ available: true, reason: '' });
      } else {
        finish({
          available: false,
          reason: exitCode === 0
            ? 'node_pty_spawn_marker_missing'
            : `node_pty_spawn_exit:${Number.isFinite(exitCode) ? exitCode : 'unknown'}`,
        });
      }
    });
    try {
      proc.write(input);
    } catch (error) {
      try { proc.kill(); } catch {}
      finish({
        available: false,
        reason: `node_pty_spawn_write_failed:${safeErrorCode(error, 'UNKNOWN')}`,
      });
    }
  });
}

function loadNodePty(options = {}) {
  return inspectNodePtySupport(options).module;
}

function hasNodePtySupport(options = {}) {
  return inspectNodePtySupport(options).available;
}

function terminalRuntimeCapabilities() {
  return {
    // Legacy one-shot advanced Terminal has no asynchronous real-spawn
    // negotiation path. Never advertise it from a package-load-only check.
    // Persistent Terminal is negotiated independently through the bounded
    // terminal_workspace_pty probe.
    terminal_pty: false,
  };
}

module.exports = {
  hasNodePtySupport,
  inspectNodePtySupport,
  loadNodePtyModule,
  loadNodePty,
  probeNodePtySpawn,
  probeNodePtySupport,
  terminalRuntimeCapabilities,
};
