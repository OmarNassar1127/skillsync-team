import { readConfig, updateConfig } from '../lib/config.js';
import { installHook, isHookInstalled } from '../lib/hooks.js';
import { log } from '../lib/logger.js';

export async function link(options) {
  let config = await readConfig();
  // Before the hook is installed: a prompt in another session can start it at once.
  if (options.ask || options.auto) config = await updateConfig({ askNew: !!options.ask });

  const already = await isHookInstalled();
  await installHook();
  if (already) {
    log.info('Auto-sync hook is already installed.');
  } else {
    await updateConfig({ autoSync: true });
    log.success('Auto-sync hook installed.');
    log.dim('Shared skills are pulled when you send a prompt in Claude Code, at most once per hour.');
  }
  log.dim(config.askNew
    ? 'New items are not installed: the hook names them, and you choose with "skillsync new". Install them automatically: skillsync link --auto'
    : 'New items are installed automatically. Choose them yourself: skillsync link --ask');
  log.dim('Run "skillsync unlink" to remove.');
}
