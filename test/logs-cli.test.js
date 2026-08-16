const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  inspectLogs,
  parseLogsArgs,
  readTail,
  runLogsCommand,
} = require('../src/logs-cli');

function makeTempChatccDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-logs-test-'));
}

describe('logs CLI', () => {
  test('parses logs options', () => {
    expect(parseLogsArgs(['--tail', '5', '--grep', 'ChatTrace'])).toEqual({ tail: 5, follow: false, grep: 'ChatTrace' });
    expect(parseLogsArgs(['--tail=7', '--follow'])).toEqual({ tail: 7, follow: true, grep: '' });
    expect(() => parseLogsArgs(['--tail', '0'])).toThrow('--tail must be a positive integer');
    expect(() => parseLogsArgs(['--bad'])).toThrow('Unknown logs option');
  });

  test('locates current or latest log', () => {
    const dir = makeTempChatccDir();
    fs.writeFileSync(path.join(dir, 'agent-2026-07-10.log'), 'old\n', 'utf-8');
    fs.writeFileSync(path.join(dir, 'agent-2026-07-11.log'), 'new\n', 'utf-8');

    const info = inspectLogs({ chatccDir: dir });

    expect(info.exists).toBe(true);
    expect(path.basename(info.file)).toMatch(/^agent-\d{4}-\d{2}-\d{2}\.log$/);
    expect(info.available_logs.length).toBe(2);
  });

  test('tails and greps log lines', () => {
    const dir = makeTempChatccDir();
    const file = path.join(dir, 'agent-2026-07-10.log');
    fs.writeFileSync(file, [
      'line 1',
      '[ChatTrace] start',
      'line 3',
      '[ChatTrace] end',
    ].join('\n'), 'utf-8');

    expect(readTail(file, { tail: 2, grep: '' })).toEqual(['line 3', '[ChatTrace] end']);
    expect(readTail(file, { tail: 4, grep: 'ChatTrace' })).toEqual(['[ChatTrace] start', '[ChatTrace] end']);
  });

  test('prints clear message when no logs exist', () => {
    const dir = makeTempChatccDir();
    let output = '';
    const code = runLogsCommand([], {
      chatccDir: dir,
      stdout: { write: text => { output += text; } },
      stderr: { write: () => {} },
    });

    expect(code).toBe(1);
    expect(output).toContain('No Agent logs found yet');
  });

  test('prints tailed log output', () => {
    const dir = makeTempChatccDir();
    fs.writeFileSync(path.join(dir, 'agent-2026-07-10.log'), 'a\nb\nc\n', 'utf-8');
    let output = '';
    const code = runLogsCommand(['--tail', '2'], {
      chatccDir: dir,
      stdout: { write: text => { output += text; } },
      stderr: { write: () => {} },
    });

    expect(code).toBe(0);
    expect(output).toContain('b\nc');
    expect(output).not.toContain('\na\n');
  });
});
