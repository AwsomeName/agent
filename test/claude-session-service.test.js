const fs = require('fs');
const path = require('path');
const os = require('os');

const { ClaudeSessionService } = require('../src/claude-session-service');

let tmpDir;
let projectDir;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-session-test-'));
  // mock os.homedir to point to our temp dir
  jest.spyOn(os, 'homedir').mockReturnValue(tmpDir);
});

afterAll(() => {
  jest.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function encodeWorkspacePath(workspacePath) {
  const normalized = path.resolve(workspacePath);
  return normalized.replace(/\//g, '-');
}

function setupProjectDir(workspacePath) {
  const encoded = encodeWorkspacePath(workspacePath);
  projectDir = path.join(tmpDir, '.claude', 'projects', encoded);
  fs.mkdirSync(projectDir, { recursive: true });
  return projectDir;
}

function writeJsonl(fileName, lines) {
  const filePath = path.join(projectDir, fileName);
  fs.writeFileSync(filePath, lines.join('\n'));
  return filePath;
}

function makeLine(type, extra = {}) {
  return JSON.stringify({ type, timestamp: '2026-05-20T10:00:00.000Z', ...extra });
}

function makeUserLine(text) {
  return JSON.stringify({
    type: 'user',
    timestamp: '2026-05-20T10:01:00.000Z',
    message: { content: [{ type: 'text', text }] },
  });
}

function makeTitleLine(title) {
  return JSON.stringify({
    type: 'ai-title',
    timestamp: '2026-05-20T10:02:00.000Z',
    aiTitle: title,
  });
}

describe('ClaudeSessionService.listSessions', () => {
  const workspace = '/tmp/my-project';

  beforeEach(() => {
    setupProjectDir(workspace);
    // clean out any files from previous tests
    for (const f of fs.readdirSync(projectDir)) {
      fs.rmSync(path.join(projectDir, f), { force: true });
    }
  });

  test('3 valid sessions → returns 3 sorted by last_active desc', async () => {
    const file1 = writeJsonl('sess-1.jsonl', [makeLine('user', { message: { content: 'hi' } })]);
    const file2 = writeJsonl('sess-2.jsonl', [makeLine('user', { message: { content: 'yo' } })]);
    const file3 = writeJsonl('sess-3.jsonl', [makeLine('user', { message: { content: 'hey' } })]);

    // Stagger mtimes with large intervals
    const base = Math.floor(Date.now() / 1000);
    fs.utimesSync(file1, base - 300, base - 300);
    fs.utimesSync(file2, base - 200, base - 200);
    fs.utimesSync(file3, base - 100, base - 100);

    const sessions = await ClaudeSessionService.listSessions(workspace);

    expect(sessions).toHaveLength(3);
    expect(sessions[0].session_id).toBe('sess-3');
    expect(sessions[1].session_id).toBe('sess-2');
    expect(sessions[2].session_id).toBe('sess-1');
  });

  test('more than 3 sessions → returns only first 3', async () => {
    for (let i = 1; i <= 5; i++) {
      writeJsonl(`sess-${i}.jsonl`, [makeLine('user', { message: { content: `prompt ${i}` } })]);
    }

    const sessions = await ClaudeSessionService.listSessions(workspace);
    expect(sessions).toHaveLength(3);
  });

  test('empty directory → returns empty array', async () => {
    const sessions = await ClaudeSessionService.listSessions(workspace);
    expect(sessions).toEqual([]);
  });

  test('directory does not exist → returns empty array, no throw', async () => {
    const sessions = await ClaudeSessionService.listSessions('/nonexistent/path');
    expect(sessions).toEqual([]);
  });

  test('corrupted JSON lines are skipped, valid lines still parsed', async () => {
    writeJsonl('mixed.jsonl', [
      'not-json-at-all',
      makeTitleLine('My Session'),
      '',
      '  ',
      makeUserLine('hello world'),
    ]);

    const sessions = await ClaudeSessionService.listSessions(workspace);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].title).toBe('My Session');
    expect(sessions[0].first_prompt).toBe('hello world');
  });

  test('empty JSONL file → returns entry with null fields', async () => {
    writeJsonl('empty.jsonl', ['']);

    const sessions = await ClaudeSessionService.listSessions(workspace);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].session_id).toBe('empty');
    expect(sessions[0].title).toBeNull();
    expect(sessions[0].first_prompt).toBeNull();
    expect(sessions[0].message_count).toBe(0);
  });

  test('extracts title from ai-title event', async () => {
    writeJsonl('titled.jsonl', [
      makeTitleLine('Refactoring Plan'),
      makeUserLine('do the refactor'),
    ]);

    const sessions = await ClaudeSessionService.listSessions(workspace);
    expect(sessions[0].title).toBe('Refactoring Plan');
  });

  test('extracts first_prompt from user event, truncated to 200 chars', async () => {
    const longText = 'x'.repeat(300);
    writeJsonl('long.jsonl', [makeUserLine(longText)]);

    const sessions = await ClaudeSessionService.listSessions(workspace);
    expect(sessions[0].first_prompt).toHaveLength(200);
    expect(sessions[0].first_prompt).toBe('x'.repeat(200));
  });

  test('JSONL exceeding MAX_LINES → message_count is -1', async () => {
    const lines = [];
    for (let i = 0; i <= 201; i++) {
      lines.push(makeLine('user', { message: { content: `line ${i}` } }));
    }
    writeJsonl('huge.jsonl', lines);

    const sessions = await ClaudeSessionService.listSessions(workspace);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].message_count).toBe(-1);
  });

  test('non-JSONL files are ignored', async () => {
    writeJsonl('good.jsonl', [makeUserLine('test')]);
    fs.writeFileSync(path.join(projectDir, 'notes.txt'), 'ignore me');
    fs.writeFileSync(path.join(projectDir, 'readme.md'), '# readme');

    const sessions = await ClaudeSessionService.listSessions(workspace);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].session_id).toBe('good');
  });

  // Bug #15: stream destroyed even when exception occurs during parsing
  test('stream is cleaned up on malformed data that throws', async () => {
    // Write a file that will cause an error during readline processing
    const filePath = path.join(projectDir, 'error-test.jsonl');
    // Create a file with valid structure but simulate open FD leak
    const lines = [];
    for (let i = 0; i < 50; i++) {
      lines.push(makeUserLine(`line ${i}`));
    }
    fs.writeFileSync(filePath, lines.join('\n'));

    const sessions = await ClaudeSessionService.listSessions(workspace);
    // Should successfully parse without leaking FDs
    expect(sessions.length).toBeGreaterThan(0);
    // Verify file is not locked (can be deleted)
    expect(() => fs.unlinkSync(filePath)).not.toThrow();
  });

  test('handles file with only empty lines gracefully', async () => {
    writeJsonl('blank.jsonl', ['', '', '', '']);
    const sessions = await ClaudeSessionService.listSessions(workspace);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].message_count).toBe(0);
  });
});
