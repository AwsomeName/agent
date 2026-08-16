const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  collectSkillInventory,
  extractTriggers,
  parseFrontMatter,
} = require('../src/skill-inventory');

describe('Agent skill inventory', () => {
  function tempHome() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-skills-'));
  }

  function writeSkill(home, relativeDir, content) {
    const dir = path.join(home, relativeDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
    return dir;
  }

  test('parses simple SKILL front matter and slash triggers', () => {
    const text = [
      '---',
      'name: grill-me',
      'description: A relentless interview',
      'disable-model-invocation: true',
      '---',
      '',
      'Run `/grilling` or `/grill-review`.',
    ].join('\n');

    expect(parseFrontMatter(text)).toEqual({
      name: 'grill-me',
      description: 'A relentless interview',
      'disable-model-invocation': true,
    });
    expect(extractTriggers(text)).toEqual(['/grilling', '/grill-review']);
  });

  test('scans allowed global skill roots without exposing system skills', () => {
    const home = tempHome();
    writeSkill(home, '.agents/skills/grill-me', [
      '---',
      'name: grill-me',
      'description: Review plans strictly',
      'disable-model-invocation: true',
      '---',
      '',
      'Run `/grilling`.',
    ].join('\n'));
    writeSkill(home, '.codex/skills/doc-helper', [
      '---',
      'name: doc-helper',
      'description: Docs helper',
      '---',
      '',
      'Run `/docs`.',
    ].join('\n'));
    writeSkill(home, '.codex/skills/.system/hidden', [
      '---',
      'name: hidden',
      '---',
      '',
      'Run `/hidden`.',
    ].join('\n'));

    const inventory = collectSkillInventory({ home });

    expect(inventory.version).toBe(1);
    expect(inventory.roots).toEqual([
      { scope: 'agents', path: '~/.agents/skills' },
      { scope: 'codex', path: '~/.codex/skills' },
    ]);
    expect(inventory.skills).toEqual(expect.arrayContaining([
      expect.objectContaining({
        skill_id: 'grill-me',
        description: 'Review plans strictly',
        triggers: ['/grilling'],
        installed: true,
        scope: 'agents',
        install_path: '~/.agents/skills/grill-me',
        source: 'local',
        disable_model_invocation: true,
      }),
      expect.objectContaining({
        skill_id: 'doc-helper',
        triggers: ['/docs'],
        scope: 'codex',
        install_path: '~/.codex/skills/doc-helper',
      }),
    ]));
    expect(inventory.skills.map(skill => skill.skill_id)).not.toContain('hidden');
  });
});
