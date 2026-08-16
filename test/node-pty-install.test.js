const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  externalNodePtyLocation,
  loadExternalNodePty,
  SUPPORTED_NODE_PTY_VERSION,
} = require('../src/external-node-pty');
const { inspectNodePtySpawnHelper } = require('../src/node-pty-helper');
const {
  inspectNodePtySupport,
  probeNodePtySupport,
  terminalRuntimeCapabilities,
} = require('../src/terminal-capabilities');
const { runInstall } = require('../src/install');
const { globalNodeModulesDir } = require('../src/npm-upgrade');

function writeExternalPackage(prefix, version = SUPPORTED_NODE_PTY_VERSION) {
  const packageRoot = path.join(globalNodeModulesDir(prefix), 'node-pty');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({
    name: 'node-pty',
    version,
    main: 'index.js',
  }));
  fs.writeFileSync(path.join(packageRoot, 'index.js'), 'module.exports = { spawn() {} };\n');
  return packageRoot;
}

describe('external node-pty ownership and capability boundary', () => {
  let prefix;

  beforeEach(() => {
    prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-external-node-pty-'));
  });

  afterEach(() => {
    fs.rmSync(prefix, { recursive: true, force: true });
  });

  test('resolves only the independent package in the owning npm prefix', () => {
    const packageRoot = writeExternalPackage(prefix);
    const loadModule = jest.fn(() => ({ spawn() {} }));
    const result = loadExternalNodePty({ npmPrefix: prefix, loadModule });

    expect(externalNodePtyLocation({ npmPrefix: prefix }).packagePath).toBe(packageRoot);
    expect(loadModule).toHaveBeenCalledWith(packageRoot);
    expect(result).toEqual(expect.objectContaining({
      available: true,
      reason: '',
      installedVersion: SUPPORTED_NODE_PTY_VERSION,
      packagePath: packageRoot,
    }));
  });

  test('does not discover an Agent-nested package or NODE_PATH package', () => {
    const agentRoot = path.join(globalNodeModulesDir(prefix), 'chatcc-agent');
    const nested = path.join(agentRoot, 'node_modules', 'node-pty');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'package.json'), JSON.stringify({
      name: 'node-pty',
      version: SUPPORTED_NODE_PTY_VERSION,
    }));
    const loadModule = jest.fn();

    expect(loadExternalNodePty({
      agentPackageRoot: agentRoot,
      loadModule,
      env: { NODE_PATH: path.dirname(nested) },
    })).toEqual(expect.objectContaining({
      available: false,
      reason: 'node_pty_external_not_installed',
    }));
    expect(loadModule).not.toHaveBeenCalled();
  });

  test('rejects an unsupported external version before loading native code', () => {
    writeExternalPackage(prefix, '1.0.0');
    const loadModule = jest.fn();

    expect(loadExternalNodePty({ npmPrefix: prefix, loadModule })).toEqual(
      expect.objectContaining({
        available: false,
        reason: 'node_pty_external_version_unsupported',
        installedVersion: '1.0.0',
      })
    );
    expect(loadModule).not.toHaveBeenCalled();
  });

  test('distinguishes missing, native load, and ABI mismatch reasons', () => {
    expect(loadExternalNodePty({ npmPrefix: prefix })).toEqual(expect.objectContaining({
      reason: 'node_pty_external_not_installed',
    }));
    writeExternalPackage(prefix);

    const dlopenError = Object.assign(new Error('dlopen failed'), { code: 'ERR_DLOPEN_FAILED' });
    expect(loadExternalNodePty({
      npmPrefix: prefix,
      loadModule: () => { throw dlopenError; },
    })).toEqual(expect.objectContaining({
      reason: 'node_pty_external_load_failed:ERR_DLOPEN_FAILED',
    }));

    const abiError = Object.assign(new Error(
      'was compiled against a different Node.js version using NODE_MODULE_VERSION 115. This version requires NODE_MODULE_VERSION 127.'
    ), { code: 'ERR_DLOPEN_FAILED' });
    expect(loadExternalNodePty({
      npmPrefix: prefix,
      loadModule: () => { throw abiError; },
    })).toEqual(expect.objectContaining({
      reason: 'node_pty_external_abi_mismatch',
    }));
  });

  test('macOS helper validation is read-only and fails closed', () => {
    const helperPath = path.join(prefix, 'spawn-helper');
    fs.writeFileSync(helperPath, 'fixture', { mode: 0o644 });
    fs.chmodSync(helperPath, 0o644);

    expect(inspectNodePtySpawnHelper({ platform: 'darwin', helperPath })).toEqual(
      expect.objectContaining({
        available: false,
        reason: 'node_pty_spawn_helper_not_executable',
      })
    );
    expect(inspectNodePtySupport({
      platform: 'darwin',
      helperPath,
      loadModule: () => ({ spawn() {} }),
    })).toEqual({
      available: false,
      reason: 'node_pty_spawn_helper_not_executable',
      module: null,
    });
    expect(fs.statSync(helperPath).mode & 0o777).toBe(0o644);
  });

  test('production capability stays unavailable when real spawn fails', async () => {
    const failure = Object.assign(new Error('posix_spawn failed'), { code: 'EACCES' });
    const nodePty = { spawn: jest.fn(() => { throw failure; }) };

    await expect(probeNodePtySupport({
      platform: 'linux',
      loadModule: () => nodePty,
      probeTimeoutMs: 50,
    })).resolves.toEqual({
      available: false,
      reason: 'node_pty_spawn_failed:EACCES',
      module: null,
    });
  });

  test('production capability requires a real marker and confirmed exit', async () => {
    let onData;
    let onExit;
    const proc = {
      onData: jest.fn(callback => { onData = callback; return { dispose() {} }; }),
      onExit: jest.fn(callback => { onExit = callback; return { dispose() {} }; }),
      write: jest.fn(() => {
        onData('CHATCC_PTY_PROBE_OK\r\n');
        onExit({ exitCode: 0, signal: 0 });
      }),
      kill: jest.fn(),
    };
    const nodePty = { spawn: jest.fn(() => proc) };

    await expect(probeNodePtySupport({
      platform: 'linux',
      loadModule: () => nodePty,
      probeTimeoutMs: 100,
    })).resolves.toEqual({
      available: true,
      reason: '',
      module: nodePty,
    });
  });

  test('hanging spawn probe is bounded and terminates its process', async () => {
    const proc = {
      onData: jest.fn(() => ({ dispose() {} })),
      onExit: jest.fn(() => ({ dispose() {} })),
      write: jest.fn(),
      kill: jest.fn(),
    };

    await expect(probeNodePtySupport({
      platform: 'linux',
      loadModule: () => ({ spawn: () => proc }),
      probeTimeoutMs: 100,
    })).resolves.toEqual({
      available: false,
      reason: 'node_pty_spawn_timeout',
      module: null,
    });
    expect(proc.kill).toHaveBeenCalledTimes(1);
  });

  test('Agent install does not inspect or mutate external node-pty', async () => {
    const packageRoot = writeExternalPackage(prefix);
    const marker = path.join(packageRoot, 'user-native-build');
    fs.writeFileSync(marker, 'keep');
    const stderr = { write: jest.fn() };

    await expect(runInstall({
      probeNodePtySupport: () => { throw new Error('must not be called'); },
      ensureNodePtySpawnHelperExecutable: () => { throw new Error('must not be called'); },
      compileFileAtomicHelper: jest.fn(async () => ({ built: true })),
      stderr,
    })).resolves.toEqual({ nativeHelper: { built: true } });
    expect(fs.readFileSync(marker, 'utf8')).toBe('keep');
    expect(stderr.write).not.toHaveBeenCalled();
  });

  test('legacy terminal_pty is never advertised from a load-only check', () => {
    expect(terminalRuntimeCapabilities()).toEqual({ terminal_pty: false });
  });
});
