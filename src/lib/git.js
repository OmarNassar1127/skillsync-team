import simpleGit from 'simple-git';
import fs from 'fs-extra';
import { REPO_DIR } from './paths.js';
import { GitAuthError, MergeConflictError, RepoNotFoundError, SkillSyncError } from './errors.js';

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
    await simpleGit().clone(url, targetDir);
  } catch (err) {
    const msg = err.message || '';
    if (msg.includes('Authentication') || msg.includes('permission') || msg.includes('publickey')) {
      throw new GitAuthError();
    }
    if (msg.includes('not found') || msg.includes('does not exist') || msg.includes('Repository not found')) {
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

export async function pullLatest(strategy) {
  const g = getGit();
  try {
    const options = ['--no-rebase'];
    if (strategy === 'theirs') {
      options.push('-X', 'theirs');
    }
    return await g.pull(options);
  } catch (err) {
    const msg = err.message || '';
    // Handle fresh repo with no remote tracking branch
    if (msg.includes('no such ref was fetched') || msg.includes('no tracking information')) {
      return { files: [], summary: { changes: 0 } };
    }
    if (msg.includes('CONFLICT') || msg.includes('Merge conflict')) {
      await g.merge(['--abort']).catch(() => {});
      const status = await g.status();
      throw new MergeConflictError(status.conflicted);
    }
    if (msg.includes('Authentication') || msg.includes('publickey')) {
      throw new GitAuthError();
    }
    throw err;
  }
}

export async function commitAndPush(message) {
  const g = getGit();
  await g.add('-A');
  const status = await g.status();

  if (!status.isClean()) {
    await g.commit(message);
  } else if (!(status.ahead > 0)) {
    return { pushed: false, reason: 'nothing to commit' };
  }

  await pushWithRetry(g);
  return { pushed: true };
}

// `push --pr`: commit onto a new branch, push it, then put the clone back on the
// default branch exactly as the remote has it. Returns the branch name.
export async function commitToBranchAndPush(branch, message) {
  const g = getGit();
  const original = (await g.revparse(['--abbrev-ref', 'HEAD'])).trim();
  const upstream = (await g.raw(['rev-parse', '--abbrev-ref', '@{u}']).catch(() => '')).trim();
  await g.checkoutLocalBranch(branch);
  try {
    await g.add('-A');
    await g.commit(message);
    await g.push(['-u', 'origin', branch]);
  } finally {
    await g.checkout(original);
    if (upstream) await g.raw(['reset', '--hard', upstream]);
  }
  return branch;
}

export async function remoteUrl() {
  return (await getGit().raw(['remote', 'get-url', 'origin']).catch(() => '')).trim();
}

// Push commits left behind by an earlier failed push (e.g. after a lost race).
export async function pushIfAhead() {
  const g = getGit();
  const status = await g.status();
  if (!(status.ahead > 0)) return false;
  await pushWithRetry(g);
  return true;
}

// A teammate pushed first: replay our commit on top of theirs and retry. Our side wins
// a textual clash, which in practice is registry.json's lastUpdated line.
async function pushWithRetry(g) {
  for (let attempt = 0; ; attempt++) {
    try {
      await g.push();
      return;
    } catch (err) {
      const msg = err.message || '';
      if (attempt >= 2 || !/rejected|non-fast-forward|fetch first/i.test(msg)) throw err;
      try {
        await g.raw(['pull', '--rebase', '-X', 'theirs']);
      } catch (rebaseErr) {
        await g.raw(['rebase', '--abort']).catch(() => {});
        throw new SkillSyncError(
          'Push was rejected and your commit could not be replayed on top of the remote.',
          `Resolve it in ~/.skillsync/repo (git status), then run the command again. Git said: ${rebaseErr.message.split('\n')[0]}`
        );
      }
    }
  }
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
