#!/bin/bash
# The number of git processes does not grow with the number of files in a skill.
# Counts processes, not seconds, so a busy machine does not change the result.
#   bash tests/speed.sh [path-to-checkout]
# Throwaway HOMEs and a local bare repo; never touches the real ~/.claude.
set -u
SRC="$(cd "${1:-$(dirname "$0")/..}" && pwd)"
T="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$T"' EXIT
export HOME="$T"   # a line that forgets HOME= must not reach the real one
PASS=0; FAIL=0
check() { if eval "$2"; then PASS=$((PASS+1)); echo "  ok    $1"; else FAIL=$((FAIL+1)); echo "  FAIL  $1 ($N git processes)"; fi; }

export GITLOG="$T/gitlog"
mkdir -p "$T/bin"
printf '#!/bin/bash\necho "$*" >> "$GITLOG"\nexec %s "$@"\n' "$(command -v git)" > "$T/bin/git"; chmod +x "$T/bin/git"
ss() { # home args... ; N = git processes
  local h="$1"; shift; : > "$GITLOG"
  OUT="$(PATH="$T/bin:$PATH" HOME="$T/$h" CI= node "$SRC/bin/skillsync.js" "$@" < /dev/null 2>&1)"; CODE=$?
  N="$(wc -l < "$GITLOG" | tr -d ' ')"
}
git init -q --bare -b main "$T/remote.git"
for h in alice bob; do
  mkdir -p "$T/$h"
  printf '[user]\n\tname = %s\n\temail = %s@example.com\n[init]\n\tdefaultBranch = main\n' $h $h > "$T/$h/.gitconfig"
  ss $h init "file://$T/remote.git" --author $h
done
A="$T/alice/.claude/skills/big"; B="$T/bob/.claude/skills/big"; mkdir -p "$A/référence"
printf -- '---\nname: big\ndescription: A skill with many small files\nversion: 1.0.0\n---\nx\n' > "$A/SKILL.md"
for i in $(seq 1 120); do echo "file $i" > "$A/référence/f $i.md"; done
head -c 300000 /dev/urandom > "$A/data.bin"; : > "$A/empty.md"
ss alice push big; ss bob pull --all

echo "A skill with 123 files"
echo more >> "$A/SKILL.md"; ss alice push big
check "push of one changed file" '[ $CODE -eq 0 ] && [ "$N" -lt 30 ]'
ss bob pull --all
check "pull of that update" '[ $CODE -eq 0 ] && [ "$N" -lt 30 ] && diff -r "$A" "$B"'
echo again >> "$A/SKILL.md"; ss alice push big; ss bob hook-pull
check "the same update by the hook" '[ $CODE -eq 0 ] && [ "$N" -lt 30 ] && diff -r "$A" "$B"'
echo "bob 7" >> "$B/référence/f 7.md"; echo "alice 8" >> "$A/référence/f 8.md"; ss alice push big; ss bob pull
check "a merge" '[ $CODE -eq 0 ] && [ "$N" -lt 30 ] && grep -q "bob 7" "$B/référence/f 7.md" && grep -q "alice 8" "$B/référence/f 8.md" && cmp -s "$A/data.bin" "$B/data.bin"'
ss alice rollback big 1.0.0
check "rollback, one commit per version" '[ $CODE -eq 0 ] && [ "$N" -lt 40 ] && ! grep -q more "$A/SKILL.md" && [ -f "$A/empty.md" ]'

echo
echo "$PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]
