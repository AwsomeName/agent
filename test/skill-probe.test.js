const { probeSkill, runtimeCanReceiveSkill } = require('../src/skill-probe');

describe('Agent skill probe', () => {
  const inventory = {
    version: 1,
    skills: [{
      skill_id: 'grill-me',
      name: 'grill-me',
      description: 'Review plans strictly',
      triggers: ['/grilling'],
      installed: true,
      scope: 'agents',
      install_path: '~/.agents/skills/grill-me',
      source: 'local',
      disable_model_invocation: true,
    }],
  };

  test('metadata-verifies an installed skill trigger for codex runtime', () => {
    const result = probeSkill({
      skillID: 'grill-me',
      trigger: '/grilling',
      inventory,
      runtimeMeta: {
        id: 'codex',
        label: 'Codex',
        version: 'codex test',
        capabilities: { streaming: true, codex_exec_json: true },
      },
    });

    expect(result).toEqual(expect.objectContaining({
      ok: true,
      status: 'verified',
      reason: 'metadata_probe_passed',
      skill_id: 'grill-me',
      trigger: '/grilling',
      probe_mode: 'metadata',
      runtime: 'codex',
      disable_model_invocation: true,
    }));
  });

  test('fails when skill is not installed', () => {
    expect(probeSkill({
      skillID: 'missing',
      inventory,
      runtimeMeta: { id: 'codex', capabilities: { streaming: true } },
    })).toEqual(expect.objectContaining({
      ok: false,
      status: 'not_installed',
      reason: 'skill_not_found_in_inventory',
    }));
  });

  test('fails when requested trigger is not declared by the skill', () => {
    expect(probeSkill({
      skillID: 'grill-me',
      trigger: '/wrong',
      inventory,
      runtimeMeta: { id: 'codex', capabilities: { streaming: true } },
    })).toEqual(expect.objectContaining({
      ok: false,
      status: 'failed',
      reason: 'trigger_not_found',
      available_triggers: ['/grilling'],
    }));
  });

  test('reports unsupported runtime metadata', () => {
    expect(runtimeCanReceiveSkill({ id: 'unknown', capabilities: {} })).toBe(false);
    expect(probeSkill({
      skillID: 'grill-me',
      inventory,
      runtimeMeta: { id: 'unknown', capabilities: {} },
    })).toEqual(expect.objectContaining({
      ok: false,
      status: 'unsupported',
      reason: 'runtime_does_not_advertise_skill_passthrough',
    }));
  });
});
