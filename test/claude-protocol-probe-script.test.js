const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function makeExecutableScript(dir, name, body) {
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${body}`);
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function runProbe(command, cwd) {
  return spawnSync(process.execPath, [
    path.join(__dirname, '../scripts/probe-claude-code-protocol.js'),
    '--command', command,
    '--cwd', cwd,
    '--timeout-ms', '1000',
  ], {
    cwd,
    encoding: 'utf8',
  });
}

describe('Claude protocol probe script', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-probe-script-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('exits zero when a control request is answered and a result is emitted', () => {
    const fakeClaude = makeExecutableScript(tmpDir, 'fake-claude-ok.js', `
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fake-session', claude_code_version: '2.1.190' }) + '\\n');
let sawUser = false;
let sawControlResponse = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  for (const line of chunk.split('\\n')) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === 'user' && !sawUser) {
      sawUser = true;
      process.stdout.write(JSON.stringify({
        type: 'control_request',
        request_id: 'ctrl-1',
        request: {
          request_id: 'ctrl-1',
          subtype: 'can_use_tool',
          tool_name: 'Bash',
          tool_input: { command: 'pwd' }
        }
      }) + '\\n');
    }
    if (event.type === 'control_response') {
      sawControlResponse = true;
      process.stdout.write(JSON.stringify({ type: 'result', result: 'OK' }) + '\\n');
      process.exit(0);
    }
  }
});
setTimeout(() => process.exit(sawControlResponse ? 0 : 1), 500);
`);

    const result = runProbe(fakeClaude, tmpDir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('"ok": true');
    expect(result.stdout).toContain('"controls"');
  });

  test('exits non-zero when no control request is observed', () => {
    const fakeClaude = makeExecutableScript(tmpDir, 'fake-claude-no-control.js', `
process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'fake-session', claude_code_version: '2.1.190' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', result: 'OK without tool' }) + '\\n');
process.exit(0);
`);

    const result = runProbe(fakeClaude, tmpDir);

    expect(result.status).toBe(3);
    expect(result.stdout).toContain('"ok": false');
    expect(result.stdout).toContain('missing_control_request');
  });
});
