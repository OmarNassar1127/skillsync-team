// One skillsync command at a time may use the clone in ~/.skillsync/repo. Two Claude Code
// sessions, or a session and the auto-sync hook, would otherwise commit each other's
// half-written files.
import fs from 'fs-extra';
import { spawnSync } from 'node:child_process';
import { SKILLSYNC_DIR, CLONE_LOCK } from './paths.js';
import { SkillSyncError } from './errors.js';

let held = false;

// The pid check alone is not enough: after a reboot the pid can belong to another program.
function isRunning(pid) {
  const ps = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
  if (!ps.error) return /skillsync/.test(ps.stdout);
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// Taken by the first command that uses the clone, released when the process exits.
export async function lockClone(waitMs = 30000) {
  if (held) return;
  await fs.ensureDir(SKILLSYNC_DIR);
  const start = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(CLONE_LOCK, String(process.pid), { flag: 'wx' });
      held = true;
      process.on('exit', () => fs.removeSync(CLONE_LOCK));
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const pid = Number(await fs.readFile(CLONE_LOCK, 'utf8').catch(() => ''));
    if (pid && !isRunning(pid)) {
      await fs.remove(CLONE_LOCK);
      continue;
    }
    if (Date.now() - start >= waitMs) {
      throw new SkillSyncError(
        `Another skillsync command is running (pid ${pid || 'unknown'}).`,
        `Wait for it, or close its open menu in the other terminal. If nothing is running, delete ${CLONE_LOCK}.`
      );
    }
    await new Promise(r => setTimeout(r, 200));
  }
}
