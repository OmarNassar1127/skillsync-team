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

// What a pull would do with each shared item. Changes nothing. `status` is one of:
//   new           not on this machine
//   updated       your copy is what you last synced, and the shared one moved
//   merge         both moved
//   ahead         only you changed it
//   held          the shared version drops your change of `lostDate`
//   unknown       the copies differ and the last synced version is not known
//   same          identical
//   unsubscribed  left out, unless `everything` is set
export async function planPull(config, { wanted = null, everything = false } = {}) {
  const registry = await readRegistry();
  const policyState = {};
  try {
    policyState.policy = await readPolicy();
  } catch (err) {
    policyState.error = err.message;
  }

  // Filter out any malformed registry keys (path traversal, slashes, null bytes).
  // A malicious shared repo could try to write outside ~/.claude/ via crafted keys.
  const remote = [];
  let rejected = 0;
  for (const kind of KINDS) {
    for (const [name, entry] of Object.entries(section(registry, kind))) {
      if (kind.isValidName(name)) remote.push({ kind, name, id: kind.id(name), entry });
      else rejected++;
    }
  }
  if (rejected > 0) {
    log.warn(`Ignored ${rejected} registry entr${rejected === 1 ? 'y' : 'ies'} with invalid skill name(s). Possible tampering — check the shared repo.`);
  }

  const unsubscribed = unsubscribedSet(config);
  const rows = [];
  for (const { kind, name, id, entry } of remote) {
    if (wanted && wanted !== id) continue;
    const row = {
      name: id, kind, itemName: name, version: entry.skillVersion, pushedBy: entry.pushedBy, pushedAt: entry.pushedAt,
      unsubscribed: unsubscribed.has(id),
    };
    if (row.unsubscribed && !wanted && !everything) {
      rows.push({ ...row, status: 'unsubscribed' });
      continue;
    }
    if (!await fs.pathExists(kind.repoPath(name))) continue;
    rows.push({ ...row, ...await compare(kind, name, id, wanted === id) });
  }
  return { rows, policyState, empty: remote.length === 0 };
}

async function compare(kind, name, id, takeTheirs) {
  const localPath = kind.localPath(name);
  const repoPath = kind.repoPath(name);
  if (!await fs.pathExists(localPath)) return { status: 'new', ...await kind.timestamps(repoPath) };

  const localChecksum = await kind.checksum(localPath);
  if (localChecksum === await kind.checksum(repoPath)) return { status: 'same' };

  let base = null;
  if (!takeTheirs) {
    // Edits you have not pushed are never overwritten (7 Dec 2026: one session's pull replaced four
    // skills another session had just updated, keeping only a backup). Only you changed it: kept.
    // Both changed: three-way merge, as push does. No known common version: held. `pull -s` takes theirs.
    base = await findBase(kind, name, id, kind.metadata(localPath).version);
    if (!base) return { status: 'unknown' };
    if (!sameSnapshot(base.snap, await snapshotDisk(kind, localPath))) {
      // A base guessed from the version number can belong to an unrelated skill of the same name.
      if (!base.recorded) return { status: 'unknown' };
      return { status: sameSnapshot(base.snap, await snapshotDisk(kind, repoPath)) ? 'ahead' : 'merge', base };
    }
    const lost = await lostChange(kind, name);
    if (lost) return { status: 'held', base, lostDate: lost.date };
  }
  return { status: 'updated', base, localChecksum, ...await kind.timestamps(repoPath) };
}

export function heldLine(row) {
  return `Held ${row.name}: ${row.pushedBy || 'someone'}'s version drops your change of ${row.lostDate}. Compare with skillsync diff ${row.name}; take it anyway with skillsync pull -s ${row.name}.`;
}

export function unknownLine({ name }) {
  return `Held ${name}: it differs from the shared copy and skillsync cannot tell which is newer. Compare with skillsync diff ${name}; share yours with skillsync push ${name}, or take theirs with skillsync pull -s ${name}.`;
}

