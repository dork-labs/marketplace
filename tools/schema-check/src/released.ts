/**
 * Which commit the `released` branch should point at.
 *
 * `released` holds the packages as they were last released, so a version number
 * always means one set of files. It is chosen by content, never by a commit's
 * title: a release can be merged with another change's note still waiting, and
 * the merge queue can put a release and a later change on `main` in one push.
 *
 * The target is the newest `main` commit where both hold:
 *
 * 1. no package has a change note waiting in `changelog/unreleased/`, and
 * 2. every versioned package whose files differ from `released` has a higher
 *    version there.
 *
 * The package rules that follow from it:
 *
 * - **No version** at either commit: never blocks the move. Its files go out
 *   with the next commit that qualifies, since nothing labels them.
 * - **New**: goes out as it is; there is no earlier release to rise above.
 * - **Deleted**: goes out as a deletion.
 * - **First version**: goes out. **Version removed**, lowered, not semver or in
 *   a file that isn't valid JSON: blocks the move.
 *
 * This only reads. `.github/workflows/move-released.yml` runs it with a
 * read-only token, and a separate job there moves the branch.
 *
 * @module released
 */

import path from 'node:path';
import semver from 'semver';
import { changedPackages, entriesAt, git, readerAt, resolveCommit } from './bump.ts';
import { NOTES_DIR, notesDirOf } from './notes.ts';
import {
  PLUGINS_DIR,
  collectPackageVersions,
  declaredVersionOf,
  type ReadRepoFile,
} from './versions.ts';

/** A commit that can't be the target, and why, in plain sentences. */
export interface PassedOver {
  sha: string;
  reasons: string[];
  /** The package folders whose version this commit raised: a release that isn't going out. */
  raised: string[];
}

/** Where `released` should go. */
export type ReleasedTarget =
  /** Move `released` forward to `sha`. */
  | { kind: 'move'; sha: string; passedOver: PassedOver[] }
  /** `released` stays: it is `main`'s tip already, or no newer commit qualifies. */
  | { kind: 'stay'; sha: string; passedOver: PassedOver[] }
  /**
   * There is no `released` branch. This never asks for one to be created; `first`
   * is the commit a person would create it at.
   */
  | { kind: 'missing'; first: string | undefined; passedOver: PassedOver[] };

/**
 * Find the commit `released` should point at.
 *
 * @param repoRoot - Absolute path to a full clone.
 * @param released - The `released` branch, e.g. `refs/remotes/origin/released`.
 * @param main - The `main` branch, e.g. `refs/remotes/origin/main`.
 * @throws When `main` is not a commit, when `released` is not on `main`, or when
 *   the catalog points at `released` and there is no such branch.
 */
export function findReleasedTarget(
  repoRoot: string,
  released: string,
  main: string
): ReleasedTarget {
  const mainSha = resolveCommit(repoRoot, main);
  const passedOver: PassedOver[] = [];

  let releasedSha: string;
  try {
    releasedSha = resolveCommit(repoRoot, released);
  } catch {
    if (catalogUsesReleased(readerAt(repoRoot, mainSha))) {
      throw new Error(
        'The catalog on main points at the released branch, but there is no such branch, so nobody can install those packages.'
      );
    }
    for (const sha of commits(repoRoot, mainSha)) {
      const reasons = waitingNotes(repoRoot, sha);
      if (reasons.length === 0) return { kind: 'missing', first: sha, passedOver };
      passedOver.push({ sha, reasons, raised: raisedVersions(repoRoot, sha) });
    }
    return { kind: 'missing', first: undefined, passedOver };
  }

  if (!isAncestor(repoRoot, releasedSha, mainSha)) {
    throw new Error(
      `The released branch is at ${releasedSha}, which is not on main. Something other than its workflow moved it; find out what before moving it again.`
    );
  }

  for (const sha of commits(repoRoot, `${releasedSha}..${mainSha}`)) {
    const reasons = [
      ...(isAncestor(repoRoot, releasedSha, sha) ? [] : ['It does not contain released.']),
      ...waitingNotes(repoRoot, sha),
      ...reusedVersions(repoRoot, releasedSha, sha),
    ];
    if (reasons.length === 0) return { kind: 'move', sha, passedOver };
    passedOver.push({ sha, reasons, raised: raisedVersions(repoRoot, sha) });
  }
  return { kind: 'stay', sha: releasedSha, passedOver };
}

/** The commits `main` itself has been at in `range`, newest first. */
function* commits(repoRoot: string, range: string): Generator<string> {
  for (const sha of git(repoRoot, ['rev-list', '--first-parent', range, '--']).split('\n')) {
    if (sha) yield sha;
  }
}

