import simpleGit from 'simple-git';
import fs from 'fs-extra';
import { join } from 'node:path';
import { REPO_DIR } from './paths.js';
import { GitAuthError, RepoNotFoundError, SkillSyncError } from './errors.js';
import { runGit } from './ci.js';
import { lockClone } from './lock.js';
import { log } from './logger.js';

let git;

export function getGit() {
  if (!git) {
    git = simpleGit(REPO_DIR);
  }
  return git;
}

export function resetGit() {
  git = null;
}

export async function cloneRepo(url, targetDir) {
  try {
    await simpleGit({ config: EXACT }).clone(url, targetDir);
  } catch (err) {
    const msg = err.message || '';
    if (msg.includes('Authentication') || msg.includes('permission') || msg.includes('publickey')) {
      throw new GitAuthError();
    }
    if (msg.includes('not found') || msg.includes('does not exist') || msg.includes('does not appear to be a git repository')) {
      throw new RepoNotFoundError(url);
    }
    throw err;
  }
}

export async function isRepoEmpty() {
  try {
    const g = getGit();
    const log = await g.log();
    return log.total === 0;
  } catch {
    return true;
  }
}

// Paths in the shared repo that skillsync writes. Other files (the policy, CI config) belong
// to the team and are never reset.
const MANAGED = ['skills', 'agents', 'registry.json', 'README.md', '.claude-plugin'];

// Byte-exact files: no line-ending conversion, and no personal gitignore that silently
// drops files from a skill.
const EXACT = ['core.autocrlf=false', 'core.excludesFile=/dev/null'];

// Run git in the clone. simple-git reports success when git fails without writing to
// stderr (a merge conflict, a commit hook), so everything that changes the clone goes here.
async function run(args, { timeout } = {}) {
  const res = await runGit([...EXACT.flatMap(c => ['-c', c]), ...args], {
    cwd: REPO_DIR, timeout, env: { ...process.env, LC_ALL: 'C' },
  });
  if (res.code !== 0) throw gitError(res.stderr.trim() || res.stdout.trim() || `git ${args[0]} did not finish`);
  return res.stdout;
}

function gitError(msg) {
  const last = msg.split('\n').filter(l => /^(fatal|error|remote|ERROR)/.test(l)).slice(0, 2).join(' ') || msg.split('\n')[0];
  if (/Authentication failed|publickey|could not read Username/i.test(msg)) return new GitAuthError();
  if (/tell me who you are|identity unknown|no email was given|auto-detection is disabled/i.test(msg)) {
    return new SkillSyncError('Git does not know your name and email.', 'Run: git config --global user.name "Your Name" && git config --global user.email you@example.com');
  }
  if (/\[rejected\]|fetch first|non-fast-forward|cannot lock ref/i.test(msg)) {
    const err = new SkillSyncError('A teammate pushed at the same moment.', 'Run the command again.');
    err.rejected = true;
    return err;
  }
  if (/protected branch|GH006|GH013|hook declined/i.test(msg)) {
    return new SkillSyncError(`The shared repo refused the push: ${last}`, 'If the branch is protected, use: skillsync push <name> --pr');
  }
  return new SkillSyncError(`git: ${last}`, 'Check the network and your access to the shared repo, then run the command again.');
}

