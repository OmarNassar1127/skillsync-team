// `skillsync log <item>` and `skillsync rollback <item> [version|commit]`.
// Both read the shared repo's git history; rollback restores an old version into your
// local copy and leaves sharing it to `skillsync push`.
import fs from 'fs-extra';
import { dirname } from 'node:path';
import chalk from 'chalk';
import { readConfig } from '../lib/config.js';
import { getGit, pullLatest } from '../lib/git.js';
import { readRegistry } from '../lib/registry.js';
import { log } from '../lib/logger.js';
import { SkillSyncError } from '../lib/errors.js';
import { parseSelector, section, invalidNameError } from '../lib/items.js';
import { findSkillFile, replaceSkill } from '../lib/skills.js';
import { setFileVersion } from '../lib/frontmatter.js';
import { relPath, snapshotAt, versionOf, writeSnapshot, recordBases } from '../lib/merge.js';

async function history(kind, name, limit = 30) {
  const raw = await getGit().raw([
    'log', `-${limit}`, '--format=%H%x09%ad%x09%an%x09%s', '--date=short', '--', relPath(kind, name),
  ]);
  const rows = [];
  for (const line of raw.split('\n').filter(Boolean)) {
    const [sha, date, author, subject] = line.split('\t');
    let snap = null;
    try {
      snap = await snapshotAt(sha, kind, name);
    } catch {
      // Deleted in this commit.
    }
    const present = snap && Object.keys(snap).length > 0;
    rows.push({ sha, date, author, subject, snap: present ? snap : null, version: present ? versionOf(snap, kind) : null });
  }
  return rows;
}

function resolve(input) {
  const sel = parseSelector(input);
  if (!sel.kind.isValidName(sel.name)) throw invalidNameError(input);
  return sel;
}

export async function logCmd(item) {
  await readConfig();
  const { kind, name, id } = resolve(item);
  await pullLatest().catch(err => log.warn(`${err.message} Showing the last fetched history.`));
  const rows = await history(kind, name);
  if (rows.length === 0) {
    throw new SkillSyncError(`${id} has no history in the shared repo.`, 'Run: skillsync list');
  }
  log.header(`${id} history`);
  for (const r of rows) {
    const v = r.snap ? `v${r.version || '?'}`.padEnd(10) : chalk.red('removed'.padEnd(10));
    log.plain(`  ${chalk.yellow(r.sha.slice(0, 7))}  ${r.date}  ${v} ${chalk.dim(r.subject)}`);
  }
  log.newline();
  log.dim(`Restore one locally: skillsync rollback ${id} <version|commit>`);
}

export async function rollback(item, ref) {
  await readConfig();
  const { kind, name, id } = resolve(item);
  await pullLatest();
  const rows = (await history(kind, name, 100)).filter(r => r.snap);
  if (rows.length === 0) throw new SkillSyncError(`${id} has no history in the shared repo.`, 'Run: skillsync list');

  let target;
  if (!ref) {
    // Default: the newest version that differs from the current one.
    target = rows.find(r => r.version !== rows[0].version) || rows[1];
  } else {
    const want = String(ref).replace(/^v/, '');
    target = rows.find(r => r.version === want) || rows.find(r => r.sha.startsWith(String(ref)));
  }
  if (!target) {
    throw new SkillSyncError(
      ref ? `No version or commit "${ref}" in ${id}'s history.` : `${id} has only one version.`,
      `See the history: skillsync log ${id}`
    );
  }

  const localPath = kind.localPath(name);
  let backupPath = null;
  if (await fs.pathExists(localPath)) backupPath = await kind.backup(name);
  if (kind.kind === 'agent') await writeSnapshot(target.snap, dirname(localPath));
  else await replaceSkill(localPath, (dir) => writeSnapshot(target.snap, dir));

  // Carry the current shared version number so the next push bumps past it.
  const current = section(await readRegistry(), kind)[name]?.skillVersion;
  const mainFile = kind.kind === 'agent' ? localPath : findSkillFile(localPath)?.path;
  if (current && mainFile) setFileVersion(mainFile, current);

  // The rollback replaces the current shared version on purpose, so push needs no merge.
  await recordBases([id]);

  log.success(`Restored ${id} as of v${target.version || '?'} (${target.sha.slice(0, 7)}, ${target.date}) into ${kind.localLabel}`);
  if (backupPath) log.dim(`Your previous copy: ${backupPath}`);
  log.dim(`Share it with the team: skillsync push ${id}`);
}
