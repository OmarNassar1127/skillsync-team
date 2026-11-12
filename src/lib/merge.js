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
import { readConfig, updateConfig } from './config.js';
import { parseFrontmatter } from './frontmatter.js';

export const CONFLICT_RE = /^(<{7} yours|>{7} theirs)/m;

// Repo-relative path of an item: "skills/<name>" or "agents/<name>.md".
export function relPath(kind, name) {
  return kind.repoPath(name, '').replace(/^\//, '');
}

// { relativeFile: Buffer } for an item on disk.
export async function snapshotDisk(kind, path) {
  const out = {};
  if (!await fs.pathExists(path)) return out;
  if (kind.kind === 'agent') {
    out[basename(path)] = await fs.readFile(path);
    return out;
  }
  for (const rel of await kind.files(path)) out[rel] = await fs.readFile(join(path, rel));
  return out;
}

// { relativeFile: Buffer } for an item at a repo commit.
export async function snapshotAt(sha, kind, name) {
  const g = getGit();
  const rel = relPath(kind, name);
  const out = {};
  if (kind.kind === 'agent') {
    out[basename(rel)] = Buffer.from(await g.binaryCatFile(['blob', `${sha}:${rel}`]));
    return out;
  }
  const listing = await g.raw(['ls-tree', '-r', '--name-only', sha, '--', `${rel}/`]);
  for (const file of listing.split('\n').filter(Boolean)) {
    out[file.slice(rel.length + 1)] = Buffer.from(await g.binaryCatFile(['blob', `${sha}:${file}`]));
  }
  return out;
}

export function sameSnapshot(a, b) {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every(k => b[k] && a[k].equals(b[k]));
}

export function versionOf(snapshot, kind) {
  const main = kind.kind === 'agent'
    ? Object.values(snapshot)[0]
    : snapshot[Object.keys(snapshot).find(k => k.toLowerCase() === 'skill.md')];
  if (!main) return null;
  try {
    return String(parseFrontmatter(main.toString('utf8')).data?.version ?? '') || null;
  } catch {
    return null;
  }
}

// { snap, recorded } for a three-way merge, or null when no common ancestor is known.
// recorded=false means the base was guessed from the version number.
export async function findBase(kind, name, id, localVersion) {
  const g = getGit();
  const config = await readConfig();
  const recorded = config.bases?.[id];
  if (recorded) {
    try {
      const snap = await snapshotAt(recorded, kind, name);
      if (Object.keys(snap).length > 0) return { snap, recorded: true };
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
      if (versionOf(snap, kind) === String(localVersion)) return { snap, recorded: false };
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
// Returns { conflicts, binary }: files left with conflict markers, and binary files
// both sides changed (yours is kept for those).
export async function mergeIntoLocal(kind, localPath, repoPath, base, theirsLabel) {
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
    await fs.ensureDir(dirname(destOf(rel)));
    await fs.writeFile(destOf(rel), next);
  }
  return { conflicts, binary };
}

// Write a snapshot to a temp location shaped like the item (dir for skills, file for
// subagents), for git diff. Caller removes the returned dir.
export async function materialize(kind, name, snap) {
  const dir = await fs.mkdtemp(join(os.tmpdir(), 'skillsync-base-'));
  const root = kind.kind === 'agent' ? dir : join(dir, name);
  for (const [rel, buf] of Object.entries(snap)) {
    const dest = join(root, rel);
    await fs.ensureDir(dirname(dest));
    await fs.writeFile(dest, buf);
  }
  return { dir, path: kind.kind === 'agent' ? join(dir, Object.keys(snap)[0]) : root };
}
