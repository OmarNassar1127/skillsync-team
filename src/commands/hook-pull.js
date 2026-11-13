// `skillsync hook-pull`: what the auto-sync hook runs. Quiet and non-interactive.
// - installs new shared items and updates ones you have not edited since your last sync
// - never touches an item with local edits (it says so instead)
// - holds an update that drops your last change to the item (it says so instead)
// - skips items you unsubscribed from (skillsync subscribe)
// - applies the same subagent validation and repo policy as `skillsync pull`
// - prints one line per change, e.g. "bob updated deploy-check 1.2.0 → 1.3.0"
import fs from 'fs-extra';
import { readConfig, updateConfig } from '../lib/config.js';
import { pullLatest } from '../lib/git.js';
import { readRegistry } from '../lib/registry.js';
import { readPolicy } from '../lib/policy.js';
import { KINDS, section } from '../lib/items.js';
import { findBase, snapshotDisk, sameSnapshot, recordBases, lostChange } from '../lib/merge.js';
import { agentRefusal } from './pull.js';
import { unsubscribedSet } from './subscribe.js';

export async function hookPull() {
  const config = await readConfig();
  try {
    await pullLatest();
  } catch (err) {
    console.log(`[SkillSync] Could not pull the shared repo: ${err.message.split('\n')[0]}`);
    return;
  }

  const registry = await readRegistry();
  const policyState = {};
  try {
    policyState.policy = await readPolicy();
  } catch (err) {
    policyState.error = err.message;
  }
  const unsubscribed = unsubscribedSet(config);

  const lines = [];
  const applied = [];
  const edited = [];
  for (const kind of KINDS) {
    for (const [name, entry] of Object.entries(section(registry, kind))) {
      const id = kind.id(name);
      if (!kind.isValidName(name) || unsubscribed.has(id)) continue;
      const repoPath = kind.repoPath(name);
      const localPath = kind.localPath(name);
      if (!await fs.pathExists(repoPath)) continue;

      let oldVersion = null;
      if (await fs.pathExists(localPath)) {
        const local = await snapshotDisk(kind, localPath);
        if (sameSnapshot(local, await snapshotDisk(kind, repoPath))) continue;
        // Update only if your copy is exactly what you last synced.
        oldVersion = kind.metadata(localPath).version;
        const base = await findBase(kind, name, id, oldVersion);
        if (!base || !sameSnapshot(base.snap, local)) {
          edited.push(id);
          continue;
        }
        const lost = await lostChange(kind, name);
        if (lost) {
          lines.push(`held ${id}: ${entry.pushedBy || 'someone'}'s version drops your change of ${lost.date}. Compare with skillsync diff ${id}; take it anyway with skillsync pull -s ${id}.`);
          continue;
        }
      }

      const refusal = await agentRefusal(kind, repoPath, policyState);
      if (refusal) {
        lines.push(`skipped ${id}: ${refusal}`);
        continue;
      }
      await kind.copyFromRepo(name);
      applied.push(id);
      const who = entry.pushedBy || 'someone';
      lines.push(oldVersion
        ? `${who} updated ${id} ${oldVersion} → ${entry.skillVersion}`
        : `${who} shared ${id} ${entry.skillVersion} (new)`);
    }
  }

  await recordBases(applied);
  await updateConfig({ lastPull: new Date().toISOString() });

  if (edited.length > 0) {
    lines.push(`not updated (you have local edits): ${edited.join(', ')}. Run skillsync push or skillsync pull.`);
  }
  for (const line of lines) console.log(`[SkillSync] ${line}`);
}
