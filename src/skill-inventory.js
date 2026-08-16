const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_SKILL_ROOTS = [
  { scope: 'agents', dir: '~/.agents/skills' },
  { scope: 'codex', dir: '~/.codex/skills' },
];

function expandHome(value, home = os.homedir()) {
  const raw = String(value || '');
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return path.join(home, raw.slice(2));
  return raw;
}

function safeRead(file, maxBytes = 64 * 1024) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return '';
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function parseFrontMatter(text) {
  const raw = String(text || '');
  if (!raw.startsWith('---')) return {};
  const end = raw.indexOf('\n---', 3);
  if (end < 0) return {};
  const body = raw.slice(3, end).trim();
  const result = {};
  for (const line of body.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value === 'true') result[key] = true;
    else if (value === 'false') result[key] = false;
    else result[key] = value;
  }
  return result;
}

function extractTriggers(text) {
  const triggers = new Set();
  const raw = String(text || '');
  const re = /`(\/[A-Za-z][A-Za-z0-9_-]{1,60})`/g;
  let match;
  while ((match = re.exec(raw)) && triggers.size < 10) {
    triggers.add(match[1]);
  }
  return [...triggers];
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

function scanSkillRoot(root, options = {}) {
  const home = options.home || os.homedir();
  const dir = expandHome(root.dir, home);
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const skills = [];
  for (const entry of entries) {
    if (skills.length >= (options.maxPerRoot || 50)) break;
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') && entry.name !== '.system') continue;
    if (entry.name === '.system') continue;
    const skillDir = path.join(dir, entry.name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    const content = safeRead(skillFile);
    if (!content) continue;
    const meta = parseFrontMatter(content);
    const name = String(meta.name || entry.name || '').trim();
    if (!name) continue;
    skills.push({
      skill_id: name.slice(0, 80),
      name: name.slice(0, 80),
      description: String(meta.description || '').trim().slice(0, 500),
      triggers: extractTriggers(content),
      installed: true,
      scope: root.scope,
      install_path: toTildePath(skillDir, home),
      source: 'local',
      disable_model_invocation: meta['disable-model-invocation'] === true,
    });
  }
  return skills;
}

function collectSkillInventory(options = {}) {
  const roots = options.roots || DEFAULT_SKILL_ROOTS;
  const home = options.home || os.homedir();
  const seen = new Set();
  const skills = [];
  for (const root of roots) {
    for (const skill of scanSkillRoot(root, { ...options, home })) {
      const key = `${skill.scope}:${skill.skill_id}:${skill.install_path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      skills.push(skill);
      if (skills.length >= (options.maxSkills || 100)) break;
    }
    if (skills.length >= (options.maxSkills || 100)) break;
  }
  return {
    version: 1,
    roots: roots.map(root => ({
      scope: root.scope,
      path: root.dir,
    })),
    skills,
  };
}

module.exports = {
  DEFAULT_SKILL_ROOTS,
  collectSkillInventory,
  extractTriggers,
  parseFrontMatter,
};
