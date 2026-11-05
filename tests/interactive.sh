#!/bin/bash
# Drives the real `skillsync ignore` and `skillsync push` pickers through a pty (expect).
#   bash tests/interactive.sh
set -u
SRC="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
git init -q --bare -b main "$T/remote.git"
export HOME="$T/h" CI=
mkdir -p "$HOME"
printf '[user]\n\tname = a\n\temail = a@example.com\n[init]\n\tdefaultBranch = main\n' > "$HOME/.gitconfig"
node "$SRC/bin/skillsync.js" init "file://$T/remote.git" --author alice > /dev/null 2>&1
mk() { mkdir -p "$HOME/.claude/skills/$1"; printf -- '---\nname: %s\ndescription: A skill for testing the picker\n---\nx\n' "$1" "$1" > "$HOME/.claude/skills/$1/SKILL.md"; sleep 1.1; }
mk s-keep; mk s-hide   # s-hide is newest, so it is the first row

export SS="node $SRC/bin/skillsync.js"
expect <<'EOF'
set timeout 20
log_user 0
proc fail {msg} { puts "  FAIL  $msg"; exit 1 }
proc want {pat msg} {
  global seen
  expect {
    -re $pat { set seen $expect_out(buffer) }
    timeout { fail "$msg (timeout)" }
    eof { fail "$msg (eof)" }
  }
}

# 1. ignore picker: check the first row (s-hide), confirm.
spawn {*}$env(SS) ignore
want "hide from skillsync push" "ignore picker did not open"
want "s-hide" "s-hide not offered"
send " "; sleep 0.3; send "\r"
want "Ignored: s-hide" "no Ignored: line"
puts "  ok    ignore picker hides s-hide"
expect eof

# 2. push picker: s-hide must be gone, s-keep still there, ignored count shown.
spawn {*}$env(SS) push
want "1 ignored" "no ignored note"
want "s-keep" "s-keep missing from push picker"
set screen $seen
sleep 0.5
expect -re ".+" { append screen $expect_out(buffer) }
send "\003"
expect eof
if {[string match "*s-hide*" $screen]} { fail "s-hide still shown in push picker" }
puts "  ok    push says 1 ignored, picker shows s-keep and not s-hide"

# 3. ignore picker again: s-hide is pre-checked; uncheck it to un-ignore.
spawn {*}$env(SS) ignore
want "◉ s-hide" "s-hide not pre-checked"
send " "; sleep 0.3; send "\r"
want "No longer ignored: s-hide" "no un-ignore line"
puts "  ok    s-hide pre-checked; unchecking un-ignores"
expect eof
EOF
