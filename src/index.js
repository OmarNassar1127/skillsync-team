import { Command, Option } from 'commander';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import chalk from 'chalk';
import { getUpdateInfo, printUpdateBanner } from './lib/version-check.js';
import { isCiEnv, makeRedactor } from './lib/ci.js';

// Fast-path for shell completion — bypass Commander entirely for sub-millisecond responsiveness
if (process.argv[2] === '__complete') {
  const args = process.argv.slice(3);
  const { complete } = await import('./commands/__complete.js');
  await complete(args);
  process.exit(0);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));

const program = new Command();

const SKIP_UPDATE_BANNER = new Set(['update', 'completion', 'version', 'hook-pull']);

// Commands that write to the shared repo or install things on this machine.
// CI mode is read-only: these refuse with a non-zero exit.
const WRITE_COMMANDS = new Set(['init', 'push', 'remove', 'archive', 'unarchive', 'link', 'unlink', 'ignore', 'subscribe', 'rollback', 'hook-pull', 'new']);

const ciEnv = isCiEnv();
// In CI, never let an error print a token, even an unexpected one.
const redact = makeRedactor([process.env.SKILLSYNC_TOKEN || '']);

function wrapAction(fn, commandName) {
  return async (...args) => {
    const updatePromise = SKIP_UPDATE_BANNER.has(commandName) || ciEnv
      ? Promise.resolve(null)
      : getUpdateInfo().catch(() => null);

    try {
      if (ciEnv && WRITE_COMMANDS.has(commandName)) {
        const { SkillSyncError } = await import('./lib/errors.js');
        throw new SkillSyncError(
          `skillsync ${commandName} is disabled in CI mode (CI=true). CI is read-only.`,
          'Use: skillsync pull --ci'
        );
      }
      if (!ciEnv) {
        // An installed hook from an older version is upgraded in place (pre-3.3 hooks
        // overwrote local edits).
        const { refreshHook } = await import('./lib/hooks.js');
        await refreshHook().catch(() => {});
      }
      await fn(...args);
      const info = await Promise.race([
        updatePromise,
        new Promise((resolve) => setTimeout(() => resolve(null), 500)),
      ]);
      printUpdateBanner(info);
    } catch (err) {
      if (err.name === 'SkillSyncError') {
        console.error(chalk.red(`\n  Error: ${redact(err.message)}`));
        if (err.hint) {
          console.error(chalk.yellow(`  Hint: ${redact(err.hint)}`));
        }
        console.error('');
        process.exit(1);
      }
      console.error(chalk.red('\n  Unexpected error:'));
      console.error(ciEnv ? redact(err?.stack || String(err)) : err);
      process.exit(2);
    }
  };
}

program
  .name('skillsync')
  .description('Git-native skill sharing for Claude Code teams')
  .version(pkg.version, '-v, --version', 'Output the installed version number');

program
  .command('init')
  .argument('<repo-url>', 'Git URL of the shared skill repository')
  .option('-a, --author <name>', 'Your display name for attribution')
  .description('Connect to a shared skill repository')
  .action(wrapAction(async (repoUrl, options) => {
    const { init } = await import('./commands/init.js');
    await init(repoUrl, options);
  }, 'init'));

program
  .command('push')
  .argument('[skill-name]', 'Skill to push, or agent:<name> for a subagent (omit for interactive picker)')
  .option('-a, --all', 'Push every changed item the team already has, no picker')
  .option('--new', 'With --all: also publish items that were never shared')
  .option('-f, --force', 'Push even if skill is in exclude list')
  .option('-m, --message <msg>', 'Custom commit message')
  .option('-b, --bump <level>', 'Auto-bump level when content changed: patch | minor | major | none', 'patch')
  .option('--overwrite', "Replace a teammate's newer version without merging")
  .option('--pr', 'Push to a new branch and open a pull request instead of pushing to the default branch')
  .description('Push local skill(s) to the shared repository')
  .action(wrapAction(async (skillName, options) => {
    const { push } = await import('./commands/push.js');
    await push(skillName, options);
  }, 'push'));

