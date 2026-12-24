import { checkbox, Separator } from '@inquirer/prompts';
import chalk from 'chalk';
import { SkillSyncError } from './errors.js';

export function isInteractive() {
  return process.stdin.isTTY && process.stdout.isTTY;
}

function ensureInteractive(action) {
  if (!isInteractive()) {
    throw new SkillSyncError(
      `Interactive ${action} requires a TTY.`,
      `Pass arguments explicitly or use --all (e.g. skillsync ${action} <skill-name> or skillsync ${action} --all).`
    );
  }
}

async function runCheckbox(message, choices) {
  try {
    return await checkbox({
      message,
      choices,
      pageSize: 20,
      loop: false,
    });
  } catch (err) {
    if (err.name === 'ExitPromptError') return [];
    throw err;
  }
}

export async function pickSkillsToPush(rows, { allowExcluded = false } = {}) {
  ensureInteractive('push');
  if (rows.length === 0) return [];

  const choices = rows.map(r => {
    const tags = [];
    if (r.status === 'changed') tags.push(chalk.yellow('local changes'));
    else if (r.status === 'new') tags.push(chalk.green('new'));
    else if (r.status === 'synced') tags.push(chalk.dim('in sync'));
    if (r.excluded) tags.push(chalk.dim('excluded'));

    const version = r.version ? chalk.dim(`v${r.version}`) : '';
    const name = r.name.padEnd(28);
    const tagStr = tags.length > 0 ? `[${tags.join(' · ')}]` : '';

    return {
      name: `${name} ${version}  ${tagStr}`,
      value: r.name,
      checked: false,
      disabled: r.excluded && !allowExcluded ? '(excluded — pass --force)' : false,
    };
  });

  return runCheckbox('Select skills to push (space to toggle, enter to confirm)', choices);
}

export async function pickSkillsToPull(rows) {
  ensureInteractive('pull');
  if (rows.length === 0) return [];

  const choices = rows.map(r => {
    const tag = r.status === 'new'
      ? chalk.green('new')
      : chalk.yellow('updated');
    const by = chalk.dim(`by ${r.pushedBy}`);
    const version = r.version ? chalk.dim(`v${r.version}`) : '';
    const name = r.name.padEnd(28);

    return {
      name: `${name} ${version}  [${tag}]  ${by}`,
      value: r.name,
      checked: false,
    };
  });

  return runCheckbox('Select skills to pull (space to toggle, enter to confirm)', choices);
}

export async function pickSkillsToArchive(rows) {
  ensureInteractive('archive');
  if (rows.length === 0) return [];

  const choices = rows.map(r => {
    const tags = [];
    if (r.shared) tags.push(chalk.cyan('shared'));
    else tags.push(chalk.dim('local-only'));

    const version = r.version ? chalk.dim(`v${r.version}`) : '';
    const name = r.name.padEnd(28);
    const tagStr = tags.length > 0 ? `[${tags.join(' · ')}]` : '';

    return {
      name: `${name} ${version}  ${tagStr}`,
      value: r.name,
      checked: false,
    };
  });

  return runCheckbox('Select skills to archive (space to toggle, enter to confirm)', choices);
}

export async function pickSkillsToUnarchive(rows) {
  ensureInteractive('unarchive');
  if (rows.length === 0) return [];

  const choices = rows.map(r => {
    const when = r.archivedAt ? chalk.dim(r.archivedAt.split('T')[0]) : '';
    const reason = r.reason ? chalk.dim(`— ${r.reason}`) : '';
    const version = r.lastVersion ? chalk.dim(`v${r.lastVersion}`) : '';
    const name = r.entry.padEnd(28);

    return {
      name: `${name} ${version}  ${when}  ${reason}`,
      value: r.entry,
      checked: false,
    };
  });

  return runCheckbox('Select skills to unarchive (space to toggle, enter to confirm)', choices);
}

const cut = (text, width) => (text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text);

