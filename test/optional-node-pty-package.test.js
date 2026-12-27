const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const AGENT_DIR = path.resolve(__dirname, '..');

function jsonLines(value) {
  return String(value || '')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

describe('Agent package without an external node-pty installation', () => {
  let root;
  let packDir;
  let prefix;
  let home;
  let tarball;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-optional-pty-package-'));
    packDir = path.join(root, 'pack');
    prefix = path.join(root, 'prefix');
    home = path.join(os.homedir(), `.chatcc-optional-pty-home-${path.basename(root)}`);
    fs.mkdirSync(packDir, { recursive: true });
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });

    const packed = JSON.parse(execFileSync('npm', [
      'pack',
      AGENT_DIR,
      '--pack-destination',
      packDir,
      '--json',
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }))[0];
    tarball = path.join(packDir, packed.filename);
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  test('package replacement preserves state and degrades only PTY', () => {
    const oldAgent = path.join(root, 'old-agent');
    fs.mkdirSync(path.join(oldAgent, 'src'), { recursive: true });
    fs.writeFileSync(path.join(oldAgent, 'package.json'), JSON.stringify({
      name: 'chatcc-agent',
      version: '0.8.14',
      bin: { chatcc: 'src/cli.js' },
    }));
    fs.writeFileSync(path.join(oldAgent, 'src', 'cli.js'), [
      '#!/usr/bin/env node',
      "console.log('0.8.14');",
      '',
    ].join('\n'), { mode: 0o755 });
    const oldInstall = spawnSync('npm', [
      'install',
      '--prefix',
      prefix,
      oldAgent,
    ], {
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(oldInstall.status).toBe(0);
    expect(require(path.join(prefix, 'node_modules', 'chatcc-agent', 'package.json')).version)
      .toBe('0.8.14');

    const activeState = path.join(home, '.chatcc');
    fs.mkdirSync(activeState, { recursive: true, mode: 0o700 });
    const stateFixtures = {
      'credentials.json': JSON.stringify({
        agent_im_user_id: 'agent-upgrade-fixture',
        renew_token: 'fixture-token',
        seq_domain_id: 'agent-upgrade-fixture',
      }),
      'paired-clients.json': JSON.stringify([
        { client_id: 'ipad-upgrade-fixture', role: 'owner' },
      ]),
      'sessions.json': JSON.stringify({
        'session-upgrade-fixture': {
          clientID: 'ipad-upgrade-fixture',
          workspacePath: '/srv/chatcc-fixture',
          runtime: 'claude_code',
        },
      }),
      'seq.json': JSON.stringify({
        version: 3,
        agent_id: 'agent-upgrade-fixture',
        high_water: 101,
        state: 'active',
      }),
      'seq.json.bak': JSON.stringify({
        version: 3,
        agent_id: 'agent-upgrade-fixture',
        high_water: 101,
        state: 'active',
      }),
      'seq.json.guard': JSON.stringify({
        version: 3,
        agent_id: 'agent-upgrade-fixture',
        high_water: 101,
        state: 'active',
      }),
    };
    for (const [name, contents] of Object.entries(stateFixtures)) {
      fs.writeFileSync(path.join(activeState, name), contents, { mode: 0o600 });
    }

    const install = spawnSync('npm', [
      'install',
      '--prefix',
      prefix,
      '--omit=optional',
      tarball,
    ], {
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(install.status).toBe(0);
    for (const [name, contents] of Object.entries(stateFixtures)) {
      expect(fs.readFileSync(path.join(activeState, name), 'utf8')).toBe(contents);
    }

    const packageDir = path.join(prefix, 'node_modules', 'chatcc-agent');
    const cli = path.join(packageDir, 'src', 'cli.js');
    expect(fs.existsSync(path.join(packageDir, 'node_modules', 'node-pty'))).toBe(false);
    expect(execFileSync(process.execPath, [cli, '--version'], {
      encoding: 'utf8',
    }).trim()).toBe(require('../package.json').version);

    const outbound = exerciseTerminal(cli, { CHATCC_DISABLE_BUNDLED_PTY: '1' });
    expect(outbound).toContainEqual(expect.objectContaining({
      cc_type: 'capability_probe_response',
      payload: expect.objectContaining({
        capability_map: expect.objectContaining({
          terminal_workspace_pty: false,
        }),
        terminal_workspace_pty_status: 'unavailable',
        terminal_workspace_pty_reason: 'node_pty_global_prefix_unresolved',
      }),
    }));
    expect(outbound).toContainEqual(expect.objectContaining({
      cc_type: 'terminal_pty_open_response',
      payload: expect.objectContaining({
        request_id: 'optional-pty-open',
        trace_id: 'optional-pty-open-trace',
        status: 'error',
        code: 'TERMINAL_PTY_UNAVAILABLE',
      }),
    }));
  }, 180_000);

  const unixTest = process.platform === 'win32' ? test.skip : test;
  unixTest('clean tarball provides a real workspace PTY without external node-pty', () => {
    const cleanPrefix = path.join(root, 'clean-prefix');
    // Reproduce the global lib/node_modules layout in an isolated local install.
    execFileSync('npm', ['install', '--prefix', path.join(cleanPrefix, 'lib'), '--omit=optional', tarball], {
      env: { ...process.env, HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const modules = path.join(cleanPrefix, 'lib', 'node_modules');
    const agent = path.join(modules, 'chatcc-agent');
    expect(fs.existsSync(path.join(modules, 'node-pty'))).toBe(false);
    expect(fs.existsSync(path.join(agent, 'node_modules', 'node-pty'))).toBe(false);

    const outbound = exerciseTerminal(path.join(agent, 'src', 'cli.js'), {}, true);
    expect(outbound).toContainEqual(expect.objectContaining({
      cc_type: 'capability_probe_response',
      payload: expect.objectContaining({
        capability_map: expect.objectContaining({ terminal_workspace_pty: true }),
        terminal_workspace_pty_status: 'available',
      }),
    }));
    for (const action of ['open', 'close']) {
      expect(outbound).toContainEqual(expect.objectContaining({
        cc_type: `terminal_pty_${action}_response`,
        payload: expect.objectContaining({
          request_id: `optional-pty-${action}`,
          terminal_id: 'optional-pty-terminal',
          status: 'ok',
        }),
      }));
    }
    expect(outbound).toContainEqual(expect.objectContaining({
      cc_type: 'terminal_pty_exit',
      payload: expect.objectContaining({ terminal_id: 'optional-pty-terminal', reason: 'client_close' }),
    }));
  }, 180_000);

  function exerciseTerminal(cli, overrides, close = false) {
    const workspace = fs.mkdtempSync(path.join(home, 'workspace-'));
    const { workspaceID } = require('../src/workspace-discovery');
    const canonicalWorkspace = fs.realpathSync(workspace);
    const input = [
      {
        from: 'test-client',
        data: {
          cc_type: 'capability_probe_request',
          request_id: 'optional-pty-capability',
          trace_id: 'optional-pty-capability-trace',
        },
      },
      {
        from: 'test-client',
        data: {
          cc_type: 'session_create',
          request_id: 'optional-pty-session',
          session_id: 'optional-pty-session',
          workspace_id: workspaceID(canonicalWorkspace),
          workspace_path: canonicalWorkspace,
          workspace_restricted: true,
          project_mode: 'remote_workspace',
          runtime: 'claude_code',
        },
      },
      {
        from: 'test-client',
        data: {
          cc_type: 'terminal_pty_open',
          v: 2,
          min_v: 2,
          request_id: 'optional-pty-open',
          trace_id: 'optional-pty-open-trace',
          agent_id: 'chatcc-test-agent',
          terminal_id: 'optional-pty-terminal',
          session_id: 'optional-pty-session',
          workspace_id: workspaceID(canonicalWorkspace),
          workspace_path: canonicalWorkspace,
          cols: 80,
          rows: 24,
          pty_protocol_version: 1,
        },
      },
      {
        type: 'wait_for_outbound',
        match: {
          cc_type: 'terminal_pty_open_response',
          request_id: 'optional-pty-open',
        },
        timeout_ms: 5_000,
      },
    ];
    if (close) {
      input.push(
        {
          from: 'test-client',
          data: {
            cc_type: 'terminal_pty_close',
            request_id: 'optional-pty-close',
            trace_id: 'optional-pty-close-trace',
            terminal_id: 'optional-pty-terminal',
          },
        },
        { type: 'wait_for_outbound', match: { cc_type: 'terminal_pty_close_response' } },
        { type: 'wait_for_outbound', match: { cc_type: 'terminal_pty_exit' } },
      );
    }
    input.push({ type: 'shutdown' });
    const transport = spawnSync(process.execPath, [cli, 'test-transport'], {
      cwd: workspace,
      env: {
        ...process.env,
        HOME: home,
        CHATCC_LOAD_HOST_ENV: '0',
        CHATCC_DISABLE_BUNDLED_PTY: '',
        CHATCC_FORCE_TERMINAL_PTY: '',
        CHATCC_TEST_NODE_PTY_MODULE: '',
        ...overrides,
        CHATCC_TEST_TRANSPORT: 'jsonl',
        CHATCC_TEST_TRANSPORT_DRAIN_MS: '5000',
        CHATCC_TEST_DIR: path.join(workspace, 'state'),
        CHATCC_WORKSPACES: JSON.stringify([canonicalWorkspace]),
      },
      input: `${input.map(line => JSON.stringify(line)).join('\n')}\n`,
      encoding: 'utf8',
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(transport.status).toBe(0);

    return jsonLines(transport.stdout).filter(event => event.type === 'outbound');
  }
});
