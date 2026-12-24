// Writes that survive being killed half way: a reader sees the old version or the new
// one, never a partial one.
import fs from 'fs-extra';
import { join, dirname, basename } from 'node:path';

export async function writeJsonAtomic(file, data) {
  // Follow a symlinked file (dotfiles setups) instead of replacing the link.
  const real = await fs.realpath(file).catch(() => file);
  const mode = (await fs.stat(real).catch(() => null))?.mode;
  const tmp = `${real}.${process.pid}.tmp`;
  await fs.writeJson(tmp, data, { spaces: 2, ...(mode ? { mode: mode & 0o777 } : {}) });
  await fs.rename(tmp, real);
}

// Replace the directory `dest` with what `build(dir)` writes. `unsynced(dir)` lists paths
// in the old directory that are carried over. A symlinked `dest` stays a symlink.
export async function swapDir(dest, build, { stageRoot, unsynced = async () => [] } = {}) {
  await fs.ensureDir(dirname(dest));
  const real = await fs.realpath(dest).catch(async () => join(await fs.realpath(dirname(dest)), basename(dest)));
  const stage = join(stageRoot || dirname(dirname(real)), `.skillsync-tmp-${basename(real)}`);
  const next = join(stage, 'new');
  const old = join(stage, 'old');

  const finish = async () => {
    if (await fs.pathExists(old)) {
      for (const rel of await unsynced(old)) await fs.move(join(old, rel), join(next, rel));
    }
    await fs.rename(next, real);
    await fs.remove(stage);
  };

  // An earlier run was killed after it moved the old version away: complete it first.
  if (await fs.pathExists(old) && !await fs.pathExists(real)) await finish();
  await fs.remove(stage);

  try {
    await fs.ensureDir(next);
    await build(next);
    if (await fs.pathExists(real)) {
      for (const rel of await unsynced(real)) {
        if (await fs.pathExists(join(next, rel))) {
          throw new Error(`the new version contains "${rel}", which exists here as a file that is not shared. Move yours away first.`);
        }
      }
      await fs.rename(real, old);
    }
  } catch (err) {
    await fs.remove(stage);
    throw err;
  }
  await finish();
}
