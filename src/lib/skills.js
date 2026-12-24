import fs from 'fs-extra';
import { join, relative, basename, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parseFrontmatter, bumpFileVersion, versionWarning, isoDate } from './frontmatter.js';
import { SKILLS_DIR, ARCHIVE_DIR, REPO_DIR } from './paths.js';
import { swapDir } from './atomic.js';

const ARCHIVE_META = '.archive-meta.json';

const EXCLUDE_PATTERNS = ['.git', '.DS_Store', 'node_modules'];

function shouldExclude(name) {
  return EXCLUDE_PATTERNS.includes(name);
}

export function findSkillFile(skillDir) {
  for (const name of ['SKILL.md', 'skill.md']) {
    const filePath = join(skillDir, name);
    if (fs.existsSync(filePath)) {
      return { path: filePath, filename: name };
    }
  }
  return null;
}

export function parseSkillMetadata(skillDir) {
  const skillFile = findSkillFile(skillDir);
  const dirName = skillDir.split('/').pop();

  if (!skillFile) {
    return {
      name: dirName,
      description: '',
      author: 'unknown',
      version: '0.0.0',
      date: new Date().toISOString().split('T')[0],
      hasAllowedTools: false,
      skillFile: null,
    };
  }

  const raw = fs.readFileSync(skillFile.path, 'utf8');

  let parsed;
  try {
    parsed = parseFrontmatter(raw);
  } catch (err) {
    // Malformed or disallowed frontmatter (e.g. `---js`). Don't let one bad skill
    // crash list/status/search — return a flagged fallback so callers can skip it.
    return {
      name: dirName,
      description: '',
      author: 'unknown',
      version: '0.0.0',
      date: new Date().toISOString().split('T')[0],
      hasAllowedTools: false,
      skillFile: skillFile.filename,
      invalid: true,
      error: err.message,
    };
  }
  const { data, content } = parsed;

  const hasData = data && Object.keys(data).length > 0;

  let description = '';
  if (hasData && data.description) {
    description = typeof data.description === 'string'
      ? data.description.trim()
      : String(data.description).trim();
  } else {
    const lines = content.split('\n').filter(l => l.trim() && !l.startsWith('#'));
    description = lines.slice(0, 3).join(' ').trim().slice(0, 300);
  }

  return {
    name: (hasData && data.name) || dirName,
    description,
    author: (hasData && data.author) || 'unknown',
    version: (hasData && data.version) || '0.0.0',
    date: isoDate(hasData && data.date),
    hasAllowedTools: hasData && Array.isArray(data['allowed-tools']),
    skillFile: skillFile.filename,
  };
}

export async function listLocalSkills() {
  if (!await fs.pathExists(SKILLS_DIR)) {
    return [];
  }

  const entries = await fs.readdir(SKILLS_DIR, { withFileTypes: true });
  const skills = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || shouldExclude(entry.name)) continue;

    const skillDir = join(SKILLS_DIR, entry.name);
    const metadata = parseSkillMetadata(skillDir);
    skills.push({
      name: entry.name,
      path: skillDir,
      metadata,
    });
  }

  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

async function walkDir(dir, skipped = []) {
  const files = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (shouldExclude(entry.name)) {
      skipped.push(fullPath);
    } else if (entry.isDirectory()) {
      files.push(...await walkDir(fullPath, skipped));
    } else {
      files.push(fullPath);
    }
  }

  return files;
}

// Files that a .gitignore inside the skill excludes. Git never commits those, so they
// are not part of what is shared.
function gitIgnored(skillDir, rels) {
  if (!rels.some(rel => basename(rel) === '.gitignore')) return new Set();
  const res = spawnSync('git', [
    '-c', 'core.excludesFile=/dev/null', `--git-dir=${join(REPO_DIR, '.git')}`, `--work-tree=${skillDir}`,
    'check-ignore', '--no-index', '--stdin', '-z',
  ], { cwd: skillDir, input: rels.join('\0'), encoding: 'utf8' });
  return new Set((res.stdout || '').split('\0').filter(Boolean));
}