// The clone is a cache of the remote: your skills live in ~/.claude. Anything an
// interrupted run left behind is set aside, so it is never committed by the next push.
async function setAsideLeftovers() {
  for (const [state, cmd] of [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase']]) {
    if (await fs.pathExists(join(REPO_DIR, '.git', state))) await run([cmd, '--abort']);
  }
  const changed = (await run(['status', '--porcelain', '-z', '-uall', '--no-renames', '--', ...MANAGED])).split('\0').filter(Boolean);
  if (changed.length === 0) return;
  const roots = [...new Set(changed.map(l => l.slice(3).split('/')[0]))];
  await run(['stash', 'push', '-q', '--include-untracked', '-m', 'skillsync: left by an interrupted run', '--', ...roots]);
  log.dim('Set aside unfinished changes of an interrupted run (git -C ~/.skillsync/repo stash list). Your own skills are not touched.');
}

// skillsync writes to these paths, so a link here would send the write somewhere else.
async function assertNoLinkedPaths() {
  for (const p of [...MANAGED, '.claude-plugin/marketplace.json']) {
    const st = await fs.lstat(join(REPO_DIR, p)).catch(() => null);
    if (st?.isSymbolicLink()) {
      throw new SkillSyncError(`"${p}" in the shared repo is a symbolic link. Refusing to use the repo (possible tampering).`, 'Ask the team who committed it, and remove the link.');
    }
  }
}

// Bring the clone up to date with the remote. Every command that uses the clone starts here.
export async function pullLatest({ theirs = false, waitMs, timeout } = {}) {
  if (!await fs.pathExists(join(REPO_DIR, '.git'))) {
    throw new SkillSyncError('The local clone of the shared repo is missing.', 'Run: skillsync init <repo-url>');
  }
  await lockClone(waitMs);
  // Outranks a .gitattributes in the shared repo, for the same reason as EXACT.
  await fs.outputFile(join(REPO_DIR, '.git', 'info', 'attributes'), '* -text -ident\n');
  await setAsideLeftovers();
  await run(['fetch', '-q'], { timeout });

  const upstream = await run(['rev-parse', '--verify', '-q', '@{u}']).catch(() => null);
  if (!upstream) return; // a new repo without commits
  const [ahead, behind] = (await run(['rev-list', '--left-right', '--count', 'HEAD...@{u}'])).trim().split(/\s+/).map(Number);
  if (behind > 0 && ahead === 0) {
    await run(['merge', '-q', '--ff-only', '@{u}']);
  } else if (behind > 0) {
    // Commits that never reached the remote: made by hand, or by a push that failed before 3.4.
    try {
      await run(['merge', '-q', '--no-edit', ...(theirs ? ['-X', 'theirs'] : []), '@{u}']);
    } catch {
      await run(['merge', '--abort']).catch(() => {});
      const branch = `skillsync-unsent-${Date.now().toString(36)}`;
      await run(['branch', branch]);
      await run(['reset', '-q', '--keep', '@{u}']);
      log.warn(`${ahead} commit(s) in ~/.skillsync/repo never reached the team and conflict with newer ones. They are kept on the branch ${branch}. Your own skills are not touched; push them again if needed.`);
    }
  }
  await assertNoLinkedPaths();
}

async function aheadOfRemote() {
  return Number((await run(['rev-list', '--count', '@{u}..HEAD']).catch(() => '0')).trim());
}

// Commit and push. When the push fails, the clone goes back to where it was: a commit that
// only exists here would make the item look shared. A rejected push throws err.rejected.
export async function commitAndPush(message) {
  const before = (await run(['rev-parse', 'HEAD'])).trim();
  try {
    await run(['add', '-A']);
    if (await run(['status', '--porcelain'])) await run(['commit', '-q', '-m', message]);
    else if (!await aheadOfRemote()) return { pushed: false, reason: 'nothing to commit' };
    await run(['push', '-q']);
  } catch (err) {
    await undoTo(before);
    throw err;
  }
  return { pushed: true };
}

// Restore the managed paths as of `sha`; other edited files stay as they are.
export async function undoTo(sha) {
  await run(['reset', '-q', sha]);
  const tracked = (await run(['ls-tree', '--name-only', '-z', sha, '--', ...MANAGED])).split('\0').filter(Boolean);
  if (tracked.length > 0) await run(['checkout', '-q', sha, '--', ...tracked]);
  await run(['clean', '-fdq', '--', ...MANAGED]);
}

// Files of an item that the shared repo's own .gitignore keeps out of the commit.
export async function ignoredByRepo(relPath) {
  return (await run(['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', relPath])).split('\0').filter(Boolean);
}

// `push --pr`: commit onto a new branch, push it, then put the clone back on the
// default branch exactly as the remote has it. Returns the branch name.
export async function commitToBranchAndPush(branch, message) {
  const original = (await run(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  await run(['checkout', '-q', '-b', branch]);
  try {
    await run(['add', '-A']);
    await run(['commit', '-q', '-m', message]);
    await run(['push', '-q', '-u', 'origin', branch]);
  } finally {
    await undoTo('HEAD');
    await run(['checkout', '-q', original]);
  }
  return branch;
}

export async function remoteUrl() {
  return (await getGit().raw(['remote', 'get-url', 'origin']).catch(() => '')).trim();
}

// Push commits made by hand in the clone, or left behind by a failed push before 3.4.
export async function pushIfAhead() {
  if (!await aheadOfRemote()) return false;
  await run(['push', '-q']);
  return true;
}

export async function getStatus() {
  return getGit().status();
}

export async function getLog(n = 20) {
  try {
    return await getGit().log([`-${n}`]);
  } catch {
    return { total: 0, all: [] };
  }
}

export async function initRepo(targetDir) {
  await fs.ensureDir(targetDir);
  const g = simpleGit(targetDir);
  await g.init();
  return g;
}

export async function getGitUserName() {
  try {
    const g = simpleGit();
    const name = await g.getConfig('user.name');
    return name.value || null;
  } catch {
    return null;
  }
}
