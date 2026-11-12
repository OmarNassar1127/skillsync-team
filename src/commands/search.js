import fs from 'fs-extra';
import { search as inquirerSearch, select } from '@inquirer/prompts';
import chalk from 'chalk';
import { readConfig } from '../lib/config.js';
import { readRegistry } from '../lib/registry.js';
import { log } from '../lib/logger.js';
import { SkillSyncError } from '../lib/errors.js';
import { KINDS, section, listLocalItems } from '../lib/items.js';
import { pullLatest } from '../lib/git.js';

const DEFAULT_LIMIT = 8;

function isInteractive() {
  return process.stdin.isTTY && process.stdout.isTTY;
}

// Word-based ranking over name and description. Every query word must match;
// when nothing matches all words, items matching some words are shown instead.
// Scores are 0..1. Name hits weigh twice a description hit; the whole phrase adds a bonus.
function rankSkills(query, skills, options = {}) {
  const limit = options.limit || DEFAULT_LIMIT;
  const q = (query || '').toLowerCase().trim();
  if (!q) return skills.slice(0, limit).map(s => ({ ...s, score: 0 }));

  const words = q.split(/[\s_\-:/]+/).filter(Boolean);
  const max = words.length * 3 + 2;
  const scored = skills.map(s => {
    const name = s.name.toLowerCase();
    const desc = (s.description || '').toLowerCase();
    let hits = 0;
    let points = 0;
    for (const w of words) {
      const inName = name.includes(w);
      const inDesc = desc.includes(w);
      if (inName || inDesc) hits++;
      points += (inName ? 2 : 0) + (inDesc ? 1 : 0);
    }
    if (`${name} ${desc}`.includes(q)) points += 2;
    return { ...s, hits, score: Math.min(1, points / max) };
  }).filter(s => s.hits > 0);

  const all = scored.filter(s => s.hits === words.length);
  const pool = all.length > 0 ? all : scored;
  pool.sort((a, b) => b.hits - a.hits || b.score - a.score);
  return pool.slice(0, limit);
}

function formatRow(hit) {
  const score = chalk.dim(hit.score.toFixed(2));
  const name = chalk.cyan(hit.name.padEnd(28));
  const desc = (hit.description || '').slice(0, 80);
  const local = hit.localOnly ? chalk.magenta(' not shared') : '';
  return `${name} ${score}${local}  ${chalk.dim(desc)}`;
}

function collectSkills(registry) {
  // The registry KEY is the directory/file name and is what addItemToRegistry uses.
  // metadata.name (the inner s.name field) can diverge from the key, so we key off
  // the entry key for round-trip persistence to work reliably.
  const out = [];
  for (const kind of KINDS) {
    for (const [regKey, s] of Object.entries(section(registry, kind))) {
      if (!s) continue;
      out.push({
        key: kind.id(regKey),
        regKey,
        kind,
        name: kind.kind === 'agent' ? kind.id(s.name || regKey) : (s.name || regKey),
        description: s.description || '',
        version: s.skillVersion,
        pushedBy: s.pushedBy,
      });
    }
  }
  return out;
}

// Local skills and subagents that were never pushed, so "find it, push it" works.
async function collectLocalOnly(registry) {
  const out = [];
  for (const item of await listLocalItems()) {
    if (section(registry, item.kind)[item.name]) continue;
    out.push({
      key: item.id,
      regKey: item.name,
      kind: item.kind,
      name: item.id,
      description: item.metadata?.description || '',
      version: item.metadata?.version,
      pushedBy: 'you (not shared yet)',
      localOnly: true,
    });
  }
  return out;
}

async function runInteractive(skills) {
  try {
    const selected = await inquirerSearch({
      message: 'Find a skill (type to search, enter to select, esc to cancel)',
      source: async (input) => {
        const hits = rankSkills(input || '', skills);
        return hits.map(h => ({
          name: formatRow(h),
          value: h.key,
          description: h.description,
        }));
      },
    });

    if (!selected) return;
    showSelected(skills, selected);
    await chooseAction(skills.find(s => s.key === selected));
  } catch (err) {
    if (err.name === 'ExitPromptError') return;
    throw err;
  }
}

