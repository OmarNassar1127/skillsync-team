#!/bin/bash
# Push-time merge and the search action menu.
#   bash tests/merge.sh
# Throwaway HOMEs and a local bare repo; never touches the real ~/.claude.
set -u
SRC="$(cd "$(dirname "$0")/.." && pwd)"
BIN="node $SRC/bin/skillsync.js"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export HOME="$T"   # a line that forgets HOME= must not reach the real one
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
F() { echo "$T/$1/.claude/skills/alpha/SKILL.md"; }
REPO="$T/alice/.skillsync/repo/skills/alpha/SKILL.md"
# Interactive push through a pty. $2 = keys for the "How do you want to push" menu,
# optional $3 = keys for the "Push the merged ..." confirmation after a clean merge.
ipush() {
  {
    echo 'set timeout 30'
    echo 'spawn {*}$env(SS) push alpha'
    echo 'expect "Skip this one"'
    echo 'sleep 1'
    echo 'send -- [subst -nocommands -novariables $env(KEYS)]'
    if [ -n "${3:-}" ]; then
      echo 'expect "Stop here"'
      echo 'sleep 1'
      echo 'send -- [subst -nocommands -novariables $env(KEYS2)]'
    fi
    echo 'expect eof'
  } > "$T/ipush.exp"
  HOME="$T/$1" CI= SS="$BIN" KEYS="$2" KEYS2="${3:-}" expect "$T/ipush.exp" > "$T/ipush.log" 2>&1
}
repo_has() { (cd "$T/alice/.skillsync/repo" && git pull -q 2>/dev/null); grep -q "$1" "$REPO"; }
DOWN='\033[B'

mkhome alice; mkhome bob
ss alice init "$URL" --author alice
mkdir -p "$T/alice/.claude/skills/alpha"
printf -- '---\nname: alpha\ndescription: Alpha skill\nversion: 1.0.0\n---\nline A\nline B\nline C\n' > "$(F alice)"
echo "extra file" > "$T/alice/.claude/skills/alpha/extra.md"
ss alice push alpha
ss bob init "$URL" --author bob
ss bob pull --all

echo "1. Teammate changed it: no silent overwrite"
sed -i '' 's/line A/line A by alice/' "$(F alice)"; rm "$T/alice/.claude/skills/alpha/extra.md"; ss alice push alpha
check "alice's own follow-up push needs no prompt" '[ $CODE -eq 0 ]'
check "a file deleted locally is deleted in the repo" '[ ! -e "$T/alice/.skillsync/repo/skills/alpha/extra.md" ]'
sed -i '' 's/line C/line C by bob/' "$(F bob)"
ss bob push alpha
check "non-interactive push refuses" '[ $CODE -ne 0 ] && grep -q "changed by alice" <<<"$OUT"'

echo "2. Clean three-way merge, confirmed"
ipush bob '\r' '\r'
ss alice pull --all
check "merged file has both edits" 'grep -q "line A by alice" "$(F alice)" && grep -q "line C by bob" "$(F alice)"'
check "version bumped past alice's" 'grep -q "version: 1.0.2" "$(F alice)"'
check "their deletion carried into the merge" '[ ! -e "$T/bob/.claude/skills/alpha/extra.md" ]'
check "merged result was shown before pushing" 'grep -q "Merged result compared with theirs" "$T/ipush.log"'

echo "3. Clean merge, then Stop here"
sed -i '' 's/line A by alice/line A again/' "$(F alice)"; ss alice push alpha
echo "bob tail" >> "$(F bob)"
ipush bob '\r' "$DOWN\\r"
check "stop keeps the merge local only" 'grep -q "line A again" "$(F bob)" && ! repo_has "bob tail"'
ss bob push alpha
check "next push goes through without a prompt" '[ $CODE -eq 0 ] && repo_has "bob tail"'

