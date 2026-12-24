import fs from 'fs-extra';
import chalk from 'chalk';
import { readConfig, updateConfig } from '../lib/config.js';
import { pullLatest } from '../lib/git.js';
import { readRegistry } from '../lib/registry.js';
import { effectiveSortTime, skillGrants } from '../lib/skills.js';
import { log, spinner } from '../lib/logger.js';
import { pickSkillsToPull } from '../lib/picker.js';
import { readPolicy } from '../lib/policy.js';
import { KINDS, section, nounFor, parseSelector } from '../lib/items.js';
import { recordBases, lostChange, findBase, snapshotDisk, sameSnapshot, mergeIntoLocal, copyExec } from '../lib/merge.js';
import { unsubscribedSet } from './subscribe.js';

function isInteractive() {
  return process.stdin.isTTY && process.stdout.isTTY;
}

// A subagent from the shared repo is installed only if it passes validation and the
// repo policy. This also catches agents committed by hand, bypassing `skillsync push`.
export async function agentRefusal(kind, repoPath, policyState) {
  if (kind.kind !== 'agent') return null;
  if (policyState.error) return `repo policy unreadable: ${policyState.error}`;
  const { errors } = kind.validate(repoPath, policyState.policy);
  return errors.length > 0 ? errors.join(' ') : null;
}

