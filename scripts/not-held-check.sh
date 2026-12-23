#!/usr/bin/env bash
# not-held-check.sh — fail while a pull request carries a hold label.
#
#   scripts/not-held-check.sh <pr-number>
#   scripts/not-held-check.sh --queue-ref <merge-group head ref>
#
# The decision behind .github/workflows/not-held.yml (DOR-5205). A PR here
# turns on auto-merge the moment it opens (scripts/open-pr.sh), so a hold label
# has to stop a merge by itself: GitHub neither merges nor enqueues a PR while a
# required check is red, and on a merge-queue entry a red check takes the PR
# back out. Taking the label off re-runs the check and the PR goes on.
# Ported from dork-labs/dorkos (scripts/not-held-check.sh).
#
# The hold labels are exactly `hold`, `do-not-merge`, `wip` and `blocked`, in
# any case (`HOLD`, `WIP`). A label that only contains one (`on-hold`,
# `hold-review`) is not a hold.
#
# --queue-ref takes the merge group's head ref,
# `refs/heads/gh-readonly-queue/main/pr-<n>-<40-hex sha>`, and checks PR <n>.
# Any other ref is a usage error, so the check fails closed.
#
# When the PR is held, it prints the latest comment starting `hold:` (best
# effort), so the red check says why and who lifts it. hold-reason-check.sh is
# the separate advisory rule that a hold says why.
#
# Reads PR metadata only, through `gh api` (GH overrides the binary); it never
# needs the PR's code. REPO defaults to $GITHUB_REPOSITORY, then
# dork-labs/marketplace. Fixtures: scripts/test-not-held-check.sh.
#
# Exit codes: 0 not held; 1 held; 2 usage, a ref that names no queue entry, or
# GitHub could not be read (a gate that cannot read the labels fails closed).

set -euo pipefail

GH=${GH:-gh}
REPO=${REPO:-${GITHUB_REPOSITORY:-dork-labs/marketplace}}
HOLD_LABELS_RE='^(hold|do-not-merge|wip|blocked)$'
QUEUE_REF_RE='^refs/heads/gh-readonly-queue/main/pr-([1-9][0-9]*)-[0-9a-f]{40}$'

usage() {
  echo "usage: not-held-check.sh <pr-number> | --queue-ref <merge-group head ref>" >&2
  exit 2
}

if [ "${1:-}" = --queue-ref ]; then
  [ $# -eq 2 ] || usage
  [[ "$2" =~ $QUEUE_REF_RE ]] || {
    echo "not-held-check: not a merge-queue ref for main: $2" >&2
    exit 2
  }
  pr=${BASH_REMATCH[1]}
else
  [ $# -eq 1 ] && [[ "$1" =~ ^[1-9][0-9]*$ ]] || usage
  pr=$1
fi

labels=$("$GH" api --paginate "repos/$REPO/issues/$pr/labels?per_page=100" --jq '.[].name') || {
  echo "not-held-check: could not read the labels of #$pr" >&2
  exit 2
}
held=$(grep -iE "$HOLD_LABELS_RE" <<<"$labels" | paste -sd, -) || held=""
if [ -z "$held" ]; then
  echo "OK: #$pr is not held"
  exit 0
fi

# Best effort: the latest `hold: <reason>` comment, so the red check says why.
reason=$("$GH" api --paginate "repos/$REPO/issues/$pr/comments?per_page=100" --jq '.[].body | tojson' 2>/dev/null |
  jq -r 'select(test("^\\s*hold:\\s*\\S")) | sub("^\\s+"; "") | split("\n")[0]' 2>/dev/null | tail -1) || reason=""

{
  echo "HELD: #$pr has the label $held, so it cannot merge."
  if [ -n "$reason" ]; then
    echo "Reason given: $reason"
  else
    echo "No comment starting \"hold:\" says why (the hold-reason check flags that)."
  fi
  echo "Whoever set it lifts it by taking the label off; this check then re-runs and passes."
} >&2
exit 1
