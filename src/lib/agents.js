// Subagents: one markdown file per agent, ~/.claude/agents/<name>.md, stored in the
// shared repo as agents/<name>.md. Mirrors the skill helpers in skills.js.
import fs from 'fs-extra';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { AGENTS_DIR, ARCHIVE_AGENTS_DIR, BACKUPS_DIR } from './paths.js';
import { parseFrontmatter, bumpFileVersion, versionWarning } from './frontmatter.js';
import { checkAgentPolicy, parseTools } from './policy.js';
import { validateSkillName } from './skills.js';

const ARCHIVE_META = '.archive-meta.json';

export function agentFileName(name) {
  return `${name}.md`;
}

// Claude Code agent names cannot contain ":" (reserved for plugin scopes).
export function validateAgentName(name) {
  const safe = validateSkillName(name, 'subagent name');
  if (safe.includes(':') || safe.startsWith('-') || safe.startsWith('.')) {
    throw new Error(`Invalid subagent name "${safe}": must not contain ":" or start with "-" or ".".`);
  }
  return safe;
}

export function isValidAgentName(name) {
  try { validateAgentName(name); return true; } catch { return false; }
}

function readAgent(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return parseFrontmatter(raw);
}

export function parseAgentMetadata(filePath) {
  const fileName = filePath.split('/').pop();
  const fallbackName = fileName.replace(/\.md$/, '');
  const today = new Date().toISOString().split('T')[0];
  let data;
  try {
    data = readAgent(filePath).data || {};
  } catch (err) {
    return { name: fallbackName, description: '', author: 'unknown', version: '0.0.0', date: today, tools: null, invalid: true, error: err.message };
  }
  const description = data.description ? String(data.description).trim() : '';
  return {
    name: data.name ? String(data.name) : fallbackName,
    description,
    author: data.author || 'unknown',
    version: data.version ? String(data.version) : '0.0.0',
    date: data.date ? String(data.date).split('T')[0] : today,
    tools: parseTools(data.tools),
    model: data.model ? String(data.model) : null,
    hasAllowedTools: false,
  };
}

// Top-level regular *.md files only. Dotfiles, folders and symlinks are skipped.
export async function listLocalAgents(agentsDir = AGENTS_DIR) {
  if (!await fs.pathExists(agentsDir)) return [];
  const entries = await fs.readdir(agentsDir, { withFileTypes: true });
  const agents = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.md')) continue;
    const name = entry.name.slice(0, -3);
    if (!isValidAgentName(name)) continue;
    const path = join(agentsDir, entry.name);
    agents.push({ name, path, metadata: parseAgentMetadata(path) });
  }
  return agents.sort((a, b) => a.name.localeCompare(b.name));
}

export async function computeAgentChecksum(filePath) {
  const hash = createHash('sha256');
  hash.update(filePath.split('/').pop());
  hash.update(await fs.readFile(filePath));
  return 'sha256:' + hash.digest('hex');
}

