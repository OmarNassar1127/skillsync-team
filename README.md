# SkillSync

**Git-native skill sharing for Claude Code teams.**

You and your team use [Claudeception](https://github.com/OmarNassar1127/Claudeception) to extract reusable skills from work sessions. But those skills are siloed on individual machines. SkillSync bridges the gap — a shared Git repo as the single source of truth, a CLI to push and pull, and an auto-sync hook so everyone stays current.

## What's new in 3.3

- **Act from search.** Pick a result in `skillsync search` (with or without a query) and choose Push, Pull or Show diff. Search pulls the shared repo first and also lists your local skills that are not shared yet.
- **Push merges instead of overwriting.** When a teammate pushed a newer version of an item you also changed, `skillsync push` offers a three-way merge, a diff, overwrite or skip. See [Conflict Handling](#conflict-handling).
- **Install as a Claude Code plugin.** The shared repo is also a plugin marketplace. Teammates can install all shared skills with `/plugin`, without the CLI. See [Plugin marketplace](#plugin-marketplace).
- **`skillsync push --pr`.** Push to a branch and open a pull request instead of pushing to the default branch.
- **Safer auto-sync.** The hook keeps your local edits, applies the subagent policy, and prints what changed: `[SkillSync] bob updated deploy-check 1.2.0 → 1.3.0`.
- **`skillsync subscribe`.** Choose which shared items this machine installs.
- **`skillsync log` and `skillsync rollback`.** See the version history of an item and restore an older version.
- **Search embeddings move out of the shared repo.** They are cached on your machine in `~/.skillsync/search-cache.json`, so `registry.json` diffs stay small and search never leaves uncommitted changes in the clone.
- **Changed:** `push --all` pushes only items that are already shared (add `--new` for the rest). `archive` is local: the team keeps the shared copy. See [CHANGELOG.md](CHANGELOG.md) for the full list of fixes.

## What's new in 3.2

- **Subagents.** SkillSync syncs `~/.claude/agents/<name>.md` files as well as skills. Address a subagent as `agent:<name>` in every command: `skillsync push agent:reviewer`, `skillsync diff agent:reviewer`. `skillsync pull` gets skills and subagents.
- **Read-only CI mode.** `skillsync pull --ci` fetches the team's skills and subagents into a pipeline. It reads its config from environment variables, makes a shallow fetch, and can pin an exact commit with `--ref`. Write commands refuse to run in CI.
- **Repo policy.** An optional `skillsync.policy.json` in the shared repo limits the tools a shared subagent can have. See [Repo policy](#repo-policy).
- **`skillsync ignore`.** Hide unpushed skills and subagents from the `skillsync push` picker. See [Ignore](#ignore).

## What's new in 3.1

- **`skillsync search`** — true semantic search across your team's skills. Runs **offline** via a local ONNX model (`Xenova/all-MiniLM-L6-v2`). No API key, no network at search time. Two modes: interactive type-as-you-go search bar (no args) or scriptable batch mode (`skillsync search "query"`). Hybrid scoring: substring matches return in ~30ms, fuzzy queries fall through to semantic in ~150ms with the model cached. Since 3.3, embeddings are cached locally in `~/.skillsync/search-cache.json` instead of `registry.json`.

## What's new in 3.0

- **`skillsync archive [skill]`** — clean up your skill set without losing anything. Since 3.3, archive is local only and the shared copy stays. Archive moves your local copy out of `~/.claude/skills/` into `~/.skillsync/archive/`. Claude Code stops loading it; the files are preserved with metadata (when, who, why) for later restoration.
- **`skillsync unarchive [skill]`** — restore an archived skill back to active use. Picker shows what's in your archive, with the date and reason from when you archived.
- **`skillsync archived`** — list everything currently in your archive with metadata.
- **Tab completion** — `skillsync push <TAB>` completes to your local skill names; `skillsync unarchive <TAB>` to your archived ones; etc. One-line install via `skillsync completion <bash|zsh|fish>`.
- **Picker order**: skills now sort by **filesystem timestamp** (birth time, falling back to most-recent file mtime), newest first. The skills you just edited float to the top — no more hunting alphabetically.
- **Default unchecked** in pickers — push and pull no longer pre-select anything. You actively pick what to act on. Safer.
- **"Archived" section** in `skillsync list` so your archive stays discoverable.

### Tab completion install

```bash
# zsh (default on modern macOS)
echo 'eval "$(skillsync completion zsh)"' >> ~/.zshrc && source ~/.zshrc

# bash
echo 'eval "$(skillsync completion bash)"' >> ~/.bashrc && source ~/.bashrc

# fish
skillsync completion fish > ~/.config/fish/completions/skillsync.fish
```

After install, every command that takes a skill name is tab-completable — `push`, `archive`, `unarchive`, `remove`, `diff`, plus `pull -s`. Skill names come from your live filesystem and registry, so they update automatically as you push, pull, archive.

Upgrade existing installs: `skillsync update` (or `npm install -g skillsync-team@latest`)

## What was new in 2.x

**2.2**
- **`skillsync diff <skill>`** — see exactly what would change before you push or pull. Side-by-side diff between your local skill and the shared repo. Pass `--pull` to flip direction.
- **Validation on push** — SkillSync now refuses to push a skill with malformed YAML, an empty description, or no SKILL.md at all. Warnings for soft issues (name doesn't match dir, invalid semver). One teammate's broken push can't break everyone's pull.
- **Outdated-version nudge** — when a newer SkillSync is on npm, every command shows a one-line banner: *"v2.2.0 → v2.3.0 available. Run skillsync update to install."* Cached for 24h so it's not noisy.

**2.1**
- **`skillsync update`** — self-update command. Checks npm for the latest version and runs the install for you. Use `--check` to just check without installing.

**2.0**
- **Interactive picker for `skillsync push`** — run with no arguments and get a checkbox list of only your **pushable** skills (new and locally-changed; skills already in sync are hidden). Nothing is pre-selected. Space toggles, enter pushes them all in a single batched commit. No more remembering exact skill names.
- **Interactive picker for `skillsync pull`** — same UX in reverse. New and updated skills from teammates show up as a checklist; pick which ones you want.
- **Auto version bump** — push a skill whose content changed but whose `version:` didn't? SkillSync bumps it for you (default: patch) and refreshes the `date:` field. No more "forgot to bump" registries full of `v0.0.0`.
- **`--all` flag** on push and pull for non-interactive use.
- **`--bump <patch|minor|major|none>`** to control the auto-bump level per push.
- **Security**: upgraded `simple-git` past two critical RCE CVEs.

Upgrade existing installs: `skillsync update` (or `npm install -g skillsync-team@latest`)

```
~/.claude/skills/          ←→  shared Git repo  ←→  teammate's ~/.claude/skills/
   your skills                    (truth)              their skills
```

## Install

```bash
npm install -g skillsync-team
```

## Quick Start

### 1. Create a shared repo

Create an empty Git repository on GitHub (or GitLab, Bitbucket, etc.) for your team's skills.

### 2. Connect

```bash
skillsync init git@github.com:your-team/shared-skills.git
```

### 3. Push your best skills

Run `skillsync push` with no argument to open an interactive picker. It shows only the skills that have something to push — new ones and ones with local changes — so the list stays short. Nothing is pre-selected: press space on each item to push, then enter:

```bash
skillsync push
```

Or push a specific skill by name (still supported):

```bash
skillsync push claudeception
```

Or push all changed skills without the picker:

```bash
skillsync push --all
```

### 4. Your teammates connect and pull

```bash
skillsync init git@github.com:your-team/shared-skills.git
skillsync pull
```

### 5. Enable auto-sync (optional)

```bash
skillsync link
```

Now shared skills update when you send a prompt in Claude Code, at most once per hour. Items you edited locally are not overwritten.

## Commands

| Command | Description |
|---------|-------------|
| `skillsync init <repo-url>` | Connect to a shared skill repository |
| `skillsync push [skill-name]` | Push skill(s) to the shared repo. No name → picker. |
| `skillsync pull` | Pull new and updated skills (picker on TTY) |
| `skillsync list` | List all skills with their sync status |
| `skillsync status` | Show detailed sync status and pending changes |
| `skillsync team` | Show team members and their contributions |
| `skillsync link` | Install auto-sync hook for Claude Code |
| `skillsync unlink` | Remove auto-sync hook |
| `skillsync remove <skill-name>` | Remove a skill from shared repo (keeps local) |
| `skillsync update` | Self-update SkillSync to the latest version on npm |
| `skillsync diff <skill>` | Show what would change between your local skill and the shared repo |
| `skillsync archive [skill]` | Archive skill(s) on this machine (preserved in `~/.skillsync/archive/`). The shared copy stays; use `remove` to delete it for everyone |
| `skillsync unarchive [skill]` | Restore an archived skill back to `~/.claude/skills/` |
| `skillsync archived` | List archived skills with metadata |
| `skillsync completion <shell>` | Print a tab-completion script for bash, zsh, or fish |
| `skillsync search [query]` | Semantic search across shared and local skills (offline, local model). In a terminal, select a result to Push, Pull or Show diff |
| `skillsync subscribe [items...]` | Choose which shared items `pull` and the hook install on this machine. `--remove <item>`, `--list` |
| `skillsync log <item>` | Show the version history of a shared item |
| `skillsync rollback <item> [version\|commit]` | Restore an older version into your local copy. Default: the previous version. Then run `push` |
| `skillsync ignore [items...]` | Hide unpushed items from the push picker. No name → picker. `--list`, `--remove <item>` |

Every command that takes a skill name also takes `agent:<name>` for a subagent.

### Push flags

| Flag | Description |
|------|-------------|
| `-a, --all` | Push every changed item that is already shared, without the picker |
| `--new` | With `--all`: also push items that were never shared |
| `--pr` | Push to a new branch and open a pull request (uses `gh` when installed, else prints the compare URL) |
| `-f, --force` | Push even if skill is in your exclude list |
| `-m, --message <msg>` | Custom commit message |
| `-b, --bump <level>` | Auto-bump level when content changed but version didn't: `patch` (default), `minor`, `major`, `none` |
| `--overwrite` | Replace a teammate's newer version without merging |

### Pull flags

| Flag | Description |
|------|-------------|
| `-a, --all` | Pull everything, skip the picker |
| `-s, --skill <name>` | Pull only one skill (or `agent:<name>`) |
| `--theirs` | Accept remote version on conflicts |
| `--ci` | Read-only CI mode. Also on when `CI=true`. See [CI mode](#ci-mode) |
| `--ref <sha\|tag>` | CI mode: fetch this exact commit, tag or branch |
| `--into <dir>` | CI mode: write into `<dir>/skills` and `<dir>/agents` instead of `~/.claude` |

## Auto Version Bump (2.0)

When you push a skill whose content has changed but whose `version:` in frontmatter
hasn't, SkillSync automatically bumps the version (default: patch) and updates the
`date:` field to today. The change is written into your local `SKILL.md` so the
bump is visible in your working tree.

```
+ my-skill                v0.0.3 → v0.0.4 (auto-bumped)
```

Disable per-push with `--bump none`. Bigger jumps with `--bump minor` or `--bump major`.

If you'd already manually bumped (your frontmatter version is ahead of the registry),
SkillSync respects that — no auto-bump.

## How It Works

SkillSync uses Git as the transport layer. No server, no database, no accounts — just a Git repo your team already knows how to use.

**Push flow:**
1. You run `skillsync push` (picker), `skillsync push my-skill`, or `skillsync push --all`
2. SkillSync copies the selected skill(s) from `~/.claude/skills/` into the shared repo
3. Auto-bumps `version:` and `date:` if content changed but frontmatter didn't (default patch)
4. Updates `registry.json` with metadata (author, version, checksum)
5. Commits once and pushes to remote — even when you select multiple skills

**Pull flow:**
1. You run `skillsync pull` (picker on TTY) or `skillsync pull --all`
2. SkillSync pulls the latest from the shared repo
3. Compares checksums to find new/updated skills
4. You tick which to apply; the picked ones are copied into `~/.claude/skills/` (skips the rest)

**Auto-sync:**
- `skillsync link` installs a Claude Code hook (`UserPromptSubmit`). Run it again after you update SkillSync.
- On a prompt, at most once per hour, the hook runs `skillsync hook-pull`.
- It installs new shared items and updates items that you did not change since your last sync. It does not change an item with local edits; it names the item instead.
- It holds an update that drops your last change to an item, which happens when a teammate pushed from an older copy, and names it: `[SkillSync] held deploy-check: bob's version drops your change of 2026-11-12`. `skillsync pull` holds it too; `skillsync pull -s <item>` takes it anyway.
- It applies the same subagent checks and repo policy as `skillsync pull`, and skips items you unsubscribed from.
- It prints one line per change, for example `[SkillSync] bob updated deploy-check 1.2.0 → 1.3.0`.
- It never blocks your Claude Code session.

## Subagents

A subagent is one file: `~/.claude/agents/<name>.md`, with YAML frontmatter (`name`, `description`, optional `tools`, optional `model`) and a markdown body.

```bash
skillsync push agent:code-reviewer     # share one subagent
skillsync pull                         # gets skills and subagents
skillsync diff agent:code-reviewer
skillsync archive agent:code-reviewer  # moves it to ~/.skillsync/archive-agents/
```

- The shared repo stores subagents in `agents/<name>.md`, with the same version, author and checksum metadata as skills (`registry.json` → `agents`).
- Only top-level `*.md` files in `~/.claude/agents/` count. SkillSync ignores dotfiles, subfolders and symlinks. Claude Code also reads subfolders; SkillSync does not sync them.
- `push` refuses a subagent when the frontmatter is missing, `name` is not the file name, or `description` is empty.
- `push` and `pull` refuse a subagent with `hooks`, `mcpServers`, or a `permissionMode` other than `default` or `plan`. These fields can run commands or skip permission prompts on every machine that pulls the subagent. To allow a field, add it to `allowFields` in the repo policy.
- The auto-sync hook (`skillsync link`) applies the same checks and the repo policy. Run `skillsync link` again to update an installed hook.

SkillSync 3.1 and earlier ignore the `agents` section. They keep it when they push, but the README they generate does not list subagents.

## Subscribe

By default, `skillsync pull` and the auto-sync hook install every shared item. `skillsync subscribe` opens a picker: checked items are installed and kept up to date on this machine. Unchecked items are skipped. Copies that are already installed stay in place.

```bash
skillsync subscribe                 # picker
skillsync subscribe --remove big-skill
skillsync subscribe big-skill       # subscribe again
skillsync pull -s big-skill         # install one item once, subscribed or not
```

The list is local to your machine (`~/.skillsync/config.json` → `unsubscribed`). `skillsync archive` unsubscribes the item; `skillsync unarchive` subscribes it again.

## History and rollback

```bash
skillsync log deploy-check               # versions, dates, commit messages
skillsync rollback deploy-check 1.2.0    # or a commit SHA; default: the previous version
skillsync push deploy-check              # share the restored version
```

`rollback` backs up your local copy, restores the old files, and sets the version to the current shared version, so the next `push` bumps past it.

## Plugin marketplace

Every write to the shared repo also writes `.claude-plugin/marketplace.json`. The marketplace has one plugin at the repo root, so `skills/<name>/SKILL.md` and `agents/<name>.md` load as that plugin. Teammates who do not want the CLI can run:

```
/plugin marketplace add your-org/your-shared-repo
/plugin install <name>@<name>
```

`<name>` is the repo name; the shared repo's README shows the exact commands. Plugin skills are namespaced (`<name>:<skill>`). The manifest has no version, so `/plugin marketplace update` picks up each new commit.

The plugin route does not apply `skillsync.policy.json`. If the policy matters, use `skillsync pull` or the hook.

## Pull requests

```bash
skillsync push my-skill --pr
```

SkillSync commits to a new branch `skillsync/<you>/<items>-<id>`, pushes it, and opens a pull request with `gh` when it is installed. Without `gh`, it prints the GitHub compare URL. Your clone goes back to the default branch. Teammates get the change when the pull request is merged. Use this with branch protection on the default branch.

## Repo policy

Put `skillsync.policy.json` at the root of the shared repo to limit the tools of shared subagents:

```json
{
  "agents": {
    "allowedTools": ["Read", "Grep", "Glob", "Bash(git *)", "mcp__github__*"],
    "deniedTools": ["mcp__prod-*"],
    "allowFields": []
  }
}
```

- `*` matches any characters. `Bash(git status)` matches the pattern `Bash` and the pattern `Bash(git *)`.
- A tool that matches `deniedTools` is refused. When `allowedTools` is set, every tool must match it.
- When the policy sets `allowedTools` or `deniedTools`, a subagent must list its `tools`. A subagent without `tools` gets every tool, so SkillSync refuses it.
- `push` refuses a subagent that breaks the policy and names the tool. `--force` does not bypass the policy.
- `pull` and `pull --ci` also check the policy, so a subagent committed to the repo by hand is refused too.

The policy is a guardrail, not access control: a person who can push to the repo can also edit the policy file. To protect the policy, use branch protection or CODEOWNERS on the shared repo.

## Ignore

`skillsync ignore` opens the same picker as `skillsync push`. Check the items you never want to push. After that, the push picker and `push --all` do not show them.

```bash
skillsync ignore                          # picker; ignored items start checked, uncheck to un-ignore
skillsync ignore scratch-notes agent:wip  # ignore by name
skillsync ignore --list
skillsync ignore --remove scratch-notes
```

The ignore list is local to your machine (`~/.skillsync/config.json` → `ignore`). `skillsync push <name>` still pushes an ignored item when you name it. `excludeSkills` is different: the picker shows excluded skills as disabled, and `--force` pushes them.

## CI mode

`skillsync pull --ci` installs the team's skills and subagents in a pipeline. It is read-only.

```yaml
- name: Fetch team skills and subagents
  env:
    CI: "true"
    SKILLSYNC_REPO: ${{ secrets.SKILLSYNC_REPO }}
    SKILLSYNC_TOKEN: ${{ secrets.SKILLSYNC_READ_TOKEN }}
    SKILLSYNC_ONLY: my-skill,another-skill,agent:my-reviewer
  run: npx skillsync-team@3.2.0 pull --ci --ref v1.4.0
```

Use `npx skillsync-team`, not `npx skillsync`. On npm, `skillsync` is a different package. Pin the version (`npx skillsync-team@3.2.0`) so the pipeline does not run a new release without review.

| Variable | Description |
|----------|-------------|
| `SKILLSYNC_REPO` | URL of the shared repo (required) |
| `SKILLSYNC_TOKEN` | Read-only token for an HTTPS repo. Optional for public repos and SSH |
| `SKILLSYNC_TOKEN_USER` | User name sent with the token. Default `x-access-token` (GitHub). For a GitLab deploy token, set the deploy token user name |
| `SKILLSYNC_ONLY` | Comma list of items to install, for example `my-skill,agent:my-reviewer`. Default: all |

- CI mode is on with `--ci` or when `CI` is `true`, `1` or `yes`. GitHub Actions and most CI systems set `CI=true`.
- It does not run `init`, does not ask questions, does not use `~/.skillsync`, and never installs the auto-sync hook.
- `--ref <sha|tag|branch>` fetches that exact version. Use a full commit SHA or a tag for reproducible runs.
- It writes into `~/.claude/skills/` and `~/.claude/agents/`, or into `--into <dir>` as the `.claude` root. It replaces each installed item completely.
- `push`, `remove`, `archive`, `unarchive`, `link`, `unlink`, `init`, `ignore`, `subscribe` and `rollback` exit with code 1 in CI mode.
- It fails with a non-zero exit, before it writes anything, when authentication or the network fails, a requested item does not exist, an item contains a symlink, an item does not match its registry checksum, or a subagent breaks the repo policy.
- It sends the token as an HTTP header through git environment variables. The token is not in the command line, not in `.git/config`, and not in the output.
- It prints the repo commit SHA and one line per item:

```
skillsync: https://github.com/team/shared-skills.git @ 4f2a9c0e1b7d...
  skill  my-skill  v1.2.0
  agent  my-reviewer  v1.0.3
skillsync: 2 item(s) written to /home/runner/.claude (commit 4f2a9c0e1b7d...)
```

The read-only guarantee comes from the token. Give the pipeline a token that can only read the repo (a GitHub fine-grained token with Contents: read, or a deploy key without write access). The CLI refusal is a second layer.

## Sync Model

Skills are **opt-in**. You explicitly choose which skills to share:

```bash
# Share specific skills
skillsync push my-useful-skill

# Keep personal skills local (never pushed)
# They just stay in ~/.claude/skills/ untouched
```

You can also exclude skills permanently:

```json
// ~/.skillsync/config.json
{
  "excludeSkills": ["my-private-project-skill"]
}
```

## Conflict Handling

### Push

When a teammate pushed a version of an item after you last synced it, `skillsync push` does not overwrite it. In a terminal it asks:

1. **Merge their changes into mine.** A three-way merge (`git merge-file`) against the version you last synced. Deletions on either side carry over. After a clean merge, SkillSync shows the result against theirs and asks before it pushes. A conflict writes `<<<<<<< yours` / `>>>>>>> theirs` blocks into your local copy and pushes nothing. Fix the blocks, then run `push` again: it does not ask to merge a second time. `push` refuses files that still contain conflict markers. A binary file changed on both sides keeps your copy and prints the path of theirs.
2. **Show what they changed** since your last sync.
3. **Show the diff** (theirs → mine).
4. **Overwrite** their version with yours.
5. **Skip** the item.

Your local copy is backed up to `~/.skillsync/backups/` before a merge. Without a terminal (or with `--all` in a script), `push` stops with an error for that item. Pass `--overwrite` to replace their version.

SkillSync records the repo commit of each item you push or pull in `config.json` (`bases`). For items synced before 3.3, the base is the newest commit with the same version as your local copy, and `push` asks whenever someone else pushed last.

### Pull

When you pull and a skill has changed both locally and remotely:

1. The skill appears in the pull picker — uncheck it to keep your local version untouched
2. If you accept it (or use `--all`), your local version is **backed up** to `~/.skillsync/backups/`
3. The remote version overwrites local; you can compare and merge manually from the backup

When two people push at the same time, the second push is replayed on top of the first and sent again. If git cannot replay it:

```bash
skillsync pull --theirs              # Accept the remote version
skillsync push my-skill --overwrite  # Replace it with your version
```

## What Gets Synced

Each skill is a directory in `~/.claude/skills/`:

```
my-skill/
├── SKILL.md           # The skill file (YAML frontmatter + markdown)
├── references/        # Optional: supporting docs
├── examples/          # Optional: example files
└── scripts/           # Optional: helper scripts
```

SkillSync copies the **entire directory**, excluding `.git/` and `.DS_Store` files. SkillSync refuses a skill that contains a symlink (since 3.1.3).

Each subagent is one file in `~/.claude/agents/`. See [Subagents](#subagents).

## Config

Stored at `~/.skillsync/config.json`:

```json
{
  "repoUrl": "git@github.com:team/shared-skills.git",
  "author": "Omar Nassar",
  "excludeSkills": [],
  "ignore": ["scratch-notes", "agent:wip"],
  "autoSync": false
}
```

## Shared Repo Structure

SkillSync auto-generates the repo structure:

```
shared-skills-repo/
├── README.md              # Auto-generated skill table
├── registry.json          # Machine-readable manifest
├── .claude-plugin/
│   └── marketplace.json   # Auto-generated: install as a Claude Code plugin
├── skillsync.policy.json  # Optional: subagent tool policy
├── skills/
│   ├── claudeception/
│   ├── stripe-api-2026-changes/
│   └── ...
└── agents/
    ├── code-reviewer.md
    └── ...
```

The `registry.json` tracks metadata for each skill: name, description, author, version, who pushed it, when, file list, and SHA-256 checksum for change detection.

## Works With

- **Claudeception** — Extract skills, then `skillsync push` to share them
- **Any Git host** — GitHub, GitLab, Bitbucket, self-hosted
- **Any team size** — Designed for small teams (2-10 people)

## License

MIT
