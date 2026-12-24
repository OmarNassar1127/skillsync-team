import chalk from 'chalk';
import ora from 'ora';

// Names, versions and descriptions come from the shared repo: no line breaks, no control codes.
export const oneLine = (text) => String(text ?? '').replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim();

export const listSome = (items, max) => items.slice(0, max).join(', ') + (items.length > max ? ` and ${items.length - max} more` : '');

export const log = {
  info: (msg) => console.log(chalk.blue('  ' + msg)),
  success: (msg) => console.log(chalk.green('  ' + msg)),
  warn: (msg) => console.log(chalk.yellow('  ' + msg)),
  error: (msg) => console.error(chalk.red('  ' + msg)),
  dim: (msg) => console.log(chalk.dim('  ' + msg)),
  plain: (msg) => console.log('  ' + msg),

  skill: (name, detail) => {
    console.log(`    ${chalk.cyan(name.padEnd(28))} ${detail}`);
  },

  header: (msg) => {
    console.log('');
    console.log(chalk.bold('  ' + msg));
  },

  newline: () => console.log(''),
};

export function spinner(text) {
  return ora({ text: '  ' + text, indent: 0 }).start();
}
