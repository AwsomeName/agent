const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  doctorSkill,
  installSkill,
  listSkills,
  removeSkill,
} = require('../src/skill-manager');

describe('Agent skill manager', () => {
  function tempHome() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'chatcc-skill-manager-'));
  }

  test('installs built-in grill-me into the ChatCC global skill root', () => {
    const home = tempHome();

    const result = installSkill('grill-me', { home });

    expect(result).toEqual({
      changed: true,
      skill_id: 'grill-me',
      install_path: '~/.agents/skills/grill-me',
      reason: 'installed',
    });
    expect(fs.existsSync(path.join(home, '.agents/skills/grill-me/SKILL.md'))).toBe(true);

    const inventory = listSkills({ home });
    expect(inventory.skills).toEqual([
      expect.objectContaining({
        skill_id: 'grill-me',
        install_path: '~/.agents/skills/grill-me',
        triggers: ['/grilling'],
        disable_model_invocation: true,
      }),
    ]);
  });

  test('does not overwrite an existing skill unless forced', () => {
    const home = tempHome();
    const skillFile = path.join(home, '.agents/skills/grill-me/SKILL.md');
    installSkill('grill-me', { home });
    fs.writeFileSync(skillFile, 'custom local content');

    const skipped = installSkill('grill-me', { home });

    expect(skipped.changed).toBe(false);
    expect(skipped.reason).toBe('already_installed');
    expect(fs.readFileSync(skillFile, 'utf8')).toBe('custom local content');

    const forced = installSkill('grill-me', { home, force: true });
    expect(forced.changed).toBe(true);
    expect(fs.readFileSync(skillFile, 'utf8')).toContain('Run a `/grilling` session.');
  });

  test('doctors and removes an installed built-in skill', () => {
    const home = tempHome();
    installSkill('grill-me', { home });

    expect(doctorSkill('grill-me', { home })).toEqual(expect.objectContaining({
      ok: true,
      installed: true,
      skill_id: 'grill-me',
      install_path: '~/.agents/skills/grill-me',
      triggers: ['/grilling'],
    }));

    const removed = removeSkill('grill-me', { home });
    expect(removed.changed).toBe(true);
    expect(doctorSkill('grill-me', { home })).toEqual(expect.objectContaining({
      ok: false,
      installed: false,
    }));
  });

  test('rejects unsupported skills instead of installing arbitrary names', () => {
    expect(() => installSkill('unknown-skill', { home: tempHome() })).toThrow(/Unsupported skill/);
  });
});