// { synced, unsynced }: paths relative to the skill. `unsynced` is what stays on this
// machine: .git, node_modules, .DS_Store and gitignored files.
async function splitFiles(skillDir) {
  const skipped = [];
  const rels = (await walkDir(skillDir, skipped)).map(f => relative(skillDir, f)).sort();
  const ignored = gitIgnored(skillDir, rels);
  return {
    synced: rels.filter(rel => !ignored.has(rel)),
    unsynced: [...skipped.map(f => relative(skillDir, f)), ...ignored],
  };
}

export async function listSkillFiles(skillDir) {
  return (await splitFiles(skillDir)).synced;
}

// Refuse symlinks in a skill. Skills sync through a shared repo that SkillSync treats as
// untrusted; a symlink (e.g. `leaked.txt -> ~/.ssh/id_rsa`) would otherwise have its
// target's content copied across the trust boundary: into ~/.claude/skills on pull, or
// into the shared repo on push. Fail closed.
export async function assertNoSymlinks(dir) {
  for (const rel of await listSkillFiles(dir)) {
    if ((await fs.lstat(join(dir, rel))).isSymbolicLink()) {
      throw new Error(`Refusing to copy skill: "${rel}" is a symbolic link. Skills must not contain symlinks (possible tampering in the shared repo).`);
    }
  }
}

// The same check for a skill in the shared repo, where the folder itself can be a link.
export async function assertSafeRepoSkill(dir) {
  if ((await fs.lstat(dir)).isSymbolicLink()) {
    throw new Error(`Refusing to copy skill: "${basename(dir)}" is a symbolic link (possible tampering in the shared repo).`);
  }
  await assertNoSymlinks(dir);
}

// A symlink counts as its target path: it is never followed, and never shared.
export async function readEntry(file) {
  return (await fs.lstat(file)).isSymbolicLink() ? Buffer.from(await fs.readlink(file)) : fs.readFile(file);
}

export async function computeChecksum(skillDir) {
  const hash = createHash('sha256');
  // Hash order is the order of the full paths, as in every earlier version.
  for (const relPath of await listSkillFiles(skillDir)) {
    hash.update(relPath);
    hash.update(await readEntry(join(skillDir, relPath)));
  }

  return 'sha256:' + hash.digest('hex');
}

async function copyFiles(src, dest) {
  for (const rel of await listSkillFiles(src)) {
    await fs.ensureDir(dirname(join(dest, rel)));
    await fs.copyFile(join(src, rel), join(dest, rel));
  }
}

export async function copySkillToRepo(skillName, skillsDir, repoSkillsDir) {
  validateSkillName(skillName);
  const src = join(skillsDir, skillName);

  await assertNoSymlinks(src);
  // Replace, not overlay: a file deleted locally must disappear from the repo too.
  await swapDir(join(repoSkillsDir, skillName), (dir) => copyFiles(src, dir), { stageRoot: join(repoSkillsDir, '..', '.git') });
}

export async function copySkillFromRepo(skillName, repoSkillsDir, skillsDir) {
  validateSkillName(skillName);
  const src = join(repoSkillsDir, skillName);

  await assertSafeRepoSkill(src);
  // Replace, not overlay: a file deleted upstream must disappear locally too.
  // Callers back up a locally changed skill before this.
  await replaceSkill(join(skillsDir, skillName), (dir) => copyFiles(src, dir));
}

// Replace a local skill and keep the files in it that are not shared.
export async function replaceSkill(dest, build) {
  await swapDir(dest, build, { unsynced: async (dir) => (await splitFiles(dir)).unsynced });
}

