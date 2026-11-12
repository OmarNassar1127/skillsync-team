// `skillsync subscribe`: choose which shared items this machine receives from
// `skillsync pull` and the auto-sync hook. Default: everything. Stored locally in
// ~/.skillsync/config.json "unsubscribed", never in the shared repo.
// `skillsync pull -s <name>` still installs an unsubscribed item.
import chalk from 'chalk';
import { checkbox } from '@inquirer/prompts';
import { readConfig, updateConfig } from '../lib/config.js';
import { readRegistry } from '../lib/registry.js';
import { log } from '../lib/logger.js';
import { SkillSyncError } from '../lib/errors.js';
import { KINDS, section, parseSelector, invalidNameError } from '../lib/items.js';

export function unsubscribedSet(config) {
  return new Set(Array.isArray(config.unsubscribed) ? config.unsubscribed : []);
}

function normalize(inputs) {
  return inputs.map(input => {
    const { kind, name, id } = parseSelector(input);
    if (!kind.isValidName(name)) throw invalidNameError(input);
    return id;
  });
}

export async function subscribe(items, options) {
  const config = await readConfig();
  const off = unsubscribedSet(config);

  if (options.list) {
    if (off.size === 0) {
      log.info('Subscribed to everything in the shared repo.');
      return;
    }
    log.header(`Unsubscribed (${off.size}) — not installed by pull or the hook`);
    for (const id of [...off].sort()) log.plain(`  ${chalk.cyan(id)}`);
    return;
  }

  if (items.length > 0) {
    const ids = normalize(items);
    for (const id of ids) {
      if (options.remove) off.add(id);
      else off.delete(id);
    }
    await updateConfig({ unsubscribed: [...off].sort() });
    log.success(`${options.remove ? 'Unsubscribed' : 'Subscribed'}: ${ids.join(', ')}`);
    return;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new SkillSyncError('Interactive subscribe requires a TTY.', 'Name items: skillsync subscribe <name> or skillsync subscribe --remove <name>');
  }

  const registry = await readRegistry();
  const choices = [];
  for (const kind of KINDS) {
    for (const [name, entry] of Object.entries(section(registry, kind))) {
      const id = kind.id(name);
      choices.push({
        name: `${id.padEnd(28)} ${chalk.dim(`v${entry.skillVersion} · ${entry.pushedBy}`)}`,
        value: id,
        checked: !off.has(id),
      });
    }
  }
  if (choices.length === 0) {
    log.info('No shared items yet.');
    return;
  }

  let selected;
  try {
    selected = await checkbox({
      message: 'Checked items are installed and kept up to date on this machine',
      choices,
      pageSize: 20,
      loop: false,
    });
  } catch (err) {
    if (err.name === 'ExitPromptError') return;
    throw err;
  }
  const keep = new Set(selected);
  const next = choices.map(c => c.value).filter(id => !keep.has(id));
  // Keep entries for items no longer in the registry, in case they come back.
  const known = new Set(choices.map(c => c.value));
  for (const id of off) if (!known.has(id)) next.push(id);
  await updateConfig({ unsubscribed: next.sort() });
  log.success(`Subscribed to ${keep.size} of ${choices.length}. Already-installed copies are left in place.`);
}