program
  .command('pull')
  .option('-a, --all', 'Pull everything, skip the picker')
  .option('-s, --skill <name>', 'Pull only one item (a skill name, or agent:<name> for a subagent)')
  .option('--theirs', 'Accept remote version on conflicts')
  .option('--ci', 'Read-only CI mode: config from SKILLSYNC_REPO / SKILLSYNC_TOKEN / SKILLSYNC_ONLY (also on when CI=true)')
  .option('--ref <sha|tag>', 'CI mode: fetch this exact commit, tag or branch')
  .option('--into <dir>', 'CI mode: write into <dir>/skills and <dir>/agents instead of ~/.claude')
  .description('Pull new and updated skills and subagents from the shared repository')
  .action(wrapAction(async (options) => {
    if (options.ci || ciEnv) {
      const { ciPull } = await import('./commands/ci-pull.js');
      await ciPull(options);
      return;
    }
    if (options.ref || options.into) {
      const { SkillSyncError } = await import('./lib/errors.js');
      throw new SkillSyncError('--ref and --into only work in CI mode.', 'Add --ci.');
    }
    const { pull } = await import('./commands/pull.js');
    await pull(options);
  }, 'pull'));

program
  .command('new')
  .option('-a, --all', 'Also show items you turned down and changes you left out before')
  .option('--json', 'Print JSON, without the menu')
  .description('Show what the team shared or changed since you last looked, and choose what to install')
  .action(wrapAction(async (options) => {
    const { newItems } = await import('./commands/new.js');
    await newItems(options);
  }, 'new'));

program
  .command('list')
  .alias('ls')
  .description('List all skills and subagents with their sync status')
  .action(wrapAction(async () => {
    const { list } = await import('./commands/list.js');
    await list();
  }, 'list'));

program
  .command('status')
  .alias('st')
  .description('Show detailed sync status and pending changes')
  .action(wrapAction(async () => {
    const { status } = await import('./commands/status.js');
    await status();
  }, 'status'));

program
  .command('link')
  .addOption(new Option('--ask', 'Do not install new items: name them, and choose with skillsync new').conflicts('auto'))
  .option('--auto', 'Install new items automatically (default)')
  .description('Install auto-sync hook for Claude Code sessions, or change what it does with new items')
  .action(wrapAction(async (options) => {
    const { link } = await import('./commands/link.js');
    await link(options);
  }, 'link'));

program
  .command('unlink')
  .description('Remove auto-sync hook')
  .action(wrapAction(async () => {
    const { unlink } = await import('./commands/unlink.js');
    await unlink();
  }, 'unlink'));

program
  .command('team')
  .description('Show team members and their contributions')
  .action(wrapAction(async () => {
    const { team } = await import('./commands/team.js');
    await team();
  }, 'team'));

program
  .command('diff')
  .argument('<skill-name>', 'Skill (or agent:<name>) to diff against the shared repo')
  .option('--pull', 'Show what would change locally if you pulled (repo → local)')
  .description('Show the diff between your local skill and the shared repo version')
  .action(wrapAction(async (skillName, options) => {
    const { diff } = await import('./commands/diff.js');
    await diff(skillName, options);
  }, 'diff'));

program
  .command('update')
  .option('--check', 'Only check for updates, do not install')
  .option('-f, --force', 'Reinstall even if already on the latest version')
  .description('Update SkillSync itself to the latest version on npm')
  .action(wrapAction(async (options) => {
    const { update } = await import('./commands/update.js');
    await update(options);
  }, 'update'));

program
  .command('remove')
  .argument('<skill-name>', 'Skill (or agent:<name>) to remove from shared repo')
  .description('Remove a skill from the shared repository (keeps local copy)')
  .action(wrapAction(async (skillName) => {
    const { remove } = await import('./commands/remove.js');
    await remove(skillName);
  }, 'remove'));

