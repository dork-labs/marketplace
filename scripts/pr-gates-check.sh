#!/usr/bin/env bash
# pr-gates-check.sh — has Security signed off at this PR's head?
#
#   scripts/pr-gates-check.sh run <pr-number>
#   scripts/pr-gates-check.sh signoff <pr-number> <head-sha>
#
# --help
# Purpose: has Security signed off at this PR's head (Security's signed review,
#          or the cloud Security lens's pass verdict comment for that head)?
# Runs in: the `pr-gates` check (.github/workflows/pr-gates.yml).
# To fix:  get Security's sign-off at the current head; any push needs a new one.
#          The reasons it prints name what is missing.
# Usage:   scripts/pr-gates-check.sh run <pr-number>
#          scripts/pr-gates-check.sh signoff <pr-number> <head-sha>
# --help end
#
# Ported from dork-labs/dorkos's scripts/pr-gates-check.sh (DOR-5750). There the
# check also runs that repo's queue-side decision for QA's and the designer's
# notes; this repo has neither, so only Security's sign-off is kept, with the
# same decision code and the same marker format.
#
# Why on the PR: once a PR turns on auto-merge when it opens, GitHub queues it as
# soon as its required checks are green. Security's sign-off has to be one of
# those checks, or a PR would merge before Security saw it. With `pr-gates`
# required, auto-merge simply waits.
#
# Security's sign-off is a signed review marker or the cloud verdict, never a
# label. The check asks for one of:
#   - a PR comment carrying Security's signed review marker for this PR's own
#     repo, number and current head, whose SSH signature verifies against main's
#     ci/security/allowed_signers (ALLOWED_SIGNERS gives the path; pr-gates.yml
#     passes main's copy, never the PR's):
#       <!-- dorkos-security-review v1 repo=<owner/name> pr=<n> head=<sha> verdict=pass
#       -----BEGIN SSH SIGNATURE-----
#       ...
#       -----END SSH SIGNATURE-----
#       -->
#     The signed text is the marker's first line without `<!-- `, and no
#     newline. The text is rebuilt from this PR's own values, then:
#       printf '%s' "$text" | ssh-keygen -Y verify -f <allowed_signers> \
#         -I security@dorkos -n dorkos-security-review -s <sig>
#     Any of the 20 newest marker comments for the head may carry it, so a junk
#     marker cannot hide a valid one; who posted it does not matter, the
#     signature is the proof. With no key line on main, no signature counts.
#   - the cloud Security lens's pass verdict for this head: claude[bot]'s
#     `dorkos-security-verdict` marker comment, decided by main's
#     scripts/security-verdict-check.sh (see cloud_security below). The
#     `security-verdict` commit status is display only and is never read: any
#     workflow in this repo with `statuses: write` posts as the same GitHub
#     Actions login, so a status cannot show who decided it.
# A `security-reviewed` label with neither is printed as a note: a label alone
# is not a sign-off (every agent acts as one login, so a label proves nothing).
# Outside contributions: a pull request from another repository that changes
# workflows, scripts, packages, manifests or lockfiles (the paths in
# OUTSIDE_REVIEW_PATHS) needs Security's signed review; the cloud verdict alone
# does not count for it. Same-repository PRs are unchanged.
#
# Fails closed: any read that fails is exit 2. A required check that cannot
# decide must not pass.
#
# Reads only, through `gh api` (GH overrides the binary). REPO defaults to
# $GITHUB_REPOSITORY, then dork-labs/marketplace. Needs jq, and ssh-keygen when
# a marker is found. Runs alone: pr-gates.yml checks out this script,
# security-verdict-check.sh and the allowed signers file, nothing beside them.
# VERDICT_CHECK overrides the path of security-verdict-check.sh.
#
# Exit codes: 0 Security signed off; 1 it has not (the reasons are printed);
# 2 usage, or something could not be read or decided.
# Fixtures: scripts/test-pr-gates-check.sh.