// Merge the shared version into your copy, for rows with status "merge".
export async function mergeRows(rows, policyState, skippedUnsafe) {
  for (const row of rows) {
    const refusal = await agentRefusal(row.kind, row.kind.repoPath(row.itemName), policyState);
    if (refusal) { skippedUnsafe.push({ name: row.name, reason: refusal }); continue; }
    const backupPath = await row.kind.backup(row.itemName);
    let result;
    try {
      result = await mergeIntoLocal(row.kind, row.kind.localPath(row.itemName), row.kind.repoPath(row.itemName), row.base.snap, `theirs (${row.pushedBy || 'team'})`);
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
}

// Install rows with status "new" or "updated", and list them. Returns the installed rows.
export async function installRows(rows, policyState, skippedUnsafe) {
  const applied = [];
  for (const row of rows) {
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
      if (row.status === 'updated') await row.kind.backup(row.itemName);
      await row.kind.copyFromRepo(row.itemName);
      applied.push(row);
    } catch (err) {
      skippedUnsafe.push({ name: row.name, reason: err.message });
    }
  }

  await recordBases(applied.map(r => r.name));
  await updateConfig({ lastPull: new Date().toISOString() });

  log.newline();
  for (const [status, mark, title, suffix] of [
    ['new', '+', 'New', ''],
    ['updated', '~', 'Updated', ' (backed up)'],
  ]) {
    for (const [kind, noun] of [['skill', 'skills'], ['agent', 'subagents']]) {
      const group = applied.filter(r => r.status === status && r.kind.kind === kind);
      if (group.length === 0) continue;
      log.header(`${title} ${noun}:`);
      for (const r of group) log.skill(`${mark} ${r.name}`, `by ${r.pushedBy}${suffix}`);
    }
  }
  return applied;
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

  const wanted = options.skill ? parseSelector(options.skill).id : null;
  const { rows, policyState, empty } = await planPull(config, { wanted });
  if (empty) {
    log.info('No skills in shared repo yet.');
    return;
  }
  const by = (status) => rows.filter(r => r.status === status);
  const [held, ahead, unknown, toMerge, unsubscribed] = ['held', 'ahead', 'unknown', 'merge', 'unsubscribed'].map(by);

  for (const row of held) log.warn(heldLine(row));
  for (const { name } of ahead) {
    log.info(`Kept ${name}: you have edits the team does not have yet. Share them with skillsync push ${name}.`);
  }
  for (const row of unknown) log.warn(unknownLine(row));

  for (const row of by('same')) await copyExec(row.kind, row.kind.repoPath(row.itemName), row.kind.localPath(row.itemName));
  const unchangedSkills = by('same').map(r => r.name);
  await recordBases(unchangedSkills);
  const skippedUnsafe = [];
  await mergeRows(toMerge, policyState, skippedUnsafe);

  const candidateRows = [...by('new'), ...by('updated')].sort(
    (a, b) => effectiveSortTime(b) - effectiveSortTime(a)
  );

  if (unsubscribed.length > 0) {
    log.dim(`${unsubscribed.length} unsubscribed item(s) skipped (manage with: skillsync subscribe)`);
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

  const applied = await installRows([...by('new'), ...by('updated')].filter(r => selected.includes(r.name)), policyState, skippedUnsafe);

  if (unchangedSkills.length > 0) {
    log.dim(`\n  Unchanged: ${unchangedSkills.length} ${nounFor(unchangedSkills, 2)}`);
  }

  for (const r of applied) {
    if (r.kind.kind === 'skill' && skillGrants(r.kind.localPath(r.itemName)).hooks) {
      log.warn(`${r.name} sets hooks: it runs commands without asking when it is used. Read its SKILL.md.`);
    }
  }
  reportUnsafe(skippedUnsafe);

  const skipped = candidateRows.length - selected.length;
  const count = `Pulled ${applied.filter(r => r.status === 'new').length} new, ${applied.filter(r => r.status === 'updated').length} updated`;
  log.newline();
  if (skipped > 0) {
    log.success(`${count}. Skipped ${skipped}.`);
  } else {
    log.success(`${count} ${applied.length ? nounFor(applied.map(r => r.name), 1) : 'skill'}(s).`);
  }
}

export function reportUnsafe(skippedUnsafe) {
  if (skippedUnsafe.length === 0) return;
  const what = skippedUnsafe.every(s => !s.name.startsWith('agent:'))
    ? 'skill(s) — possible tampering in the shared repo:'
    : 'item(s) — possible tampering in the shared repo, or a repo policy violation:';
  log.warn(`Skipped ${skippedUnsafe.length} unsafe ${what}`);
  for (const s of skippedUnsafe) {
    log.skill(chalk.red(s.name), chalk.red(s.reason));
  }
}
