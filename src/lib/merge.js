// Push-time conflict handling. When a teammate pushed a newer version of an item
// you also changed, `skillsync push` offers a git-style three-way merge instead of
// silently overwriting their work.
//
// The merge base is the repo commit you last synced the item at (config.bases[id],
// written on every push and pull). For items synced before 3.3.0 the base is the
// newest commit whose version matches your local version.
import fs from 'fs-extra';
import os from 'node:os';
import { join, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { getGit } from './git.js';
import { REPO_DIR } from './paths.js';
import { assertSafeRepoSkill, readEntry } from './skills.js';
import { readConfig, updateConfig } from './config.js';
import { parseFrontmatter } from './frontmatter.js';

export const CONFLICT_RE = /^(<{7} yours|>{7} theirs)/m;

// Repo-relative path of an item: "skills/<name>" or "agents/<name>.md".
export function relPath(kind, name) {
  return kind.repoPath(name, '').replace(/^\//, '');
}

// { relativeFile: Buffer } for an item on disk. `exec` on the buffer: the file is executable.
export async function snapshotDisk(kind, path) {
  const out = {};
  if (!await fs.pathExists(path)) return out;
  if (kind.kind === 'agent') {
    out[basename(path)] = await fs.readFile(path);
    return out;
  }
  for (const rel of await kind.files(path)) {
    out[rel] = await readEntry(join(path, rel));
    out[rel].exec = await isExec(join(path, rel));
  }
  return out;
}

// Contents of blobs in the clone, in the order asked, with one git process for all of them.
function readBlobs(names) {
  if (names.length === 0) return [];
  const { stdout, stderr, error } = spawnSync('git', ['cat-file', '--batch'], {
    cwd: REPO_DIR, input: `${names.join('\n')}\n`, maxBuffer: Infinity,
  });
  if (error) throw error;
  let pos = 0;
  return names.map((name) => {
    // "<id> blob <size>\n<contents>\n", or "<name> missing\n"
    const eol = stdout.indexOf(10, pos);
    const size = stdout.toString('utf8', pos, eol).match(/^[0-9a-f]+ blob (\d+)$/)?.[1];
    if (size === undefined) throw new Error(`git cannot read ${name}: ${stderr.toString().trim() || 'missing'}`);
    pos = eol + 1 + Number(size) + 1;
    return stdout.subarray(eol + 1, pos - 1);
  });
}

// { relativeFile: Buffer } for an item at a repo commit.
export async function snapshotAt(sha, kind, name) {
  const rel = relPath(kind, name);
  const out = {};
  if (kind.kind === 'agent') {
    [out[basename(rel)]] = readBlobs([`${sha}:${rel}`]);
    return out;
  }
  const listing = await getGit().raw(['ls-tree', '-r', '-z', sha, '--', `${rel}/`]);
  const entries = listing.split('\0').filter(Boolean).map(line => line.match(/^(\d+) \w+ (\w+)\t([\s\S]*)$/));
  const bufs = readBlobs(entries.map(([, , blob]) => blob));
  entries.forEach(([, mode, , file], i) => {
    bufs[i].exec = mode === '100755';
    out[file.slice(rel.length + 1)] = bufs[i];
  });
  return out;
}

const isExec = async (file) => ((await fs.lstat(file)).mode & 0o100) !== 0;

async function writeEntry(dest, buf, exec) {
  await fs.ensureDir(dirname(dest));
  await fs.writeFile(dest, buf);
  if (exec) await fs.chmod(dest, 0o755);
}

// Files that are executable in `from` and not in `to`. The checksum does not cover the
// executable bit, and versions before 3.4 dropped it, so it is only ever added.
export async function missingExec(kind, from, to) {
  if (kind.kind === 'agent') return [];
  const out = [];
  for (const rel of await kind.files(from)) {
    if (await isExec(join(from, rel)) && await fs.pathExists(join(to, rel)) && !await isExec(join(to, rel))) out.push(rel);
  }
  return out;
}

export async function copyExec(kind, from, to) {
  for (const rel of await missingExec(kind, from, to)) await fs.chmod(join(to, rel), 0o755);
}

export function sameSnapshot(a, b) {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every(k => b[k] && a[k].equals(b[k]));
}

// The file with the frontmatter.
export function mainFile(snapshot, kind) {
  return kind.kind === 'agent'
    ? Object.values(snapshot)[0]
    : snapshot[Object.keys(snapshot).find(k => k.toLowerCase() === 'skill.md')];
}

export function versionOf(snapshot, kind) {
  const main = mainFile(snapshot, kind);
  if (!main) return null;
  try {
    return String(parseFrontmatter(main.toString('utf8')).data?.version ?? '') || null;
  } catch {
    return null;
  }
}

// { sha, snap, recorded } for a three-way merge, or null when no common ancestor is known.
// recorded=false means the base was guessed from the version number.
export async function findBase(kind, name, id, localVersion) {
  const g = getGit();
  const config = await readConfig();
  const recorded = config.bases?.[id];
  if (recorded) {
    try {
      const snap = await snapshotAt(recorded, kind, name);
      if (Object.keys(snap).length > 0) return { sha: recorded, snap, recorded: true };
    } catch {
      // Commit gone (force-push) or item absent there: fall through to the heuristic.
    }
  }
  if (!localVersion) return null;
  let shas = [];
  try {
    shas = (await g.raw(['log', '-50', '--format=%H', '--', relPath(kind, name)])).split('\n').filter(Boolean);
  } catch {
    return null;
  }
  for (const sha of shas) {
    try {
      const snap = await snapshotAt(sha, kind, name);
      if (versionOf(snap, kind) === String(localVersion)) return { sha, snap, recorded: false };
    } catch {
      // Item deleted in this commit; keep looking.
    }
  }
  return null;
}

// Remember the repo commit an item was last synced at.
export async function recordBases(ids) {
  if (ids.length === 0) return;
  const sha = (await getGit().revparse(['HEAD'])).trim();
  const config = await readConfig();
  const bases = { ...(config.bases || {}) };
  for (const id of ids) bases[id] = sha;
  await updateConfig({ bases });
}

export async function hasConflictMarkers(kind, path) {
  const snap = await snapshotDisk(kind, path);
  return Object.entries(snap).filter(([, buf]) => CONFLICT_RE.test(buf.toString('utf8'))).map(([f]) => f);
}

function mergeFile(ours, base, theirs, theirsLabel) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'skillsync-merge-'));
  try {
    const [o, b, t] = ['ours', 'base', 'theirs'].map(n => join(dir, n));
    fs.writeFileSync(o, ours);
    fs.writeFileSync(b, base);
    fs.writeFileSync(t, theirs);
    const r = spawnSync('git', ['merge-file', '-p', '-L', 'yours', '-L', 'base', '-L', theirsLabel, o, b, t]);
    if (r.status < 0 || r.status === null || r.status > 127) {
      throw new Error(`git merge-file failed: ${r.stderr?.toString() || r.error?.message}`);
    }
    return { content: r.stdout, conflicted: r.status > 0 };
  } finally {
    fs.removeSync(dir);
  }
}

