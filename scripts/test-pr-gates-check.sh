#!/usr/bin/env bash
# Fixture suite for scripts/pr-gates-check.sh: the `pr-gates` check passes only
# when Security signed off at the PR's head, by a signed review marker or the
# cloud Security lens's verdict comment from claude[bot] (read by
# scripts/security-verdict-check.sh), never a label or a commit status. Ported from dork-labs/dorkos's fixtures
# (DOR-5750). A stubbed `gh` (GH=...) answers every read from canned JSON
# through the script's own --jq filter, so nothing reaches GitHub. Signatures
# are real: a throwaway ed25519 key made here signs them. Needs bash, jq and
# ssh-keygen.
#
#   bash scripts/test-pr-gates-check.sh
set -uo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SCRIPT=$repo_root/scripts/pr-gates-check.sh
tmp=$(mktemp -d -t pr-gates-test.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
pass=0
fail=0

H=1111111111111111111111111111111111111111
H2=2222222222222222222222222222222222222222
NS=dorkos-security-review

# Throwaway keys: `key` is Security's (in the test allowed_signers), `other` is not.
keys=$tmp/keys
mkdir -p "$keys"
ssh-keygen -q -t ed25519 -N '' -C test-security -f "$keys/key" || exit 1
ssh-keygen -q -t ed25519 -N '' -C test-other -f "$keys/other" || exit 1
signers() { printf 'security@dorkos namespaces="%s" %s\n' "$NS" "$(cat "$1.pub")"; }
signers "$keys/key" >"$keys/allowed_signers"
export ALLOWED_SIGNERS=$keys/allowed_signers
# sig <key> <namespace> <text>: an armored SSH signature over <text>, no newline added.
sig() { printf '%s' "$3" | ssh-keygen -q -Y sign -f "$1" -n "$2"; }
# marker <repo> <pr> <head> <verdict> <armor>: a review comment body.
marker() { printf '<!-- dorkos-security-review v1 repo=%s pr=%s head=%s verdict=%s\n%s\n-->' "$1" "$2" "$3" "$4" "$5"; }
# review [repo pr head verdict [key [namespace [signed-text]]]]: a correctly signed
# marker for this PR by default; each argument overrides one part.
review() {
  local repo=${1:-made-up/repo} pr=${2:-12} head=${3:-$H} verdict=${4:-pass} key=${5:-$keys/key} ns=${6:-$NS} text
  text=${7:-dorkos-security-review v1 repo=$repo pr=$pr head=$head verdict=$verdict}
  marker "$repo" "$pr" "$head" "$verdict" "$(sig "$key" "$ns" "$text")"
}
# Canned answers, one file per endpoint, rewritten by each case.
fx=$tmp/fx
mkdir -p "$fx"
# comments <body>...: the PR's comments by a person, oldest first, one minute apart.
comments() {
  local i=0 b
  for b in "$@"; do
    i=$((i + 1))
    jq -n --arg b "$b" --argjson i "$i" '{id: (100 + $i), created_at: "2026-11-23T10:\(10 + $i):00Z",
      user: {login: "someone", type: "User"}, body: $b}'
  done | jq -s . >"$fx/comments"
}
# add_comment <login> <type> <body>: one more comment, newer than the rest.
add_comment() {
  jq --arg l "$1" --arg t "$2" --arg b "$3" '. + [{id: (101 + length),
      created_at: "2026-11-23T11:\(10 + length):00Z", user: {login: $l, type: $t}, body: $b}]' \
    "$fx/comments" >"$fx/comments.new" && mv "$fx/comments.new" "$fx/comments"
}
# verdict <verdict> [head]: the cloud lens's verdict marker, as review-gh.sh writes it.
verdict() {
  local m=0 c=-
  [ "$1" = fail ] && m=1 c=hooks
  printf '<!-- dorkos-security-verdict v1 head=%s verdict=%s musts=%s cats=%s -->\nSecurity lens: **%s**' \
    "${2:-$H}" "$1" "$m" "$c" "$1"
}
# cloud_pass: claude[bot]'s pass verdict for the head, added to the comments.
cloud_pass() { add_comment 'claude[bot]' Bot "$(verdict pass)"; }
# forged_status: a `security-verdict` success status from GitHub Actions, which
# any workflow in the repo with `statuses: write` could post.
forged_status() {
  echo '[{"context":"security-verdict","state":"success","creator":{"login":"github-actions[bot]"},"created_at":"2026-11-23T10:10:00Z","id":1}]' >"$fx/statuses"
}
# pull_json <head repo> <changed files> [label...]: the PR, opened from <head
# repo> into made-up/repo.
pull_json() {
  local r=$1 n=$2
  shift 2
  jq -n --arg h "$H" --arg r "$r" --argjson n "$n" --args '{head: {sha: $h, ref: "feat/x",
      repo: (if $r == "" then null else {full_name: $r} end)},
      base: {repo: {full_name: "made-up/repo"}}, title: "feat(x): x", changed_files: $n,
      labels: [$ARGS.positional[] | {name: .}]}' "$@" >"$fx/pull"
}
# files_json <name>...: the PR's changed files, all modified.
files_json() {
  printf '%s\n' "$@" | jq -R '{filename: ., status: "modified", additions: 1, deletions: 0}' |
    jq -s . >"$fx/files"
}
reset_fixtures() {
  pull_json made-up/repo 1 review:light
  echo '[]' >"$fx/statuses"
  comments "$(review)"
  files_json README.md
  FAKE_FAIL=
}

