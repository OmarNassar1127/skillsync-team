// `skillsync new`: what the team shared or changed since you last looked, and a menu to take it.
//
// New:     a shared item that is not on this machine and that you did not turn down.
// Changed: an item you have, when its shared version moved after your last look. The last look
//          is the repo commit in config.lastLook. Without one, every difference counts.
//
// You looked when you confirm the menu, or when there is nothing to choose. Ctrl-C, --json and a
// run without a terminal record and install nothing.
// New items you leave unticked go on the `skillsync subscribe` list, so pull and the hook leave
// them out too. Installing and merging is the code of `skillsync pull`.
import fs from 'fs-extra';
import chalk from 'chalk';
import { confirm } from '@inquirer/prompts';
import { readConfig, updateConfig } from '../lib/config.js';
import { getGit, pullLatest } from '../lib/git.js';
import { log, spinner, oneLine, listSome } from '../lib/logger.js';
import { pickNew, isInteractive } from '../lib/picker.js';
import { relPath, snapshotDisk, materialize } from '../lib/merge.js';
import { assertSafeRepoSkill } from '../lib/skills.js';
import { assertPlainFile } from '../lib/agents.js';
import { risksOf } from '../lib/risk.js';
import { agentRefusal, planPull, heldLine, unknownLine, mergeRows, installRows, reportUnsafe } from './pull.js';
import { unsubscribedSet } from './subscribe.js';
import { diff, runGitDiff } from './diff.js';
import { timeAgo } from './list.js';

const CHANGED = ['updated', 'merge', 'held', 'unknown'];

// The messages push writes by itself say no more than the version does.
const DEFAULT_MESSAGE = /^(push|update|sync): .+ by .+$/;

// Repo paths of the items that moved since `commit`. null: no last look, or its commit is gone.
async function movedSince(commit) {
  if (!commit) return null;
  try {
    const out = await getGit().raw(['diff', '--name-only', '--no-renames', '-z', commit, 'HEAD', '--', 'skills', 'agents']);
    return new Set(out.split('\0').map(path => path.split('/').slice(0, 2).join('/')));
  } catch {
    return null;
  }
}

// What the team did to an item since you last synced it.
async function changeOf({ kind, itemName, base }) {
  const rel = relPath(kind, itemName);
  const lines = async (args) => (await getGit().raw([...args, '--', rel])).split('\n').filter(Boolean);
  const [stat, subjects] = await Promise.all([
    lines(['diff', '--numstat', '--no-renames', base.sha, 'HEAD']),
    lines(['log', '--no-merges', '--format=%s', `${base.sha}..HEAD`]),
  ]);
  const sum = (column) => stat.reduce((n, l) => n + (Number(l.split('\t')[column]) || 0), 0); // "-" for a binary file
  return { files: stat.length, added: sum(0), removed: sum(1), messages: subjects.map(oneLine).filter(m => m && !DEFAULT_MESSAGE.test(m)) };
}

async function describe(row, policyState) {
  const { kind, itemName, status } = row;
  const repoPath = kind.repoPath(itemName);
  const localPath = kind.localPath(itemName);
  const pushed = Date.parse(row.pushedAt);
  const item = {
    ...row,
    version: oneLine(row.version) || '?',
    by: oneLine(row.pushedBy) || 'someone',
    at: Number.isNaN(pushed) ? null : new Date(pushed).toISOString(),
    yourVersion: CHANGED.includes(status) ? oneLine(kind.metadata(localPath).version) : null,
    description: '', risks: [], change: null, blocked: null,
  };
  try {
    // Before anything reads the files: a link in the repo can point at a file of yours.
    await (kind.kind === 'skill' ? assertSafeRepoSkill(repoPath) : assertPlainFile(repoPath));
    item.description = oneLine(kind.metadata(repoPath).description);
    const refusal = await agentRefusal(kind, repoPath, policyState);
    if (refusal) throw new Error(refusal);
  } catch (err) {
    item.blocked = oneLine(`Refused ${row.name}: ${err.message}`);
    return item;
  }
  if (status === 'same') return item;
  if (status === 'held') item.blocked = oneLine(heldLine(row));
  if (status === 'unknown') item.blocked = oneLine(unknownLine(row));
  item.risks = risksOf(await snapshotDisk(kind, repoPath), kind, await snapshotDisk(kind, localPath));
  if (row.base) item.change = await changeOf(row);
  return item;
}