/** Whether `ancestor` is `commit` or one of its ancestors. */
function isAncestor(repoRoot: string, ancestor: string, commit: string): boolean {
  try {
    git(repoRoot, ['merge-base', '--is-ancestor', ancestor, commit]);
    return true;
  } catch (cause) {
    // git answers "no" with exit 1; anything else is a failure to answer.
    if ((cause as { status?: unknown }).status === 1) return false;
    throw cause;
  }
}

/**
 * One reason per package with anything in its notes folder at `sha`. A
 * malformed or stray file counts: it is not released either.
 */
function waitingNotes(repoRoot: string, sha: string): string[] {
  const entries = entriesAt(readerAt(repoRoot, sha));
  const listed = new Set([...entries.values()].map((dir) => `${notesDirOf(dir)}/`));
  const waiting = new Map<string, string[]>();
  const files = git(repoRoot, ['ls-tree', '-r', '--name-only', '-z', sha, '--', `${PLUGINS_DIR}/`]);
  for (const file of files.split('\0')) {
    const folder = path.posix.join(...file.split('/').slice(0, 2), NOTES_DIR) + '/';
    const notesDir = [folder, ...listed].find((dir) => file.startsWith(dir));
    if (notesDir === undefined) continue;
    const pkg = notesDir.slice(0, -`/${NOTES_DIR}/`.length);
    waiting.set(pkg, [...(waiting.get(pkg) ?? []), file.slice(notesDir.length)]);
  }
  return [...waiting].map(
    ([pkg, notes]) => `${safe(pkg)} has ${notes.length} change note(s) waiting for a release.`
  );
}

/** One package that is at both commits, and the version it declares at each. */
interface VersionChange {
  /** Its folder at the later commit. */
  dir: string;
  before: string | undefined;
  after: string | undefined;
  /** Its version files at the later commit that aren't valid JSON. */
  unreadable: string[];
}

/** The packages whose files differ between two commits, new and deleted ones left out. */
function versionChanges(repoRoot: string, from: string, to: string): VersionChange[] {
  const files = git(repoRoot, ['diff', '--name-only', '-z', '--no-renames', from, to])
    .split('\0')
    .filter((file) => file.startsWith(`${PLUGINS_DIR}/`));
  const readFrom = readerAt(repoRoot, from);
  const readTo = readerAt(repoRoot, to);
  return changedPackages(repoRoot, from, to, files).flatMap(({ baseDir, headDir }) => {
    if (baseDir === undefined || headDir === undefined) return [];
    const versions = collectPackageVersions(readTo, headDir);
    return {
      dir: headDir,
      before: declaredVersionOf(collectPackageVersions(readFrom, baseDir)),
      after: declaredVersionOf(versions),
      unreadable: versions.unreadable ?? [],
    };
  });
}

/**
 * One reason per versioned package whose files differ between the two commits
 * while its version doesn't rise.
 */
function reusedVersions(repoRoot: string, releasedSha: string, sha: string): string[] {
  return versionChanges(repoRoot, releasedSha, sha).flatMap(
    ({ dir, before, after, unreadable }) => {
      const pkg = safe(dir);
      if (unreadable.length > 0) return `${unreadable.map(safe).join(', ')} is not valid JSON.`;
      if (before === undefined) return []; // No version, or its first one.
      if (after === undefined) return `${pkg}: its version (${safe(before)}) was removed.`;
      const moved = `its version went from ${safe(before)} to ${safe(after)}`;
      if (semver.valid(before) === null || semver.valid(after) === null) {
        return `${pkg}: ${moved}, and one isn't semver.`;
      }
      return semver.gt(after, before)
        ? []
        : `${pkg}: its files changed but ${moved}, which isn't higher.`;
    }
  );
}

/** The package folders whose version `sha` raised from the commit before it on `main`. */
function raisedVersions(repoRoot: string, sha: string): string[] {
  const [, parent] = git(repoRoot, ['rev-list', '--parents', '-n', '1', sha, '--'])
    .trim()
    .split(' ');
  if (parent === undefined) return [];
  return versionChanges(repoRoot, parent, sha)
    .filter(({ before, after }) => {
      if (semver.valid(before) === null || semver.valid(after) === null) return false;
      return semver.gt(after!, before!);
    })
    .map(({ dir }) => safe(dir));
}

/**
 * A path or version from the repository, made safe to print. The runner reads
 * `::name::` at the start of a line, and `##[name]` anywhere in one, as a
 * command, so nothing that can start a line or spell either gets through.
 */
function safe(value: string): string {
  return value.replace(/[^\w.@+/ -]/g, '?').slice(0, 100);
}

/** Whether any catalog entry takes its package from the `released` branch. */
function catalogUsesReleased(read: ReadRepoFile): boolean {
  const catalog = JSON.parse(read('.claude-plugin/marketplace.json') ?? '{}') as {
    plugins?: { source?: { ref?: unknown } }[];
  };
  return (catalog.plugins ?? []).some((entry) => entry.source?.ref === 'released');
}
