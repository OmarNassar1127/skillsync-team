#!/bin/bash
# Updates that undo your last change are held, not installed.
#   bash tests/hold.sh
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
repo_has() { (cd "$T/alice/.skillsync/repo" && git pull -q 2>/dev/null); grep -q "$1" "$REPO"; }
shorten() { perl -0pi -e 's/^description: Long original text\n/description: Short\nlong_description: Long original text\n/m' "$1"; }

mkhome alice; mkhome bob
ss alice init "$URL" --author alice
mkdir -p "$T/alice/.claude/skills/alpha"
printf -- '---\nname: alpha\ndescription: Long original text\nversion: 1.0.0\n---\nline A\nline B\nline C\n' > "$(F alice)"
ss alice push alpha
ss bob init "$URL" --author bob
ss bob pull --all

echo "1. A push from an old copy undoes alice's change"
shorten "$(F alice)"; ss alice push alpha
sed -i '' 's/line C/line C by bob/' "$(F bob)"
ss bob push alpha --overwrite
check "bob's old copy landed in the repo" 'repo_has "line C by bob" && ! repo_has "long_description"'
ss alice hook-pull
check "hook holds it and says so" 'grep -q "held alpha" <<<"$OUT" && grep -q "pull -s alpha" <<<"$OUT"'
check "hook left alice's copy alone" 'grep -q "^description: Short" "$(F alice)" && ! grep -q "line C by bob" "$(F alice)"'
ss alice pull --all
check "pull --all holds it too" 'grep -q "alpha" <<<"$OUT" && grep -q "^description: Short" "$(F alice)"'
ss alice pull -s alpha
check "pull -s takes it on purpose" '[ $CODE -eq 0 ] && grep -q "line C by bob" "$(F alice)"'

echo "2. Alice puts her change back; bob, who overwrote, is told; a normal update installs"
shorten "$(F alice)"; ss alice push alpha
ss bob pull --all
check "bob's pull holds alice's fix of his overwrite" 'grep -q "Held alpha" <<<"$OUT"'
ss bob pull -s alpha
sed -i '' 's/line A/line A by bob/' "$(F bob)"; ss bob push alpha
check "bob's push needed no overwrite" '[ $CODE -eq 0 ]'
ss alice hook-pull
check "hook installs it" 'grep -q "bob updated alpha" <<<"$OUT" && grep -q "line A by bob" "$(F alice)" && grep -q "^description: Short" "$(F alice)"'

echo "3. A teammate rewriting the line you changed is not an undo"
sed -i '' 's/^line B$/line B alice/' "$(F alice)"; ss alice push alpha
ss bob pull --all
sed -i '' 's/^line B alice$/line B rewritten by bob/' "$(F bob)"; ss bob push alpha
ss alice hook-pull
check "hook installs it" 'grep -q "bob updated alpha" <<<"$OUT" && grep -q "line B rewritten by bob" "$(F alice)"'

echo "4. A file you added and an old copy dropped"
ss bob pull --all
echo "notes" > "$T/alice/.claude/skills/alpha/notes.md"; ss alice push alpha
rm -rf "$T/bob/.claude/skills/alpha" && cp -R "$T/alice/.skillsync/repo/skills/alpha" "$T/bob/.claude/skills/alpha"
rm "$T/bob/.claude/skills/alpha/notes.md"; echo "bob tail" >> "$(F bob)"
ss bob push alpha --overwrite
ss alice hook-pull
check "hook holds it" 'grep -q "held alpha" <<<"$OUT" && [ -e "$T/alice/.claude/skills/alpha/notes.md" ]'

echo
echo "$PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]
