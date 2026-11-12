import fs from 'fs-extra';
import chalk from 'chalk';
import { readConfig, updateConfig } from '../lib/config.js';
import { effectiveSortTime } from '../lib/skills.js';
import { pullLatest, commitAndPush, pushIfAhead, commitToBranchAndPush, remoteUrl } from '../lib/git.js';
import { spawnSync } from 'node:child_process';
import { REPO_DIR } from '../lib/paths.js';
import {
  readRegistry,
  writeRegistry,
  addItemToRegistry,
  generateReadme,
  registerMember,
  incrementMemberPush,
} from '../lib/registry.js';
import { SkillSyncError } from '../lib/errors.js';
import { log, spinner } from '../lib/logger.js';
import { pickSkillsToPush } from '../lib/picker.js';
import { readPolicy } from '../lib/policy.js';
import { parseSelector, section, notFound, nounFor, listLocalItems } from '../lib/items.js';
import { ignoredSet } from './ignore.js';
import { diff, runGitDiff } from './diff.js';
import { select } from '@inquirer/prompts';
import { findBase, snapshotDisk, sameSnapshot, mergeIntoLocal, hasConflictMarkers, recordBases, materialize } from '../lib/merge.js';

const VALID_BUMP_LEVELS = new Set(['patch', 'minor', 'major', 'none']);

async function classifyItem(item, registry, config, ignored) {
  const { kind, name, path } = item;
  const localChecksum = await kind.checksum(path);
  const existing = section(registry, kind)[name];

  let status;
  if (!existing) {
    status = 'new';
  } else if (existing.checksum === localChecksum) {
    const repoPath = kind.repoPath(name);
    if (await fs.pathExists(repoPath)) {
      const repoChecksum = await kind.checksum(repoPath);
      status = repoChecksum === localChecksum ? 'synced' : 'changed';
    } else {
      status = 'synced';
    }
  } else {
    status = 'changed';
  }

  const ts = await kind.timestamps(path);

  return {
    name: item.id,
    kind,
    path,
    metadata: item.metadata,
    version: item.metadata.version,
    excluded: config.excludeSkills?.includes(item.id) || false,
    ignored: ignored.has(item.id),
    status,
    localChecksum,
    existing,
    bornAt: ts.bornAt,
    newestMtime: ts.newestMtime,
  };
}

// Every local skill and subagent with its push status, newest first.
export async function gatherCandidates(config, registry) {
  const ignored = ignoredSet(config);
  const rows = [];
  for (const item of await listLocalItems()) {
    rows.push(await classifyItem(item, registry, config, ignored));
  }
  rows.sort((a, b) => effectiveSortTime(b) - effectiveSortTime(a));
  return rows;
}

function resolveBumpLevel(options) {
  const level = options.bump || 'patch';
  if (!VALID_BUMP_LEVELS.has(level)) {
    throw new SkillSyncError(
      `Invalid --bump level: ${level}`,
      'Valid levels: patch, minor, major, none'
    );
  }
  return level;
}

// The policy only matters for subagents, so it is read the first time one is pushed.
async function policyFor(kind, cache) {
  if (kind.kind !== 'agent') return null;
  if (!('policy' in cache)) cache.policy = await readPolicy();
  return cache.policy;
}

