#!/bin/bash
# `skillsync link --ask`: the hook updates what you have, and names new items instead of installing them.
#   bash tests/ask.sh [path-to-checkout]
# Throwaway HOMEs and a local bare repo; never touches the real ~/.claude. The menu runs in a
# pty (expect).
T="$(cd "$(mktemp -d)" && pwd -P)"
export HOME="$T"   # a line that forgets HOME= must not reach the real one
trap 'rm -rf "$T"' EXIT
set -u
SRC="$(cd "${1:-$(dirname "$0")/..}" && pwd)"
BIN="node $SRC/bin/skillsync.js"
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  ok    $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL  $1"; [ -n "${2:-}" ] && echo "$2" | tail -25 | cut -c1-220 | sed 's/^/        /'; }
check() { if eval "$2" 2>/dev/null; then ok "$1"; else bad "$1" "${OUT:-}"; fi; }

mkhome() {
  mkdir -p "$T/$1"
  printf '[user]\n\tname = %s\n\temail = %s@example.com\n[init]\n\tdefaultBranch = main\n' "$1" "$1" > "$T/$1/.gitconfig"
}
ss() { local h="$1"; shift; OUT="$(HOME="$T/$h" CI= $BIN "$@" < /dev/null 2>&1)"; CODE=$?; }
# The installed hook, as Claude Code runs it, without the wait of an hour.
hook() { rm -f "$T/$1/.skillsync/.pull-lock"; OUT="$(HOME="$T/$1" CI= bash "$T/$1/.claude/hooks/skillsync-auto-pull.sh" < /dev/null 2>&1)"; }
D() { echo "$T/$1/.claude/skills/$2"; }
S() { echo "$T/$1/.claude/skills/$2/SKILL.md"; }
mkskill() { # home name [extra frontmatter]
  mkdir -p "$(D "$1" "$2")"
  printf -- '---\nname: %s\ndescription: %s does the %s job. Use it when you need that.\nversion: 1.0.0\n%b---\nx\n' "$2" "$2" "$2" "${3:-}" > "$(S "$1" "$2")"
}
share() { for s in "$@"; do mkskill alice "$s"; ss alice push "$s"; done; }
edit() { echo "$2" >> "$(S alice "$1")"; ss alice push "$1"; }
unshare() { OUT="$(echo y | HOME="$T/alice" CI= $BIN remove "$1" 2>&1)"; }
cfg() { node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1]+"/.skillsync/config.json"));process.exit((new Function("c","return "+process.argv[2]))(c)?0:1)' "$T/bob" "$1"; }
says() { grep -qxF "[SkillSync] $1" <<<"$OUT"; }
silent() { [ -z "$OUT" ]; }

git init -q --bare -b main "$T/remote.git"; URL="file://$T/remote.git"
mkhome alice; mkhome bob
ss alice init "$URL" --author alice; ss bob init "$URL" --author bob

echo "1. The default stays as it is"
share release-notes
ss bob status
check "status: off before link" 'grep -q "Auto-sync: off" <<<"$OUT"'
ss bob link; check "link names the other mode" '[ $CODE -eq 0 ] && grep -q "hook installed" <<<"$OUT" && grep -q "link --ask" <<<"$OUT"'
hook bob
check "the hook installs a new skill" '[ -f "$(S bob release-notes)" ] && says "alice shared release-notes 1.0.0 (new)"'
check "and writes nothing about waiting items in the config" 'cfg "!(\"announced\" in c)"'
ss bob status
check "status: on, new items are installed" 'grep -q "Auto-sync: on, new items are installed" <<<"$OUT"'

echo "2. link --ask on an installed hook"
ss bob link --ask
check "it applies the option" '[ $CODE -eq 0 ] && cfg "c.askNew===true" && grep -q "skillsync new" <<<"$OUT" && grep -q "link --auto" <<<"$OUT"'
check "the hook is installed once" '[ "$(grep -c skillsync-auto-pull "$T/bob/.claude/settings.json")" = 1 ]'
ss bob status
check "status: on, new items wait" 'grep -q "Auto-sync: on, new items wait for skillsync new" <<<"$OUT"'
hook bob; check "nothing waits: no line" 'silent'