function showSelected(skills, key) {
  const skill = skills.find(s => s.key === key);
  if (!skill) return;
  log.newline();
  log.header(skill.key);
  log.dim(`v${skill.version || '0.0.0'}  ·  by ${skill.pushedBy || 'unknown'}`);
  log.newline();
  log.plain(`  ${skill.description}`);
  log.newline();
}

// After picking a result: pull it, push your copy, or look at the diff first.
async function chooseAction(skill) {
  if (!skill) return;
  const { kind, regKey, key } = skill;
  const local = await fs.pathExists(kind.localPath(regKey));
  const same = local && await fs.pathExists(kind.repoPath(regKey))
    && await kind.checksum(kind.localPath(regKey)) === await kind.checksum(kind.repoPath(regKey));

  const choices = [];
  if (skill.localOnly) choices.push({ name: 'Push (share it with the team)', value: 'push' });
  else if (!local) choices.push({ name: 'Pull (install it locally)', value: 'pull' });
  else if (!same) {
    choices.push({ name: 'Push my local copy (merges if a teammate changed it)', value: 'push' });
    choices.push({ name: 'Pull the shared version (replaces mine, backed up first)', value: 'pull' });
    choices.push({ name: 'Show diff (shared → mine)', value: 'diff' });
  }
  if (choices.length === 0) {
    log.dim('Your local copy matches the shared repo.');
    return;
  }
  choices.push({ name: 'Cancel', value: 'cancel' });

  for (;;) {
    let action;
    try {
      action = await select({ message: `What do you want to do with ${key}?`, choices });
    } catch (err) {
      if (err.name === 'ExitPromptError') return;
      throw err;
    }
    log.newline();
    if (action === 'diff') {
      const { diff } = await import('./diff.js');
      await diff(key, { noPager: true });
      log.newline();
      continue;
    }
    if (action === 'pull') {
      const { pull } = await import('./pull.js');
      return pull({ skill: key });
    }
    if (action === 'push') {
      const { push } = await import('./push.js');
      return push(key, { bump: 'patch' });
    }
    return;
  }
}

async function runBatch(query, skills, options) {
  const hits = rankSkills(query, skills, { limit: options.limit || DEFAULT_LIMIT });

  if (hits.length === 0) {
    log.info(`No matches for "${query}".`);
    return;
  }

  if (!isInteractive()) {
    log.header(`Matches for "${query}":`);
    for (const hit of hits) {
      log.plain(`  ${formatRow(hit)}`);
    }
    return;
  }

  let selected;
  try {
    selected = await select({
      message: `Matches for "${query}" (enter to select, esc to cancel)`,
      choices: hits.map(h => ({ name: formatRow(h), value: h.key })),
    });
  } catch (err) {
    if (err.name === 'ExitPromptError') return;
    throw err;
  }
  showSelected(skills, selected);
  await chooseAction(skills.find(s => s.key === selected));
}

// Fetch the shared repo first so the action menu compares against what the team has now.
async function refresh() {
  try {
    await pullLatest();
  } catch (err) {
    log.warn(`Could not pull the shared repo (${err.message}); showing the last fetched state.`);
  }
}

export async function searchCmd(query, options = {}) {
  await readConfig();
  if (isInteractive()) await refresh();
  const registry = await readRegistry();
  const skills = [...collectSkills(registry), ...await collectLocalOnly(registry)];

  if (skills.length === 0) {
    log.info('No skills found, shared or local. Push one with: skillsync push <name>');
    return;
  }

  if (query) {
    return runBatch(query, skills, options);
  }

  if (!isInteractive()) {
    throw new SkillSyncError(
      'Interactive search requires a TTY.',
      'Pass a query as an argument: skillsync search "what you are looking for"'
    );
  }

  return runInteractive(skills);
}
