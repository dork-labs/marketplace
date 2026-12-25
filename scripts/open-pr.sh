#!/usr/bin/env bash
# open-pr.sh — the one supported way to open a pull request in this repo.
#
#   scripts/open-pr.sh [-C <worktree>] --title "<type>(<scope>): <summary>" --body-file <file>
#                      [--draft] [--hold "<reason>"] [--extra-label <label>]...
#                      [--p0 "<reason>"] [--dry-run]
#
#   -C <worktree> reads the branch from that work tree instead of the current
#   directory, like `git -C`, so no `cd` is needed. --body-file is still read
#   from where you run it; an absolute path always works.
#
#   Auto-merge goes on at open only once main requires not-held and pr-gates;
#   until then the PR opens without it and the command to arm it is printed.
#   Run that command only once pr-gates is green at the head (Security has
#   signed off): the required checks alone would merge the PR unsigned.
#
# WHY THIS IS CODE AND NOT PROSE
#
# Once main requires `not-held` and `pr-gates`, a PR here turns on auto-merge,
# pinned to its head, the moment it opens, and after that nobody has to watch
# it (CLAUDE.md "Landing changes"). Until then it opens without auto-merge and
# prints the command to arm it by hand once `pr-gates` is green. A step that
# lives in prose gets skipped, and a PR opened with a raw `gh pr create` sits
# open with nobody watching it. So the rules live here, once, pinned by
# scripts/test-open-pr.sh, and a raw `gh pr create` is refused in Claude Code
# by .claude/hooks/pr-create-guard.mjs. Ported from dork-labs/dorkos
# (scripts/open-pr.sh), minus the steps that repo's labels and gates need.
#
# WHAT IT DOES, IN ORDER
#   1. Refuses a branch it cannot open: main or master, a detached HEAD, or a
#      branch that changes nothing against the merge base with origin/main.
#   2. The open-PR cap: no more than OPEN_PR_CAP (default 30) open, non-draft
#      PRs into main. `--p0 "<reason>"` passes it, and the reason is printed.
#   3. The provenance line (a version 2 `agent:provenance` line, from
#      scripts/provenance-line.mts over the flow plugin's builder, signed for a
#      public repo), appended unless the body's last non-blank line is already
#      one. A field it cannot read is left out and named; a builder that cannot
#      run leaves the minimal line and a warning, never a refusal.
#   4. `gh pr create` with every label at creation. With `--hold`, `hold` is
#      one of them and the reason is posted straight after as a one-line
#      comment, `hold: <reason>`. Without `--hold` the PR never gets `hold`,
#      from here or from `--extra-label`.
#   5. Reads the PR back and checks GitHub shows this head and every label.
#   6. Auto-merge: `gh pr merge <url> --auto --squash --match-head-commit
#      <head>`, so the PR merges once every required check is green and only
#      at the commit that was opened. Never for a draft (open one when you only
#      want CI feedback) or a PR opened with `--hold`. And only once main's
#      rules require both AUTO_MERGE_GATES, `not-held` and `pr-gates` (each as
#      a required status check, or a workflows rule naming its .github/
#      workflows/<gate>.yml): until then a hold label or a failed gate would
#      not stop a merge. When either is not required, or the rules cannot be
#      read, the PR opens without auto-merge, the missing gates are named, and
#      the exact command to arm it by hand is printed; that is still exit 0.
#   Then it prints the PR URL, the head SHA, the labels GitHub reports, the
#   provenance line it appended, and whether auto-merge is on.
#
# `--extra-label` adds any other label, but never `hold` or another hold label
# (`do-not-merge`, `wip`, `blocked`), never a gate label someone else owns
# (`security-*`, `design-ok`, `qa-*`, `needs-qa-gate`), and never a comma (gh
# splits `--label a,b` into two labels).
#
# `--dry-run` runs no `gh` command at all, not even the cap's read, and does
# not need the branch pushed: it prints the exact commands it would run.
#
# Environment: GH (the gh binary, for fixtures), OPEN_PR_CAP (default 30),
# OPEN_PR_BASE (default origin/main), OPEN_PR_REMOTE (default origin),
# OPEN_PR_NODE (the node that runs the provenance builder, default node).
#
# -C <path>: every git call runs as `git -C <path>`; <path> must be a directory
# inside a git work tree (else exit 2). The provenance builder is found next to
# this script, never through the current directory.
#
# Exit codes: 0 opened (or dry run); 1 refused by a rule or the cap; 2 usage;
# 3 a gh call failed (the PR may exist: read the message).
set -euo pipefail

DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
GH=${GH:-gh}
REPO=dork-labs/marketplace
CAP=${OPEN_PR_CAP:-30}
BASE=${OPEN_PR_BASE:-origin/main}
REMOTE=${OPEN_PR_REMOTE:-origin}
NODE=${OPEN_PR_NODE:-node}

HOLD_LABELS_RE='^(hold|do-not-merge|wip|blocked)$'
GATE_LABELS_RE='^(security-.*|design-ok|qa-.*|needs-qa-gate)$'

usage() { # $1 exit code: 0 for --help (stdout), 2 for a usage error (stderr)
  if [ "$1" = 0 ]; then
    sed -n '3,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  else
    sed -n '3,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
  fi
  exit "$1"
}
die() { # $1 exit code, rest: message
  local code=$1
  shift
  echo "open-pr: $*" >&2
  exit "$code"
}

title=""
body_file=""
draft=0
hold_given=0
hold_reason=""
p0_given=0
p0=""
dry_run=0
extra=()
work_tree=.
while [ $# -gt 0 ]; do
  case "$1" in
    -C | --title | --body-file | --hold | --extra-label | --p0)
      [ $# -ge 2 ] || die 2 "$1 needs a value"
      case "$1" in
        -C) work_tree=$2 ;;
        --title) title=$2 ;;
        --body-file) body_file=$2 ;;
        --hold) hold_given=1 hold_reason=$2 ;;
        --extra-label) extra+=("$2") ;;
        --p0) p0_given=1 p0=$2 ;;
      esac
      shift 2
      ;;
    --draft) draft=1 && shift ;;
    --dry-run) dry_run=1 && shift ;;
    -h | --help) usage 0 ;;
    *) die 2 "unknown argument: $1 (see scripts/open-pr.sh --help)" ;;
  esac
done

[ -n "$work_tree" ] && [ -d "$work_tree" ] || die 2 "-C $work_tree is not a directory"
[ "$(git -C "$work_tree" rev-parse --is-inside-work-tree 2>/dev/null)" = true ] ||
  die 2 "-C $work_tree is not inside a git work tree"
git() { command git -C "$work_tree" "$@"; }

[ -n "${title//[[:space:]]/}" ] || die 2 "--title is required"
[ -n "$body_file" ] || die 2 "--body-file is required"
[ -f "$body_file" ] && [ -r "$body_file" ] || die 2 "cannot read --body-file $body_file"
if [ "$hold_given" = 1 ]; then
  case "$hold_reason" in *$'\n'* | *$'\r'*) die 2 "--hold takes a one-line reason" ;; esac
  hold_reason=$(printf '%s' "$hold_reason" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  [ -n "$hold_reason" ] || die 2 "--hold needs a reason: a hold with no reason deadlocks the PR, because nobody knows who lifts it"
fi
if [ "$p0_given" = 1 ] && [ -z "${p0//[[:space:]]/}" ]; then
  die 2 "--p0 needs a reason, not an empty string"
fi
case "$CAP" in
  '' | *[!0-9]* | 0*) die 2 "OPEN_PR_CAP must be a positive whole number, got '$CAP'" ;;
esac

