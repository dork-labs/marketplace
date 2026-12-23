#!/usr/bin/env bash
# The only GitHub access the automated Security reviewer is allowed to make.
#
# .github/workflows/claude-code-review.yml runs a Claude Code reviewer over
# PR-authored text: the diff, file contents, commit messages. Anything that text
# can talk the model into doing, the model can do. So the reviewer holds no `gh`
# grant of its own: every GitHub call it makes comes through here, and this
# script takes the DESTINATION (host, repo, pull request, commit) from its
# environment and only the CONTENT from its arguments. The model controls the
# arguments and nothing else, so it cannot choose where anything goes.
#
# Why a fixed-shape helper and not a narrower allow-list pattern: Claude Code's
# Bash matcher is a prefix match. It refuses chaining, substitution, pipes and
# redirection, but it permits extra flags on the same invocation, so no pattern
# short of an exact match can forbid a trailing `--repo attacker.example/a/b`,
# `--hostname attacker.example`, `-H "Authorization: Bearer $GH_TOKEN"` or
# `--jq 'env.CLAUDE_CODE_OAUTH_TOKEN'`. And because the shell expands `$VAR`, the
# model never even has to READ a secret to send one. Removing the choice beats
# pattern-matching it away. (Ported from dork-labs/dorkos, where each of those
# was measured against the real API.)
#
# Usage, which the reviewer prompt in the workflow spells out too:
#   review-gh.sh diff                              print the pull request's diff
#   review-gh.sh view <jsonFields>                 print PR metadata as JSON
#   review-gh.sh security-verdict pass 0           post the Security lens's verdict
#   review-gh.sh security-verdict fail <musts> <categories>
#
# There is no free-text subcommand: the verdict comment is written here, byte
# for byte, so no model-supplied text is ever posted.
#
# Every subcommand first checks that the pull request's head is still
# REVIEW_HEAD_SHA and refuses (exit 2) when it has moved, so the reviewer never
# reads a diff of one head while its checkout and its verdict name another, and
# never stamps a verdict on a head it did not read.
#
# Environment, set by the workflow and out of the model's reach:
#   REVIEW_REPO      OWNER/REPO, no host prefix (validated below)
#   REVIEW_PR        the pull request number (validated below)
#   REVIEW_HEAD_SHA  the head commit the review is about, and the commit the
#                    workflow checked out (required)
#   GH_TOKEN         supplied to the reviewer's shell by claude-code-action
#
# Run this from a copy materialized out of the repository's DEFAULT BRANCH, never
# from the PR checkout: see the workflow step "Materialize the trusted review
# helper". A helper the PR can rewrite is not a helper; the attacker just
# rewrites it. Fixtures: scripts/test-review-gh.sh.

set -uo pipefail

# Pin the host. The model cannot reach this variable, and no call below passes a
# host-prefixed `--repo`, which is the one thing that would override it.
export GH_HOST=github.com

die() {
  echo "review-gh: $1" >&2
  exit 2
}

repo=${REVIEW_REPO:-}
pr=${REVIEW_PR:-}

# Exactly one slash. `HOST/OWNER/REPO` is how a `--repo` value smuggles in another
# host, so anything with a second slash is refused rather than handed to `gh`.
case "$repo" in
  -* | */*/*) die "REVIEW_REPO must be OWNER/REPO with no host prefix; got '$repo'" ;;
  ?*/?*) ;;
  *) die "REVIEW_REPO must be OWNER/REPO; got '$repo'" ;;
esac

case "$pr" in
  '' | *[!0-9]*) die "REVIEW_PR must be a pull request number; got '$pr'" ;;
esac

# The head the Security lens judges, set by the workflow and never resolved
# here: a head the reviewer did not check out is not one it read.
sha=${REVIEW_HEAD_SHA:-}
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "REVIEW_HEAD_SHA must be the 40-hex head commit under review; got '$sha'"

