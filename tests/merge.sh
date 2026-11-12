#!/bin/bash
# Push-time merge and the search action menu.
#   bash tests/merge.sh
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
F() { echo "$T/$1/.claude/skills/alpha/SKILL.md"; }
REPO="$T/alice/.skillsync/repo/skills/alpha/SKILL.md"
# Interactive push through a pty; $2 = keys for the "How do you want to push" menu.
ipush() {
  HOME="$T/$1" CI= SS="$BIN" KEYS="$2" expect <<'EOF' > "$T/ipush.log" 2>&1
set timeout 30
spawn {*}$env(SS) push alpha
expect "Skip this one"
sleep 1
send -- [subst -nocommands -novariables $env(KEYS)]
expect eof
EOF
}

mkhome alice; mkhome bob
ss alice init "$URL" --author alice
mkdir -p "$T/alice/.claude/skills/alpha"
printf -- '---\nname: alpha\ndescription: Alpha skill\nversion: 1.0.0\n---\nline A\nline B\nline C\n' > "$(F alice)"
ss alice push alpha
ss bob init "$URL" --author bob
ss bob pull --all

echo "1. Teammate changed it: no silent overwrite"
sed -i '' 's/line A/line A by alice/' "$(F alice)"; ss alice push alpha
check "alice's own follow-up push needs no prompt" '[ $CODE -eq 0 ]'
sed -i '' 's/line C/line C by bob/' "$(F bob)"
ss bob push alpha
check "non-interactive push refuses" '[ $CODE -ne 0 ] && grep -q "changed by alice" <<<"$OUT"'

echo "2. Clean three-way merge"
ipush bob '\r'
ss bob pull --all; ss alice pull --all
check "merged file has both edits" 'grep -q "line A by alice" "$(F alice)" && grep -q "line C by bob" "$(F alice)"'
check "version bumped past alice's" 'grep -q "version: 1.0.2" "$(F alice)"'

echo "3. Conflict: same line edited"
sed -i '' 's/line B/line B alice/' "$(F alice)"; ss alice push alpha
sed -i '' 's/line B/line B bob/' "$(F bob)"
ipush bob '\r'
check "conflict markers written locally" 'grep -q "^<<<<<<< yours" "$(F bob)"'
check "nothing pushed" 'cd "$T/alice/.skillsync/repo" && git pull -q 2>/dev/null; ! grep -q "<<<<<<<" "$REPO"'
ss bob push alpha
check "push refuses files with markers" '[ $CODE -ne 0 ] && grep -q "conflict markers" <<<"$OUT"'
check "a backup exists" 'ls "$T/bob/.skillsync/backups" | grep -q alpha'

echo "4. --overwrite and skip"
printf -- '---\nname: alpha\ndescription: Alpha skill\nversion: 1.0.3\n---\nbob wins\n' > "$(F bob)"
ipush bob '\033[B\033[B\033[B\r'
check "skip leaves the repo alone" 'cd "$T/alice/.skillsync/repo" && git pull -q; ! grep -q "bob wins" "$REPO"'
ss bob push alpha --overwrite
check "--overwrite pushes" '[ $CODE -eq 0 ] && cd "$T/alice/.skillsync/repo" && git pull -q && grep -q "bob wins" "$REPO"'

echo "5. No recorded base (pre-3.3 config): version heuristic"
ss alice pull --all
sed -i '' 's/bob wins/alice later/' "$(F alice)"; ss alice push alpha
node -e 'const f=process.argv[1];const c=require(f);delete c.bases;require("fs").writeFileSync(f,JSON.stringify(c))' "$T/bob/.skillsync/config.json"
echo "bob extra" >> "$(F bob)"
ss bob push alpha
check "divergence still detected" '[ $CODE -ne 0 ] && grep -q "changed by alice" <<<"$OUT"'

echo "6. search -> select -> action menu"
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

echo
echo "$PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]
