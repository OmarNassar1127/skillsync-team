import fs from 'fs-extra';
import { createInterface } from 'node:readline';
import { readConfig } from '../lib/config.js';
import { pullLatest, commitAndPush } from '../lib/git.js';
import { readRegistry, writeRegistry, removeSkillFromRegistry, generateReadme } from '../lib/registry.js';
import { log, spinner } from '../lib/logger.js';
import { parseSelector, section, notFound, invalidNameError } from '../lib/items.js';

async function confirm(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`  ${question} [y/N]: `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'y');
    });
  });
}

export async function remove(skillName) {
  const { kind, name, id } = parseSelector(skillName);
  if (!kind.isValidName(name)) {
    throw invalidNameError(skillName);
  }

  const config = await readConfig();

  // Pull before reading the registry: a stale copy would drop teammates' new entries.
  const s1 = spinner('Pulling latest...');
  await pullLatest();
  s1.succeed('Pulled latest');

  const registry = await readRegistry();
  if (!section(registry, kind)[name]) {
    throw notFound(kind, name, 'remote');
  }

  const ok = await confirm(`Remove "${id}" from shared repo? (local copy will be kept)`);
  if (!ok) {
    log.info('Cancelled.');
    return;
  }

  const repoPath = kind.repoPath(name);
  if (await fs.pathExists(repoPath)) {
    await fs.remove(repoPath);
  }

  await removeSkillFromRegistry(registry, name, kind.registryKey);
  await writeRegistry(registry);
  await generateReadme(registry, config.repoUrl);

  const commitMsg = `remove: ${id} by ${config.author}`;
  const s2 = spinner('Pushing to remote...');
  await commitAndPush(commitMsg);
  s2.succeed(`Removed ${id} from shared repo`);

  log.success(`${kind.kind === 'skill' ? 'Skill' : 'Subagent'} removed from shared repo. Local copy preserved.`);
}