// What a skill can do without a permission prompt: `hooks` run commands, `allowed-tools`
// pre-approves tools (https://code.claude.com/docs/en/skills).
export function skillGrants(skillDir) {
  const file = findSkillFile(skillDir);
  let data = {};
  try {
    if (file) data = parseFrontmatter(fs.readFileSync(file.path, 'utf8')).data || {};
  } catch {
    // Claude Code cannot read this frontmatter either.
  }
  const tools = data['allowed-tools'];
  return {
    hooks: data.hooks ? JSON.stringify(data.hooks) : '',
    tools: Array.isArray(tools) ? tools.join(', ') : String(tools || ''),
  };
}

export function validateSkillForPush(skillDir) {
  const errors = [];
  const warnings = [];
  const dirName = skillDir.split('/').pop();

  const skillFile = findSkillFile(skillDir);
  if (!skillFile) {
    errors.push('No SKILL.md (or skill.md) file found in the skill directory.');
    return { errors, warnings };
  }

  let raw;
  try {
    raw = fs.readFileSync(skillFile.path, 'utf8');
  } catch (err) {
    errors.push(`Could not read ${skillFile.filename}: ${err.message}`);
    return { errors, warnings };
  }

  let parsed;
  try {
    parsed = parseFrontmatter(raw);
  } catch (err) {
    errors.push(`Malformed YAML frontmatter in ${skillFile.filename}: ${err.message}`);
    return { errors, warnings };
  }

  const data = parsed.data || {};
  const hasFrontmatter = Object.keys(data).length > 0;

  if (!hasFrontmatter) {
    errors.push(`${skillFile.filename} has no YAML frontmatter (expected --- ... --- block at the top).`);
    return { errors, warnings };
  }

  const description = typeof data.description === 'string' ? data.description.trim() : '';
  if (!description) {
    errors.push(`Frontmatter is missing a non-empty "description:" field.`);
  } else if (description.length < 10) {
    warnings.push(`"description" is very short (${description.length} chars). Aim for one clear sentence.`);
  }

  if (data.name && typeof data.name === 'string' && data.name !== dirName) {
    warnings.push(`Frontmatter "name: ${data.name}" doesn't match directory name "${dirName}".`);
  }

  const vWarn = versionWarning(data.version);
  if (vWarn) warnings.push(vWarn);

  return { errors, warnings };
}

export function bumpSkillVersion(skillDir, level = 'patch', { updateDate = true } = {}) {
  const skillFile = findSkillFile(skillDir);
  if (!skillFile) {
    throw new Error(`No SKILL.md found in ${skillDir}`);
  }
  return bumpFileVersion(skillFile.path, level, { updateDate });
}

export async function getSkillTimestamps(skillDir) {
  let bornAt = 0;
  let newestMtime = 0;

  try {
    const dirStat = await fs.stat(skillDir);
    if (dirStat.birthtimeMs && dirStat.birthtimeMs > 0) {
      bornAt = dirStat.birthtimeMs;
    }
    newestMtime = dirStat.mtimeMs || 0;

    const files = await walkDir(skillDir);
    for (const file of files) {
      try {
        const fst = await fs.stat(file);
        if (fst.mtimeMs > newestMtime) newestMtime = fst.mtimeMs;
      } catch {
        // ignore individual file stat errors
      }
    }
  } catch {
    // skill dir missing — leave zeros
  }

  return { bornAt, newestMtime };
}

export function effectiveSortTime(s) {
  return s.bornAt || s.newestMtime || 0;
}

