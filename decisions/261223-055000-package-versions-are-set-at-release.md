---
id: 261223-055000
title: A package's version is set at release, never by an author on a branch
status: accepted
created: 2026-12-23
spec: null
superseded-by: null
---

# 261223-055000. A package's version is set at release, never by an author on a branch

## Status

Accepted (DOR-5197; the PM chose a release per day, the way dorkos releases). Implemented in `tools/schema-check` (`src/notes.ts`, `src/bump.ts`, `src/release.ts`). This is the first record in this repo's `decisions/`.

## Context

A package's version is a shared sequence number: Claude Code and DorkOS update an install only when it rises, so every change to a versioned package has to end up under a higher one. Until now each pull request raised its package's version by hand, in up to four files, and `check:bump` failed any changed package whose version did not go up. Every branch read the same version from `main` and picked the next one on its own, so parallel branches picked the same number: on Nov 23, 2026 two pull requests both took Flow 0.100.0. The merge queue caught the second one, and its author had to bump again, rebuild the changelog entry and wait for another queue run, which was itself open to the same race. With many agents landing in this repo every day, that re-bump loop was routine work that produced nothing.

This is the same race dorkos ADR 0312 removed for ADR and spec numbers: an identifier allocated from shared state, at authoring time, on divergent branches. 0312's principle was to give each change an identifier read from no shared state, and to leave anything that must be sequential to one place that runs one at a time.

## Decision

We will never let an author choose a package version on a branch. A change to a versioned package adds a change note, `plugins/<pkg>/changelog/unreleased/<YYMMDD-HHMMSS>-<slug>.md`, carrying `bump: patch` or `bump: minor` and the changelog bullets, and leaves every version alone. Its file name is a UTC timestamp, so two branches never write the same file, which is 0312's principle applied to this repo. Once a day, when any package has notes, one release pull request (`npm run release:packages`) raises each such package by the largest bump its notes ask for, writes the version into every file that declares it, adds the `CHANGELOG.md` section and deletes the notes. `check:bump` accepts exactly those two shapes, a change with a note or a release of the notes it deletes, and refuses a version raised any other way. A release changes nothing in a package but its version fields, its `CHANGELOG.md` and the notes it deletes. A note can't ask for a major, and there is no path for a major version today: making one needs a reviewed change to this check first.

## Consequences

### Positive

- Parallel pull requests never take the same version, and they merge in any order with no re-bump: no version file or changelog line is shared between them.
- Two releases racing still cannot both take one number: the version is compared with the queue entry's base, so the second fails, and the release is one pull request a day rather than one per change.
- Changelog sections are written in one place, in each package's own format, from bullets that were reviewed with the change they describe.

### Negative

- `main` carries unreleased changes until the day's release pull request merges. An install already on the current version is offered a change only after its release, up to a day later. (Corrected 2026-12-26: a fresh install, or an update from an older version, takes the tip of `main`, so it gets merged changes before their release. Holding a release does not hold them back. Since 2026-12-27 the catalog installs from the `released` branch instead, so every install waits for the release: `261227-050209`.)
- Releasing is a hand run (a person or agent runs the script and opens the pull request with `scripts/open-pr.sh`) until a release app has its own identity; then a scheduled workflow does it. A day nobody runs it is a day no up-to-date install is offered anything.
- A note the release leaves behind (in the queue, one that landed after the release was built) cannot be told apart from one the release missed, so it is printed rather than failed. It ships in the next release.
- Authors must learn a new file and stop a habit; agent instructions that said "bump the version" had to change everywhere at once.

## Alternatives considered

- **Keep hand bumps and let the queue catch collisions.** Rejected: it is what happened, and every collision cost a re-bump and another queue run.
- **Raise the version in every merge, from a workflow.** Rejected for now: it needs a write identity on `main` that this repo does not have yet, and it would make a release out of every merge, not one a day.
