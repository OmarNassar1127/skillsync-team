import chalk from 'chalk';
import { log } from '../lib/logger.js';
import { readConfig, updateConfig } from '../lib/config.js';
import { pickSkillsToUnarchive } from '../lib/picker.js';
import { KINDS, parseSelector, nounFor } from '../lib/items.js';

// Archived entries of both kinds. `entry` is the id shown to the user: the archive
// folder name, prefixed with "agent:" for subagents.
export async function listAllArchived() {
  const all = [];
  for (const kind of KINDS) {
    for (const a of await kind.listArchived()) {
      all.push({ ...a, kind, folder: a.entry, entry: kind.id(a.entry) });
    }
  }
  return all;
}

async function resolveEntries(entryArg, options) {
  const archived = await listAllArchived();

  if (entryArg) {
    const sel = parseSelector(entryArg);
    const match = archived.find(a => a.kind === sel.kind && (a.folder === sel.name || a.meta?.name === sel.name));
    if (!match) {
      log.error(`No archived ${sel.kind.noun} matches "${entryArg}".`);
      log.dim('Run "skillsync archived" to see what is archived.');
      return [];
    }
    return [match];
  }

  if (archived.length === 0) {
    log.info('Archive is empty. Nothing to unarchive.');
    return [];
  }

  if (options.all) return archived;

  const rows = archived.map(a => ({
    entry: a.entry,
    archivedAt: a.meta?.archivedAt,
    reason: a.meta?.reason,
    lastVersion: a.meta?.lastVersion,
  }));

  const selected = new Set(await pickSkillsToUnarchive(rows));
  if (selected.size === 0) {
    log.info('Nothing selected. Aborted.');
  }
  return archived.filter(a => selected.has(a.entry));
}

export async function unarchive(entryArg, options) {
  const entries = await resolveEntries(entryArg, options);
  if (entries.length === 0) return;

  const ids = entries.map(e => e.entry);
  log.header(`Unarchiving ${entries.length} ${nounFor(ids)}`);

  const successes = [];
  const failures = [];

  for (const e of entries) {
    try {
      const result = await e.kind.unarchive(e.folder);
      successes.push({ ...result, id: e.kind.id(result.restoredName) });
      log.plain(
        `  ${chalk.green('△')} ${chalk.cyan(e.kind.id(result.restoredName))} ${chalk.dim(`restored to ${e.kind.localLabel}`)}`
      );
    } catch (err) {
      failures.push({ entry: e.entry, err });
      log.error(`  × ${e.entry} — ${err.message}`);
    }
  }

  log.newline();
  if (successes.length > 0) {
    log.success(`Unarchived ${successes.length} ${nounFor(ids, successes.length)}.`);
    const restored = successes.map(r => r.id);
    const config = await readConfig();
    const off = new Set(config.unsubscribed || []);
    if (restored.some(id => off.delete(id))) await updateConfig({ unsubscribed: [...off].sort() });
    log.dim('To re-share with your team, run: skillsync push');
  }
  if (failures.length > 0) {
    log.warn(`${failures.length} failed (see errors above).`);
  }
}
