const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadBundledNodePty, bundledNodePtyRoot } = require('../src/bundled-node-pty');
const { inspectNodePtySupport, probeNodePtySupport } = require('../src/terminal-capabilities');

const UNIX_PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];

describe('bundled node-pty', () => {
  test('ships only Unix prebuilds and stays within the size budget', () => {
    const root = bundledNodePtyRoot();
    expect(fs.readdirSync(path.join(root, 'prebuilds')).sort()).toEqual(UNIX_PLATFORMS);
    for (const platform of UNIX_PLATFORMS) {
      expect(fs.existsSync(path.join(root, 'prebuilds', platform, 'pty.node'))).toBe(true);
    }
    const out = execFileSync(process.execPath, ['-e', `
      const {execFileSync}=require('child_process');
      const r=JSON.parse(execFileSync('npm',['pack','--dry-run','--json','--ignore-scripts'],{cwd:${JSON.stringify(path.resolve(__dirname, '..'))},stdio:['ignore','pipe','ignore']}))[0];
      process.stdout.write(JSON.stringify({size:r.size,files:r.files.map(f=>f.path)}));
    `], { encoding: 'utf8' });
    const packed = JSON.parse(out);
    expect(packed.files.some(f => /win32|\.pdb$|\.dll$|OpenConsole/.test(f))).toBe(false);
    expect(packed.size).toBeLessThan(700 * 1024);
  });

  test('reports an unsupported platform instead of throwing', () => {
    const result = loadBundledNodePty({ platform: 'linux', arch: 'mips' });
    expect(result).toMatchObject({ available: false, reason: 'node_pty_bundled_platform_unsupported' });
  });

  test('repairs a non-executable macOS spawn-helper', () => {
    if (process.platform !== 'darwin') return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundled-pty-'));
    const dir = path.join(root, 'prebuilds', `darwin-${process.arch}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pty.node'), '');
    fs.writeFileSync(path.join(dir, 'spawn-helper'), '', { mode: 0o644 });
    const result = loadBundledNodePty({
      bundledRoot: root,
      loadBundledModule: () => ({ spawn() {} }),
    });
    expect(result.available).toBe(true);
    expect(fs.statSync(path.join(dir, 'spawn-helper')).mode & 0o111).not.toBe(0);
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('real PTY spawn works through the bundled copy on supported hosts', async () => {
    if (process.platform === 'win32') return;
    const result = await probeNodePtySupport({ env: {} });
    expect(result.available).toBe(true);
    expect(result.bundled).toBe(true);
  });
});

describe('bundled to external selection', () => {
  let prefix;
  let externalRoot;
  let bundledRoot;
  let bundledHelper;
  let externalHelper;
  let options;

  function installHelper(root, mode) {
    const dir = path.join(root, 'prebuilds', 'darwin-arm64');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pty.node'), '');
    const helper = path.join(dir, 'spawn-helper');
    fs.writeFileSync(helper, '', { mode });
    return helper;
  }

  beforeEach(() => {
    prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-sources-'));
    externalRoot = path.join(prefix, 'lib', 'node_modules', 'node-pty');
    bundledRoot = path.join(prefix, 'Agent copy');
    bundledHelper = installHelper(bundledRoot, 0o755);
    externalHelper = installHelper(externalRoot, 0o755);
    fs.writeFileSync(path.join(externalRoot, 'package.json'), JSON.stringify({
      name: 'node-pty', version: '1.1.0',
    }));
    fs.writeFileSync(path.join(externalRoot, 'index.js'), `
      exports.spawn = () => ({
        onData(cb) { this.data = cb; },
        onExit(cb) { this.exit = cb; },
        write() {
          exports.probed = true;
          this.data('CHATCC_PTY_PROBE_OK');
          this.exit({ exitCode: 0 });
        },
      });
    `);
    options = {
      platform: 'darwin', arch: 'arm64', env: {}, npmPrefix: prefix, bundledRoot,
      loadBundledModule: jest.fn(() => ({ spawn: jest.fn() })),
    };
  });

  afterEach(() => fs.rmSync(prefix, { recursive: true, force: true }));

  function denyBundledRepair() {
    fs.chmodSync(bundledHelper, 0o644);
    const deny = () => { throw Object.assign(new Error(), { code: 'EROFS' }); };
    options.fsImpl = { ...fs, chmodSync: jest.fn(deny) };
    options.fsPromises = { ...fs.promises, chmod: jest.fn(deny) };
  }

  const external = {
    available: true, bundled: false, installedVersion: '1.1.0', reason: '',
  };

  test('the async probe repairs the bundled helper without synchronous permission checks', async () => {
    fs.chmodSync(bundledHelper, 0o644);
    const access = jest.spyOn(fs, 'accessSync');
    const chmod = jest.spyOn(fs, 'chmodSync');
    try {
      options.loadBundledModule = () => ({
        spawn() {
          return {
            onData(fn) { this.data = fn; },
            onExit(fn) { this.exit = fn; },
            write() {
              this.data('CHATCC_PTY_PROBE_OK');
              this.exit({ exitCode: 0 });
            },
          };
        },
      });
      await expect(probeNodePtySupport(options)).resolves.toMatchObject({ bundled: true, available: true });
      expect(access).not.toHaveBeenCalled();
      expect(chmod).not.toHaveBeenCalled();
      await fs.promises.access(bundledHelper, fs.constants.X_OK);
    } finally {
      access.mockRestore();
      chmod.mockRestore();
    }
  });

  test.each([
    ['load', 'node_pty_bundled_load_failed:ERR_DLOPEN_FAILED'],
    ['helper', 'node_pty_spawn_helper_not_executable'],
    ['spawn', 'node_pty_spawn_failed:EIO'],
  ])('checks the external package after a bundled %s failure', async (stage, bundledReason) => {
    const spawn = jest.fn(() => { throw Object.assign(new Error(), { code: 'EIO' }); });
    options.loadBundledModule = () => {
      if (stage === 'load') throw Object.assign(new Error(), { code: 'ERR_DLOPEN_FAILED' });
      return { spawn };
    };
    if (stage === 'helper') denyBundledRepair();
    const inspected = inspectNodePtySupport(options);
    if (stage === 'spawn') {
      expect(inspected.bundled).toBe(true);
    } else {
      expect(inspected).toMatchObject({ ...external, bundledReason });
    }
    expect(spawn).not.toHaveBeenCalled();
    const result = await probeNodePtySupport(options);
    expect(result).toMatchObject({ ...external, bundledReason, module: { probed: true } });
    expect(spawn).toHaveBeenCalledTimes(stage === 'spawn' ? 1 : 0);
  });

  test('disposes a broken bundled probe before trying external', async () => {
    const dispose = jest.fn();
    const kill = jest.fn();
    options.loadBundledModule = () => ({
      spawn: () => ({
        onData: () => ({ dispose }),
        onExit() { throw Object.assign(new Error(), { code: 'EIO' }); },
        write() {},
        kill,
      }),
    });
    await expect(probeNodePtySupport(options)).resolves.toMatchObject({
      ...external, bundledReason: 'node_pty_spawn_failed:EIO', module: { probed: true },
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  test('explicit external-only mode bypasses the bundled loader', async () => {
    options.bundled = false;
    expect(inspectNodePtySupport(options)).toMatchObject(external);
    await expect(probeNodePtySupport(options)).resolves.toMatchObject(external);
    expect(options.loadBundledModule).not.toHaveBeenCalled();
  });

  test('skips bundled entirely when disabled by environment', async () => {
    options.env.CHATCC_DISABLE_BUNDLED_PTY = '1';
    expect(inspectNodePtySupport(options)).toMatchObject(external);
    await expect(probeNodePtySupport(options)).resolves.toMatchObject({
      ...external, module: { probed: true },
    });
    expect(options.loadBundledModule).not.toHaveBeenCalled();
  });

  test('force off disables both packages before loading', async () => {
    options.env.CHATCC_FORCE_TERMINAL_PTY = '0';
    options.fsImpl = { readFileSync: jest.fn() };
    const disabled = { available: false, reason: 'node_pty_disabled', module: null };
    expect(inspectNodePtySupport(options)).toEqual(disabled);
    await expect(probeNodePtySupport(options)).resolves.toEqual(disabled);
    expect(options.loadBundledModule).not.toHaveBeenCalled();
    expect(options.fsImpl.readFileSync).not.toHaveBeenCalled();
  });

  test.each(['missing', 'unresolved'])('keeps the read-only bundled helper path when external is %s', async mode => {
    denyBundledRepair();
    options.npmPrefix = mode === 'missing' ? path.join(prefix, 'empty') : '';
    const failure = {
      available: false, module: null,
      reason: 'node_pty_spawn_helper_not_executable',
      bundledReason: 'node_pty_spawn_helper_not_executable',
      bundledHelperPath: bundledHelper, helperPath: bundledHelper,
    };
    expect(inspectNodePtySupport(options)).toMatchObject(failure);
    await expect(probeNodePtySupport(options)).resolves.toMatchObject(failure);
    expect(options.fsImpl.chmodSync).toHaveBeenCalledTimes(1);
    expect(options.fsImpl.chmodSync).toHaveBeenCalledWith(bundledHelper, 0o755);
    expect(options.fsPromises.chmod).toHaveBeenCalledWith(bundledHelper, 0o755);
  });

  test('checks external permissions separately and reports the failing external path', async () => {
    denyBundledRepair();
    fs.chmodSync(externalHelper, 0o644);
    const failure = {
      available: false, reason: 'node_pty_spawn_helper_not_executable',
      helperPath: externalHelper, bundledHelperPath: bundledHelper,
    };
    expect(inspectNodePtySupport(options)).toMatchObject(failure);
    await expect(probeNodePtySupport(options)).resolves.toMatchObject(failure);
  });
});