# Refuse when the pull request's head is no longer $sha. The `--jq` here is a
# literal in this file, not model input.
head_unmoved() {
  local now
  now=$(gh pr view "$pr" --repo "$repo" --json headRefOid --jq '.headRefOid') ||
    die "could not read the head commit of $repo#$pr"
  [ "$now" = "$sha" ] ||
    die "$repo#$pr's head is now '${now:0:12}', not the reviewed ${sha:0:12}; this run reviews only ${sha:0:12}, and a new push gets its own review"
}

sub=${1:-}
[ "$#" -gt 0 ] && shift

case "$sub" in
  diff)
    [ "$#" -eq 0 ] || die "diff takes no arguments (got $#)"
    head_unmoved
    exec gh pr diff "$pr" --repo "$repo"
    ;;

  view)
    [ "$#" -eq 1 ] || die "view takes one argument, a comma-separated list of JSON field names (got $#)"
    # Field names only, which is what keeps `--jq` out of reach: `gh`'s jq
    # expressions can read the process environment, so `--jq 'env.GH_TOKEN'` is
    # a secret read. The reviewer gets raw JSON and reads it itself.
    case "$1" in
      '' | *[!A-Za-z,]*) die "view fields must be comma-separated JSON field names; got '$1'" ;;
    esac
    head_unmoved
    exec gh pr view "$pr" --repo "$repo" --json "$1"
    ;;

  security-verdict)
    # The Security lens's verdict, in a fixed shape the `security-verdict`
    # workflow reads as data (scripts/security-verdict-check.sh). The model
    # chooses only pass or fail, a count, and categories from a fixed list;
    # every other byte of the comment, the head commit included, comes from
    # this file. The body never carries a finding, because this repository is
    # public (ci/security/review-lens.md).
    [ "$#" -ge 2 ] && [ "$#" -le 3 ] ||
      die "security-verdict takes: pass 0 | fail <musts> <categories> (got $# arguments)"
    verdict=$1
    musts=$2
    cats=${3:-}
    case "$musts" in
      '' | *[!0-9]*) die "security-verdict musts must be a whole number; got '$musts'" ;;
    esac
    [ "${#musts}" -le 2 ] || die "security-verdict musts must be under 100; got '$musts'"
    case "$verdict" in
      pass)
        [ "$#" -eq 2 ] && [ "$musts" -eq 0 ] || die "security-verdict pass takes exactly: pass 0"
        ;;
      fail)
        [ "$#" -eq 3 ] && [ "$musts" -gt 0 ] ||
          die "security-verdict fail takes: fail <musts, at least 1> <categories>"
        [[ "$cats" =~ ^[a-z-]+(,[a-z-]+)*$ ]] ||
          die "security-verdict categories must be a comma-separated list; got '$cats'"
        IFS=, read -r -a cat_list <<<"$cats"
        for c in "${cat_list[@]}"; do
          case "$c" in
            hooks | mcp | permissions | injection | extensions | schedules | secrets | paths | ci | supply-chain | other) ;;
            *) die "security-verdict category '$c' is not one of hooks, mcp, permissions, injection, extensions, schedules, secrets, paths, ci, supply-chain, other" ;;
          esac
        done
        ;;
      *) die "security-verdict must be pass or fail; got '$verdict'" ;;
    esac

    head_unmoved

    if [ "$verdict" = pass ]; then
      line="Security lens: **pass** at \`${sha:0:7}\`, no Musts."
    else
      line="Security lens: **fail** at \`${sha:0:7}\`, $musts Must(s) in: $cats. Details are not posted because this repository is public; ask Security for a private read."
    fi
    body="<!-- dorkos-security-verdict v1 head=$sha verdict=$verdict musts=$musts cats=${cats:--} -->
$line"
    exec gh pr comment "$pr" --repo "$repo" --body "$body"
    ;;

  *) die "unknown subcommand '$sub'; expected diff, view or security-verdict" ;;
esac
