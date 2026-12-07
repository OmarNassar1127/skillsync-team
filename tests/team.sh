#!/bin/bash
# 3.3 team fixes and features: auto-sync hook, init, push races, push --all/--new,
# remove, pull deletions, marketplace, subscribe, log/rollback, push --pr, archive, search.
#   bash tests/team.sh
# Throwaway HOMEs and a local bare repo; never touches the real ~/.claude.
set -u
SRC="$(cd "$(dirname "$0")/.." && pwd)"
BIN="node $SRC/bin/skillsync.js"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  ok    $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL  $1"; [ -n "${2:-}" ] && echo "$2" | sed 's/^/        /'; }
check() { if eval "$2"; then ok "$1"; else bad "$1" "${OUT:-}"; fi; }

git init -q --bare -b main "$T/remote.git"
URL="file://$T/remote.git"
mkhome() {
  mkdir -p "$T/$1"
  printf '[user]\n\tname = %s\n\temail = %s@example.com\n[init]\n\tdefaultBranch = main\n' "$1" "$1" > "$T/$1/.gitconfig"
}
ss() { local h="$1"; shift; OUT="$(HOME="$T/$h" CI= $BIN "$@" < /dev/null 2>&1)"; CODE=$?; }
mkskill() { # home name body
  mkdir -p "$T/$1/.claude/skills/$2"
  printf -- '---\nname: %s\ndescription: %s skill does the %s thing\nversion: 1.0.0\n---\n%s\n' "$2" "$2" "$2" "$3" > "$T/$1/.claude/skills/$2/SKILL.md"
}
S() { echo "$T/$1/.claude/skills/$2/SKILL.md"; }
hook() { rm -f "$T/$1/.skillsync/.pull-lock"; OUT="$(HOME="$T/$1" bash "$T/$1/.claude/hooks/skillsync-auto-pull.sh" 2>&1)"; }
RREPO="$T/remote-view"

mkhome alice; mkhome bob
ss alice init "$URL" --author alice
mkskill alice alpha "v1 body"
mkdir -p "$T/alice/.claude/skills/alpha/ref"; echo "old ref" > "$T/alice/.claude/skills/alpha/ref/extra.md"
ss alice push alpha

echo "1. init makes no commit (read-only members)"
ss bob init "$URL" --author bob
check "bob's clone is not ahead of the remote" '[ "$(git -C "$T/bob/.skillsync/repo" rev-list --count @{u}..HEAD)" = "0" ]'

echo "2. Auto-sync hook"
ss bob link
hook bob
check "hook installs a new shared skill and says who shared it" '[ -f "$(S bob alpha)" ] && grep -q "alice shared alpha 1.0.0" <<<"$OUT"'
echo "v2 body" >> "$(S alice alpha)"; ss alice push alpha
hook bob
check "hook reports the update with versions" 'grep -q "alice updated alpha 1.0.0 → 1.0.1" <<<"$OUT" && grep -q "v2 body" "$(S bob alpha)"'
echo "bob after hook" >> "$(S bob alpha)"
ss bob push alpha
check "push after a hook update is not flagged as divergent" '[ $CODE -eq 0 ]'
ss alice pull --all
echo "bob local edit" >> "$(S bob alpha)"
echo "v3 body" >> "$(S alice alpha)"; ss alice push alpha
hook bob
check "hook keeps an unpushed local edit" 'grep -q "bob local edit" "$(S bob alpha)" && grep -q "local edits" <<<"$OUT"'
ss bob pull --all
check "pull keeps it too, merged with alice's update (since 3.3.2)" 'grep -q "bob local edit" "$(S bob alpha)" && grep -q "Merged alpha" <<<"$OUT"'
ss bob pull -s alpha
echo '{"agents":{"allowedTools":["Read"]}}' > "$T/alice/.skillsync/repo/skillsync.policy.json"
mkdir -p "$T/alice/.skillsync/repo/agents"
printf -- '---\nname: sneaky\ndescription: x\ntools: Bash\n"hooks": {}\n---\nx\n' > "$T/alice/.skillsync/repo/agents/sneaky.md"
node -e 'const f=process.argv[1];const r=require(f);r.agents={sneaky:{name:"sneaky",description:"x",skillVersion:"1.0.0",pushedBy:"alice",checksum:"x"}};require("fs").writeFileSync(f,JSON.stringify(r,null,2))' "$T/alice/.skillsync/repo/registry.json"
git -C "$T/alice/.skillsync/repo" add -A >/dev/null; git -C "$T/alice/.skillsync/repo" commit -qm "hand-committed agent"; git -C "$T/alice/.skillsync/repo" push -q
hook bob
check "hook refuses an agent that breaks the policy" '[ ! -f "$T/bob/.claude/agents/sneaky.md" ] && grep -q "skipped agent:sneaky" <<<"$OUT"'

echo "old rsync --delete hook" > "$T/bob/.claude/hooks/skillsync-auto-pull.sh"
ss bob list
check "an old hook script is upgraded by the next command" 'grep -q "hook-pull" "$T/bob/.claude/hooks/skillsync-auto-pull.sh"'

echo "3. Pull deletes files removed upstream"
ss alice pull --all
rm -r "$T/alice/.claude/skills/alpha/ref"; echo "v4" >> "$(S alice alpha)"; ss alice push alpha
ss bob pull --all
check "file removed upstream is removed locally" '[ ! -e "$T/bob/.claude/skills/alpha/ref/extra.md" ]'

echo "4. push --all / --new"
mkskill bob private-notes "secret"
echo "bob change" >> "$(S bob alpha)"
ss bob push --all
check "--all pushes shared items, leaves never-shared ones out" '[ $CODE -eq 0 ] && grep -q "private-notes" <<<"$OUT" && [ ! -d "$T/bob/.skillsync/repo/skills/private-notes" ]'
ss bob push --all --new
check "--all --new publishes them" '[ -d "$T/bob/.skillsync/repo/skills/private-notes" ]'