for label in ${extra[@]+"${extra[@]}"}; do
  [ -n "${label//[[:space:]]/}" ] || die 2 "--extra-label needs a label name"
  case "$label" in *,*) die 1 "--extra-label '$label' has a comma; gh would split it into several labels. Pass each one on its own." ;; esac
  if grep -qiE "$HOLD_LABELS_RE" <<<"$label"; then
    die 1 "--extra-label '$label' is a hold label. Use --hold \"<reason>\": a hold needs a reason posted with it."
  fi
  if grep -qiE "$GATE_LABELS_RE" <<<"$label"; then
    die 1 "--extra-label '$label' is a gate label its owner adds after their own review (Security, the designer, QA). Ask them; never add it yourself."
  fi
done

# --- 1. The branch. ------------------------------------------------------------
branch=$(git symbolic-ref --quiet --short HEAD) || die 2 "HEAD is detached; check out the branch to open"
case "$branch" in main | master) die 2 "you are on $branch; open a PR from a topic branch" ;; esac
head_sha=$(git rev-parse HEAD)
git rev-parse --verify --quiet "$BASE^{commit}" >/dev/null || die 2 "$BASE is not a commit here; git fetch origin main first"
merge_base=$(git merge-base "$BASE" HEAD) || die 2 "no merge base between $BASE and HEAD"
files=$(git diff --no-renames --name-only "$merge_base" HEAD) || die 2 "could not diff $merge_base..HEAD"
[ -n "$files" ] || die 2 "the branch changes nothing against $BASE"

# --- 2. The open-PR cap. ---------------------------------------------------------
# Every open PR costs CI runs, and PRs opened faster than the merge queue
# clears them pile up. It counts what the queue takes: open, non-draft PRs into
# main. A failed read is never read as zero open PRs.
cap_read=("$GH" pr list -R "$REPO" --state open --limit 200 --json "number,isDraft,baseRefName,title")
if [ "$dry_run" = 1 ]; then
  cap_note="would run: $(printf '%q ' "${cap_read[@]}")"
else
  list=$("${cap_read[@]}") || die 1 "could not count the open PRs in $REPO, so nothing was opened"
  counted='[.[] | select((.isDraft | not) and .baseRefName == "main")]'
  open_count=$(jq "$counted | length" <<<"$list") || die 1 "could not read the open PR list, so nothing was opened"
  [ "$(jq length <<<"$list")" -lt 200 ] || die 1 "200 or more open PRs in $REPO, too many to count reliably"
  if [ "$open_count" -lt "$CAP" ]; then
    echo "open PRs: $open_count of $CAP; ok to open one"
  elif [ "$p0_given" = 1 ]; then
    echo "open PRs: $open_count of $CAP; opening anyway as a P0: $p0" >&2
  else
    {
      echo "open PRs: $open_count of $CAP. Do not open another: finish or land one first, or keep building locally. A P0 or a CI fix may pass with --p0 \"<reason>\"."
      jq -r "$counted | .[] | \"  #\\(.number) \\(.title)\"" <<<"$list"
    } >&2
    exit 1
  fi
fi

labels=()
add_label() { # dedupe
  local l
  for l in ${labels[@]+"${labels[@]}"}; do [ "$l" = "$1" ] && return 0; done
  labels+=("$1")
}
[ "$hold_given" = 1 ] && add_label hold
for label in ${extra[@]+"${extra[@]}"}; do add_label "$label"; done

# --- 3. The provenance line. ------------------------------------------------
# Version 2, built by the flow plugin's builder (plugins/flow/scripts/cli/
# provenance.ts) through scripts/provenance-line.mts. This repo is public, so
# the chat is cut to 8 characters and host never goes in. A field the
# environment does not name is left out, and the note names it.
#
# Signing never stops a PR from opening. When the builder cannot run (no node,
# a crash, or output that is not one signature line), the body gets
# PROVENANCE_MINIMAL instead, and the note and a warning say why.
#
# A body counts as signed only when its LAST non-blank line is a signature: a
# line quoted mid-body or in a fence signs nothing, so such a body still gets one.
PROVENANCE_CLI=$DIR/provenance-line.mts
PROVENANCE_MINIMAL='<!-- agent:provenance {"v":2} -->'
SIGNATURE_RE='^[[:space:]]*<!--[[:space:]]*(agent|flow):provenance[[:space:]]+\{.*\}[[:space:]]*-->[[:space:]]*$'
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
body="$tmp/body.md"
cat "$body_file" >"$body"
last_line=$(tr -d '\r' <"$body" | awk 'NF { l = $0 } END { print l }')
if grep -qE "$SIGNATURE_RE" <<<"$last_line"; then
  provenance_note="already in the body"
