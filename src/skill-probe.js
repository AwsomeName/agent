const { collectSkillInventory } = require('./skill-inventory');
const { getRuntimeMeta } = require('./runtimes');

function normalizeTrigger(value) {
  const trigger = String(value || '').trim();
  return trigger.startsWith('/') ? trigger : '';
}

function runtimeCanReceiveSkill(runtimeMeta = {}) {
  const id = runtimeMeta.id || '';
  const caps = runtimeMeta.capabilities || {};
  if (id === 'codex') return !!(caps.codex_exec_json || caps.streaming);
  if (id === 'claude_code') return !!caps.streaming;
  return !!caps.streaming;
}

function probeSkill(options = {}) {
  const skillID = String(options.skillID || options.skill_id || '').trim();
  const requestedTrigger = normalizeTrigger(options.trigger);
  const inventory = options.inventory || collectSkillInventory(options);
  const runtimeMeta = options.runtimeMeta || getRuntimeMeta();

  if (!skillID) {
    return {
      ok: false,
      status: 'failed',
      reason: 'missing_skill_id',
      probe_mode: 'metadata',
      runtime: runtimeMeta.id || '',
    };
  }

  const skill = (inventory.skills || []).find(item => item.skill_id === skillID || item.name === skillID);
  if (!skill) {
    return {
      ok: false,
      status: 'not_installed',
      reason: 'skill_not_found_in_inventory',
      skill_id: skillID,
      probe_mode: 'metadata',
      runtime: runtimeMeta.id || '',
    };
  }

  const triggers = Array.isArray(skill.triggers) ? skill.triggers.filter(normalizeTrigger) : [];
  const trigger = requestedTrigger || triggers[0] || '';
  if (!trigger || !triggers.includes(trigger)) {
    return {
      ok: false,
      status: 'failed',
      reason: 'trigger_not_found',
      skill_id: skill.skill_id,
      trigger,
      available_triggers: triggers,
      probe_mode: 'metadata',
      runtime: runtimeMeta.id || '',
    };
  }

  if (!runtimeCanReceiveSkill(runtimeMeta)) {
    return {
      ok: false,
      status: 'unsupported',
      reason: 'runtime_does_not_advertise_skill_passthrough',
      skill_id: skill.skill_id,
      trigger,
      available_triggers: triggers,
      probe_mode: 'metadata',
      runtime: runtimeMeta.id || '',
    };
  }

  return {
    ok: true,
    status: 'verified',
    reason: 'metadata_probe_passed',
    skill_id: skill.skill_id,
    name: skill.name,
    description: skill.description || '',
    trigger,
    available_triggers: triggers,
    install_path: skill.install_path || '',
    scope: skill.scope || '',
    source: skill.source || '',
    disable_model_invocation: skill.disable_model_invocation === true,
    probe_mode: 'metadata',
    runtime: runtimeMeta.id || '',
    runtime_label: runtimeMeta.label || runtimeMeta.id || '',
    runtime_version: runtimeMeta.version || '',
  };
}

module.exports = {
  probeSkill,
  runtimeCanReceiveSkill,
};
