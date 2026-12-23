#!/usr/bin/env bash
# Fixture suite for .github/scripts/required-workflow-runs.jq: which pr-gates
# runs security-verdict.yml re-runs after a Security lens pass (DOR-5750).
# Needs jq.
#
#   bash scripts/test-required-workflow-runs.sh
set -uo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
pass=0
fail=0
check() { # name, expected, actual
  if [ "$2" = "$3" ]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    printf 'FAIL  %s\n        expected: %s\n        actual:   %s\n' "$1" "$2" "$3" >&2
  fi
}
reruns() { # runs-json, max
  jq -c -L "$repo_root/.github/scripts" --argjson max "$2" \
    'include "required-workflow-runs"; unpassed_reruns("pr-gates.yml"; $max)' <<<"$1"
}
run() { # id path status conclusion created_at
  printf '{"id":%s,"path":"%s","status":"%s","conclusion":%s,"created_at":"%s","name":"pr-gates"}' \
    "$1" "$2" "$3" "$4" "$5"
}
P=.github/workflows/pr-gates.yml

check 'no runs, nothing to re-run' '[]' "$(reruns '[]' 6)"
check 'failed runs are re-run, newest first' '[2,1]' \
  "$(reruns "[$(run 1 $P completed '"failure"' 2026-12-01T10:00:00Z),$(run 2 $P completed '"failure"' 2026-12-01T11:00:00Z)]" 6)"
check 'passed, skipped and neutral runs are not' '[4]' \
  "$(reruns "[$(run 1 $P completed '"success"' 2026-12-01T10:00:00Z),$(run 2 $P completed '"skipped"' 2026-12-01T10:01:00Z),$(run 3 $P completed '"neutral"' 2026-12-01T10:02:00Z),$(run 4 $P completed '"cancelled"' 2026-12-01T10:03:00Z)]" 6)"
check 'a run still going is left alone' '[]' \
  "$(reruns "[$(run 1 $P in_progress null 2026-12-01T10:00:00Z)]" 6)"
check 'a path with anything after it does not count' '[]' \
  "$(reruns "[$(run 1 "$P@refs/pull/9/merge" completed '"failure"' 2026-12-01T10:00:00Z)]" 6)"
check 'a file named pr-gates.yml@x.yml is not pr-gates.yml' '[]' \
  "$(reruns "[$(run 1 "$P@x.yml" completed '"failure"' 2026-12-01T10:00:00Z)]" 6)"
check 'a run with no path does not count' '[]' \
  "$(reruns '[{"id":1,"status":"completed","conclusion":"failure","created_at":"2026-12-01T10:00:00Z"}]' 6)"
check 'another workflow named pr-gates does not count' '[]' \
  "$(reruns "[$(run 1 .github/workflows/evil.yml completed '"failure"' 2026-12-01T10:00:00Z),$(run 2 .github/workflows/pr-gates.yml.bak completed '"failure"' 2026-12-01T10:00:00Z)]" 6)"
check 'at most max, the newest' '[3,2]' \
  "$(reruns "[$(run 1 $P completed '"failure"' 2026-12-01T10:00:00Z),$(run 2 $P completed '"failure"' 2026-12-01T11:00:00Z),$(run 3 $P completed '"failure"' 2026-12-01T12:00:00Z)]" 2)"

echo "required-workflow-runs fixtures: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