// The menu of `skillsync new`. `d` shows the diff of the current row: the checkbox prompt has no
// key for that, so `d` closes it as Enter does, and it opens again on the same row with the same
// ticks. Returns null when the prompt is cancelled (Ctrl-C).
export async function pickNew(rows, showDiff) {
  ensureInteractive('new');
  const columns = process.stdout.columns || 80;
  const widest = (key, max) => Math.min(max, Math.max(...rows.map(r => r[key].length)));
  const [nameW, byW, agoW] = [widest('name', 28), widest('by', 12), widest('ago', 8)];
  const line = (r) => {
    const risk = r.risks.length > 0 ? `! ${r.risks.map(x => x.type).join(', ')}  ` : '';
    const room = columns - nameW - byW - agoW - 9;
    return `${cut(r.name, nameW).padEnd(nameW)}  ${chalk.dim(`${cut(r.by, byW).padEnd(byW)}  ${r.ago.padEnd(agoW)}`)}  `
      + `${chalk.yellow(cut(risk, room))}${cut(r.summary, room - risk.length)}`;
  };

  let ticked = [];
  let current = 0;
  for (;;) {
    let wantsDiff = false;
    const context = {};
    const group = (title, list) => (list.length === 0 ? [] : [
      new Separator(chalk.bold(title)),
      ...list.map(r => ({ name: line(r), short: r.name, value: r.name, checked: ticked.includes(r.name), description: r.details })),
    ]);
    const onKey = (_, key) => {
      if (key?.name !== 'd' || key.ctrl || key.meta) return;
      wantsDiff = true;
      context.clearPromptOnDone = true;
      process.stdin.emit('keypress', '', { name: 'enter' });
    };
    const prompt = checkbox({
      message: 'Select what you want. New items you leave unticked are not offered again.',
      choices: [...group('New', rows.filter(r => r.status === 'new')), ...group('Changed', rows.filter(r => r.status !== 'new'))],
      pageSize: Math.max(5, Math.min(20, (process.stdout.rows || 24) - 12)),
      loop: false,
      shortcuts: { invert: null },
      theme: {
        style: {
          // Called for the current row on each render.
          description: (text) => { current = rows.findIndex(r => r.details === text); return text; },
          keysHelpTip: (keys) => [...keys, ['d', 'diff (q: back)'], ['ctrl-c', 'later']]
            .map(([key, action]) => `${chalk.bold(key)} ${chalk.dim(action)}`).join(chalk.dim(' • ')),
        },
      },
    }, context);
    const down = current;
    process.stdin.on('keypress', onKey);
    // The prompt starts on the next tick, on its first row.
    setImmediate(() => { for (let i = 0; i < down; i++) process.stdin.emit('keypress', '', { name: 'down' }); });
    try {
      ticked = await prompt;
    } catch (err) {
      if (err.name === 'ExitPromptError') return null;
      throw err;
    } finally {
      process.stdin.removeListener('keypress', onKey);
    }
    if (!wantsDiff) return ticked;
    await showDiff(rows[current]).catch(err => console.error(chalk.red(`  ${err.message}`)));
  }
}

// Same rows as the push picker. Items already ignored start checked.
// Returns null when the prompt is cancelled (Ctrl-C), so the caller keeps the list as is.
export async function pickItemsToIgnore(rows) {
  ensureInteractive('ignore');
  const choices = rows.map(r => {
    const tags = [];
    if (r.status === 'changed') tags.push(chalk.yellow('local changes'));
    else if (r.status === 'new') tags.push(chalk.green('new'));
    else if (r.status === 'synced') tags.push(chalk.dim('in sync'));
    if (r.ignored) tags.push(chalk.dim('ignored'));

    const version = r.version ? chalk.dim(`v${r.version}`) : '';
    const tagStr = tags.length > 0 ? `[${tags.join(' · ')}]` : '';
    return {
      name: `${r.name.padEnd(28)} ${version}  ${tagStr}`,
      value: r.name,
      checked: !!r.ignored,
    };
  });

  try {
    return await checkbox({
      message: 'Select items to hide from skillsync push (space to toggle, enter to confirm)',
      choices,
      pageSize: 20,
      loop: false,
    });
  } catch (err) {
    if (err.name === 'ExitPromptError') return null;
    throw err;
  }
}