program
  .command('archive')
  .argument('[skill-name]', 'Skill (or agent:<name>) to archive (omit for picker)')
  .option('-a, --all', 'Archive every local skill, no picker')
  .option('-r, --reason <msg>', 'Reason for archiving (stored in metadata)')
  .description('Archive skill(s) on this machine (preserved in ~/.skillsync/archive); the team keeps the shared copy')
  .action(wrapAction(async (skillName, options) => {
    const { archive } = await import('./commands/archive.js');
    await archive(skillName, options);
  }, 'archive'));

program
  .command('unarchive')
  .argument('[skill-name]', 'Archived skill (or agent:<name>) to restore (omit for picker)')
  .option('-a, --all', 'Unarchive everything, no picker')
  .description('Restore an archived skill back to ~/.claude/skills/')
  .action(wrapAction(async (skillName, options) => {
    const { unarchive } = await import('./commands/unarchive.js');
    await unarchive(skillName, options);
  }, 'unarchive'));

program
  .command('archived')
  .description('List all archived skills with metadata')
  .action(wrapAction(async () => {
    const { archived } = await import('./commands/archived.js');
    await archived();
  }, 'archived'));

program
  .command('search')
  .argument('[query]', 'Search query (omit for interactive search bar)')
  .option('-n, --limit <n>', 'Max results in batch mode (default 8)', (v) => parseInt(v, 10))
  .description('Semantic search across shared and local skills, then push, pull or diff the one you pick')
  .action(wrapAction(async (query, options) => {
    const { searchCmd } = await import('./commands/search.js');
    await searchCmd(query, options);
  }, 'search'));

program
  .command('ignore')
  .argument('[items...]', 'Skills (or agent:<name>) to ignore; omit for the picker')
  .option('-r, --remove', 'Take the named items off the ignore list')
  .option('-l, --list', 'Show the ignore list')
  .description('Hide unpushed skills/subagents from the skillsync push picker (this machine only)')
  .action(wrapAction(async (items, options) => {
    const { ignore } = await import('./commands/ignore.js');
    await ignore(items, options);
  }, 'ignore'));

program
  .command('subscribe')
  .argument('[items...]', 'Items to subscribe to; omit for the picker')
  .option('-r, --remove', 'Unsubscribe from the named items')
  .option('-l, --list', 'Show what you are unsubscribed from')
  .description('Choose which shared items pull and the auto-sync hook install on this machine')
  .action(wrapAction(async (items, options) => {
    const { subscribe } = await import('./commands/subscribe.js');
    await subscribe(items, options);
  }, 'subscribe'));

program
  .command('log')
  .argument('<item>', 'Skill name, or agent:<name>')
  .description('Show the version history of a shared item')
  .action(wrapAction(async (item) => {
    const { logCmd } = await import('./commands/history.js');
    await logCmd(item);
  }, 'log'));

program
  .command('rollback')
  .argument('<item>', 'Skill name, or agent:<name>')
  .argument('[ref]', 'Version (1.2.0) or commit; default: the previous version')
  .description('Restore an older version of a shared item into your local copy')
  .action(wrapAction(async (item, ref) => {
    const { rollback } = await import('./commands/history.js');
    await rollback(item, ref);
  }, 'rollback'));

program
  .command('hook-pull', { hidden: true })
  .description('Used by the auto-sync hook')
  .action(wrapAction(async () => {
    const { hookPull } = await import('./commands/hook-pull.js');
    await hookPull();
  }, 'hook-pull'));

program
  .command('completion')
  .argument('[shell]', 'Shell to print completion script for: bash, zsh, fish')
  .description('Print shell tab-completion script. Pipe into your rc file.')
  .action(wrapAction(async (shell) => {
    const { completion } = await import('./commands/completion.js');
    await completion(shell);
  }, 'completion'));

program
  .command('version')
  .alias('v')
  .description('Show the installed SkillSync version')
  .action(wrapAction(async () => {
    console.log(`  skillsync-team v${pkg.version}`);
  }, 'version'));

program.parse();
