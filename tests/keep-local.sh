#!/bin/bash
# `skillsync pull` never overwrites edits you have not pushed (7 Dec 2026: a Claude session's pull
# replaced four skills another session had just updated, keeping only a backup).
#   bash tests/keep-local.sh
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

mkhome alice; mkhome bob
ss alice init "$URL" --author alice
mkdir -p "$T/alice/.claude/skills/alpha"
printf -- '---\nname: alpha\ndescription: Alpha skill for the keep-local test\nversion: 1.0.0\n---\nline A\nline A2\nline A3\nline B\nline B2\nline B3\nline C\n' > "$(F alice)"
ss alice push alpha
ss bob init "$URL" --author bob
ss bob pull --all

echo "1. Only you changed it: a pull keeps your copy"
sed -i '' 's/^line B$/line B by bob/' "$(F bob)"
ss bob pull
check "pull keeps bob's unpushed edit" 'grep -q "^line B by bob$" "$(F bob)"'
check "and says to push it" 'grep -q "Kept alpha" <<<"$OUT" && grep -q "skillsync push alpha" <<<"$OUT"'
ss bob pull --all
check "pull --all keeps it too" 'grep -q "^line B by bob$" "$(F bob)"'

echo "2. Both changed other lines: a pull merges, nothing is lost"
sed -i '' 's/^line A$/line A by alice/' "$(F alice)"; ss alice push alpha
ss bob pull
check "bob has alice's line and his own, no conflict" 'grep -q "^line A by alice$" "$(F bob)" && grep -q "^line B by bob$" "$(F bob)" && ! grep -q "<<<<<<<" "$(F bob)"'
check "and says it merged cleanly" 'grep -q "Merged alpha: your edits" <<<"$OUT"'
ss bob pull
check "a second pull keeps the merge" 'grep -q "Kept alpha" <<<"$OUT" && grep -q "^line B by bob$" "$(F bob)"'
ss bob push alpha
check "bob's push goes through" '[ $CODE -eq 0 ]'
ss alice hook-pull
check "after bob pushes, alice gets both" 'grep -q "^line A by alice$" "$(F alice)" && grep -q "^line B by bob$" "$(F alice)"'

echo "3. Both changed the same line: conflict markers, both versions kept"
sed -i '' 's/^line C$/line C by alice/' "$(F alice)"; ss alice push alpha
sed -i '' 's/^line C$/line C by bob/' "$(F bob)"
ss bob pull
check "both lines are in bob's copy with markers" 'grep -q "^line C by alice$" "$(F bob)" && grep -q "^line C by bob$" "$(F bob)" && grep -q "^<<<<<<< yours" "$(F bob)"'
check "and it says so" 'grep -q "conflicts in SKILL.md" <<<"$OUT"'

echo "4. pull -s still takes the shared copy on purpose"
ss bob pull -s alpha
check "bob now has alice's copy" '[ $CODE -eq 0 ] && grep -q "^line C by alice$" "$(F bob)" && ! grep -q "^line C by bob$" "$(F bob)" && ! grep -q "<<<<<<<" "$(F bob)"'

echo
echo "$PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]
