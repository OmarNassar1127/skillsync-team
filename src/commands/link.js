import { readConfig, updateConfig } from '../lib/config.js';
import { installHook, isHookInstalled } from '../lib/hooks.js';
import { log } from '../lib/logger.js';

export async function link() {
  await readConfig();

  const already = await isHookInstalled();
  await installHook();
  if (already) {
    log.info('Auto-sync hook is already installed.');
    return;
  }

  await updateConfig({ autoSync: true });

  log.success('Auto-sync hook installed.');
  log.dim('Shared skills are pulled when you send a prompt in Claude Code, at most once per hour.');
  log.dim('Run "skillsync unlink" to remove.');
}
