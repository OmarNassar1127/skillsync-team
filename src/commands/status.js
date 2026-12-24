import fs from 'fs-extra';
import { join } from 'node:path';
import chalk from 'chalk';
import { readConfig } from '../lib/config.js';
import { readRegistry } from '../lib/registry.js';
import { isHookInstalled } from '../lib/hooks.js';
import { log } from '../lib/logger.js';
import { KINDS, section, listLocalItems, nounFor } from '../lib/items.js';

// File-level changes between a local item and its repo copy.
async function fileChanges(kind, localPath, repoPath) {
  if (kind.kind === 'agent') {
    const same = (await fs.readFile(localPath, 'utf8')) === (await fs.readFile(repoPath, 'utf8'));
    return same ? [] : [{ type: 'M', file: localPath.split('/').pop() }];
  }
  const localFiles = await kind.files(localPath);
  const repoFiles = await kind.files(repoPath);
  const changes = [];
  for (const file of new Set([...localFiles, ...repoFiles])) {
    const localExists = await fs.pathExists(join(localPath, file));
    const repoExists = await fs.pathExists(join(repoPath, file));
    if (localExists && !repoExists) {
      changes.push({ type: 'A', file });
    } else if (!localExists && repoExists) {
      changes.push({ type: 'D', file });
    } else {
      const localContent = await fs.readFile(join(localPath, file), 'utf8');
      const repoContent = await fs.readFile(join(repoPath, file), 'utf8');
      if (localContent !== repoContent) changes.push({ type: 'M', file });
    }
  }
  return changes;
}

export async function status() {
  const config = await readConfig();
  const registry = await readRegistry();
  const localItems = await listLocalItems();

  const localIds = new Set(localItems.map(s => s.id));

  const modified = [];
  const available = [];
  const upToDate = [];

  for (const item of localItems) {
    const { kind, name, id } = item;
    if (!section(registry, kind)[name]) continue;

    const repoPath = kind.repoPath(name);
    if (!await fs.pathExists(repoPath)) continue;

    if (await kind.checksum(item.path) === await kind.checksum(repoPath)) {
      upToDate.push(id);
      continue;
    }
    const changes = await fileChanges(kind, item.path, repoPath);
    if (changes.length > 0) {
      modified.push({ name: kind.kind === 'skill' ? `${id}/` : id, changes });
    } else {
      upToDate.push(id);
    }
  }

  for (const kind of KINDS) {
    for (const [name, entry] of Object.entries(section(registry, kind))) {
      const id = kind.id(name);
      if (!localIds.has(id)) {
        available.push({ name: kind.kind === 'skill' ? `${id}/` : id, pushedBy: entry.pushedBy });
      }
    }
  }

  const lastPull = config.lastPull
    ? new Date(config.lastPull).toLocaleString()
    : 'never';

  log.header(`Status (last pull: ${lastPull})`);
  // With a settings.json that cannot be read, Claude Code does not run the hook either.
  if (!await isHookInstalled().catch(() => false)) log.dim('Auto-sync: off');
  else log.dim(`Auto-sync: on, new items ${config.askNew ? 'wait for skillsync new' : 'are installed'}`);

  if (modified.length > 0) {
    log.newline();
    log.plain(chalk.bold('Modified locally (push to share):'));
    for (const m of modified) {
      log.plain(`  ${chalk.cyan(m.name)}`);
      for (const c of m.changes) {
        const color = c.type === 'A' ? chalk.green : c.type === 'D' ? chalk.red : chalk.yellow;
        log.plain(`    ${color(c.type)}  ${c.file}`);
      }
    }
  }

  if (available.length > 0) {
    log.newline();
    log.plain(chalk.bold('Available remotely (pull to get):'));
    for (const a of available) {
      log.plain(`  ${chalk.cyan(a.name)}  ${chalk.dim(`(new, by ${a.pushedBy})`)}`);
    }
  }

  if (upToDate.length > 0) {
    log.newline();
    log.dim(`Up to date: ${upToDate.length} ${nounFor(upToDate, 2)}`);
  }

  if (modified.length === 0 && available.length === 0) {
    log.newline();
    log.success('Everything is in sync.');
  }
}
