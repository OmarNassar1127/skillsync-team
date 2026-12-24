import fs from 'fs-extra';
import { CONFIG_FILE, SKILLSYNC_DIR } from './paths.js';
import { NotInitializedError } from './errors.js';
import { writeJsonAtomic } from './atomic.js';

export async function readConfig() {
  if (!await fs.pathExists(CONFIG_FILE)) {
    throw new NotInitializedError();
  }
  return fs.readJson(CONFIG_FILE);
}

export async function writeConfig(data) {
  await fs.ensureDir(SKILLSYNC_DIR);
  await writeJsonAtomic(CONFIG_FILE, data);
}

// Two sessions can save at the same moment. Without the lock, one undoes the change of the other.
export async function updateConfig(updates) {
  const lock = `${CONFIG_FILE}.lock`;
  const start = Date.now();
  for (;;) {
    try {
      await fs.writeFile(lock, '', { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    // A save takes milliseconds: a lock that stays was left by a process that was killed.
    if (Date.now() - start > 2000) await fs.remove(lock);
    else await new Promise(r => setTimeout(r, 5));
  }
  try {
    const config = await readConfig();
    Object.assign(config, updates);
    await writeConfig(config);
    return config;
  } finally {
    await fs.remove(lock);
  }
}

export async function configExists() {
  return fs.pathExists(CONFIG_FILE);
}