const isBinary = (buf) => buf.includes(0);

// Three-way merge of the repo version into the local item, in place.
// Returns { conflicts, binary }: files left with conflict markers, and files that cannot
// be merged as text (yours is kept for those).
export async function mergeIntoLocal(kind, localPath, repoPath, base, theirsLabel) {
  if (kind.kind === 'skill') await assertSafeRepoSkill(repoPath);
  const ours = await snapshotDisk(kind, localPath);
  const theirs = await snapshotDisk(kind, repoPath);
  const empty = Buffer.alloc(0);
  const conflicts = [];
  const binary = [];
  const destOf = (rel) => (kind.kind === 'agent' ? localPath : join(localPath, rel));
  for (const rel of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
    const b = base?.[rel];
    let next;
    if (!theirs[rel]) {
      // They deleted it and you did not touch it: delete. Otherwise keep yours.
      if (b && b.equals(ours[rel])) await fs.remove(destOf(rel));
      continue;
    }
    if (!ours[rel]) {
      if (b && b.equals(theirs[rel])) continue; // you deleted it, they did not touch it
      if (await fs.pathExists(destOf(rel))) { // yours is gitignored, so not in `ours`
        binary.push(rel);
        continue;
      }
      next = theirs[rel];
    } else if (ours[rel].equals(theirs[rel])) continue;
    else if (b && b.equals(ours[rel])) next = theirs[rel];   // only they changed it
    else if (b && b.equals(theirs[rel])) continue;           // only you changed it
    else if (isBinary(ours[rel]) || isBinary(theirs[rel]) || (b && isBinary(b))) {
      binary.push(rel);
      continue;
    } else {
      const m = mergeFile(ours[rel], b || empty, theirs[rel], theirsLabel);
      next = m.content;
      if (m.conflicted) conflicts.push(rel);
    }
    await writeEntry(destOf(rel), next, theirs[rel].exec);
  }
  return { conflicts, binary };
}