// Returns 'ok' (no one else changed it, or overwrite chosen), 'merged', or 'skip'.
async function guardDivergence({ kind, name, id, itemPath, metadata, existing, config }) {
  const repoPath = kind.repoPath(name);
  if (!await fs.pathExists(repoPath)) return 'ok';
  const theirs = await snapshotDisk(kind, repoPath);
  if (sameSnapshot(theirs, await snapshotDisk(kind, itemPath))) return 'ok';

  const base = await findBase(kind, name, id, metadata.version);
  // A guessed base cannot prove they did not move, so a guess plus another pusher prompts.
  const theyMoved = base
    ? !sameSnapshot(base.snap, theirs) || (!base.recorded && existing.pushedBy !== config.author)
    : existing.pushedBy !== config.author;
  if (!theyMoved) return 'ok';

  const who = existing.pushedBy || 'someone';
  if (!isInteractive()) {
    throw new SkillSyncError(
      `${id} was changed by ${who} (v${existing.skillVersion}) since you last synced it.`,
      `Run "skillsync push ${id}" in a terminal to merge, or pass --overwrite to replace their version.`
    );
  }

  log.warn(`${id}: ${who} pushed v${existing.skillVersion} since you last synced it.`);
  if (!base) log.dim('  No common ancestor found, so every differing block will show as a conflict.');
  for (;;) {
    const choices = [{ name: 'Merge their changes into mine', value: 'merge' }];
    if (base) choices.push({ name: `Show what ${who} changed since my last sync`, value: 'theirs' });
    choices.push(
      { name: 'Show the diff (theirs → mine)', value: 'diff' },
      { name: `Overwrite ${who}'s version with mine`, value: 'overwrite' },
      { name: 'Skip this one', value: 'skip' },
    );
    const choice = await promptSelect({ message: `How do you want to push ${id}?`, choices });
    if (choice === 'diff') { await diff(id, { noPager: true }); continue; }
    if (choice === 'theirs') {
      const tmp = await materialize(kind, name, base.snap);
      try { await runGitDiff(tmp.path, repoPath, { pager: false }); } finally { await fs.remove(tmp.dir); }
      continue;
    }
    if (choice === 'overwrite') return 'ok';
    if (choice === 'skip') return 'skip';

    const backupPath = await kind.backup(name);
    let result;
    try {
      result = await mergeIntoLocal(kind, itemPath, repoPath, base?.snap, `theirs (${who})`);
    } catch (err) {
      throw new SkillSyncError(`merge failed: ${err.message}. Your pre-merge copy: ${backupPath}`, 'Restore it from the backup if needed.');
    }
    // Their version is now part of your copy, so it is the new base.
    await recordBases([id]);
    if (result.binary.length > 0) {
      log.warn(`  Binary files changed on both sides, kept yours: ${result.binary.join(', ')}. Theirs: ${repoPath}`);
    }
    if (result.conflicts.length > 0) {
      throw new SkillSyncError(
        `merged with conflicts in ${result.conflicts.join(', ')}, nothing pushed. Edit the <<<<<<< yours / >>>>>>> theirs blocks in ${itemPath}, then push again. Pre-merge copy: ${backupPath}`,
        'Resolve the conflicts, then push again.'
      );
    }
    log.success(`${id}: merged ${who}'s changes cleanly (backup: ${backupPath})`);
    log.dim('  Merged result compared with theirs:');
    await diff(id, { noPager: true });
    const go = await promptSelect({
      message: `Push the merged ${id}?`,
      choices: [
        { name: 'Push it', value: 'push' },
        { name: 'Stop here (the merged copy stays local)', value: 'skip' },
      ],
    });
    return go === 'push' ? 'merged' : 'skip';
  }
}

async function promptSelect(opts) {
  try {
    return await select(opts);
  } catch (err) {
    if (err.name === 'ExitPromptError') return 'skip';
    throw err;
  }
}

function isInteractive() {
  return process.stdin.isTTY && process.stdout.isTTY;
}

const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x';

// `push --pr`: the change goes to a branch and a pull request instead of the default branch.
async function openPullRequest(commitMsg, config, names) {
  const branch = `skillsync/${slug(config.author)}/${slug(names.join('-'))}-${Date.now().toString(36)}`;
  const s = spinner(`Pushing branch ${branch}...`);
  await commitToBranchAndPush(branch, commitMsg);
  s.succeed(`Pushed branch ${branch}`);

  const body = `Opened by \`skillsync push --pr\`.\n\nItems: ${names.join(', ')}`;
  const gh = spawnSync('gh', ['pr', 'create', '--head', branch, '--title', commitMsg, '--body', body], { cwd: REPO_DIR, encoding: 'utf8' });
  if (gh.status === 0) {
    log.success(`Pull request opened: ${gh.stdout.trim()}`);
  } else {
    const m = (await remoteUrl()).match(/github\.com[:/]([^/]+)\/([^/]+?)(\.git)?$/);
    log.success('Branch pushed. Open the pull request:');
    log.plain(m ? `  https://github.com/${m[1]}/${m[2]}/compare/${branch}?expand=1` : `  branch ${branch} on ${await remoteUrl()}`);
  }
  log.dim('Teammates get it with skillsync pull once the pull request is merged.');
}

