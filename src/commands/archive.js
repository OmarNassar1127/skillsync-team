import fs from 'fs-extra';
import chalk from 'chalk';
import { readConfig, updateConfig } from '../lib/config.js';
import { effectiveSortTime } from '../lib/skills.js';
import { parseSelector, section, listLocalItems, nounFor } from '../lib/items.js';
import { pullLatest, commitAndPush } from '../lib/git.js';
import {
  readRegistry,
  writeRegistry,
  removeSkillFromRegistry,
  generateReadme,
} from '../lib/registry.js';
import { log, spinner } from '../lib/logger.js';
import { pickSkillsToArchive } from '../lib/picker.js';

async function gatherArchiveCandidates(registry) {
  const rows = [];
  for (const s of await listLocalItems()) {
    const ts = await s.kind.timestamps(s.path);
    rows.push({
      name: s.id,
      path: s.path,
      version: s.metadata.version,
      shared: !!section(registry, s.kind)[s.name],
      bornAt: ts.bornAt,
      newestMtime: ts.newestMtime,
    });
  }
  rows.sort((a, b) => effectiveSortTime(b) - effectiveSortTime(a));
  return rows;
}

async function resolveSkillNames(skillNameArg, options, registry) {
  if (skillNameArg) return [skillNameArg];

  const candidates = await gatherArchiveCandidates(registry);
  if (candidates.length === 0) {
    log.info('No local skills to archive.');
    return [];
  }

  if (options.all) return candidates.map(c => c.name);

  const selected = await pickSkillsToArchive(candidates);
  if (selected.length === 0) {
    log.info('Nothing selected. Aborted.');
  }
  return selected;
}

export async function archive(skillNameArg, options) {
  const config = await readConfig();

  const s0 = spinner('Pulling latest from remote...');
  try {
    await pullLatest();
    s0.succeed('Pulled latest from remote');
  } catch (err) {
    s0.fail('Pull failed');
    throw err;
  }

  const registry = await readRegistry();
  const skillNames = await resolveSkillNames(skillNameArg, options, registry);

  if (skillNames.length === 0) return;

  log.header(`Archiving ${skillNames.length} ${nounFor(skillNames)}`);

  const archivedFromRepo = [];
  const archiveResults = [];
  const failures = [];

  for (const id of skillNames) {
    const { kind, name } = parseSelector(id);
    try {
      kind.validateName(name);
      const itemPath = kind.localPath(name);
      if (!await fs.pathExists(itemPath)) {
        log.error(`  × ${id} — not found locally`);
        continue;
      }

      const metadata = kind.metadata(itemPath);
      const checksum = await kind.checksum(itemPath);
      const wasShared = !!section(registry, kind)[name];

      // 1. Move local files to archive FIRST. If this fails, nothing else has been touched.
      const result = await kind.archive(name, {
        reason: options.reason,
        archivedBy: config.author,
        version: metadata.version,
        checksum,
        wasShared,
      });
      archiveResults.push({ name: id, ...result });

      // 2. Now mutate registry / delete repo copy. The local copy is safely in archive.
      if (wasShared) {
        const repoPath = kind.repoPath(name);
        if (await fs.pathExists(repoPath)) {
          await fs.remove(repoPath);
        }
        await removeSkillFromRegistry(registry, name, kind.registryKey);
        archivedFromRepo.push(id);
      }

      log.plain(
        `  ${chalk.yellow('▽')} ${chalk.cyan(id)} ${chalk.dim(`v${metadata.version}`)} ${chalk.dim(wasShared ? '(removed from shared repo)' : '(local-only)')}`
      );
    } catch (err) {
      failures.push({ name: id, err });
      log.error(`  × ${id} — ${err.message}`);
    }
  }

  if (archivedFromRepo.length > 0) {
    await writeRegistry(registry);
    await generateReadme(registry, config.repoUrl);

    const summary = archivedFromRepo.length <= 3
      ? archivedFromRepo.join(', ')
      : `${archivedFromRepo.slice(0, 2).join(', ')} and ${archivedFromRepo.length - 2} more`;
    const reasonSuffix = options.reason ? ` — ${options.reason}` : '';
    const commitMsg = options.message || `archive: ${summary}${reasonSuffix} by ${config.author}`;

    const sPush = spinner('Pushing to remote...');
    const result = await commitAndPush(commitMsg);
    if (result.pushed) {
      sPush.succeed(`Pushed: ${commitMsg}`);
    } else {
      sPush.succeed('Nothing to push');
    }
  }

  await updateConfig({ lastPush: new Date().toISOString() });

  log.newline();
  if (archiveResults.length > 0) {
    const ids = archiveResults.map(r => r.name);
    const where = ids.every(i => !i.startsWith('agent:')) ? '~/.skillsync/archive/'
      : ids.every(i => i.startsWith('agent:')) ? '~/.skillsync/archive-agents/' : '~/.skillsync/archive*/';
    log.success(`Archived ${archiveResults.length} ${nounFor(ids)} to ${where}.`);
    log.dim('Restore with: skillsync unarchive [name]');
  }
  if (failures.length > 0) {
    log.warn(`${failures.length} failed (see errors above).`);
  }
}
