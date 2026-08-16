const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLI = path.resolve(__dirname, '../src/cli.js');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeClaude(dir) {
  const file = path.join(dir, 'claude');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'if [ -n "$CHATCC_FAKE_CLAUDE_LOG" ]; then',
    '  printf "CALL" >> "$CHATCC_FAKE_CLAUDE_LOG"',
    '  for arg in "$@"; do printf "\\t%s" "$arg" >> "$CHATCC_FAKE_CLAUDE_LOG"; done',
    '  printf "\\n" >> "$CHATCC_FAKE_CLAUDE_LOG"',
    'fi',
    'if [ "$1" = "--version" ]; then',
    '  echo "2.1.250 (Claude Code)"',
    '  exit 0',
    'fi',
    'cat >/dev/null',
    'printf "%s\\n" \'{"type":"system","subtype":"init","session_id":"blackbox-runtime-session","model":"test-model","claude_code_version":"2.1.250"}\'',
    'printf "%s\\n" \'{"type":"result","subtype":"success","is_error":false,"result":"OK"}\'',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return file;
}

function writeFakeCodex(dir) {
  const file = path.join(dir, 'codex');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'if [ -n "$CHATCC_FAKE_CODEX_LOG" ]; then',
    '  printf "CALL" >> "$CHATCC_FAKE_CODEX_LOG"',
    '  for arg in "$@"; do printf "\\t%s" "$arg" >> "$CHATCC_FAKE_CODEX_LOG"; done',
    '  printf "\\n" >> "$CHATCC_FAKE_CODEX_LOG"',
    'fi',
    'if [ "$1" = "--version" ]; then',
    '  echo "codex-cli 0.99.0-test"',
    '  exit 0',
    'fi',
    'printf "%s\\n" \'{"type":"thread.started","thread_id":"blackbox-codex-thread"}\'',
    'printf "%s\\n" \'{"type":"turn.started"}\'',
    'printf "%s\\n" \'{"type":"item.completed","item":{"id":"msg-1","type":"agent_message","text":"OK"}}\'',
    'printf "%s\\n" \'{"type":"turn.completed"}\'',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return file;
}

function isolatedEnv({ home, binDir, fakeClaude, fakeCodex, claudeLogFile, codexLogFile }) {
  return {
    ...process.env,
    HOME: home,
    PATH: [binDir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    CHATCC_LOAD_HOST_ENV: '0',
    CHATCC_RUNTIME: 'claude_code',
    CHATCC_CLAUDE_ADAPTER: 'cli',
    CLAUDE_CODE_BIN: fakeClaude,
    CHATCC_CODEX_BIN: fakeCodex,
    CHATCC_FAKE_CLAUDE_LOG: claudeLogFile,
    CHATCC_FAKE_CODEX_LOG: codexLogFile,
  };
}

function runCli(args, env, options = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: options.cwd || process.cwd(),
    env,
    encoding: 'utf8',
    timeout: options.timeout || 10000,
    maxBuffer: 1024 * 1024,
  });
}

function setupBlackBox() {
  const home = tempDir('chatcc-cli-home-');
  const binDir = tempDir('chatcc-cli-bin-');
  const workspace = tempDir('chatcc-cli-workspace-');
  const claudeLogFile = path.join(home, 'fake-claude.log');
  const codexLogFile = path.join(home, 'fake-codex.log');
  const fakeClaude = writeFakeClaude(binDir);
  const fakeCodex = writeFakeCodex(binDir);
  const env = isolatedEnv({ home, binDir, fakeClaude, fakeCodex, claudeLogFile, codexLogFile });
  return { home, binDir, workspace, claudeLogFile, codexLogFile, fakeClaude, fakeCodex, env };
}