// Frontmatter lines push rewrites on its own; a change to them alone is not "your change".
const VOLATILE = /^(version|date):/;
function stripVolatile(buf) {
  if (!buf || isBinary(buf)) return buf;
  const text = buf.toString('utf8');
  const fm = text.match(/^---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/);
  if (!fm) return buf;
  const kept = fm[0].split('\n').filter(l => !VOLATILE.test(l)).join('\n');
  return Buffer.from(kept + text.slice(fm[0].length));
}

const same = (a, b) => (!a && !b) || (!!a && !!b && a.equals(b));

// Your newest change to an item, when the shared version no longer has it: a teammate
// pushed from a copy older than your change. Returns { sha, date } or null.
// A teammate who rewrote the lines you changed (a merge conflict) or deleted a file you
// only edited did that on purpose and is not reported.
export async function lostChange(kind, name) {
  const g = getGit();
  const rel = relPath(kind, name);
  let email;
  try {
    email = (await g.raw(['config', 'user.email'])).trim();
  } catch {
    return null;
  }
  if (!email) return null;
  const mine = (await g.raw(['log', '-1', '--format=%H %cs', '--fixed-strings', `--author=<${email}>`, 'HEAD', '--', rel])).trim();
  if (!mine) return null;
  const [sha, date] = mine.split(' ');
  if ((await g.raw(['log', '-1', '--format=%H', 'HEAD', '--', rel])).trim() === sha) return null;

  const at = (rev) => snapshotAt(rev, kind, name).catch(() => ({}));
  const [before, after, now] = await Promise.all([at(`${sha}^`), at(sha), at('HEAD')]);
  for (const f of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const [b, m, n] = [before[f], after[f], now[f]].map(stripVolatile);
    if (same(b, m) || same(n, m)) continue;
    if (!m) { if (same(n, b)) return { sha, date }; continue; }   // you deleted it; it came back
    if (!n) { if (!b) return { sha, date }; continue; }           // you added it; it is gone
    if (!b) continue;                                             // you added it; edited since
    if (isBinary(b) || isBinary(m) || isBinary(n)) {
      if (same(n, b)) return { sha, date };
      continue;
    }
    const r = mergeFile(n, b, m, 'yours');
    if (!r.conflicted && !r.content.equals(n)) return { sha, date };
  }
  return null;
}

export async function writeSnapshot(snap, root) {
  for (const [rel, buf] of Object.entries(snap)) await writeEntry(join(root, rel), buf, buf.exec);
}

// Write a snapshot to a temp location shaped like the item (dir for skills, file for
// subagents), for git diff. Caller removes the returned dir.
export async function materialize(kind, name, snap) {
  const dir = await fs.mkdtemp(join(os.tmpdir(), 'skillsync-base-'));
  const root = kind.kind === 'agent' ? dir : join(dir, name);
  await fs.ensureDir(root);
  await writeSnapshot(snap, root);
  return { dir, path: kind.kind === 'agent' ? join(dir, basename(kind.repoPath(name))) : root };
}