async function pushOne(id, options, registry, config, bumpLevel, cache) {
  const { kind, name } = parseSelector(id);
  kind.validateName(name);
  const itemPath = kind.localPath(name);
  if (!await fs.pathExists(itemPath)) {
    throw notFound(kind, name);
  }

  if (config.excludeSkills?.includes(id) && !options.force) {
    throw new SkillSyncError(
      `Skill "${id}" is in your exclude list.`,
      'Use --force to push anyway, or edit ~/.skillsync/config.json'
    );
  }

  // --force never bypasses validation or the repo policy.
  const validation = kind.validate(itemPath, await policyFor(kind, cache));
  if (validation.errors.length > 0) {
    const issues = validation.errors.map(e => `  · ${e}`).join('\n');
    throw new SkillSyncError(
      `${id} is not a valid ${kind.noun}:\n${issues}`,
      'Fix the issues above and try again.'
    );
  }
  for (const w of validation.warnings) {
    log.warn(`${id}: ${w}`);
  }

  const markers = await hasConflictMarkers(kind, itemPath);
  if (markers.length > 0) {
    throw new SkillSyncError(
      `${id} still has merge conflict markers in: ${markers.join(', ')}`,
      `Resolve the <<<<<<< yours / >>>>>>> blocks in ${itemPath}, then push again.`
    );
  }

  let metadata = kind.metadata(itemPath);
  let checksum = await kind.checksum(itemPath);
  const existing = section(registry, kind)[name];

  if (existing && existing.checksum === checksum) {
    return { skillName: id, status: 'unchanged' };
  }

  // A teammate pushed a version you never synced: merge, overwrite, or skip.
  if (existing && !options.overwrite) {
    const outcome = await guardDivergence({ kind, name, id, itemPath, metadata, existing, config });
    if (outcome === 'skip') return { skillName: id, status: 'skipped' };
    if (outcome === 'merged') {
      metadata = kind.metadata(itemPath);
      checksum = await kind.checksum(itemPath);
      if (existing.checksum === checksum) return { skillName: id, status: 'unchanged' };
    }
  }

  let bumpInfo = null;
  if (
    existing &&
    bumpLevel !== 'none' &&
    metadata.version === existing.skillVersion
  ) {
    bumpInfo = kind.bump(itemPath, bumpLevel);
    metadata = kind.metadata(itemPath);
    checksum = await kind.checksum(itemPath);
  }

  const files = await kind.files(itemPath);
  await kind.copyToRepo(name);

  await addItemToRegistry(registry, kind.registryKey, name, metadata, config.author, files, checksum);
  registerMember(registry, config.author);
  incrementMemberPush(registry, config.author);

  return {
    skillName: id,
    status: existing ? 'updated' : 'created',
    version: metadata.version,
    fileCount: files.length,
    bumpInfo,
    pushedByOther: existing && existing.pushedBy !== config.author ? existing.pushedBy : null,
  };
}

async function resolveSkillNames(skillNameArg, options, config, registry) {
  if (skillNameArg) {
    if (ignoredSet(config).has(parseSelector(skillNameArg).id)) {
      log.dim(`${skillNameArg} is on your ignore list; pushing it because you named it.`);
    }
    return [skillNameArg];
  }

  const candidates = await gatherCandidates(config, registry);

  if (candidates.length === 0) {
    log.info('No local skills found in ~/.claude/skills/.');
    return [];
  }

  const ignoredCount = candidates.filter(c => c.ignored && c.status !== 'synced').length;
  const visible = candidates.filter(c => !c.ignored);
  const ignoredNote = () => {
    if (ignoredCount > 0) log.dim(`${ignoredCount} ignored (manage with: skillsync ignore)`);
  };

  if (options.all) {
    // --all only updates items the team already has. Never-shared items need --new,
    // so a private skill is not published by accident.
    const pending = visible
      .filter(c => options.force || !c.excluded)
      .filter(c => c.status !== 'synced');
    const fresh = pending.filter(c => c.status === 'new');
    if (fresh.length > 0 && !options.new) {
      log.dim(`${fresh.length} never-shared item(s) left out: ${fresh.map(c => c.name).join(', ')}. Add --new to publish them.`);
    }
    return pending.filter(c => options.new || c.status !== 'new').map(c => c.name);
  }

  const pushable = visible.filter(c => c.status !== 'synced');

  if (pushable.length === 0) {
    log.success('Nothing to push — all local skills are in sync with the shared repo.');
    ignoredNote();
    return [];
  }

  ignoredNote();
  const selected = await pickSkillsToPush(pushable, { allowExcluded: !!options.force });
  if (selected.length === 0) {
    log.info('Nothing selected. Aborted.');
  }
  return selected;
}

