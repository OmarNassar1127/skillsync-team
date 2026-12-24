// `skillsync hook-pull`: what the auto-sync hook runs. Quiet and non-interactive.
// - installs new shared items and updates ones you have not edited since your last sync
// - after `skillsync link --ask`: names new items for `skillsync new` and does not install them
// - never touches an item with local edits (it says so instead)
// - holds an update that drops your last change to the item (it says so instead)
// - skips items you unsubscribed from (skillsync subscribe)
// - applies the same subagent validation and repo policy as `skillsync pull`
// - holds a skill whose `hooks` are new or changed: they run commands without asking
// - prints one line per change, e.g. "bob updated deploy-check 1.2.0 → 1.3.0"
import fs from 'fs-extra';
import { readConfig, updateConfig } from '../lib/config.js';
import { pullLatest } from '../lib/git.js';
import { readRegistry } from '../lib/registry.js';
import { readPolicy } from '../lib/policy.js';
import { KINDS, section, nounFor } from '../lib/items.js';
import { findBase, snapshotDisk, sameSnapshot, recordBases, lostChange, copyExec } from '../lib/merge.js';
import { skillGrants, assertSafeRepoSkill } from '../lib/skills.js';
import { assertPlainFile } from '../lib/agents.js';
import { oneLine, listSome } from '../lib/logger.js';
import { agentRefusal } from './pull.js';
import { unsubscribedSet } from './subscribe.js';

export async function hookPull() {
  await readConfig();
  // Never ask for a password on the terminal Claude Code is using.
  process.env.GIT_TERMINAL_PROMPT = '0';
  try {
    // UserPromptSubmit hooks are cancelled after 30 seconds, and the prompt waits for them.
    await pullLatest({ waitMs: 0, timeout: 10000 });
  } catch (err) {
    console.log(`[SkillSync] Could not pull the shared repo: ${err.message.split('\n')[0]}`);
    return;
  }

  // Read after the wait for the shared repo: another session can have changed the choices in it.
  const config = await readConfig();
  const registry = await readRegistry();
  const policyState = {};
  try {
    policyState.policy = await readPolicy();
  } catch (err) {
    policyState.error = err.message;
  }
  const unsubscribed = unsubscribedSet(config);

  const lines = [];
  const synced = [];
  const edited = [];
  const waiting = [];
  for (const kind of KINDS) {
    for (const [name, entry] of Object.entries(section(registry, kind))) {
      const id = kind.id(name);
      if (!kind.isValidName(name) || unsubscribed.has(id)) continue;
      const repoPath = kind.repoPath(name);
      const localPath = kind.localPath(name);
      if (!await fs.pathExists(repoPath)) continue;
      try {
        await updateOne(kind, name, id, entry, repoPath, localPath);
      } catch (err) {
        lines.push(`skipped ${id}: ${err.message}`);
      }
    }
  }

  async function updateOne(kind, name, id, entry, repoPath, localPath) {
    let oldVersion = null;
    let local = null;
    let before = { hooks: '', tools: '' };
    if (await fs.pathExists(localPath)) {
      local = await snapshotDisk(kind, localPath);
      if (sameSnapshot(local, await snapshotDisk(kind, repoPath))) {
        await copyExec(kind, repoPath, localPath);
        synced.push(id);
        return;
      }
      // Update only if your copy is exactly what you last synced.
      oldVersion = kind.metadata(localPath).version;
      const base = await findBase(kind, name, id, oldVersion);
      if (!base || !sameSnapshot(base.snap, local)) {
        edited.push(id);
        return;
      }
      const lost = await lostChange(kind, name);
      if (lost) {
        lines.push(`held ${id}: ${entry.pushedBy || 'someone'}'s version drops your change of ${lost.date}. Compare with skillsync diff ${id}; take it anyway with skillsync pull -s ${id}.`);
        return;
      }
      if (kind.kind === 'skill') before = skillGrants(localPath);
    }

    const refusal = await agentRefusal(kind, repoPath, policyState);
    if (refusal) {
      lines.push(`skipped ${id}: ${refusal}`);
      return;
    }
    const grants = kind.kind === 'skill' ? skillGrants(repoPath) : before;
    if (grants.hooks && grants.hooks !== before.hooks) {
      lines.push(`held ${id}: it sets hooks, which run commands without asking. Read ~/.skillsync/repo/skills/${id}, then run skillsync pull -s ${id}.`);
      return;
    }
    if (!local && config.askNew) {
      // The check that copyFromRepo does: `skillsync new` cannot offer an item that fails it.
      await (kind.kind === 'skill' ? assertSafeRepoSkill(repoPath) : assertPlainFile(repoPath));
      waiting.push(id);
      return;
    }
    // Edited while the checks above ran (another session): leave it for the next pull.
    if (local && !sameSnapshot(local, await snapshotDisk(kind, localPath))) {
      edited.push(id);
      return;
    }
    await kind.copyFromRepo(name);
    synced.push(id);
    const who = entry.pushedBy || 'someone';
    const tools = grants.tools && grants.tools !== before.tools ? `; runs without asking: ${grants.tools}` : '';
    lines.push(oldVersion
      ? `${who} updated ${id} ${oldVersion} → ${entry.skillVersion}${tools}`
      : `${who} shared ${id} ${entry.skillVersion} (new)${tools}`);
  }

  await recordBases(synced);

  // Say it once, and again only when the list of waiting items is a different one.
  waiting.sort();
  const announced = Array.isArray(config.announced) ? config.announced : [];
  const changed = waiting.join('\n') !== announced.join('\n');
  if (changed && waiting.length > 0) {
    lines.push(`${waiting.length} new team ${nounFor(waiting)} (${listSome(waiting, 5)}): run skillsync new`);
  }

  if (edited.length > 0) {
    const more = edited.length > 5 ? ` and ${edited.length - 5} more` : '';
    lines.push(`not updated (you have local edits): ${edited.slice(0, 5).join(', ')}${more}. Run skillsync push or skillsync pull.`);
  }
  // This output goes into Claude's context, and names and versions come from the repo:
  // one line each, limited length.
  for (const line of lines) console.log(`[SkillSync] ${oneLine(line).slice(0, 400)}`);
  await updateConfig({ lastPull: new Date().toISOString(), ...(changed ? { announced: waiting } : {}) });
}