# --help. dorkos sources scripts/lib/gate-help.sh for this; the workflow checks
# out this script alone, so the same reader lives here.
case "${1:-}" in
  -h | --help)
    awk '
      { line = $0; sub(/^[ \t]*#[ \t]?/, "", line); sub(/[ \t]+$/, "", line) }
      inside && line == "--help end" { exit }
      inside { print line }
      line == "--help" { inside = 1 }
    ' "$0"
    exit 0
    ;;
esac

set -uo pipefail

GH=${GH:-gh}
REPO=${REPO:-${GITHUB_REPOSITORY:-dork-labs/marketplace}}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ALLOWED_SIGNERS=${ALLOWED_SIGNERS:-$here/../ci/security/allowed_signers}
VERDICT_CHECK=${VERDICT_CHECK:-$here/security-verdict-check.sh}
SIG_NAMESPACE=dorkos-security-review
SIG_PRINCIPAL=security@dorkos

usage() {
  sed -n '4,5p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
  exit 2
}
err() {
  echo "pr-gates-check: $*" >&2
  exit 2
}

# What each reason means, for the person reading a red check.
explain() {
  case "$1" in
    no-security-signoff) echo "Security has not signed off at this head: no signed review marker that verifies against main's key, and no cloud Security lens pass verdict from claude[bot] for this head (the security-verdict status is display only and does not count). A Dependabot PR gets no cloud review (it runs without the repo's secrets), so it waits for Security's signed review." ;;
    outside-contribution-needs-signed-review) echo "this pull request comes from another repository and changes workflows, scripts, packages, manifests or lockfiles, so it needs Security's signed review marker at this head; the cloud Security lens verdict alone does not count for it." ;;
    *) echo "$1" ;;
  esac
}

# Security's sign-off may come from the cloud Security lens: the review comment
# itself, read by main's scripts/security-verdict-check.sh, which counts only
# claude[bot]'s (user type Bot) verdict marker naming this exact head. The
# `security-verdict` commit status is not read: it is display only.
# cloud_security <pr> <head>: prints pass or none; a failed read is exit 2.
cloud_security() {
  local rc=0
  REPO=$REPO GH=$GH bash "$VERDICT_CHECK" "$1" "$2" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) echo pass ;;
    1) echo none ;;
    *) err "could not read the cloud Security lens verdict for #$1 (security-verdict-check.sh exit $rc)" ;;
  esac
}

# Outside contributions (review policy): a pull request from another repository
# that changes any of these needs Security's signed review; the cloud verdict
# alone does not count for it. A rename counts under both its old and new name,
# and names match without regard to case. Here that is the workflows and every
# `scripts/` directory they run, the schema-check tool, agent config, the
# catalog, ci/ (the allowed signers file), npm manifests and lockfiles, and the
# whole of plugins/: a package installs hooks, scripts, MCP servers and skills
# into every user's DorkOS, so any change to one runs on their machines.
OUTSIDE_REVIEW_PATHS='^\.github/|(^|/)scripts/|^tools/|(^|/)\.(claude|codex|opencode)(/|$)|^\.agents/|^\.dork/|^\.claude-plugin/|^plugins(/|$)|^ci/|(^|/)package\.json$|(^|/)package-lock\.json$|(^|/)npm-shrinkwrap\.json$|(^|/)pnpm-lock\.yaml$|(^|/)pnpm-workspace\.yaml$|(^|/)yarn\.lock$|(^|/)\.npmrc$|^\.mcp\.json$'

# outside_review <payload.json>: prints the paths (one JSON string per line) that
# need Security's signed review because the PR comes from another repository;
# nothing for a same-repository PR or one that changes none of them. Fails
# closed: an unreadable base repository or an incomplete file list is exit 2,
# and a head repository that no longer exists counts as another repository.
outside_review() {
  jq -r --arg re "$OUTSIDE_REVIEW_PATHS" '
    if (.baseRepo | type) != "string" or .baseRepo == "" then error("base repository")
    elif (.headRepo | type) == "string" and .headRepo == .baseRepo then empty
    elif (.files | type) != "array" or (.changedFiles | type) != "number"
      or (.files | length) != .changedFiles or .changedFiles == 0 then error("file list")
    else [.files[] | (.filename, .previous_filename) | select(type == "string")
          | select(test($re; "i"))] | unique | .[] | tojson
    end' "$1" 2>/dev/null || return 2
}

