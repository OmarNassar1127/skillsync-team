import fs from 'fs-extra';
import { fileURLToPath } from 'node:url';
import { SETTINGS_FILE, HOOKS_DIR, HOOK_SCRIPT, LOCK_FILE } from './paths.js';
import { writeJsonAtomic } from './atomic.js';

const HOOK_IDENTIFIER = 'skillsync-auto-pull.sh';

// The hook only handles the cooldown; the real work is `skillsync hook-pull`, which
// keeps local edits, applies the subagent policy and reports what changed.
function hookScript() {
  const node = process.execPath;
  const bin = fileURLToPath(new URL('../../bin/skillsync.js', import.meta.url));
  return `#!/bin/bash
# SkillSync Auto-Pull Hook
# Installed by: skillsync link
# Pulls shared skills at most once per hour, on a prompt in Claude Code.

SKILLSYNC_DIR="$HOME/.skillsync"
LOCK_FILE="$SKILLSYNC_DIR/.pull-lock"
COOLDOWN=3600  # seconds

[ -d "$SKILLSYNC_DIR/repo/.git" ] || exit 0

if [ -f "$LOCK_FILE" ]; then
  LAST_PULL=$(cat "$LOCK_FILE" 2>/dev/null || echo "0")
  NOW=$(date +%s)
  [ $((NOW - LAST_PULL)) -lt "$COOLDOWN" ] && exit 0
fi
date +%s > "$LOCK_FILE"

NODE=${JSON.stringify(node)}
BIN=${JSON.stringify(bin)}
if [ -x "$NODE" ] && [ -f "$BIN" ]; then
  "$NODE" "$BIN" hook-pull 2>/dev/null
elif command -v skillsync >/dev/null 2>&1; then
  skillsync hook-pull 2>/dev/null
fi
exit 0
`;
}

// Rewrite an installed hook script when this version writes a different one.
export async function refreshHook() {
  if (!await fs.pathExists(HOOK_SCRIPT)) return false;
  const want = hookScript();
  if ((await fs.readFile(HOOK_SCRIPT, 'utf8')) === want) return false;
  await fs.writeFile(HOOK_SCRIPT, want, { mode: 0o755 });
  return true;
}

export async function installHook() {
  await fs.ensureDir(HOOKS_DIR);
  await fs.writeFile(HOOK_SCRIPT, hookScript(), { mode: 0o755 });

  const settings = await readSettings();

  if (!settings.hooks) {
    settings.hooks = {};
  }
  if (!settings.hooks.UserPromptSubmit) {
    settings.hooks.UserPromptSubmit = [];
  }

  const alreadyInstalled = settings.hooks.UserPromptSubmit.some(entry =>
    entry.hooks?.some(h => h.command?.includes(HOOK_IDENTIFIER))
  );

  if (!alreadyInstalled) {
    settings.hooks.UserPromptSubmit.push({
      matcher: '',
      hooks: [
        {
          type: 'command',
          command: `~/.claude/hooks/${HOOK_IDENTIFIER}`,
        },
      ],
    });
    await writeSettings(settings);
  }
}

export async function removeHook() {
  if (await fs.pathExists(HOOK_SCRIPT)) {
    await fs.remove(HOOK_SCRIPT);
  }

  if (await fs.pathExists(LOCK_FILE)) {
    await fs.remove(LOCK_FILE);
  }

  const settings = await readSettings();

  if (settings.hooks?.UserPromptSubmit) {
    settings.hooks.UserPromptSubmit = settings.hooks.UserPromptSubmit.filter(entry =>
      !entry.hooks?.some(h => h.command?.includes(HOOK_IDENTIFIER))
    );

    if (settings.hooks.UserPromptSubmit.length === 0) {
      delete settings.hooks.UserPromptSubmit;
    }
    if (Object.keys(settings.hooks).length === 0) {
      delete settings.hooks;
    }

    await writeSettings(settings);
  }
}

export async function isHookInstalled() {
  if (!await fs.pathExists(SETTINGS_FILE)) return false;
  const settings = await readSettings();
  return settings.hooks?.UserPromptSubmit?.some(entry =>
    entry.hooks?.some(h => h.command?.includes(HOOK_IDENTIFIER))
  ) || false;
}

async function readSettings() {
  if (!await fs.pathExists(SETTINGS_FILE)) {
    return {};
  }
  return fs.readJson(SETTINGS_FILE);
}

async function writeSettings(settings) {
  await writeJsonAtomic(SETTINGS_FILE, settings);
}