async function collect(config, all) {
  const { rows, policyState } = await planPull(config, { everything: all });
  const commit = (await getGit().revparse(['HEAD']).catch(() => '')).trim();
  const moved = await movedSince(config.lastLook?.commit);
  const seen = (row) => !all && !!moved && !moved.has(relPath(row.kind, row.itemName));

  const items = await Promise.all(rows
    .filter(r => r.status === 'new'
      || (CHANGED.includes(r.status) && !seen(r))
      || (r.status === 'same' && moved?.has(relPath(r.kind, r.itemName)) && !r.unsubscribed && r.pushedBy !== config.author))
    .map(r => describe(r, policyState)));
  items.sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  // A new item that you cannot install cannot be turned down either: it shows once, as a change does.
  const shownBefore = (item) => item.status === 'new' && !!item.blocked && seen(item);
  return {
    fresh: items.filter(i => i.status === 'new' && !shownBefore(i)),
    changed: items.filter(i => CHANGED.includes(i.status)),
    here: items.filter(i => i.status === 'same'),
    turnedDown: rows.filter(r => r.status === 'unsubscribed').length,
    leftOut: rows.filter(r => CHANGED.includes(r.status) && seen(r)).length + items.filter(shownBefore).length,
    all, policyState,
    lastLook: moved ? config.lastLook : null,
    look: { commit, at: new Date().toISOString() },
  };
}

const day = (iso) => {
  const d = new Date(iso);
  return new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};

// Skill descriptions are written for Claude and can be long.
const firstSentence = (text) => {
  const s = text.match(/^.{20,}?[.!?](?=\s|$)/)?.[0] || text;
  return s.length > 160 ? `${s.slice(0, 159)}…` : s;
};

const versions = (item) => (item.yourVersion && item.yourVersion !== item.version ? `${item.yourVersion} → ${item.version}` : item.version);

function changeText({ added, removed, files, messages }) {
  const more = messages.length > 1 ? ` (and ${messages.length - 1} more)` : '';
  return `+${added} −${removed} lines in ${files} file${files === 1 ? '' : 's'}${messages.length ? `: "${messages[0]}"${more}` : ''}`;
}

// The lines below the name of an item, in the list and in the menu.
function details(item) {
  if (item.blocked) return [chalk.yellow(item.blocked)];
  return [
    firstSentence(item.description) || '(no description)',
    ...(item.change ? [chalk.dim(changeText(item.change))] : []),
    ...(item.status === 'merge' ? [chalk.dim('You have your own edits. Both are merged, as pull does.')] : []),
    ...item.risks.map(r => chalk.yellow(`! ${r.type}: ${r.detail.slice(0, 200)}`)),
  ];
}

const title = (item) => `${chalk.cyan(item.name)} ${versions(item)}  ${chalk.dim(`${item.by}${item.at ? `, ${day(item.at)}` : ''}`)}`;

function printHeadline({ fresh, changed, here, lastLook, all }) {
  const since = lastLook ? ` since you last looked (${day(lastLook.at)})` : '';
  const count = [fresh.length && `${fresh.length} new`, changed.length && `${changed.length} changed`].filter(Boolean).join(', ');
  if (!count) log.header(`${here.length > 0 ? 'Nothing to choose' : 'Nothing new'}${since}.`);
  else if (all) log.header(`${count}, with everything you turned down or left out before.`);
  else if (lastLook) log.header(`${count}${since}.`);
  else log.header(`${count}. You have not looked before, so this is everything that differs from your machine.`);
}

function printItems(heading, items) {
  if (items.length === 0) return;
  log.header(heading);
  for (const item of items) {
    log.plain(`  ${title(item)}`);
    for (const line of details(item)) log.plain(`    ${line}`);
  }
}

function printHidden({ turnedDown, leftOut }) {
  const parts = [turnedDown && `${turnedDown} turned down`, leftOut && `${leftOut} left out before`].filter(Boolean);
  if (parts.length > 0) log.dim(`${parts.join(', ')}. Show them: skillsync new --all`);
}

const HERE = 'Already on this machine, from pull or auto-sync (drop one with skillsync archive <name>):';

const HOW_TO = [
  ['skillsync new', 'choose in a menu, in a terminal'],
  ['skillsync pull -s <name>', 'install one; replaces your copy, with a backup'],
  ['skillsync subscribe --remove <names>', 'turn items down'],
  ['skillsync pull --all', 'install all others; merges your own edits'],
];

function toJson(found) {
  const item = (i) => ({
    name: i.name, version: i.version, ...(i.yourVersion ? { yourVersion: i.yourVersion } : {}),
    by: i.by, at: i.at, description: i.description,
    ...(i.change ? { change: i.change } : {}),
    risks: i.risks,
    ...(i.status === 'merge' ? { yourOwnEdits: true } : {}),
    ...(i.unsubscribed ? { turnedDown: true } : {}),
    ...(i.blocked ? { blocked: i.blocked } : {}),
  });
  return {
    lastLook: found.lastLook?.at || null,
    new: found.fresh.map(item),
    changed: found.changed.map(item),
    alreadyHere: found.here.map(item),
    hidden: { turnedDown: found.turnedDown, leftOutBefore: found.leftOut },
    note: `Nothing was installed or marked as seen. ${HOW_TO.map(([cmd, what]) => `${cmd}: ${what}.`).join(' ')}`,
  };
}

