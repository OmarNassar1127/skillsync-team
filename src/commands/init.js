import fs from 'fs-extra';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { SKILLSYNC_DIR, REPO_DIR, REPO_SKILLS_DIR, BACKUPS_DIR } from '../lib/paths.js';
import { configExists, readConfig, writeConfig } from '../lib/config.js';
import { cloneRepo, resetGit, getGit, isRepoEmpty, getGitUserName } from '../lib/git.js';
import { readRegistry, writeRegistry, generateReadme } from '../lib/registry.js';
import { lockClone } from '../lib/lock.js';
import { log, spinner } from '../lib/logger.js';

async function prompt(question, defaultValue) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    const display = defaultValue ? ` (${defaultValue})` : '';
    rl.question(`  ${question}${display}: `, (answer) => {
      rl.close();
      resolve(answer.trim() || defaultValue || '');
    });
  });
}

export async function init(repoUrl, options) {
  const existing = await configExists() ? await readConfig() : {};
  const haveClone = await fs.pathExists(join(REPO_DIR, '.git'));
  if (existing.repoUrl === repoUrl && haveClone) {
    log.info('Already initialized with this repo.');
    log.dim(`Repo: ${repoUrl}`);
    return;
  }

  // Ask first: stopping at this question leaves nothing half done.
  let authorName = options.author || existing.author;
  if (!authorName) {
    authorName = await getGitUserName() || '';
    if (process.stdin.isTTY) authorName = await prompt('Your name for skill attribution', authorName);
  }
  authorName ||= 'Anonymous';

  await fs.ensureDir(SKILLSYNC_DIR);
  await lockClone();

  // Clone next to the current clone, so a wrong URL or no network changes nothing.
  const s = spinner('Cloning shared skill repo...');
  const fresh = `${REPO_DIR}-new`;
  await fs.remove(fresh);
  try {
    await cloneRepo(repoUrl, fresh);
    s.succeed('Cloned shared skill repo');
  } catch (err) {
    s.fail('Clone failed. Nothing was changed.');
    await fs.remove(fresh);
    throw err;
  }
  if (await fs.pathExists(REPO_DIR)) {
    const old = join(BACKUPS_DIR, `repo-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    await fs.move(REPO_DIR, old);
    if (existing.repoUrl) log.warn(`Switched from ${existing.repoUrl}. The old clone is in ${old}`);
  }
  await fs.move(fresh, REPO_DIR);
  resetGit();

  if (await isRepoEmpty()) {
    log.info('Repository is empty. Initializing structure...');
    const g = getGit();

    await fs.ensureDir(REPO_SKILLS_DIR);
    const registry = { version: 1, lastUpdated: null, skills: {} };
    await writeRegistry(registry);
    await generateReadme(registry, repoUrl);
    await fs.writeFile(`${REPO_SKILLS_DIR}/.gitkeep`, '');

    await g.add('-A');
    await g.commit('Initial SkillSync structure');
    try {
      await g.push(['-u', 'origin', 'main']);
    } catch {
      try {
        await g.push(['-u', 'origin', 'master']);
      } catch {
        await g.push(['--set-upstream', 'origin', 'HEAD']);
      }
    }
    resetGit();
    log.success('Pushed initial structure to remote');
  }

  await writeConfig({
    ...(existing.repoUrl === repoUrl ? existing : {}),
    repoUrl,
    author: authorName,
    // Your private lists stay when you switch repos.
    excludeSkills: existing.excludeSkills || [],
    ignore: existing.ignore || [],
    autoSync: existing.autoSync || false,
    askNew: existing.askNew || false,
    lastPull: new Date().toISOString(),
    lastPush: null,
  });

  // No "join" commit: a member without push rights would be left one commit ahead
  // of the remote and every later pull would fail. Members are recorded on first push.
  const registry = await readRegistry();

  const skillCount = Object.keys(registry.skills || {}).length;

  log.newline();
  log.success(`Connected to ${repoUrl}`);
  log.info(`Author: ${authorName}`);
  log.info(`Remote skills available: ${skillCount}`);
  log.newline();

  if (skillCount === 0) {
    log.dim('This is a new shared repo. Push your first skill:');
    log.dim('  skillsync push <skill-name>');
  } else {
    log.dim("Run 'skillsync pull' to download shared skills.");
    log.dim("Run 'skillsync link' to receive updates automatically.");
  }
}
