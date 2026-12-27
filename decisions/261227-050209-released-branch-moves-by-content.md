---
id: 261227-050209
title: A released branch follows main, moved by content and only forward
status: accepted
created: 2026-12-27
spec: null
superseded-by: null
---

# 261227-050209. A released branch follows main, moved by content and only forward

## Status

Accepted. Implemented in `tools/schema-check/src/released.ts` and `.github/workflows/move-released.yml`. Every catalog entry installs from the branch.

## Context

Versions are set at release (`261223-055000`), so between releases `main` carries changes under the last release's version number. The catalog points at folders on `main`, so an install takes those changes early, and one version number can mean two sets of files. The catalog can name a branch instead, but something has to keep that branch at the last release.

A commit's title can't say where that is. A release can merge while another change's note is still waiting, and the merge queue can put a release and a later change on `main` in one push.

## Decision

We will keep a `released` branch and choose its commit by content: the newest `main` commit where no package has a change note waiting, and every versioned package whose files differ from `released` has a higher version. A package with no version never stops the move, and a new or deleted package goes out as it is.

A workflow that starts only on a push to `main` moves it. One job runs the check with a read-only token. A second job has write access, runs nothing from the repository, checks for itself that the commit is on `main` and ahead of `released`, and pushes without force. It never creates the branch, and it fails when `released` is not on `main`. A ruleset with no bypass blocks force pushes and deletion.

## Consequences

### Positive

- A version number means one set of files, and merging is no longer shipping.
- Late, repeated and overlapping runs are harmless: each looks at all of `main`, and moving to a commit the branch already contains does nothing.

### Negative

- DorkOS 0.81 and older can't install from a branch named in the catalog. Those installs keep the packages they have, and need a DorkOS update before they can install or update one.
- All packages move together. One waiting note in any package keeps every package's changes off the branch until the next release, so the daily release matters more.
- Undoing a release means a revert on `main` and a higher version. The branch never goes back.
- The rule compares with `released` alone. A package that is deleted and added again counts as new only if `released` moved to the deletion in between. If it didn't, a lower version stops every move until the package is deleted again and that commit goes out.
- The built-in token can't be given permission for workflow files. In a live test on 2026-12-27 it moved the branch past an edited and a new workflow file, but GitHub refused a commit whose workflow file `main` had since changed again. That needs a second change to the same file within a minute or two of a release. The run goes red and `released` stays at the previous release. The same test showed both ways out: the next release, or one plain push by hand to the commit the error names, with the ruleset on.

## Alternatives considered

- **Pin each catalog entry to a commit.** Rejected: every release would edit the catalog, and DorkOS trusts a named branch of a repository, not a bare commit.
- **Move it on each release commit, by title.** Rejected: a title is free text, and a release commit can carry unreleased changes.
- **One branch or tag per package.** Rejected for now: more names to protect and move, for packages that are released together.
- **A GitHub App or a deploy key for the push.** Rejected for now: either is a new credential that can change workflow files, a bigger risk than a release that arrives late. Look again if the refusal happens twice for real.
