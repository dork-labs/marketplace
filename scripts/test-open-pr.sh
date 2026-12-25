#!/usr/bin/env bash
# Fixture suite for scripts/open-pr.sh, the one supported way to open a PR.
#
# Every rule the script carries is pinned here, because a rule that lives in
# prose drifts. Each case builds a real branch in a throwaway git repo with a
# local bare origin, and runs the script against a stubbed `gh` (GH=..., and
# on PATH) that logs every call and never reaches GitHub. Needs bash, git, jq
# and node. Ported from dork-labs/dorkos (scripts/test-open-pr.sh) with the
# script, minus the cases for the steps this repo does not have.
#
#   bash scripts/test-open-pr.sh
#   OPEN_PR_SCRIPT=/path/to/other.sh bash scripts/test-open-pr.sh
set -uo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SCRIPT=${OPEN_PR_SCRIPT:-$repo_root/scripts/open-pr.sh}
tmp=$(mktemp -d -t open-pr-test.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
pass=0
fail=0

# Hermetic git: no global hooks, templates or identity from the machine.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.invalid
export GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=fixture@example.invalid
unset CLAUDECODE CLAUDE_CODE_SESSION_ID CLAUDE_SESSION_ID CODEX_THREAD_ID OPENCODE DORKOS_HARNESS
unset CLAUDE_CODE_ENTRYPOINT CODEX_SANDBOX CODEX_SANDBOX_NETWORK_DISABLED FLOW_RUNTIME FLOW_HARNESS
unset DORKOS_SESSION_ID DORKOS_AGENT_ID DORKOS_SPACE_ID DORKOS_AGENT_TOKEN FLOW_SESSION_ID
unset OPEN_PR_CAP OPEN_PR_BASE OPEN_PR_REMOTE OPEN_PR_NODE CI
export CLAUDE_CONFIG_DIR=/nowhere/claude

# --- the stub gh -------------------------------------------------------------
# Logs each call to $GH_LOG. `pr list` prints $FAKE_PRS (the cap reads it);
# `pr create` copies the body it was given and remembers its labels; `pr view`
# answers with them and the head it was told ($FAKE_HEAD, else the clone's
# HEAD). FAKE_FAIL=list|create|comment|view|merge makes that call fail;
# FAKE_DROP_LABEL leaves that label out of `pr view`. `api repos/<repo>/rules/
# branches/main` prints $FAKE_RULES (default: a ruleset requiring not-held and
# pr-gates as status checks);
# FAKE_RULES_FAIL=1 makes that read fail.
mkdir -p "$tmp/bin"
cat >"$tmp/bin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
[ "${FAKE_FAIL:-}" = "$2" ] && { echo "gh: $2 boom" >&2; exit 1; }
case "$1 $2" in
  "pr list") printf '%s' "${FAKE_PRS:-[]}" ;;
  "pr create")
    shift 2
    : >"$GH_STATE.labels"
    while [ $# -gt 0 ]; do
      case "$1" in
        --label) printf '%s\n' "$2" >>"$GH_STATE.labels"; shift 2 ;;
        --body-file) cp "$2" "$GH_STATE.body"; shift 2 ;;
        *) shift ;;
      esac
    done
    echo "https://github.com/dork-labs/marketplace/pull/42"
    ;;
  "pr comment") ;;
  "pr merge") ;;
  "api repos/dork-labs/marketplace/rules/branches/main")
    [ -n "${FAKE_RULES_FAIL:-}" ] && { echo "gh: rules boom" >&2; exit 1; }
    rules='[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"not-held"},{"context":"pr-gates"}]}}]'
    printf '%s' "${FAKE_RULES:-$rules}"
    ;;
  "pr view")
    jq -cn --arg head "${FAKE_HEAD:-$(git rev-parse HEAD)}" --arg drop "${FAKE_DROP_LABEL:-}" \
      --rawfile l "$GH_STATE.labels" \
      '{headRefOid: $head, labels: [$l | split("\n")[] | select(. != "" and . != $drop) | {name: .}]}'
    ;;
  *) echo "stub gh: unexpected $*" >&2; exit 1 ;;
esac
EOF
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" GH="$tmp/bin/gh"
export GH_LOG="$tmp/gh.log" GH_STATE="$tmp/gh-state"