export function validateSkillName(name, label = 'skill name') {
  if (!name || typeof name !== 'string') {
    throw new Error(`Invalid ${label}: empty or not a string.`);
  }
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: empty.`);
  }
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) {
    throw new Error(`Invalid ${label}: must not contain slashes or null bytes.`);
  }
  // Names are printed in the terminal and, by the hook, into Claude's context.
  if (/[\x00-\x1f\x7f-\x9f]/.test(trimmed)) {
    throw new Error(`Invalid ${label}: must not contain control characters.`);
  }
  if (trimmed === '.' || trimmed === '..' || trimmed.startsWith('..')) {
    throw new Error(`Invalid ${label}: must not be a relative path.`);
  }
  return trimmed;
}

export function isValidSkillName(name) {
  try { validateSkillName(name); return true; } catch { return false; }
}

export async function archiveSkill(skillName, { reason, archivedBy, version, checksum, wasShared } = {}) {
  const safe = validateSkillName(skillName, 'skill name');
  const src = join(SKILLS_DIR, safe);
  if (!await fs.pathExists(src)) {
    throw new Error(`Skill "${safe}" not found in ~/.claude/skills/`);
  }

  await fs.ensureDir(ARCHIVE_DIR);

  let dest = join(ARCHIVE_DIR, safe);
  if (await fs.pathExists(dest)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    dest = join(ARCHIVE_DIR, `${safe}-${stamp}`);
  }

  await fs.move(src, dest, { overwrite: false });

  const meta = {
    name: safe,
    archivedAt: new Date().toISOString(),
    archivedBy: archivedBy || 'unknown',
    lastVersion: version || null,
    lastChecksum: checksum || null,
    reason: reason || null,
    wasShared: !!wasShared,
  };
  await fs.writeJson(join(dest, ARCHIVE_META), meta, { spaces: 2 });

  return { archivePath: dest, meta };
}

export async function unarchiveSkill(archiveEntry) {
  const safeEntry = validateSkillName(archiveEntry, 'archive entry');
  const src = join(ARCHIVE_DIR, safeEntry);
  if (!await fs.pathExists(src)) {
    throw new Error(`Archived skill "${safeEntry}" not found in archive.`);
  }

  let meta = null;
  const metaPath = join(src, ARCHIVE_META);
  if (await fs.pathExists(metaPath)) {
    try {
      meta = await fs.readJson(metaPath);
    } catch {
      meta = null;
    }
  }

  const restoredName = (meta && meta.name) || safeEntry.replace(/-\d{4}-\d{2}-\d{2}T.*$/, '');
  validateSkillName(restoredName, 'restored skill name');
  const dest = join(SKILLS_DIR, restoredName);

  if (await fs.pathExists(dest)) {
    throw new Error(
      `A skill named "${restoredName}" already exists in ~/.claude/skills/. Archive or remove it first.`
    );
  }

  await fs.ensureDir(SKILLS_DIR);
  await fs.move(src, dest, { overwrite: false });

  const restoredMeta = join(dest, ARCHIVE_META);
  if (await fs.pathExists(restoredMeta)) {
    await fs.remove(restoredMeta);
  }

  return { restoredPath: dest, restoredName, meta };
}

export async function listArchivedSkills() {
  if (!await fs.pathExists(ARCHIVE_DIR)) return [];

  const entries = await fs.readdir(ARCHIVE_DIR, { withFileTypes: true });
  const items = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || shouldExclude(entry.name)) continue;
    const dirPath = join(ARCHIVE_DIR, entry.name);
    let meta = null;
    const metaPath = join(dirPath, ARCHIVE_META);
    if (await fs.pathExists(metaPath)) {
      try {
        meta = await fs.readJson(metaPath);
      } catch {
        meta = null;
      }
    }
    items.push({
      entry: entry.name,
      path: dirPath,
      meta,
    });
  }

  items.sort((a, b) => {
    const at = a.meta?.archivedAt || '';
    const bt = b.meta?.archivedAt || '';
    return bt.localeCompare(at);
  });
  return items;
}

export async function backupSkill(skillName, skillsDir, backupsDir) {
  validateSkillName(skillName);
  const src = join(skillsDir, skillName);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = join(backupsDir, `${skillName}-${timestamp}`);

  await fs.ensureDir(backupsDir);
  await fs.copy(src, dest, {
    dereference: true,
    filter: (srcPath) => {
      const name = srcPath.split('/').pop();
      return !shouldExclude(name);
    },
  });

  return dest;
}