cat >"$tmp/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GH_LOG"
[ "$1" = api ] || { echo "stub gh: unexpected $*" >&2; exit 1; }
# Print a --jq result the way gh does: a string raw, a null as an empty line
# (`jq -r` alone prints "null"), anything else as compact JSON.
gh_jq() {
  jq -rc "($1
) | if . == null then \"\" else . end" "${@:2}"
}
url= filter=. paginate=
args=("$@")
for ((i = 1; i < ${#args[@]}; i++)); do
  case "${args[$i]}" in
    --jq) filter=${args[$((i + 1))]}; i=$((i + 1)) ;;
    --paginate) paginate=1 ;;
    *) [ -z "$url" ] && url=${args[$i]} ;;
  esac
done
case "$url" in
  */pulls/*/files*) f=files ;;
  */pulls/*) f=pull ;;
  */commits/*/statuses*) f=statuses ;;
  */issues/*/comments*) f=comments ;;
  *) echo "stub gh: unexpected $url" >&2; exit 1 ;;
esac
[ "${FAKE_FAIL:-}" = "$f" ] && exit 1
# FAKE_FAIL=verdict: only security-verdict-check.sh's comment read fails.
[ "${FAKE_FAIL:-}" = verdict ] && [ "$f" = comments ] && [[ "$filter" == *'claude[bot]'* ]] && exit 1
# A list answer comes in pages of 100, as GitHub's does: without --paginate only
# the first page, with it every page, the filter run on each (as gh does).
if jq -e 'type == "array"' "$FX/$f" >/dev/null; then
  last=$([ -n "$paginate" ] && echo 1000000 || echo 100)
  jq -c --argjson last "$last" '. as $a | range(0; [length, $last] | min; 100) | $a[.:. + 100]' "$FX/$f" >"$FX/.pages" || exit 1
  while IFS= read -r page; do gh_jq "$filter" <<<"$page" || exit 1; done <"$FX/.pages"
  exit 0
fi
gh_jq "$filter" "$FX/$f"
EOF
chmod +x "$tmp/gh"
export GH="$tmp/gh" GH_LOG="$tmp/gh.log" REPO=made-up/repo FX=$fx

out=""
rc=0
run() {
  : >"$GH_LOG"
  out=$(FAKE_FAIL=${FAKE_FAIL:-} "$SCRIPT" "$@" 2>&1)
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
no_writes() { grep -qE -- '-X|--method|-f |--field|--input' "$GH_LOG" && echo yes || echo no; }

# --- run: a signed review at the head ---
reset_fixtures
run run 12
check 'a signed review at the head: passes' 0 "$rc"
check 'it says the signed review counted' yes "$(has "$out" "verifies against main's key (comment 101)")"
check 'it says OK' yes "$(has "$out" 'OK: Security signed off at this head.')"
check 'it reads the comments' yes "$(grep -q 'issues/12/comments' "$GH_LOG" && echo yes || echo no)"
check 'it makes no write call' no "$(no_writes)"

reset_fixtures
comments
run run 12
check 'no signed review and no cloud verdict: fails' 1 "$rc"
check 'and names it' yes "$(has "$out" 'no-security-signoff')"
check 'and says Dependabot PRs need the signed review' yes "$(has "$out" 'Dependabot PR gets no cloud review')"

# --- the label alone does not count ---
reset_fixtures
comments
pull_json made-up/repo 1 review:light security-reviewed
run run 12
check 'a security-reviewed label alone: fails' 1 "$rc"
check 'and a note says the label is not the sign-off' yes "$(has "$out" 'a label alone is not')"

reset_fixtures
pull_json made-up/repo 1 security-reviewed
run run 12
check 'a label beside a valid signed review: passes' 0 "$rc"
check 'with no label note' no "$(has "$out" 'a label alone is not')"

# --- what a signed review must get right ---
reset_fixtures
comments "$(review made-up/repo 12 "$H2")"
run run 12
check 'a signed review for another head: fails' 1 "$rc"

reset_fixtures
comments "$(review made-up/repo 13)"
run run 12
check 'a signed review for another PR: fails' 1 "$rc"
check 'and says why' yes "$(has "$out" 'names another repo or PR')"

reset_fixtures
comments "$(review other/repo)"
run run 12
check 'a signed review for another repo: fails' 1 "$rc"
check 'and says why' yes "$(has "$out" 'names another repo or PR')"

reset_fixtures
comments "$(review '' '' '' '' '' other-namespace)"
run run 12
check 'a signature in another namespace: fails' 1 "$rc"
check 'and says it does not verify' yes "$(has "$out" "does not verify against main's key")"

reset_fixtures
comments "$(review '' '' '' '' "$keys/other")"
run run 12
check 'a signature by a key not on main: fails' 1 "$rc"
check 'and says it does not verify' yes "$(has "$out" "does not verify against main's key")"

reset_fixtures
comments "$(review '' '' '' '' '' '' "dorkos-security-review v1 repo=made-up/repo pr=12 head=$H2 verdict=pass")"
run run 12
check 'a signature over different text (tampered marker): fails' 1 "$rc"

reset_fixtures
comments "$(review '' '' '' '' '' '' "dorkos-security-review v1 repo=made-up/repo pr=12 head=$H verdict=pass
")"
run run 12
check 'a signature over the text plus a newline: fails' 1 "$rc"

reset_fixtures
comments "$(review '' '' '' fail)"
run run 12
check 'a signed verdict other than pass: fails' 1 "$rc"
check 'and says it is not a pass' yes "$(has "$out" 'is not a pass')"

reset_fixtures
ALLOWED_SIGNERS=$tmp/missing-signers run run 12
check 'no allowed_signers file: a valid signature does not count' 1 "$rc"
check 'and says main has no key' yes "$(has "$out" 'main has no Security key')"

reset_fixtures
printf '# Security public key goes here\n\n' >"$tmp/empty-signers"
ALLOWED_SIGNERS=$tmp/empty-signers run run 12
check 'an allowed_signers with no key line: fails' 1 "$rc"
check 'and says main has no key' yes "$(has "$out" 'main has no Security key')"

reset_fixtures
cloud_pass
ALLOWED_SIGNERS=$tmp/missing-signers run run 12
check 'no allowed_signers file: the cloud verdict still passes' 0 "$rc"

good=$(sig "$keys/key" "$NS" "dorkos-security-review v1 repo=made-up/repo pr=12 head=$H verdict=pass")
reset_fixtures
comments "$(marker made-up/repo 12 "$H" pass "${good//-----END SSH SIGNATURE-----/}")"
run run 12
check 'armor with no END line: fails' 1 "$rc"
check 'and says the signature is malformed' yes "$(has "$out" 'no well-formed SSH signature')"

reset_fixtures
comments "$(marker made-up/repo 12 "$H" pass "$(sed '2s/^./!/' <<<"$good")")"
run run 12
check 'armor with a stray character: fails' 1 "$rc"

reset_fixtures
comments "$(marker made-up/repo 12 "$H" pass "$(sed '2s/^.\(.\)/\1A/' <<<"$good")")"
run run 12
check 'armor with a corrupted byte: fails' 1 "$rc"

reset_fixtures
comments "$(marker made-up/repo 12 "$H" pass "$good" | sed 's/$/\r/')"
run run 12
check 'CRLF line endings (as GitHub may store them): passes' 0 "$rc"

reset_fixtures
comments "Looks good to me.
$(review)
Thanks."
run run 12
check 'a marker inside a longer comment: passes' 0 "$rc"

reset_fixtures
comments "$(review)$(printf '%17000s' '')"
run run 12
check 'a comment over the size cap is ignored' 1 "$rc"

reset_fixtures
junk=$(marker made-up/repo 12 "$H" pass "$(sed '2s/^.\(.\)/\1A/' <<<"$good")")
comments "$(review)" "$(review '' '' '' '' "$keys/other")" "$junk" "$(review '' '' '' fail)"
run run 12
check 'a valid signature followed by newer junk markers: still passes' 0 "$rc"
check 'and names the valid comment' yes "$(has "$out" 'comment 101')"

reset_fixtures
comments "$(review '' '' '' '' "$keys/other")" "$junk" "$(review '' '' '' '' '' other-namespace)"
run run 12
check 'only junk markers: fails' 1 "$rc"
check "and gives the newest marker's reason" yes "$(has "$out" 'newest marker for this head (comment 103 does not verify')"

bodies=("$(review)")
for _ in $(seq 19); do bodies+=("$junk"); done
reset_fixtures
comments "${bodies[@]}"
run run 12
check 'a valid marker among the 20 newest: passes' 0 "$rc"
reset_fixtures
comments "${bodies[@]}" "$junk"
run run 12
check 'a valid marker older than the 20 newest is not tried' 1 "$rc"

reset_fixtures
comments "$(review)" "$(review made-up/repo 12 "$H2")"
run run 12
check 'a newer marker for another head does not hide this head'"'"'s' 0 "$rc"

reset_fixtures
comments "\$(touch $tmp/pwned) \`touch $tmp/pwned\`
$(review)"
run run 12
check 'shell text in a comment beside a valid marker: passes' 0 "$rc"
check 'and nothing in it is evaluated' no "$([ -e "$tmp/pwned" ] && echo yes || echo no)"

# --- allowed_signers comes from main's copy: the path the workflow gives ---
# A copy of the script as main's checkout, whose own ci/security/allowed_signers
# holds a different key, run from a directory standing in for the PR's checkout.
main=$tmp/main
mkdir -p "$main/scripts" "$main/ci/security" "$tmp/prco/ci/security"
cp "$repo_root/scripts/pr-gates-check.sh" "$repo_root/scripts/security-verdict-check.sh" "$main/scripts/"
signers "$keys/key" >"$main/ci/security/allowed_signers"
signers "$keys/other" >"$tmp/prco/ci/security/allowed_signers"
mainrun() { : >"$GH_LOG"; out=$(cd "$tmp/prco" && env -u ALLOWED_SIGNERS "$@" bash "$main/scripts/pr-gates-check.sh" run 12 2>&1); rc=$?; }
reset_fixtures
mainrun
check "with no ALLOWED_SIGNERS, the key beside main's script verifies" 0 "$rc"
reset_fixtures
comments "$(review '' '' '' '' "$keys/other")"
mainrun
check "a key only in the PR's checkout does not" 1 "$rc"
reset_fixtures
comments "$(review '' '' '' '' "$keys/other")"
mainrun ALLOWED_SIGNERS="$tmp/prco/ci/security/allowed_signers"
check 'ALLOWED_SIGNERS is the file read (the workflow sets it)' 0 "$rc"

# --- the workflow: main's copy, read-only, no pull_request_target ---
wf=$repo_root/.github/workflows/pr-gates.yml
# shellcheck disable=SC2016 # the ${{ }} are the workflow's, matched literally
check "pr-gates.yml checks out main's (or the queue base's) copy" yes \
  "$(grep -qF 'ref: ${{ github.event.merge_group.base_sha || github.event.repository.default_branch }}' "$wf" && echo yes || echo no)"
check 'pr-gates.yml sparse-checks-out security-verdict-check.sh' yes \
  "$(grep -qE '^ +scripts/security-verdict-check.sh$' "$wf" && echo yes || echo no)"
check 'pr-gates.yml sparse-checks-out ci/security/allowed_signers' yes \
  "$(grep -qE '^ +ci/security/allowed_signers$' "$wf" && echo yes || echo no)"
# shellcheck disable=SC2016 # as above
check "pr-gates.yml points ALLOWED_SIGNERS at that checkout" yes \
  "$(grep -qF 'ALLOWED_SIGNERS: ${{ github.workspace }}/ci/security/allowed_signers' "$wf" && echo yes || echo no)"
check 'pr-gates.yml has a single checkout (no PR copy to read by mistake)' 1 \
  "$(grep -c 'uses: actions/checkout' "$wf")"
check 'pr-gates.yml does not persist credentials' yes \
  "$(grep -qE '^ +persist-credentials: false$' "$wf" && echo yes || echo no)"
check 'pr-gates.yml asks for no write permission' no \
  "$(grep -qE ':[[:space:]]*write' "$wf" && echo yes || echo no)"
check 'pr-gates.yml has no concurrency group' no \
  "$(grep -qE '^[[:space:]]*concurrency:' "$wf" && echo yes || echo no)"
# shellcheck disable=SC2016 # as above
check 'pr-gates.yml puts no ${{ }} in a run: block' 0 \
  "$(awk '/^ +run: [|>]/ {inside = 1; ind = match($0, /[^ ]/); next}
          inside && /[^ ]/ && match($0, /[^ ]/) <= ind {inside = 0}
          inside && /\$\{\{/ {n++} END {print n + 0}' "$wf")"

# --- the cloud Security lens is the other sign-off: claude[bot]'s comment ---
reset_fixtures
comments
cloud_pass
run run 12
check "no signed review, but claude[bot]'s pass verdict at the head: passes" 0 "$rc"
check 'it says the cloud verdict counted' yes "$(has "$out" 'counts as Security')"
check 'it reads no commit status' no "$(grep -q statuses "$GH_LOG" && echo yes || echo no)"

reset_fixtures
comments
pull_json made-up/repo 1 security-reviewed
cloud_pass
run run 12
check 'a label plus a cloud pass: passes' 0 "$rc"

reset_fixtures
comments
forged_status
run run 12
check 'a GitHub Actions security-verdict success with no verdict comment: waits' 1 "$rc"
check 'and says the status does not count' yes "$(has "$out" 'display only')"

reset_fixtures
comments "$(verdict pass)"
run run 12
check 'a pass marker posted by a person: waits' 1 "$rc"

reset_fixtures
comments
add_comment 'claude[bot]' User "$(verdict pass)"
run run 12
check 'a pass marker by a claude[bot] login that is not a Bot: waits' 1 "$rc"

reset_fixtures
comments
add_comment 'github-actions[bot]' Bot "$(verdict pass)"
forged_status
run run 12
check 'a pass marker by another bot: waits' 1 "$rc"

reset_fixtures
comments
add_comment 'claude[bot]' Bot "$(verdict pass "$H2")"
run run 12
check "claude[bot]'s pass for another head: waits" 1 "$rc"

reset_fixtures
comments
add_comment 'claude[bot]' Bot "$(verdict fail)"
run run 12
check 'a cloud fail does not count' 1 "$rc"

reset_fixtures
comments
cloud_pass
add_comment 'claude[bot]' Bot "$(verdict fail)"
run run 12
check 'the newest cloud verdict wins (fail after pass)' 1 "$rc"

reset_fixtures
comments
add_comment 'claude[bot]' Bot "$(verdict fail)"
cloud_pass
run run 12
check 'the newest cloud verdict wins (pass after fail)' 0 "$rc"

reset_fixtures
comments
cloud_pass
add_comment someone User "$(verdict fail)"
run run 12
check "a newer marker from someone else does not override claude[bot]'s pass" 0 "$rc"

reset_fixtures
comments
add_comment 'claude[bot]' Bot "$(verdict fail)"
add_comment someone User "$(verdict pass)"
run run 12
check "a newer pass from someone else does not hide claude[bot]'s fail" 1 "$rc"

reset_fixtures
comments
cloud_pass
FAKE_FAIL=verdict run run 12
check 'the verdict check cannot read the comments: exit 2' 2 "$rc"
check 'and says so' yes "$(has "$out" 'could not read the cloud Security lens verdict')"

reset_fixtures
FAKE_FAIL=verdict run run 12
check 'a signed review does not need the verdict check' 0 "$rc"

reset_fixtures
comments
cloud_pass
VERDICT_CHECK=$tmp/missing-verdict-check run run 12
check 'a missing verdict check script fails closed with exit 2' 2 "$rc"

# --- outside contributions: another repository's PR that changes workflows,
# scripts, packages, manifests or lockfiles needs Security's signed review ---

reset_fixtures
comments
cloud_pass
pull_json someone/fork 2
files_json README.md plugins/flow/hooks/hooks.json
run run 12
check 'another repo, a plugins/ change, the cloud verdict only: fails' 1 "$rc"
check 'and names the reason' yes "$(has "$out" 'outside-contribution-needs-signed-review')"
check 'and lists the path' yes "$(has "$out" 'changed: "plugins/flow/hooks/hooks.json"')"
check 'and not the other one' no "$(has "$out" 'changed: "README.md"')"
check 'and says the cloud verdict does not count for it' yes "$(has "$out" "only Security's signed review counts.")"

reset_fixtures
cloud_pass
pull_json someone/fork 2
files_json README.md plugins/flow/hooks/hooks.json
run run 12
check 'another repo, a plugins/ change, a signed review: passes' 0 "$rc"

reset_fixtures
comments
pull_json someone/fork 2
files_json README.md .github/workflows/x.yml
run run 12
check 'another repo, a workflow change, no sign-off: fails' 1 "$rc"
check 'with the outside-contribution reason' yes "$(has "$out" 'outside-contribution-needs-signed-review')"

reset_fixtures
comments
cloud_pass
pull_json someone/fork 2
files_json README.md docs/guide.md
run run 12
check 'another repo, docs only, the cloud verdict: passes' 0 "$rc"
check 'with no outside-contribution note' no "$(has "$out" 'Outside contribution')"

reset_fixtures
comments
cloud_pass
pull_json made-up/repo 3
files_json .github/workflows/x.yml scripts/x.sh plugins/flow/package.json
run run 12
check 'this repo, workflow and plugin changes, the cloud verdict: passes (unchanged)' 0 "$rc"

for p in .github/workflows/x.yml .github/dependabot.yml scripts/x.sh plugins/flow/scripts/run.sh \
  tools/schema-check/check.mjs .claude/settings.json plugins/x/.claude/hooks/h.mjs .codex/config.toml \
  .opencode/x.json .agents/skills/s/SKILL.md .dork/agent.json .claude-plugin/marketplace.json \
  plugins plugins/flow/README.md plugins/flow/.claude-plugin/plugin.json ci/security/allowed_signers \
  package.json plugins/flow/package.json package-lock.json npm-shrinkwrap.json pnpm-lock.yaml \
  pnpm-workspace.yaml yarn.lock .npmrc plugins/x/.npmrc .mcp.json Scripts/x.sh .GitHub/workflows/a.yml \
  Package.JSON PLUGINS/x/y.md .Claude-Plugin/dorkos.json; do
  reset_fixtures
  comments
  cloud_pass
  pull_json someone/fork 1
  files_json "$p"
  run run 12
  check "another repo changing $p with the cloud verdict only: fails" 1 "$rc"
done

for p in README.md docs/scripts.md specs/x/01-ideation.md REVIEW.md package.json.md \
  plugins-old/x.md src/tools.ts docs/plugins/x.md .github.md; do
  reset_fixtures
  comments
  cloud_pass
  pull_json someone/fork 1
  files_json "$p"
  run run 12
  check "another repo changing only $p with the cloud verdict: passes" 0 "$rc"
done

reset_fixtures
comments
cloud_pass
pull_json someone/fork 1
echo '[{"filename":"docs/x.sh","previous_filename":"scripts/x.sh","status":"renamed","additions":0,"deletions":0}]' >"$fx/files"
run run 12
check 'another repo renaming a file out of scripts/: needs the signed review' 1 "$rc"
check 'and lists the old name' yes "$(has "$out" 'changed: "scripts/x.sh"')"

reset_fixtures
comments
cloud_pass
pull_json '' 1
files_json .github/workflows/x.yml
run run 12
check 'a head repository that no longer exists counts as another repo' 1 "$rc"

reset_fixtures
comments
cloud_pass
pull_json someone/fork 1
files_json .github/workflows/x.yml
jq 'del(.base)' "$fx/pull" >"$fx/pull.new" && mv "$fx/pull.new" "$fx/pull"
run run 12
check 'an unreadable base repository fails closed with exit 2' 2 "$rc"

reset_fixtures
comments
cloud_pass
pull_json someone/fork 3
files_json docs/a.md docs/b.md
run run 12
check 'another repo with an incomplete file list fails closed with exit 2' 2 "$rc"

# Pagination: 150 files come in two pages; the one that matters is on the second.
many=()
for i in $(seq 1 150); do many+=("docs/page-$i.md"); done
reset_fixtures
comments
cloud_pass
pull_json someone/fork 150
files_json "${many[@]}"
run run 12
check 'another repo, 150 docs files, the cloud verdict: passes' 0 "$rc"
files_calls=$(grep -E 'pulls/12/files' "$GH_LOG" || true)
check 'the file list is read with --paginate' yes "$(grep -q -- '--paginate' <<<"$files_calls" && echo yes || echo no)"
many[139]=plugins/late/hooks/h.sh
reset_fixtures
comments
cloud_pass
pull_json someone/fork 150
files_json "${many[@]}"
run run 12
check 'another repo, a plugins/ change on the second page: fails' 1 "$rc"
check 'and lists it' yes "$(has "$out" 'changed: "plugins/late/hooks/h.sh"')"

many=()
for i in $(seq 1 25); do many+=("scripts/s-$i.sh"); done
reset_fixtures
comments
pull_json someone/fork 25
files_json "${many[@]}"
run run 12
check 'a long path list is cut at 20' yes "$(has "$out" '...and 5 more')"

# --- fails closed: any failed read is exit 2 ---
for f in pull files comments; do
  reset_fixtures
  FAKE_FAIL=$f run run 12
  check "an unreadable $f fails closed with exit 2" 2 "$rc"
done
FAKE_FAIL=

reset_fixtures
jq '.head.sha = "not-a-sha"' "$fx/pull" >"$fx/pull.new" && mv "$fx/pull.new" "$fx/pull"
run run 12
check 'a malformed head is exit 2' 2 "$rc"

reset_fixtures
echo 'not json' >"$fx/comments"
run run 12
check 'an unparseable comment list is exit 2' 2 "$rc"

# --- signoff: one PR at one exact head ---
reset_fixtures
run signoff 12 "$H"
check 'signoff: a signed review at the head passes' 0 "$rc"
check 'signoff: it says the signed review counted' yes "$(has "$out" "SIGNOFF pass: Security's signed review for #12")"
check 'signoff: it makes no write call' no "$(no_writes)"
reset_fixtures
comments
cloud_pass
run signoff 12 "$H"
check 'signoff: the cloud verdict alone passes a same-repo PR' 0 "$rc"
check 'signoff: it says the cloud lens passed' yes "$(has "$out" 'SIGNOFF pass: the cloud Security lens passed #12')"
reset_fixtures
comments
run signoff 12 "$H"
check 'signoff: no signed review and no cloud verdict fails' 1 "$rc"
check 'signoff: and says so' yes "$(has "$out" 'SIGNOFF none: #12')"
reset_fixtures
pull_json made-up/repo 1 security-reviewed security-deep-reviewed
comments
run signoff 12 "$H"
check 'signoff: labels alone never count' 1 "$rc"
reset_fixtures
comments "$(review '' '' "$H2")"
run signoff 12 "$H"
check "signoff: a signed review for another head does not count" 1 "$rc"
reset_fixtures
run signoff 12 "$H2"
check "signoff: a PR whose head is no longer the given one fails" 1 "$rc"
check 'signoff: and names both heads' yes "$(has "$out" "head is now ${H:0:10}, not ${H2:0:10}")"
reset_fixtures
pull_json other/fork 1
files_json plugins/flow/hooks/hooks.json
comments
cloud_pass
run signoff 12 "$H"
check 'signoff: an outside contribution to a plugin fails on the cloud verdict alone' 1 "$rc"
check 'signoff: and says it needs a signed review' yes "$(has "$out" 'outside contribution')"
reset_fixtures
pull_json other/fork 1
files_json plugins/flow/hooks/hooks.json
run signoff 12 "$H"
check 'signoff: an outside contribution with a signed review passes' 0 "$rc"
reset_fixtures
comments
forged_status
run signoff 12 "$H"
check 'signoff: a forged security-verdict status alone does not count' 1 "$rc"
reset_fixtures
comments
FAKE_FAIL=verdict run signoff 12 "$H"
check 'signoff: an unreadable cloud verdict is exit 2' 2 "$rc"
reset_fixtures
FAKE_FAIL=comments run signoff 12 "$H"
check 'signoff: unreadable comments are exit 2' 2 "$rc"
run signoff 12
check 'signoff: a missing head is a usage error' 2 "$rc"
run signoff 12 "${H:0:39}"
check 'signoff: a short head is a usage error' 2 "$rc"
run signoff 12 "$(tr 1 A <<<"$H")"
check 'signoff: an uppercase head is a usage error' 2 "$rc"
run signoff 0 "$H"
check 'signoff: PR 0 is a usage error' 2 "$rc"
run signoff 12 "$H" extra
check 'signoff: a third argument is a usage error' 2 "$rc"

run
check 'no arguments is a usage error' 2 "$rc"
run run 0
check 'PR 0 is a usage error' 2 "$rc"
run run 12 13
check 'two PR numbers is a usage error' 2 "$rc"
run run 12abc
check 'a PR number with letters is a usage error' 2 "$rc"

run --help
check '--help exits 0' 0 "$rc"
check '--help prints the block' yes "$(has "$out" 'Purpose: has Security signed off')"
check '--help stops at its end line' no "$(has "$out" 'Ported from')"

echo "pr-gates-check fixtures: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
