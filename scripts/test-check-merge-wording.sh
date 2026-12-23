#!/usr/bin/env bash
# Fixture suite for scripts/check-merge-wording.sh, the check that fails on
# retired merge wording (an arming gate, re-arming, a hold until Security or a
# review reads a PR, a waiver file) outside history.
#
# THE DETECTOR MUST BE ABLE TO FAIL. Each case builds a throwaway git checkout
# with one tracked file and runs the real check on it: every retired spelling
# must fail, and every current word (hold, --hold, not-held, gh pr merge --auto)
# must pass, as must an allow-listed path, a marked line, an untracked file and
# a binary one.
#
#   bash scripts/test-check-merge-wording.sh
#   CHECK=/path/to/other.sh bash scripts/test-check-merge-wording.sh

set -uo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
check=${CHECK:-$repo_root/scripts/check-merge-wording.sh}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

pass=0
fail=0
n=0

# run <want: flag|pass> <path> <text> [tracked: yes|no]
run() {
  local want=$1 path=$2 text=$3 tracked=${4:-yes} dir got
  n=$((n + 1))
  dir=$tmp/case$n
  mkdir -p "$dir/scripts/merge-wording" "$dir/$(dirname "$path")"
  git -C "$dir" init -q
  printf 'history/*\n' >"$dir/scripts/merge-wording/allowlist.txt"
  printf '%s\n' "$text" >"$dir/$path"
  git -C "$dir" add scripts/merge-wording/allowlist.txt
  [ "$tracked" = yes ] && git -C "$dir" add -- "$path"
  if bash "$check" "$dir" >/dev/null 2>&1; then got=pass; else got=flag; fi
  if [ "$got" = "$want" ]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    printf 'FAIL  want %s, got %s: %s: %s\n' "$want" "$got" "$path" "$text" >&2
  fi
}

# Retired: each one must fail the check.
run flag docs/a.md 'Run scripts/arm.sh when the checks go green.'
run flag docs/a.md 'Ask the arm-door to open it.'
run flag docs/a.md 'The rules live in scripts/should-arm-automerge.sh.'
run flag docs/a.md 'Never arm a draft.'
run flag docs/a.md 'never arms a PR with a red check'
run flag docs/a.md 'If the queue drops it, re-arm once.'
run flag docs/a.md 'It re-armed the PR.'
run flag docs/a.md 'Arm your own PR when you open it.'
run flag docs/a.md 'Authors arm their PR at open.'
run flag docs/a.md 'Put it on hold until Security reads it.'
run flag docs/a.md 'Keep `hold` on "until Security OKs".'
run flag docs/a.md 'Hold the PR for a review.'
run flag docs/a.md 'holding it for @security-auditor'
run flag docs/a.md 'Write the reason in the waiver file.'
run flag docs/a.md 'A merge-tail arming pass runs hourly.'
run flag docs/a.md 'A PR merges once security-reviewed is on its head.'
run flag scripts/x.sh '# then RE-ARM it'
run flag docs/a.md 'Never arm a draft. <!-- not a marker -->'

# Current or unrelated: each one must pass.
run pass docs/a.md 'Run scripts/alarm.sh when the disk fills.'
run pass docs/a.md 'A person adds `hold` to keep a PR from merging.'
run pass docs/a.md 'flow pr --hold keeps it open.'
run pass docs/a.md 'The not-held state is the default.'
run pass docs/a.md 'Open it, then gh pr merge --auto --squash --match-head-commit <sha> <n>.'
run pass docs/a.md 'A security-reviewed label alone is never a sign-off.'
run pass docs/a.md 'Security does not read security-reviewed.'
run pass src/a.ts "const LABEL = 'security-reviewed';"
run pass docs/a.md 'Installing never arms a cron; the schedule stays off.'
run pass docs/a.md 'The threshold for a security path is low.'
run pass docs/a.md 'Firearms and farm animals.'
run pass docs/a.md 'The household holds a review every year.'
run pass history/old.md 'Never arm a draft.'
run pass docs/a.md 'Never arm a draft. <!-- merge-wording-allow: quoting the old rule -->'
run pass docs/a.md 'Never arm a draft.' no

# A binary file is not text, whatever its bytes spell.
n=$((n + 1))
dir=$tmp/case$n
mkdir -p "$dir/scripts/merge-wording"
git -C "$dir" init -q
: >"$dir/scripts/merge-wording/allowlist.txt"
printf 'Never arm a draft.\0\001\002' >"$dir/blob.bin"
git -C "$dir" add scripts/merge-wording/allowlist.txt blob.bin
if bash "$check" "$dir" >/dev/null 2>&1; then
  pass=$((pass + 1))
else
  fail=$((fail + 1))
  printf 'FAIL  flagged a binary file\n' >&2
fi

# A broken scan must fail, not pass by finding nothing.
if bash "$check" "$tmp/not-a-checkout" >/dev/null 2>&1; then
  fail=$((fail + 1))
  printf 'FAIL  a folder that is not a git checkout passed\n' >&2
else
  pass=$((pass + 1))
fi

echo "check-merge-wording fixtures: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