describe('Agent CLI runtime black-box parity', () => {
  test('chatcc runtimes reports the daemon-selected Claude binary', () => {
    const { fakeClaude, env } = setupBlackBox();

    const result = runCli(['runtimes', '--json'], env);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    const report = JSON.parse(result.stdout);
    const claude = report.runtimes.find(runtime => runtime.id === 'claude_code');
    expect(claude).toEqual(expect.objectContaining({
      status: 'ok',
      command: fakeClaude,
      command_source: 'CLAUDE_CODE_BIN',
      command_resolved_path: fakeClaude,
      version: '2.1.250 (Claude Code)',
      adapter: 'cli',
      adapter_status: 'legacy_fallback',
      adapter_reason: 'manual_legacy_cli_override',
    }));
    expect(claude.binary_candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        command: fakeClaude,
        source: 'CLAUDE_CODE_BIN',
        selected: true,
        executable: true,
      }),
    ]));
  });

  test('chatcc doctor claude executes the same daemon-selected binary', () => {
    const { fakeClaude, workspace, claudeLogFile, env } = setupBlackBox();

    const result = runCli(['doctor', 'claude', '--cwd', workspace, 'say ok'], env, { cwd: workspace });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`claude command: ${fakeClaude}`);
    expect(result.stdout).toContain(`claude path: ${fakeClaude}`);
    expect(result.stdout).toContain('adapter: cli');
    expect(result.stdout).toContain('saw stream_start: yes');
    expect(result.stdout).toContain('saw stream_end: yes');
    expect(result.stdout).toContain('exit_code: 0');
    expect(result.stdout).toContain('final_text_chars: 2');
    const calls = fs.readFileSync(claudeLogFile, 'utf8').trim().split('\n');
    const runtimeCall = calls.find(line => line.includes('--output-format\tstream-json'));
    expect(runtimeCall).toBeTruthy();
    expect(runtimeCall).toContain('--input-format\tstream-json');
    expect(runtimeCall).toContain('--dangerously-skip-permissions');
    expect(runtimeCall).not.toContain('\t-p');
  });

  test('chatcc runtimes reports the daemon-selected Codex binary variants', () => {
    const { fakeCodex, env } = setupBlackBox();

    const result = runCli(['runtimes', '--json'], env);

    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    for (const runtimeID of ['codex', 'codex_cli_sandbox', 'codex_cli_direct']) {
      const runtime = report.runtimes.find(item => item.id === runtimeID);
      expect(runtime).toEqual(expect.objectContaining({
        status: 'ok',
        command: fakeCodex,
        command_source: 'CHATCC_CODEX_BIN',
        command_resolved_path: fakeCodex,
        version: 'codex-cli 0.99.0-test',
      }));
      expect(runtime.binary_candidates).toEqual(expect.arrayContaining([
        expect.objectContaining({
          command: fakeCodex,
          source: 'CHATCC_CODEX_BIN',
          selected: true,
          executable: true,
        }),
      ]));
    }
  });

  test('chatcc doctor codex executes the same daemon-selected binary with safe sandbox', () => {
    const { fakeCodex, workspace, codexLogFile, env } = setupBlackBox();

    const result = runCli(['doctor', 'codex', '--runtime', 'codex_cli_sandbox', '--cwd', workspace, 'say ok'], env, {
      cwd: workspace,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('runtime: codex_cli_sandbox');
    expect(result.stdout).toContain(`codex command: ${fakeCodex}`);
    expect(result.stdout).toContain(`codex path: ${fakeCodex}`);
    expect(result.stdout).toContain('sandbox: read-only');
    expect(result.stdout).toContain('saw agent_message: yes');
    expect(result.stdout).toContain('saw stream_end: yes');
    expect(result.stdout).toContain('runtime_session_id: blackbox-codex-thread');
    expect(result.stdout).toContain('exit_code: 0');
    const calls = fs.readFileSync(codexLogFile, 'utf8').trim().split('\n');
    const runtimeCall = calls.find(line => line.includes('\texec\t--json'));
    expect(runtimeCall).toBeTruthy();
    expect(runtimeCall).toContain('--sandbox\tread-only');
    expect(runtimeCall).toContain('--model\tgpt-5.5');
    expect(runtimeCall).toContain('-C\t' + workspace);
    expect(runtimeCall).not.toContain('danger-full-access');
  });
});
