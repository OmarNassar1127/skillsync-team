#!/bin/bash
# Skills-only regression scenario. Runs the same command sequence against any
# skillsync checkout and prints normalized output, so two versions can be diffed:
#   bash tests/regression.sh <path-to-checkout> > out.txt
# Uses throwaway HOMEs and a local bare repo. Never touches the real ~/.claude.
set -u
SRC="$(cd "${1:-.}" && pwd)"
BIN="node $SRC/bin/skillsync.js"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
export HOME="$T"   # a line that forgets HOME= must not reach the real one
git init -q --bare -b main "$T/remote.git"

mkhome() {
  mkdir -p "$T/$1"
  printf '[user]\n\tname = %s\n\temail = %s@example.com\n[init]\n\tdefaultBranch = main\n' "$1" "$1" > "$T/$1/.gitconfig"
}
mkskill() { # home name description
  mkdir -p "$T/$1/.claude/skills/$2"
  printf -- '---\nname: %s\ndescription: %s\nversion: 1.0.0\n---\n\n# %s\n\nBody.\n' "$2" "$3" "$2" > "$T/$1/.claude/skills/$2/SKILL.md"
}
run() { # home args...
  local h="$1"; shift
  echo "\$ [$h] skillsync $*" | norm
  HOME="$T/$h" $BIN "$@" < /dev/null 2>&1 | norm
  echo "exit=${PIPESTATUS[0]}"
}
norm() {
  sed -E \
    -e "s#$T#<T>#g" \
    -e 's/[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9:.]+Z)?/<DATE>/g' \
    -e 's/[0-9]+(m|h|d|mo) ago|just now/<AGO>/g' \
    -e 's/[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{4},? [0-9:]+( [AP]M)?/<LOCALTIME>/g' \
    -e 's/\x1b\[[0-9;]*[A-Za-z]//g' \
    -e 's/[✔✖⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]//g'
}

mkhome alice; mkhome bob
URL="file://$T/remote.git"

run alice init "$URL" --author alice
mkskill alice alpha "Alpha skill does the alpha thing"
mkskill alice beta "Beta skill does the beta thing"
mkdir -p "$T/alice/.claude/skills/nofm" && echo "just text" > "$T/alice/.claude/skills/nofm/SKILL.md"
run alice push alpha
run alice push nofm
run alice push --all
run alice list
run alice status
echo "more" >> "$T/alice/.claude/skills/alpha/SKILL.md"
run alice status
run alice push alpha
grep version "$T/alice/.claude/skills/alpha/SKILL.md"
run alice push missing-skill
run alice push '../evil'

run bob init "$URL" --author bob
run bob pull
run bob list
run bob status
echo "bob edit" >> "$T/bob/.claude/skills/beta/SKILL.md"
run bob diff beta
run bob diff beta --pull
run bob diff ghost
run bob push beta
run alice pull
run alice pull --skill alpha
run alice team
echo y | HOME="$T/alice" $BIN remove nofm 2>&1 | norm; echo "exit=${PIPESTATUS[1]}"
run alice remove ghost
run alice archive beta -r "no longer needed"
run alice archived
run alice list
run alice unarchive beta
run alice list
run alice push
run alice archive
run alice search
run alice __complete push ''
run alice __complete remove ''
run alice __complete ''
echo y | HOME="$T/alice" $BIN remove alpha 2>&1 | norm; echo "exit=${PIPESTATUS[1]}"
run alice list
run alice link
run alice link
grep -c skillsync-auto-pull "$T/alice/.claude/settings.json"
run alice unlink
echo "--- remote tree"
git clone -q "$URL" "$T/check" && (cd "$T/check" && find . -path ./.git -prune -o -type f -print | sort && node -e 'const r=require("./registry.json");console.log(Object.keys(r).sort().join(","));console.log(Object.keys(r.skills).sort().join(","));for(const [k,v] of Object.entries(r.skills))console.log(k,v.skillVersion,v.pushedBy,v.files.join("|"),v.checksum.slice(0,15))')