else
  cli_failed=""
  cli_rc=0
  line=$("$NODE" --experimental-strip-types --no-warnings "$PROVENANCE_CLI" 2>"$tmp/provenance.err") || cli_rc=$?
  if [ "$cli_rc" -ne 0 ]; then
    # The error, not the stack: the first line naming one, else the last line.
    reason=$(grep -m1 'Error' "$tmp/provenance.err" || awk 'NF { l = $0 } END { print l }' "$tmp/provenance.err")
    [ -n "$reason" ] || reason="no output"
    cli_failed="it exited $cli_rc: $(cut -c1-200 <<<"$reason")"
  elif [[ $line == *$'\n'* ]] || ! grep -qxE '<!-- agent:provenance \{.*\} -->' <<<"$line"; then
    cli_failed="it printed no signature line"
  fi
  if [ -n "$cli_failed" ]; then
    line=$PROVENANCE_MINIMAL
    provenance_note="appended the minimal line, because the provenance builder could not sign ($cli_failed): $line"
    echo "open-pr: warning: $provenance_note" >&2
  else
    json=${line#<!-- agent:provenance }
    omitted=$(jq -r '["harness", "account", "agent", "chat", "space"] - keys | join(", ")' <<<"${json% -->}" 2>/dev/null) ||
      omitted="unknown (jq could not read the line)"
    provenance_note="appended: $line"
    [ -z "$omitted" ] || provenance_note="$provenance_note (omitted: $omitted)"
  fi
  [ -n "$(tail -c1 "$body")" ] && echo >>"$body"
  printf '\n%s\n' "$line" >>"$body"
fi

# --- 4. The commands. ---------------------------------------------------------
create=("$GH" pr create -R "$REPO" --base main --head "$branch" --title "$title" --body-file "$body")
[ "$draft" = 1 ] && create+=(--draft)
for label in ${labels[@]+"${labels[@]}"}; do create+=(--label "$label"); done

turn_on="gh pr merge <url> --auto --squash --match-head-commit $head_sha"
# The checks main must require before a PR here may arm itself at open.
AUTO_MERGE_GATES=(not-held pr-gates)
auto_merge=0
if [ "$draft" = 1 ]; then
  auto_why="off: a draft (whoever marks it ready turns it on: $turn_on)"
elif [ "$hold_given" = 1 ]; then
  auto_why="off: opened with --hold (whoever lifts the hold turns it on: $turn_on)"
else
  auto_merge=1
  auto_why="on: merges at $head_sha when every required check is green"
fi

joined=$(IFS=,; echo "${labels[*]-}")
if [ "$dry_run" = 1 ]; then
  echo "$cap_note"
  echo "labels: ${joined:-none}"
  echo "provenance: $provenance_note"
  echo "head: $head_sha ($branch)"
  echo "would run: $(printf '%q ' "${create[@]}")"
  [ "$hold_given" = 1 ] && echo "would run: $(printf '%q ' "$GH" pr comment "<new PR>" --body "hold: $hold_reason")"
  echo "auto-merge: $auto_why"
  if [ "$auto_merge" = 1 ]; then
    echo "would run: $(printf '%q ' "$GH" api "repos/$REPO/rules/branches/main")"
    echo "  and, only if main requires ${AUTO_MERGE_GATES[*]}:"
    echo "would run: $(printf '%q ' "$GH" pr merge "<new PR>" --auto --squash --match-head-commit "$head_sha")"
  fi
  exit 0
fi

# Open only a branch that is pushed at exactly this head: the review converged
# on the pushed commit, and gh must not push or prompt on our behalf.
remote_sha=$(git ls-remote --heads "$REMOTE" "refs/heads/$branch" | cut -f1) || die 2 "could not read $REMOTE"
[ "$remote_sha" = "$head_sha" ] || die 1 "$REMOTE/$branch is ${remote_sha:-missing}, not HEAD $head_sha; push the branch first"

url=$("${create[@]}") || die 3 "gh pr create failed; nothing was opened (check gh pr list -R $REPO --head $branch before retrying)"
url=$(tail -1 <<<"$url")
[ -n "$url" ] || die 3 "gh pr create printed no URL; check gh pr list -R $REPO --head $branch"

if [ "$hold_given" = 1 ]; then
  "$GH" pr comment "$url" --body "hold: $hold_reason" >/dev/null ||
    die 3 "opened $url with hold, but could not post its reason. Post it now: gh pr comment $url --body \"hold: $hold_reason\""
fi

# --- 5. Read it back. -----------------------------------------------------------
view=$("$GH" pr view "$url" --json headRefOid,labels) || die 3 "opened $url, but could not read it back"
gh_head=$(jq -r '.headRefOid' <<<"$view")
gh_labels=$(jq -r '[.labels[].name] | join(",")' <<<"$view")
echo "url: $url"
echo "head: $gh_head"
echo "labels: ${gh_labels:-none}"
echo "provenance: $provenance_note"
missing=""
for label in ${labels[@]+"${labels[@]}"}; do
  case ",$gh_labels," in *",$label,"*) ;; *) missing="$missing $label" ;; esac