# SECURITY_SIGNOFF (signed | cloud | none) says whether Security signed off at
# the head; anything else is none. SIGNED_REVIEW_ONLY=yes (an outside
# contribution, above) means only `signed` counts.
decide() {
  local r out=()
  case "${SECURITY_SIGNOFF:-none}:${SIGNED_REVIEW_ONLY:-no}" in
    signed:*) ;;
    cloud:no) ;;
    *:no) out+=(no-security-signoff) ;;
    *) out+=(outside-contribution-needs-signed-review) ;;
  esac
  if [ "${#out[@]}" -eq 0 ]; then
    echo "OK: Security signed off at this head."
    exit 0
  fi
  echo "WAIT: Security's sign-off is missing at this head:" >&2
  for r in "${out[@]}"; do echo "  - $r: $(explain "$r")" >&2; done
  echo "This check re-runs on every label change and push." >&2
  exit 1
}

# Security's signed review marker. The marker's first line, then the armor, then
# `-->`; bodies over 16 KiB are skipped. Fields are matched by exact patterns and
# the signature is only ever written to a file for ssh-keygen.
MARKER_LINE='(^|\n)<!-- dorkos-security-review v1 repo=(?<repo>[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}) pr=(?<pr>[0-9]{1,10}) head=(?<head>[0-9a-f]{40}) verdict=(?<verdict>[a-z]{1,16})\r?\n'
MARKER_ARMOR='(?<sig>-----BEGIN SSH SIGNATURE-----\r?\n(?:[A-Za-z0-9+/=]{1,100}\r?\n){1,40}-----END SSH SIGNATURE-----)\r?\n-->'