# --- stub node for the provenance builder ----------------------------------------
# open-pr.sh runs `$OPEN_PR_NODE --experimental-strip-types --no-warnings
# scripts/provenance-line.mts`. Most cases run a stub that logs its arguments to
# $tmp/node.log and prints the minimal line, so the suite stays fast; the
# provenance section swaps in failing stubs and the real node.
MINIMAL='<!-- agent:provenance {"v":2} -->'
stub_node() { # name, the stub's body
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >>"%s"\n%s\n' "$tmp/node.log" "$2" >"$tmp/bin/$1"
  chmod +x "$tmp/bin/$1"
}
stub_node node-minimal "echo '$MINIMAL'"
export OPEN_PR_NODE="$tmp/bin/node-minimal"
real_node=$(command -v node)

# --- the throwaway origin -----------------------------------------------------
git init -q --bare -b main "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/seed" 2>/dev/null
(
  cd "$tmp/seed" || exit 1
  echo seed >README.md
  git add -A && git commit -qm 'chore: seed' && git push -q origin main
) || { echo "could not build the fixture origin" >&2; exit 1; }

printf 'What changed and why.\n' >"$tmp/body.md"
n=0
work=""

# branch <subject> <path>... : a fresh clone on topic branch `topic`, one
# commit touching each path, pushed.
branch() {
  local subject=$1 path
  shift
  n=$((n + 1))
  work="$tmp/case-$n"
  git clone -q "$tmp/origin.git" "$work" 2>/dev/null
  (
    cd "$work" || exit 1
    git checkout -qb topic
    for path in "$@"; do
      mkdir -p "$(dirname "$path")"
      echo "change $n" >>"$path"
    done
    git add -A && git commit -qm "$subject" && git push -qf origin topic 2>/dev/null
  ) || { echo "could not build case $n" >&2; exit 1; }
}

