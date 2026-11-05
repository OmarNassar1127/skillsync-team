// One interface over the two item kinds SkillSync syncs: skills (a directory with
// SKILL.md) and subagents (one .md file). Commands address items by id:
//   "my-skill"        -> skill
//   "agent:reviewer"  -> subagent
// The id of a skill is its bare name, so every skill command reads exactly as before.
import { join } from 'node:path';
import { SKILLS_DIR, REPO_DIR, REPO_SKILLS_DIR, AGENTS_DIR, REPO_AGENTS_DIR, BACKUPS_DIR } from './paths.js';
import * as S from './skills.js';
import * as A from './agents.js';
import { SkillSyncError, SkillNotFoundError } from './errors.js';

export const AGENT_PREFIX = 'agent:';

export const SKILL = {
  kind: 'skill',
  noun: 'skill',
  registryKey: 'skills',
  localLabel: '~/.claude/skills/',
  id: (name) => name,
  localPath: (name, root = SKILLS_DIR) => join(root, name),
  repoPath: (name, repoDir = REPO_DIR) => join(repoDir, 'skills', name),
  listLocal: () => S.listLocalSkills(),
  checksum: (p) => S.computeChecksum(p),
  files: (p) => S.listSkillFiles(p),
  metadata: (p) => S.parseSkillMetadata(p),
  validate: (p) => S.validateSkillForPush(p),
  bump: (p, level) => S.bumpSkillVersion(p, level, { updateDate: true }),
  timestamps: (p) => S.getSkillTimestamps(p),
  copyToRepo: (name) => S.copySkillToRepo(name, SKILLS_DIR, REPO_SKILLS_DIR),
  copyFromRepo: (name, repoDir = REPO_DIR, root = SKILLS_DIR) => S.copySkillFromRepo(name, join(repoDir, 'skills'), root),
  backup: (name) => S.backupSkill(name, SKILLS_DIR, BACKUPS_DIR),
  archive: (name, meta) => S.archiveSkill(name, meta),
  listArchived: () => S.listArchivedSkills(),
  unarchive: (entry) => S.unarchiveSkill(entry),
  isValidName: (name) => S.isValidSkillName(name),
  validateName: (name) => S.validateSkillName(name),
};

export const AGENT = {
  kind: 'agent',
  noun: 'subagent',
  registryKey: 'agents',
  localLabel: '~/.claude/agents/',
  id: (name) => AGENT_PREFIX + name,
  localPath: (name, root = AGENTS_DIR) => join(root, A.agentFileName(name)),
  repoPath: (name, repoDir = REPO_DIR) => join(repoDir, 'agents', A.agentFileName(name)),
  listLocal: () => A.listLocalAgents(),
  checksum: (p) => A.computeAgentChecksum(p),
  files: async (p) => [p.split('/').pop()],
  metadata: (p) => A.parseAgentMetadata(p),
  validate: (p, policy) => A.validateAgent(p, policy),
  bump: (p, level) => A.bumpAgentVersion(p, level, { updateDate: true }),
  timestamps: (p) => A.getAgentTimestamps(p),
  copyToRepo: (name) => A.copyAgent(name, AGENTS_DIR, REPO_AGENTS_DIR),
  copyFromRepo: (name, repoDir = REPO_DIR, root = AGENTS_DIR) => A.copyAgent(name, join(repoDir, 'agents'), root),
  backup: (name) => A.backupAgent(name),
  archive: (name, meta) => A.archiveAgent(name, meta),
  listArchived: () => A.listArchivedAgents(),
  unarchive: (entry) => A.unarchiveAgent(entry),
  isValidName: (name) => A.isValidAgentName(name),
  validateName: (name) => A.validateAgentName(name),
};

export const KINDS = [SKILL, AGENT];

// "agent:x" -> AGENT, "skill:x" or "x" -> SKILL.
export function parseSelector(input) {
  const raw = String(input ?? '').trim();
  if (raw.startsWith(AGENT_PREFIX)) {
    const name = raw.slice(AGENT_PREFIX.length);
    return { kind: AGENT, name, id: AGENT.id(name) };
  }
  const name = raw.startsWith('skill:') ? raw.slice('skill:'.length) : raw;
  return { kind: SKILL, name, id: name };
}

// The registry section for a kind. Read-only callers get {} without mutating the
// registry, so a skills-only repo never gains an empty "agents" key.
export function section(registry, kind, { create = false } = {}) {
  if (!registry[kind.registryKey]) {
    if (!create) return {};
    registry[kind.registryKey] = {};
  }
  return registry[kind.registryKey];
}

export function notFound(kind, name, location = 'local') {
  if (kind === SKILL) return new SkillNotFoundError(name, location);
  const where = location === 'local' ? kind.localLabel : 'the shared repo';
  return new SkillSyncError(`Subagent "${name}" not found in ${where}`, 'Run: skillsync list  to see available skills and subagents');
}

export function invalidNameError(input) {
  const what = parseSelector(input).kind === AGENT ? 'subagent' : 'skill';
  return new SkillSyncError(
    `Invalid ${what} name: "${input}".`,
    'Skill names must contain only letters, digits, dashes, dots, or underscores — and must not be a relative path.'
  );
}

// "skill" / "skills" when every id is a skill (unchanged wording for skill-only use),
// "subagent(s)" when every id is an agent, "item(s)" when mixed.
export function nounFor(ids, count = ids.length) {
  const kinds = new Set(ids.map(id => parseSelector(id).kind.kind));
  const base = kinds.size === 1 && kinds.has('agent') ? 'subagent' : kinds.size > 1 ? 'item' : 'skill';
  return count === 1 ? base : `${base}s`;
}

// All local items of both kinds, each tagged with its kind and id.
export async function listLocalItems() {
  const out = [];
  for (const kind of KINDS) {
    for (const item of await kind.listLocal()) {
      out.push({ ...item, kind, id: kind.id(item.name) });
    }
  }
  return out;
}