// Refuse anything that is not a plain file (symlinks could leak local files across
// the trust boundary, the same reason skills refuse symlinks).
export async function assertPlainFile(filePath) {
  const st = await fs.lstat(filePath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to copy subagent: "${filePath.split('/').pop()}" is a symbolic link.`);
  }
  if (!st.isFile()) {
    throw new Error(`Refusing to copy subagent: "${filePath.split('/').pop()}" is not a regular file.`);
  }
}

export async function copyAgent(name, fromDir, toDir) {
  validateAgentName(name);
  const src = join(fromDir, agentFileName(name));
  const dest = join(toDir, agentFileName(name));
  await assertPlainFile(src);
  await fs.ensureDir(dirname(dest));
  await fs.copyFile(src, dest);
}

// Returns { errors, warnings } like validateSkillForPush. Policy violations are errors.
export function validateAgent(filePath, policy) {
  const errors = [];
  const warnings = [];
  const fileName = filePath.split('/').pop();
  const expectedName = fileName.replace(/\.md$/, '');

  let parsed;
  try {
    parsed = readAgent(filePath);
  } catch (err) {
    errors.push(`Malformed YAML frontmatter in ${fileName}: ${err.message}`);
    return { errors, warnings };
  }

  const data = parsed.data || {};
  if (Object.keys(data).length === 0) {
    errors.push(`${fileName} has no YAML frontmatter (expected --- ... --- block at the top).`);
    return { errors, warnings };
  }

  if (typeof data.name !== 'string' || data.name !== expectedName) {
    errors.push(`Frontmatter "name" must equal the file name "${expectedName}" (found: ${data.name === undefined ? 'nothing' : `"${data.name}"`}).`);
  }

  const description = typeof data.description === 'string' ? data.description.trim() : '';
  if (!description) {
    errors.push('Frontmatter is missing a non-empty "description:" field.');
  } else if (description.length < 10) {
    warnings.push(`"description" is very short (${description.length} chars). Aim for one clear sentence.`);
  }

  const vWarn = versionWarning(data.version);
  if (vWarn) warnings.push(vWarn);

  for (const v of checkAgentPolicy(data, policy)) errors.push(v);

  return { errors, warnings };
}

export function bumpAgentVersion(filePath, level = 'patch', opts) {
  return bumpFileVersion(filePath, level, opts);
}

export async function getAgentTimestamps(filePath) {
  try {
    const st = await fs.stat(filePath);
    return { bornAt: st.birthtimeMs > 0 ? st.birthtimeMs : 0, newestMtime: st.mtimeMs || 0 };
  } catch {
    return { bornAt: 0, newestMtime: 0 };
  }
}

export async function backupAgent(name, agentsDir = AGENTS_DIR, backupsDir = BACKUPS_DIR) {
  validateAgentName(name);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = join(backupsDir, 'agents', `${name}-${stamp}.md`);
  await fs.ensureDir(dirname(dest));
  await fs.copyFile(join(agentsDir, agentFileName(name)), dest);
  return dest;
}

// Archive layout: ~/.skillsync/archive-agents/<entry>/<name>.md + .archive-meta.json
export async function archiveAgent(name, { reason, archivedBy, version, checksum, wasShared } = {}) {
  const safe = validateAgentName(name);
  const src = join(AGENTS_DIR, agentFileName(safe));
  if (!await fs.pathExists(src)) {
    throw new Error(`Subagent "${safe}" not found in ~/.claude/agents/`);
  }
  let dest = join(ARCHIVE_AGENTS_DIR, safe);
  if (await fs.pathExists(dest)) {
    dest = join(ARCHIVE_AGENTS_DIR, `${safe}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  }
  await fs.ensureDir(dest);
  await fs.move(src, join(dest, agentFileName(safe)), { overwrite: false });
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

export async function listArchivedAgents() {
  if (!await fs.pathExists(ARCHIVE_AGENTS_DIR)) return [];
  const entries = await fs.readdir(ARCHIVE_AGENTS_DIR, { withFileTypes: true });
  const items = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dirPath = join(ARCHIVE_AGENTS_DIR, entry.name);
    let meta = null;
    try { meta = await fs.readJson(join(dirPath, ARCHIVE_META)); } catch { meta = null; }
    items.push({ entry: entry.name, path: dirPath, meta });
  }
  items.sort((a, b) => (b.meta?.archivedAt || '').localeCompare(a.meta?.archivedAt || ''));
  return items;
}

export async function unarchiveAgent(entry) {
  const safeEntry = validateSkillName(entry, 'archive entry');
  const src = join(ARCHIVE_AGENTS_DIR, safeEntry);
  if (!await fs.pathExists(src)) {
    throw new Error(`Archived subagent "${safeEntry}" not found in archive.`);
  }
  let meta = null;
  try { meta = await fs.readJson(join(src, ARCHIVE_META)); } catch { meta = null; }
  const restoredName = validateAgentName((meta && meta.name) || safeEntry.replace(/-\d{4}-\d{2}-\d{2}T.*$/, ''));
  const dest = join(AGENTS_DIR, agentFileName(restoredName));
  if (await fs.pathExists(dest)) {
    throw new Error(`A subagent named "${restoredName}" already exists in ~/.claude/agents/. Archive or remove it first.`);
  }
  await fs.ensureDir(AGENTS_DIR);
  await fs.move(join(src, agentFileName(restoredName)), dest, { overwrite: false });
  await fs.remove(src);
  return { restoredPath: dest, restoredName, meta };
}
