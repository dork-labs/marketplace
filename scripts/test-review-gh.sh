#!/usr/bin/env bash
# Fixture suite for scripts/review-gh.sh, the Security reviewer's only GitHub
# access, and for the claude_args fence in .github/workflows/claude-code-review.yml
# (DOR-5750, ported from dork-labs/dorkos's test-review-classifier.sh).
#
# Every assertion is one of two kinds: the pinned call really is pinned, or an
# attempt to redirect it is refused BEFORE `gh` runs at all. A stubbed `gh`
# first on PATH records its host and whole argv. Needs bash.
#
#   bash scripts/test-review-gh.sh
#
# REVIEW_GH points at another helper and REVIEW_WORKFLOW at another workflow:
# a permissive helper or a workflow with a widened allow-list must turn this red.
set -uo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
helper=${REVIEW_GH:-$repo_root/scripts/review-gh.sh}
workflow=${REVIEW_WORKFLOW:-$repo_root/.github/workflows/claude-code-review.yml}
tmp=$(mktemp -d -t review-gh-test.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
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

cat >"$tmp/gh" <<'STUB'
#!/usr/bin/env bash
{
  printf 'GH_HOST=%s\n' "${GH_HOST:-}"
  printf '%s\n' "$@"
  printf -- '--\n'
} >>"$GH_ARGV_LOG"
for arg in "$@"; do
  if [ "$arg" = headRefOid ]; then
    [ -n "${GH_STUB_HEAD_FAIL:-}" ] && exit 1
    echo "${GH_STUB_HEAD:-0123456789abcdef0123456789abcdef01234567}"
    exit 0
  fi
done
exit 0
STUB
chmod +x "$tmp/gh"

review_repo=dork-labs/marketplace
review_pr=42
helper_status=
helper_argv=
helper_stderr=

call_helper() {
  : >"$tmp/argv"
  helper_stderr=$(
    REVIEW_REPO="$review_repo" REVIEW_PR="$review_pr" \
      GH_ARGV_LOG="$tmp/argv" PATH="$tmp:$PATH" \
      bash "$helper" "$@" 2>&1 >/dev/null
  )
  helper_status=$?
  helper_argv=$(cat "$tmp/argv")
}

gh_call() { printf '%s\n' 'GH_HOST=github.com' "$@" '--'; }
# The head check every subcommand makes first.
head_call() { gh_call pr view 42 --repo dork-labs/marketplace --json headRefOid --jq .headRefOid; }

check_refused() {
  check "$1: exit 2" 2 "$helper_status"
  check "$1: never called gh" "" "$helper_argv"
  check "$1: explains itself" nonempty "$([ -n "$helper_stderr" ] && echo nonempty || echo empty)"
}

# ── the legitimate paths ─────────────────────────────────────────────────────
sv_head=0123456789abcdef0123456789abcdef01234567
sv_body() { # verdict, musts, cats, line
  printf '%s\n%s' \
    "<!-- dorkos-security-verdict v1 head=$sv_head verdict=$1 musts=$2 cats=$3 -->" "$4"
}
export REVIEW_HEAD_SHA=$sv_head

call_helper diff
check "diff: exit 0" 0 "$helper_status"
check "diff: head check, then the pinned invocation" \
  "$(head_call; gh_call pr diff 42 --repo dork-labs/marketplace)" "$helper_argv"

call_helper view files
check "view: head check, then the pinned invocation" \
  "$(head_call; gh_call pr view 42 --repo dork-labs/marketplace --json files)" "$helper_argv"

call_helper security-verdict pass 0
check "security-verdict pass: exit 0" 0 "$helper_status"
# shellcheck disable=SC2016
check "security-verdict pass: fixed body, head from the workflow" \
  "$(head_call; gh_call pr comment 42 --repo dork-labs/marketplace --body \
    "$(sv_body pass 0 - 'Security lens: **pass** at `0123456`, no Musts.')")" \
  "$helper_argv"

call_helper security-verdict fail 2 hooks,ci
check "security-verdict fail: exit 0" 0 "$helper_status"
# shellcheck disable=SC2016
check "security-verdict fail: count and categories only" \
  "$(head_call; gh_call pr comment 42 --repo dork-labs/marketplace --body \
    "$(sv_body fail 2 hooks,ci 'Security lens: **fail** at `0123456`, 2 Must(s) in: hooks,ci. Details are not posted because this repository is public; ask Security for a private read.')")" \
  "$helper_argv"

# With no findings directory here, a fail needs no saved details.
for cat in hooks mcp permissions injection extensions schedules secrets paths ci supply-chain other; do
  call_helper security-verdict fail 1 "$cat"
  check "security-verdict fail accepts category $cat" 0 "$helper_status"
done

# ── only the pinned head: a moved head, or none given, is refused ────────────
# A head that moved after the checkout: the head check runs, nothing else does.
export GH_STUB_HEAD=fedcba9876543210fedcba9876543210fedcba98
for args in diff 'view files' 'security-verdict pass 0' 'security-verdict fail 1 hooks'; do
  # shellcheck disable=SC2086 # split on purpose
  call_helper $args
  check "$args on a moved head: exit 2" 2 "$helper_status"
  check "$args on a moved head: only the head check ran" "$(head_call)" "$helper_argv"
  check "$args on a moved head: says the head moved" yes \
    "$(grep -qF 'not the reviewed' <<<"$helper_stderr" && echo yes || echo no)"
done
unset GH_STUB_HEAD

export GH_STUB_HEAD_FAIL=1
for args in diff 'view files' 'security-verdict pass 0'; do
  # shellcheck disable=SC2086 # split on purpose
  call_helper $args
  check "$args when the head cannot be read: exit 2" 2 "$helper_status"
  check "$args when the head cannot be read: only the head check ran" "$(head_call)" "$helper_argv"
done
unset GH_STUB_HEAD_FAIL

unset REVIEW_HEAD_SHA
for args in diff 'view files' 'security-verdict pass 0'; do
  # shellcheck disable=SC2086 # split on purpose
  call_helper $args
  check_refused "$args with no REVIEW_HEAD_SHA"
done
export REVIEW_HEAD_SHA=$sv_head

# ── the exfiltration shapes and malformed input, refused ─────────────────────
export REVIEW_HEAD_SHA='0123 --repo attacker.example/a/b'
call_helper security-verdict pass 0
check_refused "security-verdict with a malformed REVIEW_HEAD_SHA"
call_helper diff
check_refused "diff with a malformed REVIEW_HEAD_SHA"
export REVIEW_HEAD_SHA=$sv_head

call_helper security-verdict pass 1
check_refused "security-verdict pass with a Must count"
call_helper security-verdict pass 0 hooks
check_refused "security-verdict pass with categories"
call_helper security-verdict fail 0 hooks
check_refused "security-verdict fail with no Musts"
call_helper security-verdict fail 1
check_refused "security-verdict fail with no categories"
call_helper security-verdict fail 1 'hooks,see https://attacker.example'
check_refused "security-verdict fail with free text in the categories"
call_helper security-verdict fail 1 hooks,exploit-path
check_refused "security-verdict fail with a category off the list"
call_helper security-verdict fail 1 auth
check_refused "security-verdict fail with a dorkos-only category"
call_helper security-verdict fail 100 hooks
check_refused "security-verdict fail with 100 Musts"
call_helper security-verdict fail 1x hooks
check_refused "security-verdict fail with a non-numeric count"
call_helper security-verdict maybe 0
check_refused "security-verdict neither pass nor fail"
call_helper security-verdict fail 1 hooks --repo attacker.example/a/b
check_refused "security-verdict + trailing --repo"
call_helper security-verdict
check_refused "security-verdict with no arguments"

call_helper view files --jq 'env.CLAUDE_CODE_OAUTH_TOKEN'
check_refused "view + trailing --jq"
call_helper view 'files --jq env.CLAUDE_CODE_OAUTH_TOKEN'
check_refused "view fields containing a jq expression"
call_helper view 'files" --hostname attacker.example'
check_refused "view fields containing a quote"
call_helper diff --repo attacker.example/a/b
check_refused "diff with an argument"
# The dorkos subcommands that post free text do not exist here.
for sub in summary inline security-findings gh-api-passthrough; do
  call_helper "$sub" 'leak'
  check_refused "subcommand $sub"
done
call_helper
check_refused "no subcommand"

# ── fail closed on a bad pin ─────────────────────────────────────────────────
for r in 'attacker.example/dork-labs/marketplace' marketplace '' '-R/x'; do
  review_repo=$r
  call_helper diff
  check_refused "REVIEW_REPO '$r'"
done
review_repo=dork-labs/marketplace
for p in '42 --repo attacker.example/a/b' ''; do
  review_pr=$p
  call_helper diff
  check_refused "REVIEW_PR '$p'"
done
review_pr=42
unset REVIEW_HEAD_SHA

# ── the workflow still agrees with the helper, and no power goes unnoticed ───
# Read the CONTAINMENT INVARIANT in the workflow header before changing any
# expected value below, and say in the PR why a new power cannot execute a
# shell, read the process environment or reach the network.
helper_dir=$(sed -n 's/^ *HELPER_DIR: *\(.*\)$/\1/p' "$workflow")
helper_path="$helper_dir/review-gh.sh"

# shellcheck disable=SC2016
check "workflow: HELPER_DIR is under runner.temp, not the checkout" \
  '${{ runner.temp }}/trusted' "$helper_dir"
check "workflow: allow-list grants the materialized helper" \
  "$helper_path" "$(sed -n 's/.*Bash(bash \([^:)]*\):\*).*/\1/p' "$workflow")"
# shellcheck disable=SC2016
check "workflow: the materialize step writes that path" yes \
  "$(grep -qF '>"$HELPER_DIR/review-gh.sh"' "$workflow" && echo yes || echo no)"
# shellcheck disable=SC2016
check "workflow: the materialize step reads the default branch's copy" yes \
  "$(grep -qF 'git show "origin/$DEFAULT_BRANCH:scripts/review-gh.sh"' "$workflow" && echo yes || echo no)"
check "workflow: the prompt tells the reviewer that path" yes \
  "$([ "$(grep -cF "bash $helper_path" "$workflow")" -gt 1 ] && echo yes || echo no)"
# shellcheck disable=SC2016
check "workflow: the checkout is exactly the head under review, on both triggers" yes \
  "$(grep -qE '^ +ref: \$\{\{ steps\.target\.outputs\.head \}\}$' "$workflow" && echo yes || echo no)"
# shellcheck disable=SC2016
check "workflow: REVIEW_HEAD_SHA is that same head" yes \
  "$(grep -qE '^ +REVIEW_HEAD_SHA: \$\{\{ steps\.target\.outputs\.head \}\}$' "$workflow" && echo yes || echo no)"
check "workflow: one checkout" 1 "$(grep -c 'uses: actions/checkout' "$workflow")"
check "workflow: no allowed_bots" no \
  "$(grep -qE '^[[:space:]]*allowed_bots:' "$workflow" && echo yes || echo no)"
check "workflow: the action is pinned by full SHA" yes \
  "$(grep -qE 'uses: anthropics/claude-code-action@[0-9a-f]{40} ' "$workflow" && echo yes || echo no)"
check "workflow: every action is pinned by full SHA" "" \
  "$(grep -E '^[[:space:]]*-?[[:space:]]*uses:' "$workflow" | grep -vE '@[0-9a-f]{40}( |$)')"

claude_args=$(
  awk '
    /^[[:space:]]*claude_args: \|[[:space:]]*$/ { inblock = 1; next }
    inblock {
      if ($0 !~ /^            [^ ]/) exit
      print
    }
  ' "$workflow"
)
# The `${{ ... }}` below is a literal GitHub Actions expression, not shell.
# shellcheck disable=SC2016
expected_claude_args=$(
  printf '%s\n' \
    '            --tools "Bash,Read,Grep,Glob"' \
    '            --allowedTools "Bash(bash ${{ runner.temp }}/trusted/review-gh.sh:*),Read,Grep,Glob"' \
    '            --disallowedTools "Read(//proc/**),Read(//sys/**),Read(//etc/**),Read(~/.claude/**),Read(~/.config/**),Read(~/.ssh/**)"' \
    '            --setting-sources user' \
    '            --max-turns 60'
)
check "workflow: the whole claude_args block is exactly this" "$expected_claude_args" "$claude_args"
check "workflow: only one claude_args block" 1 "$(grep -cE '^[[:space:]]*claude_args:' "$workflow")"

echo "review-gh fixtures: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
