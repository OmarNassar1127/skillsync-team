import fs from 'fs-extra';
import { spawn } from 'node:child_process';
import chalk from 'chalk';
import { readConfig } from '../lib/config.js';
import { log } from '../lib/logger.js';
import { parseSelector, notFound, invalidNameError } from '../lib/items.js';

// pager: false inside push prompts, so the diff does not stop in `less` mid-flow.
// stay: `less` also waits for q when the diff fits on the screen (git tells it to quit).
export function runGitDiff(srcDir, dstDir, { pager = true, stay = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'git',
      [...(pager ? [] : ['--no-pager']), 'diff', '--no-index', '--color=always', srcDir, dstDir],
      { stdio: 'inherit', env: stay ? { LESS: 'R', ...process.env } : process.env }
    );
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0 || code === 1) resolve(code);
      else if (signal === 'SIGPIPE' || code === 141) resolve(1); // the pager was closed before the end
      else reject(new Error(`git diff exited with code ${code}`));
    });
  });
}

export async function diff(skillName, options) {
  const { kind, name, id } = parseSelector(skillName);
  if (!kind.isValidName(name)) {
    throw invalidNameError(skillName);
  }

  await readConfig();

  const localPath = kind.localPath(name);
  const repoPath = kind.repoPath(name);

  const localExists = await fs.pathExists(localPath);
  const repoExists = await fs.pathExists(repoPath);

  if (!localExists && !repoExists) {
    throw notFound(kind, name);
  }

  if (!localExists) {
    log.header(`${id} (remote only)`);
    log.dim(`Not in ${kind.localLabel}. Pulling would create it.`);
    log.newline();
    const files = await kind.files(repoPath);
    log.plain(chalk.bold(`  ${files.length} file(s) would be added locally:`));
    for (const f of files) {
      log.plain(`    ${chalk.green('+')} ${f}`);
    }
    log.newline();
    log.dim(`Run "skillsync pull -s ${id}" to fetch this ${kind.noun}.`);
    return;
  }

  if (!repoExists) {
    log.header(`${id} (local only)`);
    log.dim(`Not in shared repo. Pushing would create it.`);
    log.newline();
    const files = await kind.files(localPath);
    log.plain(chalk.bold(`  ${files.length} file(s) would be pushed:`));
    for (const f of files) {
      log.plain(`    ${chalk.green('+')} ${f}`);
    }
    log.newline();
    log.dim(`Run "skillsync push ${id}" to share this ${kind.noun}.`);
    return;
  }

  // Both exist — show actual diff
  const direction = options.pull ? 'pull (repo → local)' : 'push (local → repo)';
  log.header(`${id} — ${direction}`);

  const [src, dst] = options.pull ? [localPath, repoPath] : [repoPath, localPath];
  const code = await runGitDiff(src, dst, { pager: !options.noPager, stay: options.stay });

  if (code === 0) {
    log.newline();
    log.success('No differences. Local and repo are identical.');
  }
}
