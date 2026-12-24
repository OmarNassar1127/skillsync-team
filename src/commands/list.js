import fs from 'fs-extra';
import chalk from 'chalk';
import { readConfig } from '../lib/config.js';
import { readRegistry } from '../lib/registry.js';
import { log } from '../lib/logger.js';
import { KINDS, section, listLocalItems } from '../lib/items.js';
import { ignoredSet } from './ignore.js';

export async function list() {
  const config = await readConfig();
  const registry = await readRegistry();
  const localItems = await listLocalItems();
  const ignored = ignoredSet(config);

  const localIds = new Set(localItems.map(s => s.id));

  const synced = [];
  const localChanges = [];
  const localOnly = [];
  const remoteOnly = [];
  const invalid = [];

  for (const item of localItems) {
    const { kind, name, id } = item;
    const row = { ...item, name: id };
    if (item.metadata?.invalid) {
      invalid.push(row);
      continue;
    }
    const remoteEntry = section(registry, kind)[name];
    if (!remoteEntry) {
      localOnly.push(row);
      continue;
    }
    const localChecksum = await kind.checksum(item.path);
    if (localChecksum === remoteEntry.checksum) {
      synced.push({ ...row, remote: remoteEntry });
      continue;
    }
    const repoPath = kind.repoPath(name);
    if (await fs.pathExists(repoPath) && await kind.checksum(repoPath) === localChecksum) {
      synced.push({ ...row, remote: remoteEntry });
    } else {
      localChanges.push({ ...row, remote: remoteEntry });
    }
  }

  for (const kind of KINDS) {
    for (const [name, entry] of Object.entries(section(registry, kind))) {
      if (!localIds.has(kind.id(name))) {
        remoteOnly.push({ ...entry, name: kind.id(name) });
      }
    }
  }

  if (synced.length > 0) {
    log.header('Shared (in sync):');
    for (const s of synced) {
      const version = `v${s.remote.skillVersion}`;
      const by = `by ${s.remote.pushedBy}`;
      const ago = timeAgo(s.remote.pushedAt);
      log.skill(s.name, `${chalk.dim(version)}  ${chalk.dim(by)}  ${chalk.dim(ago)}`);
    }
  }

  if (localChanges.length > 0) {
    log.header('Shared (local changes):');
    for (const s of localChanges) {
      log.skill(s.name, chalk.yellow('local changes pending push'));
    }
  }

  if (localOnly.length > 0) {
    log.header('Local only:');
    for (const s of localOnly) {
      const note = config.excludeSkills?.includes(s.name)
        ? chalk.dim('(excluded)')
        : ignored.has(s.name) ? chalk.dim('(ignored)') : chalk.dim('(not shared)');
      log.skill(s.name, note);
    }
  }

  if (remoteOnly.length > 0) {
    log.header('Remote only:');
    for (const s of remoteOnly) {
      const version = `v${s.skillVersion}`;
      const by = `by ${s.pushedBy}`;
      log.skill(s.name, `${chalk.dim(version)}  ${chalk.dim(by)}  ${chalk.cyan('pull to get')}`);
    }
  }

  if (invalid.length > 0) {
    log.header('Invalid (skipped):');
    for (const s of invalid) {
      log.skill(chalk.red(s.name), chalk.red(`unparseable frontmatter — ${s.metadata.error}`));
    }
  }

  const archived = [];
  for (const kind of KINDS) {
    for (const a of await kind.listArchived()) archived.push({ ...a, entry: kind.id(a.entry) });
  }
  if (archived.length > 0) {
    log.header('Archived:');
    for (const a of archived) {
      const m = a.meta || {};
      const version = m.lastVersion ? `v${m.lastVersion}` : '';
      const ago = m.archivedAt ? timeAgo(m.archivedAt) : '';
      log.skill(chalk.dim(a.entry), `${chalk.dim(version)}  ${chalk.dim('archived ' + ago)}`);
    }
  }

  if (synced.length === 0 && localChanges.length === 0 && localOnly.length === 0 && remoteOnly.length === 0 && archived.length === 0) {
    log.info('No skills found locally or in shared repo.');
    log.dim('Push a skill: skillsync push <skill-name>');
  }

  log.newline();
  const all = [...synced, ...localChanges, ...localOnly, ...remoteOnly];
  const total = all.length;
  const agentCount = all.filter(s => s.name.startsWith('agent:')).length;
  const what = agentCount > 0 ? `items (${total - agentCount} skills, ${agentCount} subagents; ` : 'skills (';
  const archivedSuffix = archived.length > 0 ? `, ${archived.length} archived` : '';
  log.dim(`${total} total ${what}${synced.length} synced, ${localOnly.length} local, ${remoteOnly.length} remote${archivedSuffix})`);
}

export function timeAgo(isoString) {
  if (!isoString) return '';
  const diff = Date.now() - new Date(isoString).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}