# signed_review <pr> <head> <workdir>: sets SIGNED (pass | none | bad) and
# SIGNED_WHY. A failed read is exit 2.
signed_review() {
  local pr=$1 head=$2 w=$3 cand n=0 why
  SIGNED=none SIGNED_WHY="no signed review marker for this head"
  "$GH" api --paginate "repos/$REPO/issues/$pr/comments?per_page=100" \
    --jq '.[] | {id, created_at, body} | tojson' >"$w/comments" || err "could not read #$pr's comments"
  # The 20 newest marker comments for this head, newest first, one per line.
  jq -c -s --arg head "$head" --arg line "$MARKER_LINE" --arg armor "$MARKER_ARMOR" '
    [ .[] | select(type == "object" and (.body | type) == "string" and (.body | length) <= 16384)
      | . as $c
      | ([$c.body | capture($line)] | .[0]) as $m
      | select($m != null and $m.head == $head)
      | ([$c.body | capture($line + $armor)] | .[0]) as $a
      | {id: ($c.id // 0), at: ($c.created_at // ""), repo: $m.repo, pr: $m.pr, head: $m.head,
         verdict: $m.verdict,
         sig: (if $a != null and ([$a.repo, $a.pr, $a.head, $a.verdict] == [$m.repo, $m.pr, $m.head, $m.verdict])
               then ($a.sig | gsub("\r"; "")) else null end)} ]
    | sort_by(.at, .id) | reverse | .[:20] | .[]' "$w/comments" >"$w/markers" ||
    err "could not read #$pr's comments"
  while IFS= read -r cand && [ "$n" -lt 20 ]; do
    n=$((n + 1))
    why=$(check_marker "$cand" "$pr" "$head" "$w") && {
      SIGNED=pass SIGNED_WHY=$why
      return 0
    }
    # Report the newest marker's reason when none verifies.
    [ "$SIGNED" = bad ] || SIGNED_WHY="the newest marker for this head ($why)"
    SIGNED=bad
  done <"$w/markers"
  return 0
}

# check_marker <candidate json> <pr> <head> <workdir>: exit 0 and prints
# "comment <id>" when it verifies, else exit 1 and prints why not.
check_marker() {
  local sel=$1 pr=$2 head=$3 w=$4 repo mpr mhead verdict sig id line text
  id=$(jq -r '.id' <<<"$sel")
  repo=$(jq -r '.repo' <<<"$sel")
  mpr=$(jq -r '.pr' <<<"$sel")
  mhead=$(jq -r '.head' <<<"$sel")
  verdict=$(jq -r '.verdict' <<<"$sel")
  sig=$(jq -r '.sig // ""' <<<"$sel")
  [[ "$id" =~ ^[0-9]{1,20}$ ]] || id="?"
  if [ "$repo" != "$REPO" ] || [ "$mpr" != "$pr" ] || [ "$mhead" != "$head" ]; then
    echo "comment $id names another repo or PR"
    return 1
  fi
  if [ "$verdict" != pass ]; then
    echo "comment $id is not a pass"
    return 1
  fi
  [ -n "$sig" ] || { echo "comment $id has no well-formed SSH signature"; return 1; }
  while IFS= read -r line; do
    [[ "$line" =~ ^(-----(BEGIN|END)\ SSH\ SIGNATURE-----|[A-Za-z0-9+/=]{1,100})$ ]] || {
      echo "comment $id has no well-formed SSH signature"
      return 1
    }
  done <<<"$sig"
  if ! [ -f "$ALLOWED_SIGNERS" ] || ! grep -qvE '^[[:space:]]*(#|$)' "$ALLOWED_SIGNERS"; then
    echo "comment $id; main has no Security key in ci/security/allowed_signers, so no signature counts yet"
    return 1
  fi
  command -v ssh-keygen >/dev/null 2>&1 || {
    echo "comment $id; ssh-keygen is not installed"
    return 1
  }
  printf '%s\n' "$sig" >"$w/review.sig"
  text="dorkos-security-review v1 repo=$REPO pr=$pr head=$head verdict=pass"
  if printf '%s' "$text" | ssh-keygen -Y verify -f "$ALLOWED_SIGNERS" -I "$SIG_PRINCIPAL" \
    -n "$SIG_NAMESPACE" -s "$w/review.sig" >"$w/verify.out" 2>&1; then
    echo "comment $id"
    return 0
  fi
  echo "comment $id does not verify against main's key"
  return 1
}

# security_signoff <pr> <head> <payload.json> <workdir>: Security's sign-off at
# <head>, the one decision both `run` (pr-gates) and `signoff` (one exact head)
# use. Sets SECURITY_SIGNOFF (signed | cloud | none) and SIGNED_REVIEW_ONLY
# (yes | no) and prints why. The payload needs .files, .changedFiles, .headRepo
# and .baseRepo for the PR; .labels is optional.
security_signoff() {
  local pr=$1 head=$2 payload=$3 w=$4 outside n cloud
  signed_review "$pr" "$head" "$w"
  SECURITY_SIGNOFF=none
  if [ "$SIGNED" = pass ]; then
    SECURITY_SIGNOFF=signed
    echo "Security's signed review for this head verifies against main's key ($SIGNED_WHY), which counts as Security's sign-off."
  elif [ "$SIGNED" = bad ]; then
    echo "Signed review not counted: $SIGNED_WHY."
  fi
  outside=$(outside_review "$payload") ||
    err "could not tell whether #$pr comes from another repository and what it changes. Re-run this check."
  SIGNED_REVIEW_ONLY=no
  if [ -n "$outside" ]; then
    SIGNED_REVIEW_ONLY=yes
    echo "Outside contribution: this pull request comes from another repository and changes these paths, so only Security's signed review counts:"
    head -n 20 <<<"$outside" | sed 's/^/  changed: /'
    n=$(wc -l <<<"$outside" | tr -d ' ')
    [ "$n" -gt 20 ] && echo "  changed: ...and $((n - 20)) more"
  fi
  # A signed review already decides it, so the cloud verdict is read only
  # without one.
  if [ "$SECURITY_SIGNOFF" = none ]; then
    cloud=$(cloud_security "$pr" "$head") || exit 2
    if [ "$cloud" = pass ]; then
      if [ "$SIGNED_REVIEW_ONLY" = yes ]; then
        echo "The cloud Security lens passed this head (claude[bot]'s verdict comment), but for an outside contribution like this one only Security's signed review counts."
      else
        SECURITY_SIGNOFF=cloud
        echo "The cloud Security lens passed this head (claude[bot]'s verdict comment), which counts as Security's sign-off."
      fi
    fi
  fi
  if [ "$SIGNED" != pass ] && jq -e '(.labels // []) | any(. == "security-reviewed")' "$payload" >/dev/null 2>&1; then
    echo "Note: the security-reviewed label is on this PR, but a label alone is not Security's sign-off. Security signs off with a signed review marker in a comment (or the cloud verdict passes)."
  fi
}

# signoff_payload <pr> <head|""> <workdir>: the reads security_signoff needs.
# With a <head>, the PR's head must still be it, so its file list is that head's;
# anything else is exit 1 (stale), a failed read 2. With "", the PR's current
# head is used (`run`). Prints the payload; the head is in .head.
signoff_payload() {
  local pr=$1 head=$2 w=$3 now
  "$GH" api "repos/$REPO/pulls/$pr" \
    --jq '{head: .head.sha, changedFiles: .changed_files, headRepo: .head.repo.full_name, baseRepo: .base.repo.full_name, labels: [.labels[]?.name]}' \
    >"$w/pull" || err "could not read #$pr"
  now=$(jq -r .head "$w/pull") || err "could not read #$pr"
  [[ "$now" =~ ^[0-9a-f]{40}$ ]] || err "unexpected head '$now' for #$pr"
  if [ -n "$head" ] && [ "$now" != "$head" ]; then
    echo "SIGNOFF none: #$pr's head is now ${now:0:10}, not ${head:0:10}" >&2
    exit 1
  fi
  "$GH" api --paginate "repos/$REPO/pulls/$pr/files?per_page=100" \
    --jq '.[] | {filename, previous_filename} | tojson' >"$w/files" ||
    err "could not read #$pr's files"
  jq -n --slurpfile pull "$w/pull" --slurpfile files "$w/files" '
    {head: $pull[0].head, files: $files, changedFiles: $pull[0].changedFiles,
     headRepo: $pull[0].headRepo, baseRepo: $pull[0].baseRepo, labels: $pull[0].labels}' ||
    err "could not build the payload"
}

mode=${1:-}
case "$mode" in
  run)
    [ $# -eq 2 ] && [[ "$2" =~ ^[1-9][0-9]*$ ]] || usage
    tmp=$(mktemp -d) || err "no temp dir"
    trap 'rm -rf "$tmp"' EXIT
    signoff_payload "$2" "" "$tmp" >"$tmp/payload.json" || exit 2
    head=$(jq -r .head "$tmp/payload.json") || err "could not build the payload"
    [[ "$head" =~ ^[0-9a-f]{40}$ ]] || err "could not build the payload"
    echo "pr-gates for #$2 at ${head:0:10}"
    security_signoff "$2" "$head" "$tmp/payload.json" "$tmp"
    decide
    ;;
  signoff)
    # One PR at one exact head: exit 0 when Security signed off there, by the
    # same rule as `run` (pr-gates); 1 when not; 2 when it cannot tell.
    [ $# -eq 3 ] && [[ "$2" =~ ^[1-9][0-9]*$ ]] && [[ "$3" =~ ^[0-9a-f]{40}$ ]] || usage
    tmp=$(mktemp -d) || err "no temp dir"
    trap 'rm -rf "$tmp"' EXIT
    signoff_payload "$2" "$3" "$tmp" >"$tmp/payload.json" || exit $?
    security_signoff "$2" "$3" "$tmp/payload.json" "$tmp"
    case "$SECURITY_SIGNOFF:$SIGNED_REVIEW_ONLY" in
      signed:*) echo "SIGNOFF pass: Security's signed review for #$2 at ${3:0:10}" ;;
      cloud:no) echo "SIGNOFF pass: the cloud Security lens passed #$2 at ${3:0:10}" ;;
      *:yes) echo "SIGNOFF none: #$2 at ${3:0:10} is an outside contribution and has no signed review"; exit 1 ;;
      *) echo "SIGNOFF none: #$2 at ${3:0:10} has no signed review and no cloud Security lens pass"; exit 1 ;;
    esac
    ;;
  *) usage ;;
esac