export async function push(skillNameArg, options) {
  const config = await readConfig();
  const bumpLevel = resolveBumpLevel(options);

  const s0 = spinner('Pulling latest from remote...');
  try {
    await pullLatest();
    s0.succeed('Pulled latest from remote');
  } catch (err) {
    s0.fail('Pull failed');
    throw err;
  }

  const registry = await readRegistry();
  const skillNames = await resolveSkillNames(skillNameArg, options, config, registry);

  if (skillNames.length === 0) {
    if (await pushIfAhead()) log.success('Pushed commits left over from an earlier failed push.');
    return;
  }

  log.header(`Pushing ${skillNames.length} ${nounFor(skillNames)}`);

  const results = [];
  const failures = [];
  const cache = {};

  for (const name of skillNames) {
    try {
      const result = await pushOne(name, options, registry, config, bumpLevel, cache);
      results.push(result);

      if (result.status === 'unchanged') {
        log.dim(`  · ${name} — already up to date`);
        continue;
      }
      if (result.status === 'skipped') {
        log.dim(`  · ${name} — skipped`);
        continue;
      }

      if (result.bumpInfo) {
        log.plain(
          `  ${chalk.green('+')} ${chalk.cyan(name)} ${chalk.dim(
            `v${result.bumpInfo.oldVersion || '?'} → v${result.bumpInfo.newVersion}`
          )} ${chalk.dim('(auto-bumped)')}`
        );
      } else {
        log.plain(
          `  ${chalk.green('+')} ${chalk.cyan(name)} ${chalk.dim(`v${result.version}`)}  ${chalk.dim(`${result.fileCount} files`)}`
        );
      }

      if (result.pushedByOther) {
        log.dim(`      previously pushed by ${result.pushedByOther}`);
      }
    } catch (err) {
      failures.push({ name, err });
      log.error(`  × ${name} — ${err.message}`);
    }
  }

  const changed = results.filter(r => r.status !== 'unchanged' && r.status !== 'skipped');
  if (changed.length === 0) {
    await recordBases(results.filter(r => r.status === 'unchanged').map(r => r.skillName));
    if (await pushIfAhead()) log.success('Pushed commits left over from an earlier failed push.');
    if (failures.length === 0) {
      log.success(`Nothing to push — all selected ${nounFor(skillNames, 2)} already up to date.`);
    } else {
      throw new SkillSyncError(
        `Push failed: ${failures.length} ${nounFor(failures.map(f => f.name), 1)}(s) errored.`,
        'See errors above.'
      );
    }
    return;
  }

  await writeRegistry(registry);
  await generateReadme(registry, config.repoUrl);

  const names = changed.map(r => r.skillName);
  const summary = names.length <= 3
    ? names.join(', ')
    : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
  const action = changed.length === 1 ? (changed[0].status === 'created' ? 'push' : 'update') : 'sync';
  const versions = changed.length === 1 ? ` (v${changed[0].version})` : '';
  const commitMsg = options.message || `${action}: ${summary}${versions} by ${config.author}`;

  if (options.pr) {
    await openPullRequest(commitMsg, config, names);
    return;
  }

  const sPush = spinner('Pushing to remote...');
  const result = await commitAndPush(commitMsg);
  if (result.pushed) {
    sPush.succeed(`Pushed: ${commitMsg}`);
  } else {
    sPush.succeed('Nothing to push');
  }

  await recordBases(results.filter(r => r.status !== 'skipped').map(r => r.skillName));
  await updateConfig({ lastPush: new Date().toISOString() });

  if (failures.length > 0) {
    log.warn(`${changed.length} succeeded, ${failures.length} failed.`);
  } else {
    log.success(`Pushed ${changed.length} ${nounFor(names)} to remote.`);
  }
}
