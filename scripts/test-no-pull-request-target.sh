#!/usr/bin/env bash
# No workflow here may start on `pull_request_target` (Dec 12, 2026).
#
# WHY. Since Dec 2, 2026 GitHub refuses to start `pull_request_target` workflows
# on a public repository unless an Actions policy allows the event. The run ends
# in `startup_failure` before any job, the API gives no reason, and a re-run
# does not help. security-review-initialize started that way, so from Dec 2 no
# PR here got a `security-review` verdict and `security-gate` failed with
# "verdict not yet written" on every security path. dorkos hit the same
# (dork-labs/dorkos #5394, whose ci-steward test this ports).
#
# USE INSTEAD `workflow_run` after a `pull_request` workflow
# (security-review-request.yml and security-review-initialize.yml are the
# pattern), or `pull_request` itself. Both still start.
#
# It reads only each workflow's top-level `on:` block, so a comment or an
# expression that names the event (security-gate.yml's concurrency group) is
# fine; a trigger in any spelling is not.
#
#   bash scripts/test-no-pull-request-target.sh

set -uo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# Prints the `on:` block of the workflow on stdin, comments dropped: the `on:`
# line's own value, then every more-indented line under it, up to the next
# top-level key. `on`, `"on"`, `'on'` and YAML 1.1's `true` all count.
on_block() {
  awk '
    { sub(/(^|[[:space:]])#.*/, "") }
    /^[^[:space:]]/ {
      inside = ($0 ~ /^("on"|'"'"'on'"'"'|on|true)[[:space:]]*:/)
      if (inside) { line = $0; sub(/^[^:]*:/, "", line); print line }
      next
    }
    inside { print }
  '
}

# A trigger by that name in an `on:` block: a key, a list item, or one entry of
# a flow list or the scalar itself. `pull_request_target_x` is not the event.
names_target() {
  on_block | LC_ALL=C grep -E -- '(^|[^A-Za-z0-9_-])["'"'"']?pull_request_target["'"'"']?([^A-Za-z0-9_-]|$)' >/dev/null
}

files=()
for file in "$repo_root"/.github/workflows/*.yml "$repo_root"/.github/workflows/*.yaml; do
  [ -f "$file" ] && files+=("$file")
done
# A list this short would mean a moved directory, and an empty scan passes by vacuum.
if [ "${#files[@]}" -lt 5 ]; then
  printf 'FAIL  only %s workflows to scan; the globs above no longer match this repo\n' "${#files[@]}" >&2
  exit 1
fi

fail=0
found=()
for file in "${files[@]}"; do
  if names_target <"$file"; then found+=("${file#"$repo_root"/}"); fi
done
if [ "${#found[@]}" -gt 0 ]; then
  printf 'FAIL  a workflow starts on pull_request_target, which GitHub no longer starts here:\n' >&2
  printf '        %s\n' "${found[@]}" >&2
  printf '        Use workflow_run after a pull_request workflow, or pull_request (see this file'"'"'s header).\n' >&2
  fail=1
fi

# The scan reads real triggers: the initializer's workflow_run must show up.
if ! on_block <"$repo_root/.github/workflows/security-review-initialize.yml" |
  LC_ALL=C grep -E -- '^[[:space:]]+workflow_run:' >/dev/null; then
  printf 'FAIL  could not read security-review-initialize.yml'"'"'s workflow_run trigger; the reader is broken\n' >&2
  fail=1
fi

# THE DETECTOR MUST BE ABLE TO FAIL. Spellings it has to catch, and the
# mentions it has to leave alone.
for bad in \
  $'on: pull_request_target\njobs: {}' \
  $'on: [push, pull_request_target]\njobs: {}' \
  $'on:\n  pull_request_target:\n    types: [opened]\njobs: {}' \
  $'on:\n  - push\n  - pull_request_target\njobs: {}' \
  $'"on":\n  pull_request_target:\njobs: {}' \
  $'true:\n  pull_request_target:\njobs: {}' \
  $'name: x\non:\n  push:\n\n  "pull_request_target":   # moved\njobs: {}'; do
  if ! names_target <<<"$bad"; then
    printf 'FAIL  the detector missed:\n%s\n' "$bad" >&2
    fail=1
  fi
done
for good in \
  $'# Never add a pull_request_target trigger.\non:\n  pull_request:\njobs: {}' \
  $'on:\n  pull_request:   # not pull_request_target\njobs: {}' \
  $'on:\n  pull_request:\nconcurrency:\n  group: ${{ github.event_name == \'pull_request_target\' }}\njobs: {}' \
  $'on:\n  workflow_run:\n    workflows: [security-review-request]\njobs: {}' \
  $'on:\n  pull_request_target_like:\njobs: {}'; do
  if names_target <<<"$good"; then
    printf 'FAIL  the detector flagged a safe workflow:\n%s\n' "$good" >&2
    fail=1
  fi
done
[ "$fail" -eq 0 ] || exit 1

printf 'no-pull-request-target: none of %s workflows starts on pull_request_target\n' "${#files[@]}"