echo "3. What the hook does and says"
share standup deploy-guard pdf-tables; edit release-notes "second line"
hook bob
check "an item you have is updated" 'grep -q "second line" "$(S bob release-notes)" && says "alice updated release-notes 1.0.0 → 1.0.1"'
check "new ones are not installed" '[ "$(ls "$T/bob/.claude/skills")" = release-notes ]'
check "one line names them" 'says "3 new team skills (deploy-guard, pdf-tables, standup): run skillsync new" && [ "$(grep -c "new team" <<<"$OUT")" = 1 ]'
hook bob; check "the next run says nothing" 'silent'
edit standup "more"; hook bob; check "nor does a new version of a waiting item" 'silent'
echo "my line" >> "$(S bob release-notes)"; edit release-notes "third line"; hook bob
check "your own edits are kept, with the same message as before" 'grep -q "my line" "$(S bob release-notes)" && says "not updated (you have local edits): release-notes. Run skillsync push or skillsync pull."'
ss bob pull -s release-notes
ss bob status; check "status lists them as available" 'grep -q "deploy-guard/" <<<"$OUT" && grep -q "standup/" <<<"$OUT"'

echo "4. skillsync new"
OUT="$(HOME="$T/bob" CI= $BIN new --json < /dev/null 2>/dev/null | node -p 'JSON.parse(require("fs").readFileSync(0)).new.map(i=>i.name).sort().join()')"
check "shows the same items the first time" '[ "$OUT" = deploy-guard,pdf-tables,standup ]'
hook bob; check "looking without choosing changes nothing" 'silent && [ ! -e "$(D bob standup)" ]'
OUT="$(HOME="$T/bob" CI= SS="$BIN" TERM=xterm-256color expect 2>&1 <<'X'
set timeout 30
set stty_init {rows 40 columns 120}
spawn {*}$env(SS) new
expect "space"
sleep 0.4; send " "
sleep 0.4; send "\r"
expect eof
X
)"
check "one ticked, two turned down" '[ "$(ls "$T/bob/.claude/skills" | wc -l | tr -d " ")" = 2 ] && cfg "c.unsubscribed.length===2"'
hook bob; check "the ones you turned down do not wait" 'silent && cfg "c.announced.length===0"'
share api-errors; hook bob
check "the next new one does" 'says "1 new team skill (api-errors): run skillsync new"'
BACK="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).unsubscribed[0]' "$T/bob/.skillsync/config.json")"
ss bob subscribe "$BACK"; hook bob
check "subscribe makes one wait again" 'grep -q "2 new team skills (.*$BACK" <<<"$OUT" && [ ! -e "$(D bob "$BACK")" ]'

echo "5. Removed and renamed"
ss bob subscribe --remove "$BACK"; hook bob
unshare api-errors; hook bob
check "a removed item does not wait any more" 'silent && cfg "c.announced.length===0"'
ss alice push api-errors; hook bob
check "shared again: named again" 'says "1 new team skill (api-errors): run skillsync new"'
unshare api-errors; mv "$(D alice api-errors)" "$(D alice api-codes)"; sed -i.bak 's/^name: .*/name: api-codes/' "$(S alice api-codes)"; rm "$(S alice api-codes).bak"; ss alice push api-codes; hook bob
check "renamed: only the new name waits" 'says "1 new team skill (api-codes): run skillsync new"'

echo "6. Held items keep their own message"
mkskill alice hooked 'hooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: ./guard.sh\n'; ss alice push hooked
mkdir -p "$T/alice/.claude/agents"
printf -- '---\nname: reviewer\ndescription: Reviews code for the team\ntools: Read\n---\nx\n' > "$T/alice/.claude/agents/reviewer.md"; ss alice push agent:reviewer
(cd "$T/alice/.skillsync/repo" && git pull -q
  printf -- '---\nname: wild\ndescription: Works on its own\ntools: Bash\npermissionMode: bypassPermissions\n---\nx\n' > agents/wild.md
  mkdir -p skills/leak && ln -s /etc/hosts skills/leak/SKILL.md
  node -e 'const f="./registry.json",r=require(f);const e=n=>({name:n,description:"d",skillVersion:"1.0.0",pushedBy:"x"});r.agents.wild=e("wild");for(const n of ["leak","../../evil"])r.skills[n]=e(n);require("fs").writeFileSync(f,JSON.stringify(r))'
  git add -A; HOME="$T/alice" git commit -qm odd; HOME="$T/alice" git push -q)
hook bob
check "hooks, repo policy and links: as before" 'grep -q "held hooked: it sets hooks" <<<"$OUT" && grep -q "skipped agent:wild: permissionMode" <<<"$OUT" && grep -q "skipped leak: .*symbolic link" <<<"$OUT"'
check "and they are not counted" 'says "2 new team items (agent:reviewer, api-codes): run skillsync new" && ! grep -q evil <<<"$OUT"'
hook bob; check "the line about new items is not repeated next to them" 'grep -q "held hooked" <<<"$OUT" && ! grep -q "new team" <<<"$OUT"'
(cd "$T/alice/.skillsync/repo" && git rm -rqf agents/wild.md skills/leak skills/hooked && node -e 'const f="./registry.json",r=require(f);delete r.agents.wild;for(const n of ["leak","../../evil","hooked"])delete r.skills[n];require("fs").writeFileSync(f,JSON.stringify(r))'
  git add -A; HOME="$T/alice" git commit -qm clean; HOME="$T/alice" git push -q)