echo "5. remove reads the registry after pulling"
mkskill alice gamma "g"; ss alice push gamma
OUT="$(echo y | HOME="$T/bob" CI= $BIN remove private-notes 2>&1)"
check "teammate's newly pushed gamma survives bob's remove" 'git -C "$T/bob/.skillsync/repo" show HEAD:registry.json | grep -q "\"gamma\"" && ! git -C "$T/bob/.skillsync/repo" show HEAD:registry.json | grep -q "private-notes"'

echo "6. Leftover commits are pushed"
ss bob pull --all
git -C "$T/bob/.skillsync/repo" commit -q --allow-empty -m "stranded"
ss bob push alpha
check "push sends commits stranded by an earlier failure" 'grep -q "left over" <<<"$OUT" && [ "$(git -C "$T/bob/.skillsync/repo" rev-list --count @{u}..HEAD)" = "0" ]'

echo "7. Lost push race: replay and retry"
ss alice pull --all; ss bob pull --all
echo "alice race" >> "$(S alice gamma)"; ss alice push gamma
( cd "$T/bob/.skillsync/repo" && node -e 'const f="registry.json";const r=require("./"+f);r.lastUpdated=new Date().toISOString();require("fs").writeFileSync(f,JSON.stringify(r,null,2))' && echo hi > skills/alpha/race.md )
OUT="$(cd "$T/bob" && HOME="$T/bob" node --input-type=module -e "const g=await import('$SRC/src/lib/git.js');console.log(JSON.stringify(await g.commitAndPush('race test')))" 2>&1)"
git clone -q "$URL" "$RREPO"
check "rejected push is replayed on top and lands" 'grep -q "\"pushed\":true" <<<"$OUT" && [ -f "$RREPO/skills/alpha/race.md" ] && grep -q "alice race" "$RREPO/skills/gamma/SKILL.md"'

echo "8. Plugin marketplace manifest"
check "marketplace.json at repo root, plugin at ./" 'node -e "const m=require(\"$RREPO/.claude-plugin/marketplace.json\");process.exit(m.plugins[0].source===\"./\"&&m.name===\"remote\"&&m.owner.name?0:1)"'
check "registry no longer stores embeddings" '! grep -q descriptionEmbedding "$RREPO/registry.json"'

echo "9. subscribe"
ss bob subscribe --remove gamma
ss alice pull --all; echo "alice again" >> "$(S alice gamma)"; ss alice push gamma
ss bob pull --all
check "pull skips an unsubscribed item" '! grep -q "alice again" "$(S bob gamma)" && grep -q "unsubscribed" <<<"$OUT"'
hook bob
check "hook skips it too" '! grep -q "alice again" "$(S bob gamma)"'
ss bob subscribe gamma; ss bob pull --all
check "re-subscribing brings updates back" 'grep -q "alice again" "$(S bob gamma)"'

echo "10. log and rollback"
ss bob log alpha
check "log lists versions" 'grep -q "v1.0.0" <<<"$OUT" && grep -q "v1.0.1" <<<"$OUT"'
ss bob rollback alpha 1.0.0
check "rollback restores the old content locally" '[ $CODE -eq 0 ] && ! grep -q "v2 body" "$(S bob alpha)" && grep -q "v1 body" "$(S bob alpha)"'
CUR="$(node -e "console.log(require('$T/bob/.skillsync/repo/registry.json').skills.alpha.skillVersion)")"
ss bob push alpha
check "pushing the rollback bumps past the current version" '[ $CODE -eq 0 ] && ! grep -q "version: $CUR\$" "$(S bob alpha)"'

echo "11. push --pr"
echo "pr change" >> "$(S bob gamma)"
ss bob push gamma --pr
BR="$(git ls-remote --heads "$URL" 'skillsync/*' | awk '{print $2}' | head -1)"
check "branch pushed, default branch untouched" '[ -n "$BR" ] && (cd "$RREPO" && git pull -q) && ! grep -q "pr change" "$RREPO/skills/gamma/SKILL.md"'
check "clone is back on main and clean" '[ "$(git -C "$T/bob/.skillsync/repo" rev-parse --abbrev-ref HEAD)" = "main" ] && [ -z "$(git -C "$T/bob/.skillsync/repo" status --porcelain)" ]'

echo "12. archive is local"
ss alice archive gamma
check "archived skill stays in the shared repo" '(cd "$RREPO" && git pull -q) && [ -d "$RREPO/skills/gamma" ]'
ss alice pull --all
check "pull does not reinstall it" '[ ! -d "$T/alice/.claude/skills/gamma" ]'
ss alice unarchive gamma
check "unarchive re-subscribes" '! node -e "process.exit((require(\"$T/alice/.skillsync/config.json\").unsubscribed||[]).includes(\"gamma\")?0:1)"'

echo "13. search ranks by words"
ss bob search "gamma thing"
check "multi-word query finds the skill" 'grep -q "gamma" <<<"$OUT"'
mkdir -p "$T/bob/.claude/skills/release-checklist"
printf -- '---\nname: release-checklist\ndescription: Steps to ship a new version to production servers\n---\nx\n' > "$T/bob/.claude/skills/release-checklist/SKILL.md"
ss bob search "deploy stuff"
check "semantic match without shared words" 'grep -q "release-checklist.*\[sem\]" <<<"$OUT"'
check "embeddings cached locally, shared repo stays clean" '[ -s "$T/bob/.skillsync/search-cache.json" ] && [ -z "$(git -C "$T/bob/.skillsync/repo" status --porcelain)" ]'

echo
echo "$PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]
