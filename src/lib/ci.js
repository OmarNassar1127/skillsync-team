// Read-only CI helpers: CI detection, token redaction, and a shallow git fetch that
// never writes the token to disk, argv or output.
import { spawn } from 'node:child_process';
import { SkillSyncError } from './errors.js';

export function isCiEnv(env = process.env) {
  return ['true', '1', 'yes'].includes(String(env.CI || '').trim().toLowerCase());
}

export function makeRedactor(secrets) {
  const list = secrets.filter(s => s && s.length >= 4);
  return (text) => {
    let out = String(text ?? '');
    for (const s of list) out = out.split(s).join('***');
    // Credentials embedded in a URL: https://user:pass@host -> https://***@host
    return out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1***@');
  };
}

export function runGit(args, { cwd, env, timeout }) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, env, timeout, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', err => resolve({ code: -1, stdout, stderr: err.message }));
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

function classify(stderr, redact, url) {
  const msg = stderr.toLowerCase();
  const detail = redact(stderr.trim().split('\n').filter(Boolean).slice(-1)[0] || '');
  const shownUrl = redact(url);
  if (/could not resolve host|failed to connect|connection timed out|network is unreachable|operation timed out|connection refused/.test(msg)) {
    return new SkillSyncError(`Network error reaching the shared repo ${shownUrl}.`, detail);
  }
  if (/authentication failed|could not read username|terminal prompts disabled|access denied|permission denied|invalid username or password|returned error: 40[13]|bad credentials/.test(msg)) {
    return new SkillSyncError(
      `Authentication to the shared repo failed (${shownUrl}).`,
      `Check that SKILLSYNC_TOKEN is set and can read this repo. git said: ${detail}`
    );
  }
  if (/repository not found|not found|does not appear to be a git repository|does not exist/.test(msg)) {
    return new SkillSyncError(
      `Shared repo not found, or the token cannot see it: ${shownUrl}`,
      `git said: ${detail}`
    );
  }
  return null;
}

// Fetch one commit of `url` into the empty directory `dir` and check it out.
// Returns the full commit SHA. `ref` is a branch, tag or commit SHA (default: HEAD).
export async function shallowFetch({ url, ref, token, tokenUser, dir, redact }) {
  if (url.startsWith('-')) throw new SkillSyncError('SKILLSYNC_REPO must be a repository URL.');
  if (ref && ref.startsWith('-')) throw new SkillSyncError(`Invalid --ref: ${ref}`);

  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes',
  };
  // The token travels as an HTTP header via GIT_CONFIG_* env vars: not in argv,
  // not in .git/config, not in any URL git might echo back.
  if (token && /^https?:\/\//i.test(url)) {
    const n = Number.parseInt(process.env.GIT_CONFIG_COUNT || '0', 10) || 0;
    const basic = Buffer.from(`${tokenUser || 'x-access-token'}:${token}`).toString('base64');
    env.GIT_CONFIG_COUNT = String(n + 1);
    env[`GIT_CONFIG_KEY_${n}`] = 'http.extraHeader';
    env[`GIT_CONFIG_VALUE_${n}`] = `Authorization: Basic ${basic}`;
  }

  const git = (args) => runGit(args, { cwd: dir, env });
  const fail = (res, fallback) => {
    throw classify(res.stderr, redact, url) || new SkillSyncError(fallback, redact(res.stderr.trim().split('\n').slice(-1)[0] || ''));
  };

  let res = await git(['init', '-q']);
  if (res.code !== 0) fail(res, 'git init failed.');

  res = await git(['fetch', '--depth', '1', '--no-tags', '-q', url, ref || 'HEAD']);
  let target = 'FETCH_HEAD';
  if (res.code !== 0) {
    const known = classify(res.stderr, redact, url);
    if (known || !ref) throw known || new SkillSyncError(`Could not fetch ${redact(url)}.`, redact(res.stderr.trim()));
    // Some servers refuse a shallow fetch of a bare SHA. Fall back to a full fetch.
    res = await git(['fetch', '-q', url, '+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*']);
    if (res.code !== 0) fail(res, `Could not fetch ${redact(url)}.`);
    const rev = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (rev.code !== 0) {
      throw new SkillSyncError(`--ref "${ref}" does not exist in the shared repo.`, 'Use a full commit SHA, a tag or a branch name.');
    }
    target = rev.stdout.trim();
  }

  res = await git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', target]);
  if (res.code !== 0) fail(res, 'git checkout failed.');
  const head = await git(['rev-parse', 'HEAD']);
  return head.stdout.trim();
}
