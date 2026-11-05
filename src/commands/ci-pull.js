// `skillsync pull --ci`: non-interactive, read-only fetch for pipelines.
// Config comes from env only. Never touches ~/.skillsync, never installs the hook,
// never pushes. Any problem is a non-zero exit so the pipeline stops.
import fs from 'fs-extra';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { CLAUDE_DIR } from '../lib/paths.js';
import { SkillSyncError } from '../lib/errors.js';
import { shallowFetch, makeRedactor } from '../lib/ci.js';
import { readPolicy } from '../lib/policy.js';
import { assertNoSymlinks } from '../lib/skills.js';
import { assertPlainFile } from '../lib/agents.js';
import { KINDS, parseSelector, section } from '../lib/items.js';

function parseOnly(value) {
  if (!value) return [];
  return value.split(',').map(s => s.trim()).filter(Boolean);
}

// Pick the items to install. Throws before anything is written if a requested item
// is missing, unsafe, or breaks the repo policy.
async function planItems(repoDir, registry, only) {
  const policy = await readPolicy(repoDir);
  const wanted = only.length > 0
    ? only.map(parseSelector)
    : KINDS.flatMap(kind => Object.keys(section(registry, kind)).map(name => ({ kind, name, id: kind.id(name) })));

  const problems = [];
  const plan = [];
  const seen = new Set();
  for (const { kind, name, id } of wanted) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (!kind.isValidName(name)) {
      problems.push(`${id}: invalid name`);
      continue;
    }
    const entry = section(registry, kind)[name];
    const repoPath = kind.repoPath(name, repoDir);
    if (!entry || !await fs.pathExists(repoPath)) {
      problems.push(`${id}: not found in the shared repo`);
      continue;
    }
    try {
      if (kind.kind === 'skill') await assertNoSymlinks(repoPath);
      else await assertPlainFile(repoPath);
    } catch (err) {
      problems.push(`${id}: ${err.message}`);
      continue;
    }
    if (entry.checksum && await kind.checksum(repoPath) !== entry.checksum) {
      problems.push(`${id}: files do not match the checksum in registry.json (edited outside skillsync?)`);
      continue;
    }
    if (kind.kind === 'agent') {
      const { errors } = kind.validate(repoPath, policy);
      if (errors.length > 0) {
        problems.push(`${id}: ${errors.join(' ')}`);
        continue;
      }
    }
    plan.push({ kind, name, id, version: entry.skillVersion || '0.0.0' });
  }

  if (problems.length > 0) {
    throw new SkillSyncError(
      `Refusing to install: ${problems.length} problem(s) in the shared repo.\n${problems.map(p => `    · ${p}`).join('\n')}`,
      only.length > 0 ? 'Check SKILLSYNC_ONLY and --ref.' : 'Fix the shared repo, or limit the pull with SKILLSYNC_ONLY.'
    );
  }
  if (plan.length === 0) {
    throw new SkillSyncError('The shared repo has no skills or subagents.', 'Check SKILLSYNC_REPO and --ref.');
  }
  return plan;
}

export async function ciPull(options) {
  const env = process.env;
  const url = (env.SKILLSYNC_REPO || '').trim();
  const token = env.SKILLSYNC_TOKEN || '';
  const redact = makeRedactor([token, token && Buffer.from(`${env.SKILLSYNC_TOKEN_USER || 'x-access-token'}:${token}`).toString('base64')]);

  if (!url) {
    throw new SkillSyncError(
      'CI mode needs SKILLSYNC_REPO (the shared repo URL).',
      'Set SKILLSYNC_REPO and SKILLSYNC_TOKEN. CI mode is on because of --ci or CI=true.'
    );
  }

  const only = parseOnly(env.SKILLSYNC_ONLY);
  if (options.skill) only.push(options.skill);
  const root = options.into ? resolve(options.into) : CLAUDE_DIR;

  const tmp = await fs.mkdtemp(join(tmpdir(), 'skillsync-ci-'));
  try {
    const sha = await shallowFetch({ url, ref: options.ref, token, tokenUser: env.SKILLSYNC_TOKEN_USER, dir: tmp, redact });

    let registry;
    try {
      registry = await fs.readJson(join(tmp, 'registry.json'));
    } catch {
      throw new SkillSyncError(`No readable registry.json at ${sha}. Is ${redact(url)} a skillsync repo?`);
    }

    const plan = await planItems(tmp, registry, only);

    console.log(`skillsync: ${redact(url)} @ ${sha}`);
    for (const item of plan) {
      const dest = item.kind.localPath(item.name, join(root, item.kind.registryKey));
      // Exact copy of the pinned version: drop whatever was there first.
      await fs.remove(dest);
      await item.kind.copyFromRepo(item.name, tmp, join(root, item.kind.registryKey));
      console.log(`  ${item.kind.kind.padEnd(5)}  ${item.name}  v${item.version}`);
    }
    console.log(`skillsync: ${plan.length} item(s) written to ${root} (commit ${sha})`);
  } finally {
    await fs.remove(tmp);
  }
}
