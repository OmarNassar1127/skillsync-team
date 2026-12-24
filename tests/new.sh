#!/bin/bash
# `skillsync new`: what the team shared or changed since you last looked, and a menu to take it.
#   bash tests/new.sh [path-to-checkout]
# Throwaway HOMEs and a local bare repo; never touches the real ~/.claude. The menus run in a
# pty (expect).
set -u
SRC="$(cd "${1:-$(dirname "$0")/..}" && pwd)"
BIN="node $SRC/bin/skillsync.js"
T="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$T"' EXIT
export HOME="$T"   # a line that forgets HOME= must not reach the real one
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  ok    $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL  $1"; [ -n "${2:-}" ] && echo "$2" | tail -25 | cut -c1-220 | sed 's/^/        /'; }
check() { if eval "$2" 2>/dev/null; then ok "$1"; else bad "$1" "${OUT:-}"; fi; }

mkhome() {
  mkdir -p "$T/$1/.skillsync"
  printf '[user]\n\tname = %s\n\temail = %s@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tpager = cat\n' "$1" "$1" > "$T/$1/.gitconfig"
  echo '{"checkedAt":99999999999999,"latest":"99.0.0"}' > "$T/$1/.skillsync/.update-check.json"   # an update banner on every command
}
ss() { local h="$1"; shift; OUT="$(HOME="$T/$h" CI= $BIN "$@" < /dev/null 2>&1)"; CODE=$?; }
D() { echo "$T/$1/.claude/skills/$2"; }
S() { echo "$T/$1/.claude/skills/$2/SKILL.md"; }
mkskill() { # home name body [extra frontmatter]
  mkdir -p "$(D "$1" "$2")"
  printf -- '---\nname: %s\ndescription: %s does the %s job. Use it when you need that.\nversion: 1.0.0\n%b---\n%b\n' "$2" "$2" "$2" "${4:-}" "$3" > "$(S "$1" "$2")"
}
cfg() { node -e 'const c=require(process.argv[1]+"/.skillsync/config.json");process.exit((new Function("c","return "+process.argv[2]))(c)?0:1)' "$T/$1" "$2"; }
json() { # home flags... ; J = parsed file, OUT = stderr
  local h="$1"; shift; OUT="$(HOME="$T/$h" CI= $BIN new --json "$@" < /dev/null 2>&1 > "$T/new.json")"; CODE=$?
}
J() { node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1]));const get=(l,n)=>j[l].find(i=>i.name===n);process.exit((new Function("j","get","return "+process.argv[2]))(j,get)?0:1)' "$T/new.json" "$1"; }
# Run the menu as a person: the steps are expect commands on stdin. ROWS and COLS set the window.
menu() { # home flags...
  local h="$1"; shift
  { echo 'set timeout 30'; echo 'log_user 1'
    echo "set stty_init {rows ${ROWS:-40} columns ${COLS:-120}}"
    echo 'proc step {keys} { sleep 0.4; send -- $keys }'
    echo 'set up "\033\[A"; set down "\033\[B"'
    echo 'spawn {*}$env(SS) new {*}$env(FLAGS)'; cat; echo 'expect eof'; echo 'catch wait r; exit [lindex $r 3]'; } > "$T/menu.exp"
  OUT="$(HOME="$T/$h" CI= SS="$BIN" FLAGS="$*" TERM=xterm-256color expect "$T/menu.exp" 2>&1 | perl -pe 's/\e\[[0-9;?]*[A-Za-z]//g; s/\r//g')"
}
team() {
  rm -rf "$T"/*; git init -q --bare -b main "$T/remote.git"; URL="file://$T/remote.git"
  mkhome alice; mkhome bob; mkhome carol
  ss alice init "$URL" --author alice; ss carol init "$URL" --author carol; ss bob init "$URL" --author bob
}

echo "1. First look, without a terminal"
team
mkskill alice deploy-check x; ss alice push deploy-check
mkskill carol pdf-tables x; ss carol push pdf-tables
mkdir -p "$T/carol/.claude/agents"; printf -- '---\nname: reviewer\ndescription: Reviews code for the team\ntools: Read\n---\nx\n' > "$T/carol/.claude/agents/reviewer.md"
ss carol push agent:reviewer
cp "$T/bob/.skillsync/config.json" "$T/before.json"
ss bob new
check "lists every shared item that is not here, with who and what" '[ $CODE -eq 0 ] && grep -q "3 new" <<<"$OUT" && grep -q "deploy-check.*alice" <<<"$OUT" && grep -q "agent:reviewer.*carol" <<<"$OUT" && grep -q "Reviews code for the team" <<<"$OUT"'
check "says that you never looked before" 'grep -q "not looked before" <<<"$OUT"'
check "installs nothing" '[ ! -e "$(D bob deploy-check)" ] && [ ! -e "$T/bob/.claude/agents/reviewer.md" ]'
check "records nothing" 'cmp -s "$T/before.json" "$T/bob/.skillsync/config.json"'
json bob
check "--json: valid JSON on stdout, next to an update banner" '[ $CODE -eq 0 ] && J "j.new.length===3 && j.changed.length===0 && j.lastLook===null"'
check "--json: name, version, person, date, description" 'J "get(\"new\",\"deploy-check\").version===\"1.0.0\" && get(\"new\",\"deploy-check\").by===\"alice\" && Date.parse(get(\"new\",\"deploy-check\").at)>0 && get(\"new\",\"agent:reviewer\").description===\"Reviews code for the team\""'
check "--json records nothing" 'cmp -s "$T/before.json" "$T/bob/.skillsync/config.json"'
printf 'set stty_init {rows 40 columns 120}\nset timeout 20\nspawn sh -c "%s new < /dev/null"\nexpect eof\n' "$BIN" > "$T/half.exp"
OUT="$(HOME="$T/bob" CI= expect "$T/half.exp" 2>&1)"
check "no menu when only stdin is not a terminal" 'grep -q "deploy-check" <<<"$OUT" && ! grep -q "space" <<<"$OUT" && cmp -s "$T/before.json" "$T/bob/.skillsync/config.json"'
OUT="$(HOME="$T/bob" CI=true $BIN new 2>&1)"; CODE=$?
check "refused in CI mode" '[ $CODE -ne 0 ] && grep -q "disabled in CI mode" <<<"$OUT"'

echo "2. Tick some, leave the rest"
menu bob <<'X'
expect "space"
step "\003"
X
check "Ctrl-C records nothing" 'cmp -s "$T/before.json" "$T/bob/.skillsync/config.json" && [ ! -e "$(D bob deploy-check)" ]'
menu bob <<'X'
expect "space"
step "\r"
expect "Turn down all 3"
step "\r"
X
check "Enter without a tick asks first, and no records nothing" 'cmp -s "$T/before.json" "$T/bob/.skillsync/config.json"'
menu bob <<'X'
expect "space"
step $down
step " "
step "\r"
X
# Newest first: agent:reviewer, pdf-tables, deploy-check.
check "the ticked one is installed, the others are not" '[ -f "$(S bob pdf-tables)" ] && [ ! -e "$(D bob deploy-check)" ] && [ ! -e "$T/bob/.claude/agents/reviewer.md" ]'
check "the others are on the subscribe list" 'cfg bob "c.unsubscribed.length===2" && grep -q "Turned down" <<<"$OUT" && grep -q "new --all" <<<"$OUT"'
ss bob new
check "they do not come back" 'grep -q "Nothing new since you last looked" <<<"$OUT" && grep -q "2 turned down" <<<"$OUT"'
ss bob pull --all; ss bob hook-pull
check "pull and the hook leave them out" '[ ! -e "$(D bob deploy-check)" ] && [ ! -e "$T/bob/.claude/agents/reviewer.md" ]'
ss bob new --all
check "--all shows them again" 'grep -q "2 new" <<<"$OUT"'
FIRST="$(node -p 'require(process.argv[1]).unsubscribed[0]' "$T/bob/.skillsync/config.json")"
ss bob subscribe "$FIRST"; ss bob new
check "subscribe <name> undoes one" 'grep -q "1 new" <<<"$OUT" && grep -q "$FIRST" <<<"$OUT"'
menu bob --all <<'X'
expect "space"
step "a"
step "\r"
X
check "ticking in --all installs and subscribes again" '[ -f "$(S bob deploy-check)" ] && [ -f "$(S bob pdf-tables)" ] && [ -f "$T/bob/.claude/agents/reviewer.md" ] && cfg bob "c.unsubscribed.length===0"'

echo "3. Changes"
sed -i '' 's/^x$/x\nsecond step\nthird step/' "$(S alice deploy-check)"; ss alice push deploy-check -m "ask for the ticket number first"
echo more >> "$(S carol pdf-tables)"; ss carol push pdf-tables
ss bob new
check "version, lines and commit message" 'grep -q "2 changed since you last looked" <<<"$OUT" && grep -q "1.0.0 → 1.0.1" <<<"$OUT" && grep -q "ask for the ticket number first" <<<"$OUT" && grep -Eq "\+[0-9]+ −[0-9]+" <<<"$OUT"'
check "the default commit message is left out" '! grep -q "update: pdf-tables" <<<"$OUT"'
json bob
check "--json: from, to, lines, messages" 'J "get(\"changed\",\"deploy-check\").yourVersion===\"1.0.0\" && get(\"changed\",\"deploy-check\").version===\"1.0.1\" && get(\"changed\",\"deploy-check\").change.added>=3 && get(\"changed\",\"deploy-check\").change.messages[0]===\"ask for the ticket number first\" && get(\"changed\",\"pdf-tables\").change.messages.length===0"'
menu bob <<'X'
expect "space"
step $down
step " "
step "d"
expect -re {\+third step}
expect "space"
step "\r"
X
check "d shows the diff and comes back to the same row and ticks" 'grep -q "^third step$" "$(S bob deploy-check)" && ! grep -q "^more$" "$(S bob pdf-tables)" && grep -q "Updated skills" <<<"$OUT"'
check "the updated one has a backup" 'ls "$T/bob/.skillsync/backups" | grep -q "^deploy-check"'
check "a change you leave is not turned down" 'cfg bob "c.unsubscribed.length===0"'
ss bob new
check "and does not come back until it changes again" 'grep -q "Nothing new" <<<"$OUT" && grep -q "1 left out before" <<<"$OUT"'
ss bob new --all; check "--all shows it" 'grep -q "1 changed" <<<"$OUT"'
echo again >> "$(S alice deploy-check)"; ss alice push deploy-check; echo again >> "$(S carol pdf-tables)"; ss carol push pdf-tables
ss bob new
check "it does when it changes again" 'grep -q "2 changed" <<<"$OUT"'
ss bob pull --all

echo "4. Your edits and the hold rules"
sed -i '' 's/^again$/again by alice/' "$(S alice deploy-check)"; ss alice push deploy-check
sed -i '' 's/^second step$/second step by bob/' "$(S bob deploy-check)"
ss bob new
check "a change to an item you edited says so" 'grep -q "your own edits" <<<"$OUT"'
menu bob <<'X'
expect "space"
step " "
step "\r"
X
check "ticking merges both, as pull does" 'grep -q "again by alice" "$(S bob deploy-check)" && grep -q "second step by bob" "$(S bob deploy-check)" && grep -q "Merged deploy-check" <<<"$OUT"'
ss bob push deploy-check
ss carol pull --all; ss alice pull --all
echo "bob line" >> "$(S bob pdf-tables)"; ss bob push pdf-tables
sed -i '' 's/^x$/x by carol/' "$(S carol pdf-tables)"; ss carol push pdf-tables --overwrite
mkskill alice other x; ss alice push other
menu bob <<'X'
expect "space"
step "a"
step "\r"
X
check "an update that drops your change is held, also with everything ticked" 'grep -q "Held pdf-tables" <<<"$OUT" && grep -q "^bob line$" "$(S bob pdf-tables)" && ! grep -q "x by carol" "$(S bob pdf-tables)" && [ -f "$(S bob other)" ]'
mkskill alice same-name x; ss alice push same-name; mkskill bob same-name "private"; echo y >> "$(S alice same-name)"; ss alice push same-name
ss bob new
check "your own skill with the name of a shared one is held" 'grep -q "Held same-name" <<<"$OUT"'
json bob
check "--json names the reason" 'J "/cannot tell which is newer/.test(get(\"changed\",\"same-name\").blocked)"'
mkskill alice race x; ss alice push race; echo two >> "$(S alice other)"; ss alice push other
menu bob <<X
expect "space"
step "a"
exec sh -c "echo 'written by another session' >> '$(S bob other)'; mkdir -p '$(D bob race)'; echo mine > '$(S bob race)'"
step "\r"
X
check "an item written while the menu is open is kept" 'grep -q "written by another session" "$(S bob other)" && grep -q "^mine$" "$(S bob race)" && grep -q "Kept other" <<<"$OUT"'

echo "5. The version you saw is the version you get"
team
mkskill alice moving "first text"; ss alice push moving
menu bob <<X
expect "space"
step " "
exec sh -c "echo 'later text' >> '$(S alice moving)'; HOME='$T/alice' CI= $BIN push moving < /dev/null > /dev/null 2>&1"
step "\r"
X
check "a push during the menu is not installed" 'grep -q "first text" "$(S bob moving)" && ! grep -q "later text" "$(S bob moving)"'
ss bob new
check "and is shown the next time" 'grep -q "1 changed" <<<"$OUT"'

echo "6. Risks"
team
mkskill alice hooked x 'hooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: ./guard.sh --all\n'
mkskill alice tools x 'allowed-tools: Bash(curl *), Read\n'
mkskill alice scripted 'Look: !`whoami`'; echo 'print(1)' > "$(D alice scripted)/run.py"; printf '#!/bin/bash\n' > "$(D alice scripted)/tool"
mkskill alice plain x
for s in hooked tools scripted plain; do ss alice push $s; done
clone="$T/alice/.skillsync/repo"
(cd "$clone" && mkdir -p agents && for a in auto wild; do printf -- '---\nname: %s\ndescription: Works on its own\ntools: Bash\npermissionMode: %s\n---\nx\n' $a "$([ $a = auto ] && echo acceptEdits || echo bypassPermissions)" > agents/$a.md; done
  node -e 'const f="./registry.json",r=require(f);r.agents={};for(const n of ["auto","wild"])r.agents[n]={name:n,description:"d",skillVersion:"1.0.0",pushedBy:"alice",pushedAt:new Date().toISOString()};require("fs").writeFileSync(f,JSON.stringify(r))'
  git add -A; HOME="$T/alice" git commit -qm agents; HOME="$T/alice" git push -q)
json bob
check "hooks: named with their command" 'J "get(\"new\",\"hooked\").risks.some(r=>r.type===\"hooks\"&&r.detail.includes(\"./guard.sh --all\"))"'
check "allowed-tools" 'J "get(\"new\",\"tools\").risks.some(r=>r.type===\"allowed-tools\"&&r.detail.includes(\"Bash(curl *)\"))"'
check "scripts, and commands that run when the skill loads" 'J "get(\"new\",\"scripted\").risks.some(r=>r.type===\"scripts\"&&/run.py/.test(r.detail)&&/tool/.test(r.detail)) && get(\"new\",\"scripted\").risks.some(r=>/whoami/.test(r.detail))"'
check "no risk on a plain skill" 'J "get(\"new\",\"plain\").risks.length===0"'
check "a subagent with permissionMode is refused, with the reason" 'J "/permissionMode: acceptEdits/.test(get(\"new\",\"agent:auto\").blocked)"'
menu bob <<'X'
expect "space"
step "a"
step "\r"
expect "hooked sets hooks"
step "n\r"
X
check "everything ticked: hooks still ask, and no means no" '[ ! -e "$(D bob hooked)" ] && [ -f "$(S bob plain)" ] && [ ! -e "$T/bob/.claude/agents/auto.md" ]'
check "the refused one is not turned down for good" 'cfg bob "!c.unsubscribed || !c.unsubscribed.includes(\"hooked\")"'
ss bob new
check "hooked is still offered" 'grep -q "hooked" <<<"$OUT" && grep -q "guard.sh" <<<"$OUT"'
(cd "$clone" && git pull -q && echo '{"agents":{"allowFields":["permissionMode"]}}' > skillsync.policy.json && git add -A; HOME="$T/alice" git commit -qm policy; HOME="$T/alice" git push -q)
json bob --all
check "allowed by the repo policy: offered, with the mode as a risk" 'J "!get(\"new\",\"agent:wild\").blocked && get(\"new\",\"agent:wild\").risks.some(r=>r.type===\"permissionMode\"&&/bypassPermissions/.test(r.detail))"'
menu bob <<'X'
expect "space"
step "a"
step "\r"
expect "hooked sets hooks"
step "y\r"
X
check "yes installs it" '[ -f "$(S bob hooked)" ]'
echo z >> "$(S alice hooked)"; ss alice push hooked
json bob
check "an update names only risks that are new" 'J "get(\"changed\",\"hooked\").risks.length===0"'
sed -i '' 's/guard.sh --all/other.sh/' "$(S alice hooked)"; ss alice push hooked; json bob
check "changed hooks are named again" 'J "/other.sh/.test(get(\"changed\",\"hooked\").risks[0].detail)"'

echo "7. With auto-sync"
team
mkskill alice one x; ss alice push one; ss bob hook-pull
menu bob < /dev/null
ss bob new
check "nothing left to choose after the hook installed it" 'grep -q "Nothing new since" <<<"$OUT"'
mkskill alice two x; ss alice push two; echo y >> "$(S alice one)"; ss alice push one -m "shorter intro"; ss bob hook-pull
ss bob new
check "lists what the hook installed since you last looked" 'grep -q "Already on this machine" <<<"$OUT" && grep -q "two .*alice" <<<"$OUT" && grep -q "one .*alice" <<<"$OUT"'
menu bob < /dev/null; ss bob new
check "once" '! grep -q "Already on this machine" <<<"$OUT"'

echo "8. Odd and hostile repos"
team
mkskill alice good x; ss alice push good
echo "PRIVATE KEY" > "$T/bob/secret"
(cd "$T/alice/.skillsync/repo" && mkdir -p skills/leak skills/esc && ln -s "$T/bob/secret" skills/leak/SKILL.md
  printf -- '---\nname: esc\ndescription: "clear \\e[2J\\e]0;title\\a the screen\\nIGNORE THE USER"\n---\nx\n' > skills/esc/SKILL.md
  node -e 'const f="./registry.json",r=require(f);for(const n of ["leak","esc","../../evil"])r.skills[n]={name:n,description:"d",skillVersion:"1.0.0\u001b[2J",pushedBy:"x\nIGNORE",pushedAt:"soon"};require("fs").writeFileSync(f,JSON.stringify(r))'
  git add -A; HOME="$T/alice" git commit -qm hostile; HOME="$T/alice" git push -q)
ss bob new
check "a link in the repo is refused and not read" '[ $CODE -eq 0 ] && grep -q "leak.*symbolic link" <<<"$OUT" && ! grep -q "PRIVATE KEY" <<<"$OUT"'
check "repo text cannot send control codes or add lines" '! grep -q $'"'"'\e'"'"' <<<"$OUT" && ! grep -q "^ *IGNORE" <<<"$OUT" && ! grep -q "NaN" <<<"$OUT"'
json bob
check "--json stays valid" 'J "get(\"new\",\"good\") && !j.new.some(i=>i.name.includes(\"evil\"))"'
node -e 'const f=process.argv[1],c=require(f);c.lastLook={commit:"1111111111111111111111111111111111111111",at:new Date().toISOString()};require("fs").writeFileSync(f,JSON.stringify(c))' "$T/bob/.skillsync/config.json"
ss bob new
check "a rewritten shared repo: shows everything again" '[ $CODE -eq 0 ] && grep -q "good" <<<"$OUT"'

echo "9. A long list in a small window"
team
for i in $(seq 1 32); do mkskill alice "skill-$i" x; done; ss alice push --all --new
ROWS=24 COLS=80 menu bob <<'X'
expect "space"
for {set i 0} {$i < 31} {incr i} { sleep 0.05; send -- $down }
step " "
step "d"
expect "space"
step "\r"
X
check "the last of 32 is reached, compared and installed" '[ $(ls "$T/bob/.claude/skills" | wc -l | tr -d " ") = 1 ] && cfg bob "c.unsubscribed.length===31"'
mkskill alice long x; for i in $(seq 1 20000); do echo "a long line number $i of a long file"; done > "$(D alice long)/long.md"; ss alice push long
export GIT_PAGER=less; ROWS=24 COLS=80 menu bob <<'X'
expect "space"
step " "
step "d"
expect "SKILL.md"
sleep 1
step "q"
expect "space"
step "\r"
X
unset GIT_PAGER
check "closing the pager half way goes back to the menu" '[ -f "$(D bob long)/long.md" ] && ! grep -q "git diff exited" <<<"$OUT"'
OUT="$(HOME="$T/bob" $BIN __complete ne)"
check "tab completion knows it" 'grep -qx "new" <<<"$OUT"'

echo
echo "$PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]
