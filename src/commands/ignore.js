// `skillsync ignore`: hide unpushed skills/subagents from the `skillsync push` picker
// and from `push --all`. Local to this machine (~/.skillsync/config.json "ignore"),
// never written to the shared repo. Naming an item explicitly still pushes it.
import chalk from 'chalk';
import { readConfig, updateConfig } from '../lib/config.js';
import { readRegistry } from '../lib/registry.js';
import { log } from '../lib/logger.js';
import { pickItemsToIgnore } from '../lib/picker.js';
import { parseSelector, invalidNameError } from '../lib/items.js';

export function ignoredSet(config) {
  return new Set(Array.isArray(config.ignore) ? config.ignore : []);
}

function normalize(inputs) {
  return inputs.map(input => {
    const { kind, name, id } = parseSelector(input);
    if (!kind.isValidName(name)) throw invalidNameError(input);
    return id;
  });
}

export async function ignore(items, options) {
  const config = await readConfig();
  const current = ignoredSet(config);

  if (options.list) {
    if (current.size === 0) {
      log.info('Ignore list is empty.');
      return;
    }
    log.header(`Ignored (${current.size}) — hidden from skillsync push`);
    for (const id of [...current].sort()) log.plain(`  ${chalk.cyan(id)}`);
    return;
  }

  if (items.length > 0) {
    const ids = normalize(items);
    for (const id of ids) {
      if (options.remove) current.delete(id);
      else current.add(id);
    }
    await updateConfig({ ignore: [...current].sort() });
    const verb = options.remove ? 'No longer ignored' : 'Ignored';
    log.success(`${verb}: ${ids.join(', ')}`);
    return;
  }

  if (options.remove) {
    log.info('Name the items to un-ignore, e.g. skillsync ignore --remove my-skill');
    return;
  }

  // Interactive: the same rows `skillsync push` would offer, plus whatever is already
  // ignored (pre-checked). Unchecking an item takes it off the list.
  const { gatherCandidates } = await import('./push.js');
  const registry = await readRegistry();
  const rows = (await gatherCandidates(config, registry)).filter(r => r.status !== 'synced' || r.ignored);

  if (rows.length === 0) {
    log.success('Nothing unpushed to ignore — all local skills are in sync with the shared repo.');
    return;
  }

  const selected = await pickItemsToIgnore(rows);
  if (selected === null) {
    log.info('Cancelled. Ignore list unchanged.');
    return;
  }

  const shown = new Set(rows.map(r => r.name));
  const next = new Set([...current].filter(id => !shown.has(id)));
  for (const id of selected) next.add(id);

  const added = [...next].filter(id => !current.has(id));
  const removed = [...current].filter(id => !next.has(id));
  await updateConfig({ ignore: [...next].sort() });

  if (added.length === 0 && removed.length === 0) {
    log.info('Ignore list unchanged.');
    return;
  }
  if (added.length > 0) log.success(`Ignored: ${added.join(', ')}`);
  if (removed.length > 0) log.success(`No longer ignored: ${removed.join(', ')}`);
  log.dim(`${next.size} item(s) hidden from skillsync push. Push one anyway with: skillsync push <name>`);
}