done
[ -z "$missing" ] || die 3 "opened $url, but GitHub does not show:$missing (does the label exist?)"
[ "$gh_head" = "$head_sha" ] || die 3 "opened $url at $gh_head, not the local HEAD $head_sha"

# --- 6. Auto-merge. ---------------------------------------------------------------
# Armed only once main's rules require every gate in AUTO_MERGE_GATES, the way
# dork-labs/dorkos's open-pr.sh does: until then a hold label or a failed gate
# would not stop an auto-merging PR. A gate counts as required as a status
# check context or through a workflows rule naming its workflow file. A rules
# read that fails or is not JSON counts as nothing required.
if [ "$auto_merge" = 1 ]; then
  rules=$("$GH" api "repos/$REPO/rules/branches/main" 2>/dev/null) || rules=""
  absent=""
  for gate in "${AUTO_MERGE_GATES[@]}"; do
    required=$(jq -r --arg g "$gate" '
      [.[]? | select(
        (.type == "required_status_checks" and any(.parameters.required_status_checks[]?; .context == $g)) or
        (.type == "workflows" and any(.parameters.workflows[]?; .path == ".github/workflows/\($g).yml"))
      )] | length > 0' <<<"$rules" 2>/dev/null) || required=false
    [ "$required" = true ] || absent="$absent $gate"
  done
  if [ -n "$absent" ]; then
    auto_why="off: main does not require$absent yet, so a hold label or a failed gate would not stop a merge"
    echo "open-pr: auto-merge is off: main does not require$absent yet. Do not arm it until pr-gates is green at this head (Security has signed off); the required checks alone would merge it unsigned. Then arm it by hand: gh pr merge ${url##*/} -R $REPO --auto --squash --match-head-commit $head_sha" >&2
  else
    "$GH" pr merge "$url" --auto --squash --match-head-commit "$head_sha" >/dev/null ||
      die 3 "opened $url, but could not turn on auto-merge. Turn it on: gh pr merge $url --auto --squash --match-head-commit $head_sha (never merge it directly)"
  fi
fi
echo "auto-merge: $auto_why"
