const fs = require('fs');
const os = require('os');
const path = require('path');
const { collectSkillInventory } = require('./skill-inventory');

const BUILTIN_SKILLS = {
  'grill-me': {
    skill_id: 'grill-me',
    install_dir: '~/.agents/skills/grill-me',
    source_dir: path.join(__dirname, 'builtin-skills', 'grill-me'),
  },
};

function expandHome(value, home = os.homedir()) {
  const raw = String(value || '');
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return path.join(home, raw.slice(2));
  return raw;
}

function toTildePath(absPath, home = os.homedir()) {
  const normalizedHome = path.resolve(home);
  const normalizedPath = path.resolve(absPath);
  if (normalizedPath === normalizedHome) return '~';
  if (normalizedPath.startsWith(normalizedHome + path.sep)) {
    return '~/' + path.relative(normalizedHome, normalizedPath);
  }
  return normalizedPath;
}

function copyDirectory(src, dest) {
  const stat = fs.statSync(src);
  if (!stat.isDirectory()) {
    throw new Error(`Skill source is not a directory: ${src}`);
  }
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink in skill source: ${entry.name}`);
    }
    if (entry.isDirectory()) {
      copyDirectory(from, to);
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to);
    }
  }
}

function resolveBuiltinSkill(skillID) {
  const normalized = String(skillID || '').trim();
  if (!normalized) throw new Error('Skill id is required');
  const skill = BUILTIN_SKILLS[normalized];
  if (!skill) {
    throw new Error(`Unsupported skill: ${normalized}. Currently supported: ${Object.keys(BUILTIN_SKILLS).join(', ')}`);
  }
  return skill;
}

function listSkills(options = {}) {
  return collectSkillInventory(options);
}

function installSkill(skillID, options = {}) {
  const home = options.home || os.homedir();
  const force = options.force === true;
  const skill = resolveBuiltinSkill(skillID);
  const dest = expandHome(skill.install_dir, home);

  if (!fs.existsSync(skill.source_dir)) {
    throw new Error(`Built-in skill source missing: ${skill.skill_id}`);
  }
  if (fs.existsSync(dest)) {
    if (!force) {
      return {
        changed: false,
        skill_id: skill.skill_id,
        install_path: toTildePath(dest, home),
        reason: 'already_installed',
      };
    }
    fs.rmSync(dest, { recursive: true, force: true });
  }

  copyDirectory(skill.source_dir, dest);
  return {
    changed: true,
    skill_id: skill.skill_id,
    install_path: toTildePath(dest, home),
    reason: 'installed',
  };
}

function removeSkill(skillID, options = {}) {
  const home = options.home || os.homedir();
  const skill = resolveBuiltinSkill(skillID);
  const dest = expandHome(skill.install_dir, home);
  if (!fs.existsSync(dest)) {
    return {
      changed: false,
      skill_id: skill.skill_id,
      install_path: toTildePath(dest, home),
      reason: 'not_installed',
    };
  }
  fs.rmSync(dest, { recursive: true, force: true });
  return {
    changed: true,
    skill_id: skill.skill_id,
    install_path: toTildePath(dest, home),
    reason: 'removed',
  };
}

function doctorSkill(skillID, options = {}) {
  const home = options.home || os.homedir();
  const skill = resolveBuiltinSkill(skillID);
  const dest = expandHome(skill.install_dir, home);
  const skillFile = path.join(dest, 'SKILL.md');
  const installed = fs.existsSync(skillFile);
  const inventory = collectSkillInventory({ ...options, home });
  const match = inventory.skills.find(item => item.skill_id === skill.skill_id && item.install_path === toTildePath(dest, home));
  return {
    ok: installed && !!match,
    installed,
    skill_id: skill.skill_id,
    install_path: toTildePath(dest, home),
    triggers: match?.triggers || [],
    description: match?.description || '',
  };
}

module.exports = {
  BUILTIN_SKILLS,
  doctorSkill,
  installSkill,
  listSkills,
  removeSkill,
};