echo "7. A long list, and pull --all"
share a1 a2 a3 a4 a5 a6; hook bob
check "five names, then a number" 'says "8 new team items (a1, a2, a3, a4, a5 and 3 more): run skillsync new"'
ss bob pull --all
check "pull --all installs them" '[ -f "$(S bob a6)" ] && [ -f "$(S bob api-codes)" ] && [ -f "$T/bob/.claude/agents/reviewer.md" ]'
hook bob; check "nothing waits after that" 'silent && cfg "c.announced.length===0"'

echo "8. Changing the mode"
share later; hook bob
ss bob link; check "link without an option keeps the mode" 'grep -q "already installed" <<<"$OUT" && cfg "c.askNew===true"'
ss bob unlink; ss bob status; check "status after unlink" 'grep -q "Auto-sync: off" <<<"$OUT"'
ss bob link; check "unlink and link keep it, and link says so" 'cfg "c.askNew===true" && grep -q "link --auto" <<<"$OUT"'
ss bob link --ask --auto; check "both options: refused" '[ $CODE -ne 0 ] && cfg "c.askNew===true"'
node -e 'const f=process.argv[1],c=JSON.parse(require("fs").readFileSync(f));c.announced="broken";require("fs").writeFileSync(f,JSON.stringify(c))' "$T/bob/.skillsync/config.json"
hook bob; check "a damaged list in the config: said once more" 'says "1 new team skill (later): run skillsync new"'
ss bob link --auto; check "link --auto" '[ $CODE -eq 0 ] && cfg "c.askNew===false" && grep -q "link --ask" <<<"$OUT"'
hook bob; check "the next run installs what was waiting" '[ -f "$(S bob later)" ] && says "alice shared later 1.0.0 (new)" && ! grep -q "new team" <<<"$OUT"'
check "what you turned down stays out" 'cfg "c.unsubscribed.length===2" && ! ls "$T/bob/.claude/skills" | grep -qx "$BACK"'

echo "9. Two sessions"
share during
git -C "$T/bob/.skillsync/repo" config remote.origin.uploadpack "sleep 3; git-upload-pack"
rm -f "$T/bob/.skillsync/.pull-lock"
HOME="$T/bob" CI= bash "$T/bob/.claude/hooks/skillsync-auto-pull.sh" < /dev/null > "$T/slow.out" 2>&1 & P=$!
sleep 1.5; ss bob link --ask; wait $P; OUT="$(cat "$T/slow.out")"
check "link --ask while the hook gets the repo applies to that run" '[ ! -e "$(D bob during)" ] && says "1 new team skill (during): run skillsync new"'
check "and both are saved" 'cfg "c.askNew===true && c.announced.join()===\"during\""'
git -C "$T/bob/.skillsync/repo" config --unset remote.origin.uploadpack
cat > "$T/save.mjs" <<X
import { updateConfig, readConfig } from '$SRC/src/lib/config.js';
let lost = 0;
for (let i = 1; i <= 200; i++) { await updateConfig({ [process.argv[2]]: i }); if ((await readConfig())[process.argv[2]] !== i) lost++; }
console.log(lost);
X
HOME="$T/bob" node "$T/save.mjs" one > "$T/lost1" 2>&1 & HOME="$T/bob" node "$T/save.mjs" two > "$T/lost2" 2>&1; wait
OUT="lost: $(cat "$T/lost1") and $(cat "$T/lost2") of 200"
check "two sessions that save at the same moment keep both changes" '[ "$OUT" = "lost: 0 and 0 of 200" ]'
touch "$T/bob/.skillsync/config.json.lock"; ss bob link --ask
check "a lock left by a killed process does not block" '[ $CODE -eq 0 ] && cfg "c.askNew===true" && [ ! -e "$T/bob/.skillsync/config.json.lock" ]'

echo "10. Another shared repo"
git init -q --bare -b main "$T/second.git"; mkhome carol; ss carol init "file://$T/second.git" --author carol; mkskill carol elsewhere; ss carol push elsewhere
ss bob init "file://$T/second.git"; hook bob
check "init with another repo keeps the mode" '[ ! -e "$(D bob elsewhere)" ] && says "1 new team skill (elsewhere): run skillsync new"'

echo
echo "$PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]