out=""
rc=0
run() { # run the script on the current branch with these args
  : >"$GH_LOG"
  rm -f "$GH_STATE.labels" "$GH_STATE.body"
  out=$(cd "$work" && "$SCRIPT" "$@" 2>&1)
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
labels() { [ -s "$GH_STATE.labels" ] && paste -sd, "$GH_STATE.labels" || echo none; }
created() { grep -q '^pr create' "$GH_LOG" && echo yes || echo no; }
writes() { grep -cE '^pr (create|comment|merge|edit)' "$GH_LOG"; }
head_of() { git -C "$work" rev-parse HEAD; }
merged() { grep -qxF "pr merge https://github.com/dork-labs/marketplace/pull/42 --auto --squash --match-head-commit $(head_of)" "$GH_LOG" && echo yes || echo no; }
merge_calls() { grep -c '^pr merge' "$GH_LOG"; }

open() { run --title "t: x" --body-file "$tmp/body.md" "$@"; }

# --- a plain open -------------------------------------------------------------
branch 'fix(flow): x' plugins/flow/a.ts
open
check 'a plain branch opens' 0 "$rc"
check 'it opens against the marketplace repo, base main, from the branch' yes \
  "$(has "$(cat "$GH_LOG")" 'pr create -R dork-labs/marketplace --base main --head topic --title t: x --body-file ')"
check 'with no flags there are no labels' none "$(labels)"
check 'the URL is printed' yes "$(has "$out" 'url: https://github.com/dork-labs/marketplace/pull/42')"
check 'the head SHA is printed' yes "$(has "$out" "head: $(head_of)")"
check 'auto-merge is turned on, pinned to the head, squash' yes "$(merged)"
check 'exactly one pr merge call' 1 "$(merge_calls)"
check 'and it says so' yes "$(has "$out" "auto-merge: on: merges at $(head_of)")"
check 'it reads the PR back before turning auto-merge on' yes \
  "$(awk '/^pr view/ { v = NR } /^pr merge/ { m = NR } END { print (v && m && v < m) ? "yes" : "no" }' "$GH_LOG")"

# --- usage ----------------------------------------------------------------------
run --help
check '--help exits 0' 0 "$rc"
check '--help prints the usage line' yes "$(has "$out" 'scripts/open-pr.sh [-C <worktree>] --title "<type>(<scope>): <summary>" --body-file <file>')"
check '--help says when auto-merge goes on' yes "$(has "$out" 'Auto-merge goes on at open only once main requires not-held and pr-gates')"
check '--help runs no gh' '' "$(cat "$GH_LOG")"
run --body-file "$tmp/body.md"
check 'no --title is a usage error' 2 "$rc"
run --title '   ' --body-file "$tmp/body.md"
check 'a blank --title is a usage error' 2 "$rc"
run --title 't: x'
check 'no --body-file is a usage error' 2 "$rc"
run --title 't: x' --body-file "$tmp/missing.md"
check 'a missing body file is a usage error' 2 "$rc"
run --title 't: x' --body-file "$tmp/body.md" --nope
check 'an unknown flag is a usage error' 2 "$rc"
run --title 't: x' --body-file
check 'a flag with no value is a usage error' 2 "$rc"
check 'usage errors run no gh' '' "$(cat "$GH_LOG")"

# --- -C <worktree> -------------------------------------------------------------
# From an unrelated cwd (another checkout, on main), -C reads the branch, head and
# merge base from <path>. FAKE_HEAD because the stub gh runs in the caller's cwd.
run_from() { # cwd, args...
  local dir=$1
  shift
  : >"$GH_LOG"
  rm -f "$GH_STATE.labels" "$GH_STATE.body"
  out=$(cd "$dir" && FAKE_HEAD=$(head_of) bash "$SCRIPT" "$@" 2>&1)
  rc=$?
}
run_from "$tmp/seed" -C "$work" --title 't: x' --body-file "$tmp/body.md"
check '-C from another checkout opens' 0 "$rc"
check '-C opens the branch in <path>, not the cwd' yes \
  "$(has "$(cat "$GH_LOG")" 'pr create -R dork-labs/marketplace --base main --head topic ')"
check '-C prints the head of <path>' yes "$(has "$out" "head: $(head_of)")"
check '-C arms at the head of <path>' yes "$(merged)"
mkdir -p "$tmp/plain"
run_from "$tmp/plain" -C "$work" --title 't: x' --body-file "$tmp/body.md" --dry-run
check '-C from a cwd that is no repo at all works' "0,yes" "$rc,$(has "$out" "head: $(head_of) (topic)")"
run_from "$tmp/seed" -C "$work" --title 't: x' --body-file body.md --dry-run
check '-C reads a relative --body-file from the caller cwd, not <path>' 2 "$rc"
run_from "$tmp" -C "$work" --title 't: x' --body-file body.md --dry-run
check 'and finds it there' 0 "$rc"
run_from "$tmp/seed" -C "$tmp/plain" --title 't: x' --body-file "$tmp/body.md"
check '-C to a directory outside any git work tree is a usage error' 2 "$rc"
check 'and it says so' yes "$(has "$out" 'is not inside a git work tree')"
run_from "$tmp/seed" -C "$tmp/no-such-dir" --title 't: x' --body-file "$tmp/body.md"
check '-C to a missing directory is a usage error' 2 "$rc"
run_from "$tmp/seed" -C "$tmp/origin.git" --title 't: x' --body-file "$tmp/body.md"
check '-C to a bare repo (no work tree) is a usage error' 2 "$rc"
run_from "$tmp/seed" --title 't: x' --body-file "$tmp/body.md" -C
check '-C with no path is a usage error' 2 "$rc"
run_from "$tmp/seed" -C '' --title 't: x' --body-file "$tmp/body.md"
check '-C with an empty path is a usage error' 2 "$rc"
check '-C usage errors run no gh' '' "$(cat "$GH_LOG")"
run_from "$tmp/seed" --title 't: x' --body-file "$tmp/body.md"
check 'without -C it still reads the cwd (main there is refused)' "2,yes" "$rc,$(has "$out" 'you are on main')"

# --- refusals before gh -------------------------------------------------------
(cd "$work" && git checkout -q main)
open
check 'on main it is refused' 2 "$rc"
check 'on main it says so' yes "$(has "$out" 'you are on main')"
check 'on main it runs no gh' '' "$(cat "$GH_LOG")"
(cd "$work" && git checkout -q -b master)
open
check 'on master it is refused' 2 "$rc"
(cd "$work" && git checkout -q --detach topic)
open
check 'a detached HEAD is refused' 2 "$rc"
check 'a detached HEAD says so' yes "$(has "$out" 'HEAD is detached')"
(cd "$work" && git checkout -q -b empty origin/main)
open
check 'a branch with no changes against origin/main is refused' 2 "$rc"
check 'and it says so' yes "$(has "$out" 'changes nothing against origin/main')"
check 'and it runs no gh' '' "$(cat "$GH_LOG")"
(cd "$work" && git checkout -q topic)

# --- --extra-label ----------------------------------------------------------------
for label in hold HOLD do-not-merge DO-NOT-MERGE wip WIP blocked security-reviewed security-deep \
  design-ok qa-real-data qa-ok needs-qa-gate 'area:ci,hold'; do
  open --extra-label "$label"
  check "--extra-label '$label' is refused" 1 "$rc"
  check "--extra-label '$label' runs no gh" '' "$(cat "$GH_LOG")"
done
open --extra-label ''
check '--extra-label with no name is a usage error' 2 "$rc"
open --extra-label area:ci --extra-label flow
check 'ordinary extra labels go on at creation' 'area:ci,flow' "$(labels)"
check 'and auto-merge is still on' yes "$(merged)"
open --extra-label flow --extra-label flow
check 'a repeated extra label goes on once' 'flow' "$(labels)"
# One hold list everywhere (not-held-check.sh, hold-reason-check.sh): exactly
# hold, do-not-merge, wip, blocked. Look-alikes are ordinary labels.
for label in 'do not merge' on-hold hold-review; do
  open --extra-label "$label"
  check "--extra-label '$label' is not a hold label" "0,$label" "$rc,$(labels)"
done

# --- hold --------------------------------------------------------------------
open --hold 'waiting on the schema pin bump'
check 'with --hold it opens' 0 "$rc"
check 'with --hold, hold is a label at creation' 'hold' "$(labels)"
check 'with --hold, the reason is posted as a comment' yes \
  "$(has "$(cat "$GH_LOG")" 'pr comment https://github.com/dork-labs/marketplace/pull/42 --body hold: waiting on the schema pin bump')"
check 'a held PR never gets auto-merge' 0 "$(merge_calls)"
check 'and it says who turns it on' yes "$(has "$out" 'auto-merge: off: opened with --hold (whoever lifts the hold turns it on: gh pr merge <url> --auto --squash --match-head-commit')"
open --hold '  trimmed reason  ' --extra-label flow
check 'a hold reason is trimmed' yes "$(has "$(cat "$GH_LOG")" '--body hold: trimmed reason')"
check 'hold and extra labels together' 'hold,flow' "$(labels)"
open
check 'without --hold there is no hold label' none "$(labels)"
check 'without --hold there is no comment' no "$(grep -q '^pr comment' "$GH_LOG" && echo yes || echo no)"
open --hold ''
check '--hold with an empty reason is refused' 2 "$rc"
check '--hold with an empty reason opens nothing' no "$(created)"
open --hold '   '
check '--hold with a blank reason is refused' 2 "$rc"
open --hold $'two\nlines'
check '--hold with a two-line reason is refused' 2 "$rc"
open --hold
check '--hold with no value is refused' 2 "$rc"
FAKE_FAIL=comment open --hold 'waiting'
check 'a failed hold comment is exit 3' 3 "$rc"
check 'a failed hold comment says how to post it' yes "$(has "$out" 'gh pr comment https://github.com/dork-labs/marketplace/pull/42 --body "hold: waiting"')"

# --- draft --------------------------------------------------------------------
open --draft
check 'a draft opens' 0 "$rc"
check '--draft reaches gh' yes "$(has "$(grep '^pr create' "$GH_LOG")" '--draft')"
check 'a draft never gets auto-merge' 0 "$(merge_calls)"
check 'and it says how to turn it on later' yes "$(has "$out" 'auto-merge: off: a draft')"

# --- the cap ------------------------------------------------------------------
prs() { # count, isDraft, base
  jq -cn --argjson n "$1" --argjson d "$2" --arg b "$3" \
    '[range($n) | {number: (100 + .), isDraft: $d, baseRefName: $b, title: "PR \(.)"}]'
}
FAKE_PRS=$(prs 30 false main) open
check 'at the cap it is refused' 1 "$rc"
check 'the cap refusal is printed' yes "$(has "$out" 'open PRs: 30 of 30')"
check 'the cap refusal lists the open PRs' yes "$(has "$out" '#100 PR 0')"
check 'at the cap nothing is opened' no "$(created)"
FAKE_PRS=$(prs 29 false main) open
check 'one under the cap opens' 0 "$rc"
check 'and says the count' yes "$(has "$out" 'open PRs: 29 of 30; ok to open one')"
FAKE_PRS=$(jq -cn --argjson a "$(prs 30 true main)" --argjson b "$(prs 30 false release)" '$a + $b') open
check 'drafts and PRs into other branches do not count' 0 "$rc"
OPEN_PR_CAP=5 FAKE_PRS=$(prs 5 false main) open
check 'OPEN_PR_CAP sets the cap' 1 "$rc"
FAKE_PRS=$(prs 30 false main) open --p0 'main is red'
check '--p0 passes the cap' 0 "$rc"
check '--p0 prints its reason' yes "$(has "$out" 'opening anyway as a P0: main is red')"
open --p0 '  '
check '--p0 with a blank reason is a usage error' 2 "$rc"
OPEN_PR_CAP=abc open
check 'a cap that is not a number is a usage error' 2 "$rc"
FAKE_FAIL=list open
check 'a cap that cannot count refuses' 1 "$rc"
check 'a cap that cannot count opens nothing' no "$(created)"
FAKE_PRS=$(prs 200 true main) open
check 'a full page of PRs is too many to count' 1 "$rc"

# --- --dry-run ---------------------------------------------------------------
open --dry-run --hold 'waiting on QA' --draft
check '--dry-run exits 0' 0 "$rc"
check '--dry-run runs no gh at all' '' "$(cat "$GH_LOG")"
check '--dry-run prints the cap read' yes "$(has "$out" 'would run: ')"
check '--dry-run prints the labels' yes "$(has "$out" 'labels: hold')"
check '--dry-run prints the create command' yes "$(has "$out" 'pr create -R dork-labs/marketplace --base main --head topic')"
check '--dry-run prints the draft flag' yes "$(has "$out" '--draft')"
check '--dry-run prints the hold comment' yes "$(has "$out" 'pr comment')"
open --dry-run
check 'a dry run makes no gh call' '' "$(cat "$GH_LOG")"
check 'a dry run prints the exact auto-merge command' yes \
  "$(has "$out" "would run: $GH pr merge \<new\ PR\> --auto --squash --match-head-commit $(head_of)")"
FAKE_PRS=$(prs 30 false main) open --dry-run
check 'a dry run does not read the cap' 0 "$rc"

# --- read-back -------------------------------------------------------------------
FAKE_HEAD=0000000000000000000000000000000000000000 open
check 'GitHub showing another head is exit 3' 3 "$rc"
check 'and it names both heads' yes "$(has "$out" "at 0000000000000000000000000000000000000000, not the local HEAD $(head_of)")"
check 'and auto-merge is not turned on' 0 "$(merge_calls)"
FAKE_DROP_LABEL=flow open --extra-label flow
check 'GitHub missing a label is exit 3' 3 "$rc"
check 'and it names the label' yes "$(has "$out" 'GitHub does not show: flow')"
check 'and auto-merge is not turned on (missing label)' 0 "$(merge_calls)"
FAKE_FAIL=view open
check 'a failed read-back is exit 3' 3 "$rc"
FAKE_FAIL=create open
check 'a failed gh pr create is exit 3' 3 "$rc"
FAKE_FAIL=merge open
check 'a failed auto-merge is exit 3' 3 "$rc"
check 'and it prints the command to turn it on' yes \
  "$(has "$out" "Turn it on: gh pr merge https://github.com/dork-labs/marketplace/pull/42 --auto --squash --match-head-commit $(head_of)")"

# --- the pushed head --------------------------------------------------------------
(cd "$work" && echo more >>plugins/flow/a.ts && git commit -qam 'fix(flow): unpushed')
open
check 'an unpushed head is refused' 1 "$rc"
check 'and it says to push' yes "$(has "$out" 'push the branch first')"
check 'an unpushed head opens nothing' no "$(created)"
open --dry-run
check 'a dry run does not need the head pushed' 0 "$rc"
(cd "$work" && git push -qf origin topic 2>/dev/null)
open
check 'once pushed it opens' 0 "$rc"
(cd "$work" && git checkout -qb never-pushed)
open
check 'a branch origin has never seen is refused' 1 "$rc"
check 'and it says it is missing' yes "$(has "$out" 'origin/never-pushed is missing')"
(cd "$work" && git checkout -q topic)

# --- does main require not-held and pr-gates? ----------------------------------------
# Armed only when both are required; otherwise it opens unarmed (exit 0), names
# what is missing, and prints the command to arm by hand.
by_hand() { has "$out" "Do not arm it until pr-gates is green at this head (Security has signed off); the required checks alone would merge it unsigned. Then arm it by hand: gh pr merge 42 -R dork-labs/marketplace --auto --squash --match-head-commit $(head_of)"; }
unarmed() { # name, the missing gates as the script names them
  check "$1: opens, not armed, says off" "0,no,0,yes" "$rc,$(merged),$(merge_calls),$(has "$out" "auto-merge: off: main does not require $2 yet")"
  check "$1: prints the command to arm by hand" yes "$(by_hand)"
}
sc() { jq -cn --args '[{type: "required_status_checks", parameters: {required_status_checks: [$ARGS.positional[] | {context: .}]}}]' "$@"; }
wf() { jq -cn --args '[{type: "workflows", parameters: {workflows: [$ARGS.positional[] | {path: ".github/workflows/\(.).yml", repository_id: 1, ref: "refs/heads/main"}]}}]' "$@"; }
open
check 'it reads main'"'"'s rules before turning auto-merge on' yes \
  "$(awk '/^api repos\/dork-labs\/marketplace\/rules\/branches\/main$/ { r = NR } /^pr merge/ { m = NR } END { print (r && m && r < m) ? "yes" : "no" }' "$GH_LOG")"
check 'both required as status checks: armed, no by-hand line' "0,yes,no" "$rc,$(merged),$(by_hand)"
FAKE_RULES=$(jq -cn --argjson w "$(wf not-held pr-gates)" '[{type: "pull_request", parameters: {}}] + $w') open
check 'both required through a workflows rule: armed' "0,yes,no" "$rc,$(merged),$(by_hand)"
FAKE_RULES=$(jq -cn --argjson a "$(sc 'flow plugin' not-held)" --argjson b "$(wf pr-gates)" '$a + $b') open
check 'not-held as a status check, pr-gates through workflows: armed' "0,yes" "$rc,$(merged)"
FAKE_RULES=$(jq -cn --argjson a "$(sc pr-gates)" --argjson b "$(wf not-held)" '$a + $b') open
check 'pr-gates as a status check, not-held through workflows: armed' "0,yes" "$rc,$(merged)"
FAKE_RULES=$(sc not-held 'flow plugin') open
unarmed 'only not-held required' pr-gates
FAKE_RULES=$(wf pr-gates) open
unarmed 'only pr-gates required' not-held
FAKE_RULES=$(jq -cn --argjson a "$(sc 'flow plugin' not-held-x pr-gates-x)" --argjson b "$(wf other)" '$a + $b') open
unarmed 'look-alike names only' 'not-held pr-gates'
FAKE_RULES='[]' open
unarmed 'no rules at all' 'not-held pr-gates'
FAKE_RULES_FAIL=1 open
unarmed 'the rules read fails' 'not-held pr-gates'
FAKE_RULES='not json' open
unarmed 'the rules are not JSON' 'not-held pr-gates'
open --draft
check 'a draft never reads the rules' no "$(has "$(cat "$GH_LOG")" 'rules/branches/main')"
open --hold 'waiting'
check 'a held PR never reads the rules' no "$(has "$(cat "$GH_LOG")" 'rules/branches/main')"
open --dry-run
check 'a dry run never reads the rules' '' "$(cat "$GH_LOG")"

# --- provenance ---------------------------------------------------------------------
body() { cat "$GH_STATE.body" 2>/dev/null; }
stub_node node-ok "echo '<!-- agent:provenance {\"v\":2,\"surface\":\"dorkos\",\"chat\":\"dork:chat:abcdef12\"} -->'"
stub_node node-crash 'printf "node:internal/modules/run_main:123\n    triggerUncaughtException(\nError: boom\n    at main (provenance-line.mts:1:1)\n" >&2; exit 1'
stub_node node-crash-plain 'printf "first words\nlast words\n\n" >&2; exit 3'
stub_node node-garbage 'echo hello'
stub_node node-two-lines "echo '$MINIMAL'; echo '$MINIMAL'"

: >"$tmp/node.log"
OPEN_PR_NODE="$tmp/bin/node-ok" open
check 'open-pr runs the builder with type stripping' \
  "--experimental-strip-types --no-warnings $repo_root/scripts/provenance-line.mts" "$(cat "$tmp/node.log")"
check 'the builder line is appended as printed, as the last line' \
  '<!-- agent:provenance {"v":2,"surface":"dorkos","chat":"dork:chat:abcdef12"} -->' "$(tail -1 "$GH_STATE.body")"
check 'the original body is kept' yes "$(has "$(body)" 'What changed and why.')"
check 'it prints the line and names the omitted fields' yes \
  "$(has "$out" 'provenance: appended: <!-- agent:provenance {"v":2,"surface":"dorkos","chat":"dork:chat:abcdef12"} --> (omitted: harness, account, agent, space)')"

OPEN_PR_NODE="$tmp/bin/no-such-node" open
check 'node missing: the PR still opens' 0 "$rc"
check 'node missing: the minimal line is appended' "$MINIMAL" "$(tail -1 "$GH_STATE.body")"
check 'node missing: it warns' yes "$(has "$out" 'open-pr: warning: appended the minimal line, because the provenance builder could not sign (it exited 127')"
check 'node missing: auto-merge is still on' yes "$(merged)"
OPEN_PR_NODE="$tmp/bin/node-crash" open
check 'the builder crashing: the PR still opens' 0 "$rc"
check 'the builder crashing: the minimal line is appended' "$MINIMAL" "$(tail -1 "$GH_STATE.body")"
check 'the builder crashing: it names the exit and the Error line, not the stack' yes "$(has "$out" '(it exited 1: Error: boom)')"
OPEN_PR_NODE="$tmp/bin/node-crash-plain" open
check 'a crash with no Error line: it names the last line' yes "$(has "$out" '(it exited 3: last words)')"
OPEN_PR_NODE="$tmp/bin/node-garbage" open
check 'builder garbage: the PR still opens' 0 "$rc"
check 'builder garbage: only the minimal line goes in' "no,yes" \
  "$(has "$(body)" 'hello'),$(has "$(body)" "$MINIMAL")"
check 'builder garbage: it says so' yes "$(has "$out" '(it printed no signature line)')"
OPEN_PR_NODE="$tmp/bin/node-two-lines" open
check 'two lines from the builder are not a signature' 1 "$(grep -c 'agent:provenance' "$GH_STATE.body")"
OPEN_PR_NODE="$tmp/bin/node-crash" open --dry-run
check 'a dry run says the builder could not sign' yes "$(has "$out" 'provenance: appended the minimal line, because the provenance builder could not sign')"

for signed in 'v1|<!-- agent:provenance {"v":1,"surface":"github"} -->' \
  'v2|<!-- agent:provenance {"v":2,"surface":"dorkos","chat":"dork:chat:abcdef12"} -->' \
  'flow:provenance|<!-- flow:provenance {"v":1,"harness":"codex"} -->'; do
  name=${signed%%|*}
  printf 'Body.\n\n%s\n' "${signed#*|}" >"$tmp/signed.md"
  : >"$tmp/node.log"
  OPEN_PR_NODE="$tmp/bin/node-ok" run --title 't: x' --body-file "$tmp/signed.md"
  check "a body signed $name is left alone" "$(cat "$tmp/signed.md")" "$(body)"
  check "a body signed $name never runs the builder" '' "$(cat "$tmp/node.log")"
  check "a body signed $name says so" yes "$(has "$out" 'provenance: already in the body')"
done

# Only the LAST non-blank line signs a body, as every reader decides.
printf 'Body.\n\n  <!--  agent:provenance   {"v":2,"surface":"dorkos"}  -->  \r\n\n   \n' >"$tmp/signed.md"
OPEN_PR_NODE="$tmp/bin/node-ok" run --title 't: x' --body-file "$tmp/signed.md"
check 'an extra-spaced trailing signature (CRLF, blank lines after) is left alone' \
  "yes,1" "$(has "$out" 'provenance: already in the body'),$(grep -c 'provenance' "$GH_STATE.body")"
quoted='<!-- agent:provenance {"v":2,"surface":"dorkos"} -->'
# shellcheck disable=SC2016 # literal Markdown backticks, not a command
printf 'The line looks like `%s` inline.\n\nThat is all.\n' "$quoted" >"$tmp/quoted.md"
# shellcheck disable=SC2016 # literal Markdown fence
printf 'Example:\n\n```\n%s\n```\n\nThat is all.\n' "$quoted" >"$tmp/fenced.md"
printf 'Old line:\n%s\nThen more text.\n' "$quoted" >"$tmp/midbody.md"
printf 'No newline at the end' >"$tmp/no-eol.md"
for case in 'quoted inline|quoted.md' 'quoted in a fence|fenced.md' 'mid-body with text after|midbody.md' 'with no final newline|no-eol.md'; do
  OPEN_PR_NODE="$tmp/bin/node-ok" run --title 't: x' --body-file "$tmp/${case#*|}"
  check "a body ${case%%|*} gets a line appended" \
    "yes,yes" "$(has "$out" 'provenance: appended: '),$(grep -q 'dork:chat:abcdef12' <<<"$(tail -1 "$GH_STATE.body")" && echo yes || echo no)"
done
check 'a body with no final newline keeps its text on its own line' yes "$(has "$(body)" $'No newline at the end\n\n<!--')"

# The real builder (plugins/flow/scripts/cli/provenance.ts), from the
# environment each harness sets. Fake ids only.
CHAT=7c1e4b2a-9f3d-4e8b-a6c5-a1b2c3d4e5f6
AGENT=01KJXYKJYW4N8QGQ5W4GB6YM9J
SPACE=01JD3F1W2KQ8Z0YV9N6B5T4RMA
real() { OPEN_PR_NODE=$real_node open; }
full="<!-- agent:provenance {\"v\":2,\"harness\":\"claude-code\",\"surface\":\"dorkos\",\"account\":\"claude3\",\"agent\":\"dork:agent:$AGENT\",\"chat\":\"dork:chat:7c1e4b2a\",\"space\":\"dork:space:$SPACE\"} -->"
# A DorkOS turn: DorkOS sets the session, agent and space.
CLAUDECODE=1 CLAUDE_CONFIG_DIR=/x/.claude3 DORKOS_SESSION_ID=$CHAT DORKOS_AGENT_ID=$AGENT DORKOS_SPACE_ID=$SPACE real
check 'real builder, every field present: the whole v2 line, last' "$full" "$(tail -1 "$GH_STATE.body")"
check 'real builder, every field present: nothing named as omitted' "yes,no" \
  "$(has "$out" "provenance: appended: $full"),$(has "$out" '(omitted:')"
check 'real builder: public, so the whole chat id never goes in' no "$(has "$(body)" "$CHAT")"

CLAUDECODE=1 CLAUDE_CONFIG_DIR=/x/.claude2 CLAUDE_CODE_SESSION_ID=$CHAT real
check 'a bare Claude Code session: bare-cli, no agent or space' "$(printf '%s' '<!-- agent:provenance {"v":2,"harness":"claude-code","surface":"bare-cli","account":"claude2","chat":"dork:chat:7c1e4b2a"} -->')" \
  "$(tail -1 "$GH_STATE.body")"
check 'and the note names them' yes "$(has "$out" '(omitted: agent, space)')"

CODEX_THREAD_ID=$CHAT HOSTNAME=made-up-host real
check 'bare Codex signs with the public chat prefix only' "yes,no,no" \
  "$(has "$(body)" '<!-- agent:provenance {"v":2,"harness":"codex","surface":"bare-cli","chat":"dork:chat:7c1e4b2a"} -->'),$(has "$(body)" "$CHAT"),$(has "$out" "$CHAT")"
for key in host turn resumeUrl instanceId sessionId made-up-host; do
  check "public: no $key" no "$(has "$(body)" "$key")"
done
CLAUDECODE=1 CLAUDE_CONFIG_DIR=/x/me@example.com real
check 'an account with @ is left out' "no,yes" \
  "$(has "$(body)" 'example.com'),$(has "$out" '(omitted: account, agent, chat, space)')"
CI=true real
check 'in CI the surface is ci' '<!-- agent:provenance {"v":2,"surface":"ci"} -->' "$(tail -1 "$GH_STATE.body")"
real
check 'outside a known harness, only the surface' '<!-- agent:provenance {"v":2,"surface":"bare-cli"} -->' "$(tail -1 "$GH_STATE.body")"
check 'and every other field is named' yes "$(has "$out" '(omitted: harness, account, agent, chat, space)')"

# --- dry run never writes, whatever the flags ----------------------------------------
for flags in '' '--draft' '--hold x' '--extra-label flow' '--p0 y'; do
  # shellcheck disable=SC2086 # the flags split on purpose
  open --dry-run $flags
  check "a dry run with '${flags:-no flags}' makes no gh call" "0," "$rc,$(cat "$GH_LOG")"
done
check 'a plain open writes create and merge only' 2 "$(open && writes)"

echo "open-pr fixtures: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
