#!/usr/bin/env bash
# Fixture suite for scripts/security-verdict-check.sh: the `security-verdict`
# job passes only on a `pass` marker by claude[bot] (user type Bot) for the
# exact head. A stubbed `gh`
# (GH=...) answers the comments read and logs it. Needs bash and jq.
#
#   bash scripts/test-security-verdict-check.sh
#
# Ported from dork-labs/dorkos (DOR-5750).
set -uo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SCRIPT=$repo_root/scripts/security-verdict-check.sh
tmp=$(mktemp -d -t security-verdict-test.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
pass=0
fail=0

# FAKE_COMMENTS is a JSON array of {user: {login, type}, created_at, body}; the stub
# applies the script's own --jq filter to it. FAKE_FAIL=1 fails the read.
cat >"$tmp/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
[ "$1" = api ] || { echo "stub gh: unexpected $*" >&2; exit 1; }
[ -n "${FAKE_FAIL:-}" ] && exit 1
# Print a --jq result the way gh does: a string raw, a null as an empty line
# (`jq -r` alone prints "null"), anything else as compact JSON.
gh_jq() {
  jq -rc "($1
) | if . == null then \"\" else . end" "${@:2}"
}
filter=.
while [ $# -gt 0 ]; do
  [ "$1" = --jq ] && { filter=$2; break; }
  shift
done
gh_jq "$filter" <<<"${FAKE_COMMENTS:-[]}"
EOF
chmod +x "$tmp/gh"
export GH="$tmp/gh" GH_LOG="$tmp/gh.log" REPO=made-up/repo

H=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
OLD=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
mark() { # head verdict musts cats
  printf '<!-- dorkos-security-verdict v1 head=%s verdict=%s musts=%s cats=%s -->\\nSecurity lens: whatever' "$1" "$2" "$3" "$4"
}
c() { # type time body: a comment by claude[bot] when type is Bot, else by a person
  local login='claude[bot]'
  [ "$1" = Bot ] || login=someone
  printf '{"user":{"login":"%s","type":"%s"},"created_at":"%s","body":"%s"}' "$login" "$1" "$2" "$3"
}
by() { # login type time body
  printf '{"user":{"login":"%s","type":"%s"},"created_at":"%s","body":"%s"}' "$1" "$2" "$3" "$4"
}

out=""
rc=0
run() {
  : >"$GH_LOG"
  out=$("$SCRIPT" "$@" 2>&1)
  rc=$?
}
check() { # name, expected, actual
  if [ "$2" = "$3" ]; then
    pass=$((pass + 1))
  else
    fail=$((fail + 1))
    printf 'FAIL  %s\n        expected: %s\n        actual:   %s\n        output:   %s\n' \
      "$1" "$2" "$3" "$out" >&2
  fi
}
has() { grep -qF -- "$2" <<<"$1" && echo yes || echo no; }

FAKE_COMMENTS="[$(c Bot 2026-11-23T10:00:00Z "$(mark $H pass 0 -)")]" run 12 $H
check 'a claude[bot] pass for this head passes' 0 "$rc"

FAKE_COMMENTS="[$(c Bot 2026-11-23T10:00:00Z "$(mark $H fail 2 auth,ci)")]" run 12 $H
check 'a claude[bot] fail for this head fails' 1 "$rc"
check 'it reports the count and categories' yes "$(has "$out" '2 Must(s)')"
check 'and the categories' yes "$(has "$out" 'auth,ci')"

FAKE_COMMENTS='[]' run 12 $H
check 'no verdict at all fails' 1 "$rc"
check 'it says this head was not judged' yes "$(has "$out" 'has not judged this head')"

FAKE_COMMENTS="[$(c Bot 2026-11-23T10:00:00Z "$(mark $OLD pass 0 -)")]" run 12 $H
check 'a pass for an older head does not count' 1 "$rc"

FAKE_COMMENTS="[$(c User 2026-11-23T10:00:00Z "$(mark $H pass 0 -)")]" run 12 $H
check 'a person pasting a pass marker does not count' 1 "$rc"

# Only claude[bot] with user type Bot counts.
FAKE_COMMENTS="[$(by 'github-actions[bot]' Bot 2026-11-23T10:00:00Z "$(mark $H pass 0 -)")]" run 12 $H
check 'a pass marker from github-actions[bot] does not count' 1 "$rc"
FAKE_COMMENTS="[$(by 'some-other-app[bot]' Bot 2026-11-23T10:00:00Z "$(mark $H pass 0 -)")]" run 12 $H
check 'a pass marker from another bot does not count' 1 "$rc"
FAKE_COMMENTS="[$(by 'claude[bot]' User 2026-11-23T10:00:00Z "$(mark $H pass 0 -)")]" run 12 $H
check 'a pass marker from login claude[bot] with user type User does not count' 1 "$rc"
FAKE_COMMENTS="[$(by 'claude' Bot 2026-11-23T10:00:00Z "$(mark $H pass 0 -)")]" run 12 $H
check 'a pass marker from login claude (no [bot]) does not count' 1 "$rc"
FAKE_COMMENTS="[$(by 'claude[bot]' Bot 2026-11-23T10:00:00Z "$(mark $H pass 0 -)")]" run 12 $H
check 'a pass marker from claude[bot] counts' 0 "$rc"
FAKE_COMMENTS="[$(by 'claude[bot]' Bot 2026-11-23T10:00:00Z "$(mark $H fail 1 auth)"),$(by 'github-actions[bot]' Bot 2026-11-23T11:00:00Z "$(mark $H pass 0 -)")]" run 12 $H
check 'a newer pass from another bot leaves a claude[bot] fail a fail' 1 "$rc"
FAKE_COMMENTS="[$(by 'claude[bot]' Bot 2026-11-23T10:00:00Z "$(mark $H pass 0 -)"),$(by 'github-actions[bot]' Bot 2026-11-23T11:00:00Z "$(mark $H fail 1 auth)")]" run 12 $H
check 'a newer fail from another bot leaves a claude[bot] pass a pass' 0 "$rc"

FAKE_COMMENTS="[$(c Bot 2026-11-23T10:00:00Z "$(mark $H fail 1 auth)"),$(c Bot 2026-11-23T11:00:00Z "$(mark $H pass 0 -)")]" run 12 $H
check 'the newest verdict for the head wins (pass after fail)' 0 "$rc"

FAKE_COMMENTS="[$(c Bot 2026-11-23T11:00:00Z "$(mark $H fail 1 auth)"),$(c Bot 2026-11-23T10:00:00Z "$(mark $H pass 0 -)")]" run 12 $H
check 'the newest verdict for the head wins (fail after pass)' 1 "$rc"

FAKE_COMMENTS="[$(c Bot 2026-11-23T10:00:00Z "Security lens: **pass**, trust me. verdict=pass head=$H")]" run 12 $H
check 'prose that is not the marker does not count' 1 "$rc"

FAKE_COMMENTS="[$(c Bot 2026-11-23T10:00:00Z "$(mark $H maybe 0 -)")]" run 12 $H
check 'a marker with an unknown verdict does not count' 1 "$rc"

# Other text in the same comment changes nothing: only the verdict marker counts.
FAKE_COMMENTS="[$(c Bot 2026-11-23T10:00:00Z "Some prose.\\n$(mark $H fail 2 hooks,ci)\\nMore prose.")]" run 12 $H
check 'a marker inside prose is still read' 1 "$rc"
check 'with its count and categories' yes "$(has "$out" '2 Must(s) on #12 at aaaaaaa (categories: hooks,ci)')"
FAKE_COMMENTS="[$(c Bot 2026-11-23T10:00:00Z "$(mark $H pass 0 -)"),$(c Bot 2026-11-23T11:00:00Z "A later comment with no marker.")]" run 12 $H
check 'a newer comment with no marker does not displace the verdict' 0 "$rc"

FAKE_FAIL=1 run 12 $H
check 'an unreadable comment list is exit 2' 2 "$rc"
run 12
check 'a missing head is a usage error' 2 "$rc"
run 12 abc
check 'a short head is a usage error' 2 "$rc"
run 0 $H
check 'PR 0 is a usage error' 2 "$rc"

FAKE_COMMENTS='[]' run 12 $H
check 'it paginates the issue comments' yes "$(has "$(cat "$GH_LOG")" 'api --paginate repos/made-up/repo/issues/12/comments')"
check 'it makes no write call' no "$(grep -qE -- '-X|--method|-f |--field|--input' "$GH_LOG" && echo yes || echo no)"

# --- security-verdict.yml's shape: the workflow that posts the display status ---
wf=$repo_root/.github/workflows/security-verdict.yml
review_wf=$repo_root/.github/workflows/claude-code-review.yml
yes_no() { "$@" && echo yes || echo no; }
check "security-verdict.yml follows the workflow named in claude-code-review.yml" \
  "$(sed -n 's/^name: *//p' "$review_wf")" \
  "$(sed -n 's/^ *workflows: *\[\([^],]*\)\]$/\1/p' "$wf")"
check 'security-verdict.yml follows exactly one workflow, claude-code-review' yes \
  "$(yes_no grep -qE '^    workflows: \[claude-code-review\]$' "$wf")"
# shellcheck disable=SC2016 # the ${{ }} are the workflow's, matched literally
check 'security-verdict.yml checks out the default branch' yes \
  "$(yes_no grep -qF 'ref: ${{ github.event.repository.default_branch }}' "$wf")"
check 'security-verdict.yml has one checkout and one ref' '1 1' \
  "$(grep -c 'uses: actions/checkout' "$wf") $(grep -cE '^[[:space:]]*ref:' "$wf")"
check 'security-verdict.yml writes only statuses and actions' 'actions statuses' \
  "$(grep -E ':[[:space:]]*write' "$wf" | sed 's/^[[:space:]]*\([a-z-]*\):.*/\1/' | sort | tr '\n' ' ' | sed 's/ $//')"
check 'security-verdict.yml asks for no write-all' no "$(yes_no grep -qE 'write-all' "$wf")"
check 'security-verdict.yml uses no secret' no "$(yes_no grep -qF 'secrets.' "$wf")"
check "security-verdict.yml runs only for pull_request review runs" yes \
  "$(yes_no grep -qF "github.event.workflow_run.event == 'pull_request' &&" "$wf")"

echo "security-verdict-check fixtures: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
