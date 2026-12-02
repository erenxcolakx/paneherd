#!/bin/sh
# End-to-end check of the CLI in real tmux, with scripted hook events standing in for Claude.
# Prints PASS/FAIL per step and exits non-zero on the first failure.
set -u
fail() { echo "FAIL: $*"; tmux kill-server 2>/dev/null; exit 1; }
pass() { echo "PASS: $*"; }
wait_for() { i=0; while [ $i -lt 50 ]; do sh -c "$1" >/dev/null 2>&1 && return 0; i=$((i+1)); sleep 0.1; done; return 1; }

echo 'set -g mouse on' > ~/.tmux.conf
paneherd install --tmux > /tmp/install.log 2>&1 || fail "install: $(cat /tmp/install.log)"
grep -q '"paneherd hook PermissionRequest"' ~/.claude/settings.json || fail "hooks not in settings.json"
pass "install wrote hooks and the tmux block"

tmux -f ~/.tmux.conf new-session -d -s work -x 200 -y 50 || fail "tmux start"
wait_for 'paneherd status --json | grep -q "\"v\":1"' || fail "daemon not started by tmux run-shell"
pass "tmux started the daemon"

tmux source-file ~/.tmux.conf
count=$(tmux show -gv status-right | grep -o 'paneherd status' | wc -l)
[ "$count" = 1 ] || fail "status-right has paneherd $count times after sourcing twice: $(tmux show -gv status-right)"
[ "$(tmux show -gv status-right-length)" -ge 90 ] || fail "status-right-length not widened"
tmux list-keys | grep -q 'paneherd inbox --popup' || fail "prefix+P not bound"
pass "status-right appended once, prefix+P bound"

# A session in window 0 starts and works.
tmux send-keys -t work:0 "echo '{\"session_id\":\"s1\",\"cwd\":\"/srv/api\"}' | paneherd hook SessionStart" Enter
tmux send-keys -t work:0 "echo '{\"session_id\":\"s1\",\"cwd\":\"/srv/api\",\"prompt\":\"go\"}' | paneherd hook UserPromptSubmit" Enter
wait_for 'paneherd status --tmux | grep -q "●1"' || fail "working session not in tmux line: $(paneherd status --tmux)"
paneherd status | grep -q 'work:0.0' || fail "pane label missing: $(paneherd status)"
pass "session in work:0.0 shows as working"

# A session in window 1 asks for permission and waits.
tmux new-window -d -t work:1 "echo '{\"session_id\":\"s2\",\"cwd\":\"/srv/web\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"npm publish\"}}' | paneherd hook PermissionRequest > /tmp/answer.json; echo done > /tmp/hook-returned; sleep 600"
wait_for 'paneherd status --tmux | grep -q "▲1 ask"' || fail "waiting prompt not in tmux line: $(paneherd status --tmux)"
pass "permission prompt shows as ▲1 ask"

# The inbox lists it; answering is Pro, going to the pane is free.
tmux new-window -d -t work:2 "paneherd inbox"
wait_for 'tmux capture-pane -p -t work:2 | grep -q "npm publish"' || fail "inbox does not list the prompt: $(tmux capture-pane -p -t work:2)"
pass "inbox lists the prompt"
tmux send-keys -t work:2 a
wait_for 'tmux capture-pane -p -t work:2 | grep -q "is Pro"' || fail "free plan answered: $(tmux capture-pane -p -t work:2)"
pass "free plan: answering asks for Pro"
tmux send-keys -t work:2 t
wait_for '[ "$(tmux display -p -t work "#{window_index}")" = 1 ]' || fail "t did not go to window 1"
pass "t went to the waiting pane"

# Answered in the terminal: the tool ran. The hook returns with no answer and the inbox empties.
tmux send-keys -t work:0 "echo '{\"session_id\":\"s2\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"npm publish\"}}' | TMUX_PANE=$(tmux display -p -t work:1 '#{pane_id}') paneherd hook PostToolUse" Enter
wait_for '[ -f /tmp/hook-returned ]' || fail "waiting hook did not return"
[ ! -s /tmp/answer.json ] || fail "hook printed an answer: $(cat /tmp/answer.json)"
wait_for 'tmux capture-pane -p -t work:2 | grep -q "nothing waiting"' || fail "inbox not empty"
pass "answer in the terminal settles the prompt"

# Closing a pane drops its session at the next refresh.
tmux kill-window -t work:1
pass "(pane closed; pruned at the next 15 s refresh)"

# Hook cost on Linux.
start=$(date +%s%N); for i in 1 2 3 4 5 6 7 8 9 10; do echo '{"session_id":"s9"}' | paneherd hook Stop; done; end=$(date +%s%N)
start2=$(date +%s%N); for i in 1 2 3 4 5 6 7 8 9 10; do node -e ''; done; end2=$(date +%s%N)
echo "hook: $(( (end-start)/10000000 )) ms avg, bare node: $(( (end2-start2)/10000000 )) ms avg"
start=$(date +%s%N); for i in 1 2 3 4 5 6 7 8 9 10; do paneherd status --tmux >/dev/null; done; end=$(date +%s%N)
echo "status --tmux: $(( (end-start)/10000000 )) ms avg"

paneherd uninstall > /tmp/uninstall.log 2>&1
grep -q paneherd ~/.claude/settings.json && fail "uninstall left hooks: $(cat ~/.claude/settings.json)"
[ "$(cat ~/.tmux.conf)" = 'set -g mouse on' ] || fail "uninstall left tmux.conf as: $(cat ~/.tmux.conf)"
pass "uninstall restored settings.json and tmux.conf"
tmux kill-server
echo ALL PASS