export async function pull(options) {
  const config = await readConfig();

  const s1 = spinner('Pulling from shared repo...');
  try {
    await pullLatest({ theirs: options.theirs });
    s1.succeed('Pulled latest from remote');
  } catch (err) {
    s1.fail('Pull failed');
    throw err;
  }

  const registry = await readRegistry();
  const policyState = {};
  try {
    policyState.policy = await readPolicy();
  } catch (err) {
    policyState.error = err.message;
  }

  const wanted = options.skill ? parseSelector(options.skill).id : null;

  // Filter out any malformed registry keys (path traversal, slashes, null bytes).
  // A malicious shared repo could try to write outside ~/.claude/ via crafted keys.
  const remote = [];
  let rejected = 0;
  for (const kind of KINDS) {
    for (const name of Object.keys(section(registry, kind))) {
      if (kind.isValidName(name)) remote.push({ kind, name, id: kind.id(name) });
      else rejected++;
    }
  }
  if (rejected > 0) {
    log.warn(`Ignored ${rejected} registry entr${rejected === 1 ? 'y' : 'ies'} with invalid skill name(s). Possible tampering — check the shared repo.`);
  }

  if (remote.length === 0) {
    log.info('No skills in shared repo yet.');
    return;
  }

  const newRows = [];
  const updatedRows = [];
  const unchangedSkills = [];
  const held = [];
  const ahead = [];
  const unknown = [];
  const toMerge = [];
  const unsubscribed = unsubscribedSet(config);
  let skippedUnsubscribed = 0;

  for (const { kind, name, id } of remote) {
    if (wanted && wanted !== id) continue;
    if (!wanted && unsubscribed.has(id)) { skippedUnsubscribed++; continue; }

    const entry = section(registry, kind)[name];
    const localPath = kind.localPath(name);
    const repoPath = kind.repoPath(name);

    if (!await fs.pathExists(repoPath)) continue;

    const row = { name: id, kind, itemName: name, version: entry.skillVersion, pushedBy: entry.pushedBy };

    if (!await fs.pathExists(localPath)) {
      const ts = await kind.timestamps(repoPath);
      newRows.push({ ...row, status: 'new', bornAt: ts.bornAt, newestMtime: ts.newestMtime });
      continue;
    }

    const localChecksum = await kind.checksum(localPath);
    if (localChecksum === await kind.checksum(repoPath)) {
      await copyExec(kind, repoPath, localPath);
      unchangedSkills.push(id);
      continue;
    }

    if (wanted !== id) {
      // Edits you have not pushed are never overwritten (7 Dec 2026: one session's pull replaced four
      // skills another session had just updated, keeping only a backup). Only you changed it: kept.
      // Both changed: three-way merge, as push does. No known common version: held. `pull -s` takes theirs.
      const base = await findBase(kind, name, id, kind.metadata(localPath).version);
      if (!base) { unknown.push(id); continue; }
      if (!sameSnapshot(base.snap, await snapshotDisk(kind, localPath))) {
        // A base guessed from the version number can belong to an unrelated skill of the same name.
        if (!base.recorded) { unknown.push(id); continue; }
        if (sameSnapshot(base.snap, await snapshotDisk(kind, repoPath))) ahead.push(id);
        else toMerge.push({ ...row, base: base.snap });
        continue;
      }
      const lost = await lostChange(kind, name);
      if (lost) { held.push({ id, who: entry.pushedBy, date: lost.date }); continue; }
    }

    const ts = await kind.timestamps(repoPath);
    updatedRows.push({ ...row, localChecksum, status: 'updated', bornAt: ts.bornAt, newestMtime: ts.newestMtime });
  }

  for (const h of held) {
    log.warn(`Held ${h.id}: ${h.who || 'someone'}'s version drops your change of ${h.date}. Compare with skillsync diff ${h.id}; take it anyway with skillsync pull -s ${h.id}.`);
  }

  for (const id of ahead) {
    log.info(`Kept ${id}: you have edits the team does not have yet. Share them with skillsync push ${id}.`);
  }
  for (const id of unknown) {
    log.warn(`Held ${id}: it differs from the shared copy and skillsync cannot tell which is newer. Compare with skillsync diff ${id}; share yours with skillsync push ${id}, or take theirs with skillsync pull -s ${id}.`);
  }
  await recordBases(unchangedSkills);
  const skippedUnsafe = [];
  for (const row of toMerge) {
    const refusal = await agentRefusal(row.kind, row.kind.repoPath(row.itemName), policyState);
    if (refusal) { skippedUnsafe.push({ name: row.name, reason: refusal }); continue; }
    const backupPath = await row.kind.backup(row.itemName);
    let result;
    try {
      result = await mergeIntoLocal(row.kind, row.kind.localPath(row.itemName), row.kind.repoPath(row.itemName), row.base, `theirs (${row.pushedBy || 'team'})`);
    } catch (err) {
      skippedUnsafe.push({ name: row.name, reason: err.message });
      continue;
    }
    await recordBases([row.name]);
    const left = [...result.conflicts, ...result.binary];
    if (left.length > 0) {
      log.warn(`Merged ${row.name} with conflicts in ${left.join(', ')}: fix the marked lines, then skillsync push ${row.name}. Your copy before the merge: ${backupPath}`);
    } else {
      log.success(`Merged ${row.name}: your edits plus ${row.pushedBy || 'the team'}'s update. Share it with skillsync push ${row.name}.`);
    }
  }

  const candidateRows = [...newRows, ...updatedRows].sort(
    (a, b) => effectiveSortTime(b) - effectiveSortTime(a)
  );

  if (skippedUnsubscribed > 0) {
    log.dim(`${skippedUnsubscribed} unsubscribed item(s) skipped (manage with: skillsync subscribe)`);
  }

  if (candidateRows.length === 0) {
    reportUnsafe(skippedUnsafe);
    await updateConfig({ lastPull: new Date().toISOString() });
    log.success(held.length + toMerge.length + ahead.length + unknown.length + skippedUnsafe.length > 0 ? 'Nothing else to pull.' : 'Everything is up to date.');
    if (unchangedSkills.length > 0) {
      log.dim(`Unchanged: ${unchangedSkills.length} ${nounFor(unchangedSkills, 2)}`);
    }
    return;
  }

  let selected;
  if (options.all || options.skill || !isInteractive()) {
    selected = candidateRows.map(r => r.name);
  } else {
    selected = await pickSkillsToPull(candidateRows);
    if (selected.length === 0) {
      log.info('Nothing selected. Aborted.');
      return;
    }
  }

  const selectedSet = new Set(selected);
  const newApplied = [];
  const updatedApplied = [];

  for (const row of [...newRows, ...updatedRows]) {
    if (!selectedSet.has(row.name)) continue;
    try {
      const refusal = await agentRefusal(row.kind, row.kind.repoPath(row.itemName), policyState);
      if (refusal) throw new Error(refusal);
      // The picker can stay open for a while; another session may have written this item.
      const localPath = row.kind.localPath(row.itemName);
      const current = await fs.pathExists(localPath) ? await row.kind.checksum(localPath) : undefined;
      if (current !== row.localChecksum) {
        log.warn(`Kept ${row.name}: your copy changed while this pull was running. Run skillsync pull again.`);
        continue;
      }
      if (row.status === 'new') {
        await row.kind.copyFromRepo(row.itemName);
        newApplied.push(row);
      } else {
        const backupPath = await row.kind.backup(row.itemName);
        await row.kind.copyFromRepo(row.itemName);
        updatedApplied.push({ ...row, backupPath });
      }
    } catch (err) {
      skippedUnsafe.push({ name: row.name, reason: err.message });
    }
  }

  await recordBases([...newApplied, ...updatedApplied].map(r => r.name));
  await updateConfig({ lastPull: new Date().toISOString() });

  log.newline();

  for (const [rows, mark, title, suffix] of [
    [newApplied, '+', 'New', ''],
    [updatedApplied, '~', 'Updated', ' (backed up)'],
  ]) {
    const skills = rows.filter(r => r.kind.kind === 'skill');
    const agents = rows.filter(r => r.kind.kind === 'agent');
    if (skills.length > 0) {
      log.header(`${title} skills:`);
      for (const r of skills) log.skill(`${mark} ${r.name}`, `by ${r.pushedBy}${suffix}`);
    }
    if (agents.length > 0) {
      log.header(`${title} subagents:`);
      for (const r of agents) log.skill(`${mark} ${r.name}`, `by ${r.pushedBy}${suffix}`);
    }
  }

  if (unchangedSkills.length > 0) {
    log.dim(`\n  Unchanged: ${unchangedSkills.length} ${nounFor(unchangedSkills, 2)}`);
  }

  for (const r of [...newApplied, ...updatedApplied]) {
    if (r.kind.kind === 'skill' && skillGrants(r.kind.localPath(r.itemName)).hooks) {
      log.warn(`${r.name} sets hooks: it runs commands without asking when it is used. Read its SKILL.md.`);
    }
  }
  reportUnsafe(skippedUnsafe);

  const applied = [...newApplied, ...updatedApplied].map(r => r.name);
  const skipped = candidateRows.length - selected.length;
  log.newline();
  if (skipped > 0) {
    log.success(
      `Pulled ${newApplied.length} new, ${updatedApplied.length} updated. Skipped ${skipped}.`
    );
  } else {
    log.success(`Pulled ${newApplied.length} new, ${updatedApplied.length} updated ${applied.length ? nounFor(applied, 1) : 'skill'}(s).`);
  }
}

function reportUnsafe(skippedUnsafe) {
  if (skippedUnsafe.length === 0) return;
  const what = skippedUnsafe.every(s => !s.name.startsWith('agent:'))
    ? 'skill(s) — possible tampering in the shared repo:'
    : 'item(s) — possible tampering in the shared repo, or a repo policy violation:';
  log.warn(`Skipped ${skippedUnsafe.length} unsafe ${what}`);
  for (const s of skippedUnsafe) {
    log.skill(chalk.red(s.name), chalk.red(s.reason));
  }
}
