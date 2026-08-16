const fs = require('fs');
const path = require('path');
const {
  MISSING_FINAL_AFTER_TOOL_TEXT,
  adapterProfileForClaudeCodeVersion,
  createReplyState,
  finalTextForClose,
  missingPostToolFinal,
  normalizeClaudeEvent,
} = require('../src/claude-adapter');

const fixturesRoot = path.join(__dirname, '..', 'fixtures', 'claude-code');

function readJsonl(filePath) {
  return fs.readFileSync(filePath, 'utf8')
    .split(/\n+/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function fixtureCases() {
  const cases = [];
  for (const version of fs.readdirSync(fixturesRoot)) {
    const versionDir = path.join(fixturesRoot, version);
    if (!fs.statSync(versionDir).isDirectory()) continue;
    for (const name of fs.readdirSync(versionDir).filter(file => file.endsWith('.jsonl'))) {
      const stem = name.replace(/\.jsonl$/, '');
      cases.push({
        name: `${version}/${stem}`,
        jsonlPath: path.join(versionDir, name),
        metaPath: path.join(versionDir, `${stem}.meta.json`),
      });
    }
  }
  return cases;
}

describe('Claude Code versioned protocol fixtures', () => {
  test.each(fixtureCases())('$name replays to stable ChatCC events', ({ jsonlPath, metaPath }) => {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const replyState = createReplyState({ requestID: 'req-fixture', msgID: 'msg-fixture', sessionID: 'sess-fixture' });
    const outputTypes = [];

    for (const event of readJsonl(jsonlPath)) {
      const outputs = normalizeClaudeEvent(event, {
        replyState,
        msgID: 'msg-fixture',
        sessionID: 'sess-fixture',
        requestID: 'req-fixture',
      });
      outputTypes.push(...outputs.map(output => output.type));
    }

    expect(replyState.runtimeMetadata).toMatchObject({
      claude_code_version: meta.claude_code_version,
      adapter_profile: meta.adapter_profile,
    });
    expect(adapterProfileForClaudeCodeVersion(meta.claude_code_version)).toBe(meta.adapter_profile);
    expect(outputTypes).toEqual(meta.expected_events);

    const closeText = finalTextForClose(0, { replyState, finalResultText: replyState.finalResultText });
    if (meta.expected_final_state === 'missing_final_diagnostic') {
      expect(missingPostToolFinal(replyState)).toBe(true);
      expect(closeText).toBe(MISSING_FINAL_AFTER_TOOL_TEXT);
    } else {
      expect(meta.expected_final_state).toBe('final_text');
      expect(closeText).toBeTruthy();
    }
  });
});