async function showDiff(item) {
  const { kind, itemName, status } = item;
  if (status === 'updated') return diff(item.name, { pull: true, stay: true });
  // New: all of it. Changed on both sides: only what the team did.
  const before = await materialize(kind, itemName, item.base?.snap || {});
  try {
    return await runGitDiff(status === 'new' && kind.kind === 'agent' ? '/dev/null' : before.path, kind.repoPath(itemName), { stay: true });
  } finally {
    await fs.remove(before.dir);
  }
}

// null: stopped, nothing is recorded.
async function choose(items) {
  const picked = await pickNew(items.map(item => ({
    ...item,
    ago: item.at ? timeAgo(item.at) : '',
    summary: item.change
      ? `${versions(item)}  +${item.change.added} −${item.change.removed}  ${item.change.messages[0] || ''}`
      : firstSentence(item.description),
    details: [title(item), ...details(item)].join('\n'),
  })), showDiff);
  if (!picked) return null;

  const declined = [];
  try {
    // In the other menus, Enter without a tick does nothing.
    const fresh = items.filter(i => i.status === 'new' && !i.unsubscribed).length;
    if (picked.length === 0 && fresh > 0
      && !await confirm({ message: `Nothing selected. Turn down ${fresh === 1 ? 'the new item' : `all ${fresh} new items`}?`, default: false })) return null;
    // The hook holds these. A tick can come from "select all", so ask per item.
    for (const item of items.filter(i => picked.includes(i.name))) {
      const hooks = item.risks.find(r => r.type === 'hooks');
      if (hooks && !await confirm({ message: `${item.name} sets hooks: ${hooks.detail}. Install it?`, default: false })) declined.push(item.name);
    }
  } catch (err) {
    if (err.name === 'ExitPromptError') return null;
    throw err;
  }
  return { picked, declined };
}

export async function newItems(options) {
  const config = await readConfig();
  if (options.json) console.log = console.error; // stdout is for the JSON only

  const s = options.json ? null : spinner('Looking for changes in the shared repo...');
  try {
    await pullLatest();
    s?.stop();
  } catch (err) {
    s?.fail('Could not reach the shared repo');
    throw err;
  }
  const found = await collect(config, !!options.all);

  if (options.json) {
    process.stdout.write(`${JSON.stringify(toJson(found), null, 2)}\n`);
    return;
  }

  const { fresh, changed, here, policyState, look } = found;
  printHeadline(found);
  if (!isInteractive()) {
    printItems('New:', fresh);
    printItems('Changed:', changed);
    printItems(HERE, here);
    log.newline();
    printHidden(found);
    if (fresh.length + changed.length > 0) {
      log.dim('Nothing was installed or marked as seen. To go on:');
      for (const [cmd, what] of HOW_TO) log.dim(`  ${cmd.padEnd(38)} ${what}`);
    }
    return;
  }

  printItems(HERE, here);
  const items = [...fresh, ...changed].filter(i => !i.blocked);
  for (const item of [...fresh, ...changed]) if (item.blocked) log.warn(item.blocked);
  log.newline();
  printHidden(found);
  if (items.length === 0) {
    await updateConfig({ lastLook: look });
    return;
  }

  const choice = await choose(items);
  if (!choice) {
    log.info('Nothing was installed or marked as seen.');
    return;
  }
  const take = items.filter(i => choice.picked.includes(i.name) && !choice.declined.includes(i.name));
  const left = items.filter(i => !choice.picked.includes(i.name) && !i.unsubscribed);

  const skippedUnsafe = [];
  await mergeRows(take.filter(i => i.status === 'merge'), policyState, skippedUnsafe);
  const install = take.filter(i => i.status !== 'merge');
  if (install.length > 0) await installRows(install, policyState, skippedUnsafe);
  reportUnsafe(skippedUnsafe);

  // Last, so a run that is stopped half way shows the rest again.
  const turnedDown = left.filter(i => i.status === 'new').map(i => i.name);
  const off = unsubscribedSet(await readConfig());
  for (const name of turnedDown) off.add(name);
  for (const { name } of take) off.delete(name);
  await updateConfig({ unsubscribed: [...off].sort(), lastLook: look });

  log.newline();
  if (turnedDown.length > 0) {
    log.info(`Turned down ${turnedDown.length}: ${listSome(turnedDown, 5)}`);
    log.dim('See them again: skillsync new --all. Take one back: skillsync subscribe <name>');
  }
  const waiting = left.filter(i => i.status !== 'new').map(i => i.name);
  if (waiting.length > 0) log.info(`Not updated: ${listSome(waiting, 5)}. Shown again after the next change.`);
}