echo "4. Conflict, resolve by hand, push"
ss alice pull --all
sed -i '' 's/line B/line B alice/' "$(F alice)"; ss alice push alpha
sed -i '' 's/line B/line B bob/' "$(F bob)"
ipush bob '\r'
check "conflict markers written locally" 'grep -q "^<<<<<<< yours" "$(F bob)"'
check "nothing pushed" '! repo_has "<<<<<<<"'
ss bob push alpha
check "push refuses files with markers" '[ $CODE -ne 0 ] && grep -q "conflict markers" <<<"$OUT"'
sed -i '' '/^<<<<<<< yours/d' "$(F bob)"
ss bob push alpha
check "a lone >>>>>>> theirs line is still caught" '[ $CODE -ne 0 ] && grep -q "conflict markers" <<<"$OUT"'
sed -i '' -e '/^=======/d' -e '/^>>>>>>> theirs/d' -e '/^line B alice$/d' "$(F bob)"
ss bob push alpha
check "resolved file pushes without re-prompting" '[ $CODE -eq 0 ] && repo_has "line B bob"'
check "a backup exists" 'ls "$T/bob/.skillsync/backups" | grep -q alpha'

echo "5. Binary file changed on both sides"
ss alice pull --all
printf 'A\0alice' > "$T/alice/.claude/skills/alpha/data.bin"; ss alice push alpha
ss bob pull --all
printf 'A\0alice2' > "$T/alice/.claude/skills/alpha/data.bin"; ss alice push alpha
printf 'A\0bob' > "$T/bob/.claude/skills/alpha/data.bin"
ipush bob '\r' '\r'
check "binary: no crash, kept yours, warned" 'grep -q "Binary files changed on both sides" "$T/ipush.log" && grep -q "bob" "$T/bob/.claude/skills/alpha/data.bin"'

echo "6. Skip and --overwrite"
ss alice pull --all
sed -i '' 's/line C by bob/line C alice/' "$(F alice)"; ss alice push alpha
printf -- '---\nname: alpha\ndescription: Alpha skill\nversion: 1.0.3\n---\nbob wins\n' > "$(F bob)"
ipush bob "$DOWN$DOWN$DOWN$DOWN\\r"
check "skip leaves the repo alone" '! repo_has "bob wins"'
ss bob push alpha --overwrite
check "--overwrite pushes" '[ $CODE -eq 0 ] && repo_has "bob wins"'

echo "7. No recorded base (pre-3.3 config): version heuristic"
ss alice pull --all
sed -i '' 's/bob wins/alice later/' "$(F alice)"; ss alice push alpha
node -e 'const f=process.argv[1];const c=require(f);delete c.bases;require("fs").writeFileSync(f,JSON.stringify(c))' "$T/bob/.skillsync/config.json"
echo "bob extra" >> "$(F bob)"
ss bob push alpha
check "divergence still detected" '[ $CODE -ne 0 ] && grep -q "changed by alice" <<<"$OUT"'
ss bob pull -s alpha
node -e 'const f=process.argv[1];const c=require(f);delete c.bases;require("fs").writeFileSync(f,JSON.stringify(c))' "$T/bob/.skillsync/config.json"
sed -i '' 's/alice later/alice later, bob edit/' "$(F bob)"
ss bob push alpha
check "guessed base + other pusher still prompts (--bump none case)" '[ $CODE -ne 0 ] && grep -q "changed by alice" <<<"$OUT"'

echo "8. search -> select -> action menu"
cat > "$T/search.exp" <<'EOF'
set timeout 90
spawn {*}$env(SS) search
expect "Find a skill"
sleep 1
send "alpha"
sleep 3
send "\r"
expect "Cancel"
sleep 1
send "\033\[B\033\[B\033\[B\r"
expect eof
EOF
OUT="$(HOME="$T/bob" CI= SS="$BIN" expect "$T/search.exp" 2>&1)"
check "menu offers push, pull and diff" 'grep -q "Push my local copy" <<<"$OUT" && grep -q "Pull the shared version" <<<"$OUT" && grep -q "Show diff" <<<"$OUT"'

mkdir -p "$T/bob/.claude/skills/gammaray"
printf -- '---\nname: gammaray\ndescription: Never shared\n---\nx\n' > "$T/bob/.claude/skills/gammaray/SKILL.md"
cat > "$T/search2.exp" <<'EOF'
set timeout 90
spawn {*}$env(SS) search gammaray
expect "Matches for"
sleep 1
send "\r"
expect "Cancel"
sleep 1
send "\r"
expect eof
EOF
OUT="$(HOME="$T/bob" CI= SS="$BIN" expect "$T/search2.exp" 2>&1)"
check "search with a query: menu; an unshared local skill can be pushed" 'grep -q "not shared" <<<"$OUT" && grep -q "Push (share it" <<<"$OUT" && grep -q "Pushed 1 skill" <<<"$OUT"'

echo
echo "$PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]
