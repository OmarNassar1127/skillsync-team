# SkillSync

Share Claude Code skills and subagents in a team through a Git repo. `skillsync` is a command line tool: you push a skill, your teammates pull it, and changes from both sides are merged.

```
~/.claude/skills/   <->   shared Git repo   <->   a teammate's ~/.claude/skills/
~/.claude/agents/                                 ~/.claude/agents/
```

There is no server and no account. Any Git host works.

## Start

You need Node.js 18 or later, Git with your name and email set, and access to the shared repo. macOS and Linux.

### Join a team

```bash
npm install -g skillsync-team
skillsync init git@github.com:your-team/shared-skills.git
skillsync pull       # select the skills you want, or: skillsync pull --all
skillsync link       # optional: receive updates automatically
```

The skills are in `~/.claude/skills/`. Claude Code loads them in the current session.

After you change a skill, share it:

```bash
skillsync push my-skill
```

### Set up a new team

Create an empty Git repo, run `skillsync init <url>`, then run `skillsync push`. The menu shows the skills that are new or changed. Nothing is selected when it opens. SkillSync never shares a skill that you did not select or name.

## SkillSync or a plugin marketplace

Claude Code can share skills without SkillSync, through a [plugin marketplace](https://code.claude.com/docs/en/plugin-marketplaces). If a few people write the skills and all others only use them, a marketplace is the simpler choice. Use SkillSync when the people who use the skills also change them.

| | Plugin marketplace | SkillSync |
|---|---|---|
| Install | Built in: `/plugin` | npm package, one per machine |
| Select what you get | Per plugin | Per skill or subagent |
| Skill name | `/plugin-name:my-skill` | `/my-skill` |
| Change a skill you received | Edit and commit in the marketplace repo | Edit it in `~/.claude/skills`, then `push` |
| Two people change the same skill | Resolve it yourself in Git | Three-way merge on `push` and `pull` |
| Updates | Off by default for a team marketplace. Each user, or an administrator, turns auto-update on | `skillsync link`: at most once per hour, on a prompt |
| Hooks and MCP servers | Yes | No. Skills and subagents only |
| Required for the whole organization | Yes, with managed settings | No |

You can use both. Each push also writes `.claude-plugin/marketplace.json`, so the shared repo is a marketplace with one plugin that contains all skills and subagents:

```
/plugin marketplace add your-org/your-shared-repo
/plugin install <name>@<name>
```

`<name>` is the repo name. The README of the shared repo shows the exact commands. The plugin route does not apply `skillsync.policy.json`.

## Commands

| Command | Description |
|---------|-------------|
| `init <repo-url>` | Connect to a shared repo |
| `push [name]` | Share an item. No name: menu |
| `pull` | Get new and updated items. In a terminal: menu |
| `new` | See what the team shared or changed, and select what you want. See [What is new](#what-is-new) |
| `diff <name>` | Compare your copy with the shared copy. `--pull` reverses the direction |
| `list`, `status` | Show all items, or only the differences |
| `search [query]` | Search shared and local items, then push, pull or compare the result |
| `log <name>` | Show the versions of an item |
| `rollback <name> [version\|commit]` | Restore an older version into your copy. Default: the previous version |
| `remove <name>` | Delete an item from the shared repo. Local copies stay |
| `archive [name]`, `unarchive [name]`, `archived` | Move an item out of `~/.claude` on this machine, restore it, or list archived items |
| `subscribe [names...]` | Select which shared items this machine receives. `--remove <name>`, `--list` |
| `ignore [names...]` | Hide items from the `push` menu on this machine. `--remove <name>`, `--list` |
| `link`, `unlink` | Install or remove the auto-sync hook |
| `team` | Show members and what they pushed |
| `update` | Install the latest SkillSync. `--check` only checks |
| `completion <bash\|zsh\|fish>` | Print the tab completion script |

A name is a skill (`my-skill`) or a subagent (`agent:my-reviewer`).

### Push flags

| Flag | Description |
|------|-------------|
| `-a, --all` | Push every changed item that is already shared |
| `--new` | With `--all`: also push items that were never shared |
| `--pr` | Push to a new branch and open a pull request with `gh`. Without `gh`, print the compare URL |
| `-b, --bump <level>` | Version bump: `patch` (default), `minor`, `major`, `none` |
| `-m, --message <msg>` | Commit message |
| `--overwrite` | Replace a teammate's newer version without a merge |
| `-f, --force` | Push an item that is in `excludeSkills` |

If you changed the content but not `version:`, SkillSync increases the version and sets `date:` in your copy.

`push` exits with a non-zero code when one of the items was not pushed.

### Pull flags

| Flag | Description |
|------|-------------|
| `-a, --all` | Pull all items without the menu |
| `-s, --skill <name>` | Pull one item and replace your copy. Your copy is backed up |
| `--ci`, `--ref`, `--into` | See [CI mode](#ci-mode) |

## What is new

`skillsync new` shows the skills and subagents that the team shared or changed since you last looked. Each line has the name, the person, the date and the purpose. A change also has the versions, the number of lines and the commit message. Press space to select an item, `d` to read the diff, and Enter to confirm.

| | Selected | Not selected |
|---|---|---|
| New: not on your machine | Installed | You are unsubscribed from it. `pull` and auto-sync leave it out |
| Changed: you have an older version | Updated, or merged with your own edits, as `pull` does | Your copy stays. The item is shown again after its next change |

- `skillsync new --all` also shows the items that you did not select before. `skillsync subscribe <name>` makes one of them new again.
- "Since you last looked" means: since you last confirmed the menu, or ran the command when there was nothing to select. The first time, the command shows everything that is different from your machine. If you stop with Ctrl-C, nothing is recorded.
- `!` marks what an item can do without asking you: `hooks`, `allowed-tools`, commands that run when the skill loads, and a `permissionMode` or `mcpServers` that the repo policy allows. It also marks scripts. For a change, it marks only what is different from your copy. SkillSync asks again before it installs an item with `hooks`.
- An item that `pull` holds or refuses is shown with the reason. You cannot select it.
- If you use auto-sync, the command also lists what the hook installed since you last looked.

Without a terminal, or with `--json`, the command only prints the list. It does not install or record anything. Thus you can ask Claude: "Run `skillsync new --json` and tell me which items are useful for me."

## What happens to your changes

SkillSync does not replace a change that you did not push, unless you ask for it with `pull -s`, `rollback`, or **Pull** in `search`. These make a backup in `~/.skillsync/backups/` first.

**Pull** compares your copy, the shared copy, and the version you last synced:

| Situation | Result |
|---|---|
| Only the shared copy changed | Your copy is updated |
| Only you changed it | Your copy stays. One line tells you to push |
| Both changed | Three-way merge into your copy, with a backup |
| The shared version undoes your last change | Held. One line names the item and the person |
| The last synced version is not known | Held |

**Push** stops when a teammate pushed a version that you did not sync. In a terminal it offers merge, show changes, overwrite or skip. Without a terminal it exits with an error. If a teammate pushes at the same moment, SkillSync starts again on top of their version, with the same check.

A merge conflict writes `<<<<<<< yours` and `>>>>>>> theirs` blocks into your copy. Fix them, then push. `push` refuses files that still contain them. If both sides changed a binary file, your file stays.

If a push fails, nothing is shared and your copy stays as it is. Run the command again. Only one SkillSync command at a time can use the shared repo on your machine. A second one waits up to 30 seconds.

## Auto-sync

`skillsync link` adds a `UserPromptSubmit` hook to `~/.claude/settings.json`. On a prompt, at most once per hour, the hook gets the shared repo and does this **without asking you**:

- It installs new shared items, except items you unsubscribed from.
- It updates items that you did not change. It never changes or merges an item with local edits.
- It prints one line per change. Claude sees these lines: `[SkillSync] bob updated deploy-check 1.2.0 → 1.3.0`.

It does not install a skill with new or changed `hooks`, or a subagent that the checks below refuse. It names the item instead. If a skill pre-approves tools with `allowed-tools`, the line names those tools.

To select new items yourself, run `skillsync link --ask`. The hook then updates the items you have and does not install new ones. When the list of new items changes, it prints one line: `[SkillSync] 3 new team skills (deploy-guard, pdf-tables, standup): run skillsync new`. `skillsync link --auto` changes this back. `skillsync status` shows which mode is on.

The prompt waits for the hook. If the shared repo does not answer in 10 seconds, the hook stops and your prompt continues.

## Security

A shared skill is a set of instructions that Claude follows on your machine, and it can include scripts. A person who can push to the shared repo can influence the Claude Code sessions of everyone who pulls. Give push access only to people you trust with that. Use branch protection and `push --pr` if you want a review of each change.

SkillSync refuses:

- names that point outside `~/.claude`, and names with control characters
- symbolic links in a skill, and in the repo paths that SkillSync writes
- JavaScript in frontmatter
- subagents with `hooks`, `mcpServers`, or a `permissionMode` other than `default`, `manual` or `plan`, because these run commands or skip permission prompts

`pull` installs a skill with `hooks` and warns you.

### Repo policy

`skillsync.policy.json` in the root of the shared repo limits the tools of shared subagents. `push`, `pull`, the hook and CI mode apply it.

```json
{
  "agents": {
    "allowedTools": ["Read", "Grep", "Glob", "Bash(git *)", "mcp__github__*"],
    "deniedTools": ["mcp__prod-*"],
    "allowFields": []
  }
}
```

- `*` matches any characters. `Bash(git status)` matches `Bash` and `Bash(git *)`.
- `deniedTools` refuses a tool. When `allowedTools` is set, each tool must match it.
- With `allowedTools` or `deniedTools`, a subagent must have a `tools` list. Without the list it gets every tool.
- `allowFields` permits `hooks`, `mcpServers` or `permissionMode`.

A person who can push can also change the policy. Protect the file with CODEOWNERS.

## What is shared

A skill is a folder in `~/.claude/skills/`. SkillSync shares all files in it, except `.git`, `node_modules`, `.DS_Store` and files that a `.gitignore` in the skill excludes. Put secrets such as `.env` in that `.gitignore`. An update keeps these files on your machine. A skill needs a `SKILL.md` with a `description`.

A subagent is a file `~/.claude/agents/<name>.md`. The `name` in the frontmatter must be the same as the file name. SkillSync does not read subfolders of `agents/`.

The shared repo contains `skills/`, `agents/`, and three generated files: `registry.json` (version, author, date and checksum of each item), `README.md` and `.claude-plugin/marketplace.json`.

## Search

`skillsync search` finds items by words and by meaning. The first search downloads a model of about 25 MB. After that, search works offline. The index is in `~/.skillsync/search-cache.json`.

## CI mode

`skillsync pull --ci` installs skills and subagents in a pipeline. It is read-only and does not use `~/.skillsync`.

```yaml
- name: Fetch team skills and subagents
  env:
    CI: "true"
    SKILLSYNC_REPO: ${{ secrets.SKILLSYNC_REPO }}
    SKILLSYNC_TOKEN: ${{ secrets.SKILLSYNC_READ_TOKEN }}
    SKILLSYNC_ONLY: my-skill,another-skill,agent:my-reviewer
  run: npx skillsync-team@3.5.0 pull --ci --ref v1.4.0
```

Use `npx skillsync-team`, not `npx skillsync`. On npm, `skillsync` is a different package.

| Variable | Description |
|----------|-------------|
| `SKILLSYNC_REPO` | URL of the shared repo (required) |
| `SKILLSYNC_TOKEN` | Read-only token for an HTTPS repo. Not necessary for public repos and SSH |
| `SKILLSYNC_TOKEN_USER` | User name for the token. Default `x-access-token` (GitHub). For a GitLab deploy token, set its user name |
| `SKILLSYNC_ONLY` | Comma list of items. Default: all |

- CI mode is on with `--ci`, or when `CI` is `true`, `1` or `yes`. Commands that write exit with code 1 in CI mode.
- `--ref <sha|tag|branch>` gets that version. Use a full commit SHA or a tag for reproducible runs.
- `--into <dir>` writes into `<dir>/skills` and `<dir>/agents` instead of `~/.claude`. Each installed item is replaced completely.
- Before it writes anything, it exits with an error if the repo cannot be read, an item is missing, contains a symbolic link, does not match its checksum, or breaks the repo policy.
- The token goes to Git in an environment variable. It is not in the command line, in `.git/config` or in the output.

Give the pipeline a token that can only read the repo. That is the real protection. The refusal in the CLI is a second layer.

## Tab completion

```bash
echo 'eval "$(skillsync completion zsh)"' >> ~/.zshrc      # zsh
echo 'eval "$(skillsync completion bash)"' >> ~/.bashrc    # bash
skillsync completion fish > ~/.config/fish/completions/skillsync.fish
```

## Files on your machine

| Path in `~/.skillsync/` | Content |
|---|---|
| `config.json` | Repo URL, your name, your `ignore`, `excludeSkills` and `unsubscribed` lists, and the last commit you looked at (`lastLook`) |
| `repo/` | Clone of the shared repo. SkillSync manages it. Edit skills in `~/.claude/skills/`, not here |
| `backups/` | Copies made before a merge or a replacement. SkillSync does not delete them |
| `archive/`, `archive-agents/` | Archived items |

`excludeSkills` in `config.json` is a stronger `ignore`: `push` refuses these items unless you add `--force`.

## License

MIT. See [CHANGELOG.md](CHANGELOG.md) for the changes per version.
