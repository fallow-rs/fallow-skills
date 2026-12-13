#!/usr/bin/env bash
# Installs the `fallow` and `fallow-mod` plugins from this marketplace into one Claude Code
# build, in a temporary HOME, and prints the plugin load lines of its debug log.
# Usage: compat-claude.sh <path-to-claude>
# The API call fails on purpose: the plugins load at the session start, before that call.
set -uo pipefail

claude=${1:?usage: compat-claude.sh <path-to-claude>}
repo=$(cd "$(dirname "$0")/../.." && pwd)
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT

export HOME="$home" CLAUDE_CONFIG_DIR="$home/.claude"
unset ANTHROPIC_AUTH_TOKEN
export ANTHROPIC_API_KEY=sk-compat-check ANTHROPIC_BASE_URL=http://127.0.0.1:9

cd "$home" || exit 1
echo "== $("$claude" --version 2>&1 | head -1)"
failed=0
step() {
  "$claude" plugin "$@" > "$home/step.log" 2>&1 || {
    echo "FAILED: claude plugin $*"
    tail -5 "$home/step.log"
    failed=1
  }
}
step marketplace add "$repo"
step install fallow@fallow-skills
step install fallow-mod@fallow-skills
# The plugins load in the first seconds. Stop the run after that, because the API retries go on.
timeout 20 "$claude" -p hi --debug --max-turns 1 > "$home/run.log" 2>&1

cat "$home/run.log" "$home/.claude/debug/"*.txt 2>/dev/null \
  | grep -E -A8 'ERROR.*fallow|hook-load' | grep -vE '^\s+at ' | sed -E 's/^[0-9TZ:.-]+ //'
cat "$home/run.log" "$home/.claude/debug/"*.txt 2>/dev/null \
  | grep -E 'Loading hooks from plugin|hooks module fallow|Registered [0-9]+ hooks' \
  | sed -E 's/^[0-9TZ:.-]+ //' | sort -u

# A failed setup step fails the check, also when the debug log looks good.
exit "$failed"
