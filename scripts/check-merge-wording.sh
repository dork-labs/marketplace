#!/usr/bin/env bash
# Flags retired merge wording in this repo's tracked text files.
#
# WHY. How a PR lands changed (Dec 22, 2026): a PR turns on auto-merge pinned to
# its head when it opens, and after that nobody watches it, arms it again or
# holds it for a reviewer. The old words (an arming gate, re-arming, a hold
# until Security reads it, a waiver file) kept turning up in skills and docs
# long after the rule changed, and an agent that reads one follows it. CLAUDE.md
# "Landing changes" holds this repo's facts; anything that says otherwise is
# drift.
#
# WHAT COUNTS (case-insensitive, one line at a time):
#   arm.sh, arm-door, should-arm-automerge, "never arm" a PR or a draft (a
#   schedule that never arms a cron is fine), "re-arm",
#   "arm your/their (own) PR", a hold for or until Security or a review,
#   "waiver file", "merge-tail arm", and security-reviewed named as a gate in
#   prose (.md, .mdx, .txt; a line that also says not, never or alone is fine;
#   code names the label as data, so code is not read for it).
# Still current, so never flagged: hold, --hold, not-held, gh pr merge --auto.
#
# HISTORY IS ALLOWED. scripts/merge-wording/allowlist.txt lists path globs
# (specs, changelogs, this check's own files); `*` there also crosses `/`. A
# line that must name a retired word carries the marker merge-wording-allow.
#
#   bash scripts/check-merge-wording.sh            # this repo
#   bash scripts/check-merge-wording.sh <root>     # another git checkout (fixtures)

set -uo pipefail

root=${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
allowlist=$root/scripts/merge-wording/allowlist.txt

# A word edge without \b, which BSD and GNU grep spell differently.
e='(^|[^[:alnum:]_])'
z='([^[:alnum:]_]|$)'
patterns=(
  "${e}arm\\.sh"
  "${e}arm-door"
  "should-arm-automerge"
  "${e}never arm(s|ed)? (a |any |one |the |your |this |that )?(pr|pull request|draft)${z}"
  "${e}re-?arm(s|ed|ing)?${z}"
  "${e}arm (your|their|its|his|her) (own )?(pr|pull request)"
  "${e}hold(s|ing)?[^[:alnum:]_]([^.]{0,40}[^[:alnum:]_])?(for|until)[^[:alnum:]_][^.]{0,40}(security|review)"
  "waiver file"
  "merge-tail arm"
  "security-reviewed"
)
# A security-reviewed line is fine when it says the label is not a gate.
negated="${e}(not|never|alone)${z}|n't"

globs=()
if [ -f "$allowlist" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%%#*}
    line=${line//[[:space:]]/}
    [ -n "$line" ] && globs+=("$line")
  done <"$allowlist"
fi

allowed_path() {
  local glob
  for glob in ${globs[@]+"${globs[@]}"}; do
    # shellcheck disable=SC2053 # the right side is a glob on purpose
    [[ $1 == $glob ]] && return 0
  done
  return 1
}

args=()
for p in "${patterns[@]}"; do args+=(-e "$p"); done

# Tracked text files only (-I skips binary); untracked files are not the repo.
if ! hits=$(git -C "$root" grep -n -I -i -E "${args[@]}" -- . 2>&1); then
  # git grep exits 1 for no match; anything else is a broken scan.
  if [ -n "$hits" ]; then
    printf 'FAIL  could not scan %s:\n%s\n' "$root" "$hits" >&2
    exit 2
  fi
fi

found=()
while IFS= read -r hit; do
  [ -n "$hit" ] || continue
  path=${hit%%:*}
  rest=${hit#*:}
  text=${rest#*:}
  allowed_path "$path" && continue
  case $text in *merge-wording-allow*) continue ;; esac
  # security-reviewed is still a real label that code names as data; only prose
  # can call it a gate. A prose line passes when it says not, never or alone.
  if LC_ALL=C grep -i -E -- 'security-reviewed' <<<"$text" >/dev/null; then
    other=0
    for p in "${patterns[@]}"; do
      [ "$p" = security-reviewed ] && continue
      if LC_ALL=C grep -i -E -- "$p" <<<"$text" >/dev/null; then other=1; fi
    done
    if [ "$other" -eq 0 ]; then
      case $path in *.md | *.mdx | *.txt) ;; *) continue ;; esac
      LC_ALL=C grep -i -E -- "$negated" <<<"$text" >/dev/null && continue
    fi
  fi
  found+=("$hit")
done <<<"$hits"

if [ "${#found[@]}" -gt 0 ]; then
  printf 'FAIL  retired merge wording (CLAUDE.md "Landing changes" has the current rules):\n' >&2
  printf '        %s\n' "${found[@]}" >&2
  printf '        Rewrite the line, add a path to scripts/merge-wording/allowlist.txt if it is history,\n' >&2
  printf '        or end the line with merge-wording-allow when it must name the retired word.\n' >&2
  exit 1
fi

printf 'merge-wording: no retired merge wording in tracked files\n'
