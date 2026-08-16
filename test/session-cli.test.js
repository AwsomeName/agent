const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  inspectSessions,
  parseSessionsArgs,
  runSessionsCommand,
} = require('../src/session-cli');

function makeTempChatccDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-sessions-test-'));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf-8');
}

describe('session CLI', () => {
  test('parses sessions options', () => {
    expect(parseSessionsArgs(['--json', '--limit', '5'])).toEqual({ json: true, limit: 5 });
    expect(parseSessionsArgs(['--limit=7'])).toEqual({ json: false, limit: 7 });
    expect(() => parseSessionsArgs(['--limit', '0'])).toThrow('--limit must be a positive integer');
    expect(() => parseSessionsArgs(['--bad'])).toThrow('Unknown sessions option');
  });

  test('inspects sessions without mutating local files', () => {
    const dir = makeTempChatccDir();
    const workspace = os.homedir();
    writeJson(path.join(dir, 'paired-clients.json'), {
      clients: [{ client_id: 'client-1', device_name: 'iPad' }],
    });
    writeJson(path.join(dir, 'sessions.json'), {
      'sess-ok': {
        clientID: 'client-1',
        workspacePath: workspace,
        runtime: 'claude-code',
        runtimeSessionId: 'runtime-1',
        claudeSessionId: 'runtime-1',
        workspaceRestricted: true,
        createdAt: 1000,
        lastActiveAt: 3000,
      },
      'sess-stale': {
        clientID: 'client-old',
        workspacePath: path.join(workspace, 'missing-chatcc-workspace-for-test'),
        runtime: 'codex',
        createdAt: 1000,
        lastActiveAt: 2000,
      },
    });

    const before = fs.readFileSync(path.join(dir, 'sessions.json'), 'utf-8');
    const report = inspectSessions({ chatccDir: dir, now: 5000, limit: 10 });
    const after = fs.readFileSync(path.join(dir, 'sessions.json'), 'utf-8');

    expect(after).toBe(before);
    expect(report.count).toBe(2);
    expect(report.shown[0]).toEqual(expect.objectContaining({
      session_id: 'sess-ok',
      client_id: 'client-1',
      runtime: 'claude-code',
      runtime_session_id: 'runtime-1',
      client_paired: true,
      workspace_exists: true,
      workspace_allowed: true,
    }));
    expect(report.shown[1].warnings).toContain('client is not in paired-clients.json');
    expect(report.shown[1].warnings).toContain('workspace path does not exist');
    expect(report.shown[1].warnings).toContain('missing runtimeSessionId');
  });

  test('prints JSON report', () => {
    const dir = makeTempChatccDir();
    writeJson(path.join(dir, 'sessions.json'), {});
    let output = '';
    const code = runSessionsCommand(['--json'], {
      chatccDir: dir,
      stdout: { write: (text) => { output += text; } },
      stderr: { write: () => {} },
    });

    expect(code).toBe(0);
    expect(JSON.parse(output)).toEqual(expect.objectContaining({
      count: 0,
      shown: [],
    }));
  });

  test('corrupt sessions file fails without renaming or deleting it', () => {
    const dir = makeTempChatccDir();
    const sessionsPath = path.join(dir, 'sessions.json');
    fs.writeFileSync(sessionsPath, '{not-json', 'utf-8');
    let errorOutput = '';

    const code = runSessionsCommand([], {
      chatccDir: dir,
      stdout: { write: () => {} },
      stderr: { write: (text) => { errorOutput += text; } },
    });

    expect(code).toBe(1);
    expect(errorOutput).toContain('sessions failed');
    expect(fs.existsSync(sessionsPath)).toBe(true);
    expect(fs.existsSync(`${sessionsPath}.broken`)).toBe(false);
  });
});
