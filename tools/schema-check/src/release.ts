/**
 * The package release: turn every package's change notes into its next
 * version.
 *
 * For each package with notes in `changelog/unreleased/`, it
 * raises the version by the largest bump the notes ask for, writes that
 * version into every file that declares one (`plugin.json`,
 * `.dork/manifest.json`, a root `package.json` and its `package-lock.json`),
 * adds a `## X.Y.Z` section to `CHANGELOG.md` where the package keeps one, and
 * deletes the notes. `check:bump` (`bump.ts`) accepts exactly that diff.
 *
 * Packages are found the way the check finds them (`bump.ts`): every
 * `.claude-plugin/marketplace.json` entry whose `source` is a folder under
 * `plugins/`, in either form `sources.ts` accepts, plus any `plugins/<dir>` no
 * entry covers.
 *
 * It plans everything before it writes anything, so a malformed note, a
 * disagreeing version or uncommitted work under `plugins/` stops the whole
 * release with nothing changed. It releases only what is committed: the check
 * compares commits, so a note that exists only in the working tree is not one.
 *
 * @module release
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { entriesAt, ownerOf } from './bump.ts';
import {
  type Bump,
  type ChangeNote,
  NoteError,
  hasSection,
  highestBump,
  notesDirOf,
  parseNote,
  prependSection,
} from './notes.ts';
import {
  PLUGINS_DIR,
  collectPackageVersions,
  declaredVersionOf,
  pluginDirs,
  workingTreeReader,
} from './versions.ts';

/** What the release does to one package. */
export interface PackageRelease {
  /** Repo-relative package directory, e.g. `plugins/flow`. */
  dir: string;
  /** The version now. */
  from: string;
  /** The version after the release. */
  to: string;
  /** The largest bump its notes ask for. */
  bump: Bump;
  /** The notes it ships, in file-name order. */
  notes: ChangeNote[];
  /** Repo-relative files whose version it rewrites. */
  versionFiles: string[];
  /** The package's `CHANGELOG.md`, when it keeps one. */
  changelog?: string;
}

/** The whole release: what it does, or why it can't. */
export interface ReleasePlan {
  releases: PackageRelease[];
  /** Plain sentences; any problem means nothing is written. */
  problems: string[];
}

/**
 * Work out the release from the working tree at `repoRoot`. Writes nothing.
 *
 * @param repoRoot - Absolute path to the repository root.
 */
export function planRelease(repoRoot: string): ReleasePlan {
  const read = workingTreeReader(repoRoot);
  const releases: PackageRelease[] = [];
  const problems: string[] = [];

  const dirty = uncommittedPlugins(repoRoot);
  if (dirty !== undefined) return { releases, problems: [dirty] };

  for (const dir of releasableDirs(repoRoot)) {
    const notesDir = notesDirOf(dir);
    const absNotes = path.join(repoRoot, notesDir);
    if (!existsSync(absNotes)) continue;
    // A link could point the release at files outside the package, or outside
    // the repo; git would record only the link.
    const linked = [path.dirname(notesDir), notesDir].find((rel) => {
      const stat = lstatSync(path.join(repoRoot, rel));
      return stat.isSymbolicLink() || !stat.isDirectory();
    });
    if (linked !== undefined) {
      problems.push(
        `${linked} is a symlink or not a folder; notes must be real files in the package.`
      );
      continue;
    }
    // Dot-files (a Finder `.DS_Store`) are never committed, so never notes.
    const files = readdirSync(absNotes)
      .filter((file) => !file.startsWith('.'))
      .sort();
    if (files.length === 0) continue;

    const notes: ChangeNote[] = [];
    for (const file of files) {
      const abs = path.join(absNotes, file);
      if (!lstatSync(abs).isFile()) {
        problems.push(
          `${notesDir}/${file} is a symlink or not a regular file; a note must be a plain file.`
        );
        continue;
      }
      try {
        notes.push(parseNote(file, readFileSync(abs, 'utf8')));
      } catch (cause) {
        if (!(cause instanceof NoteError)) throw cause;
        problems.push(`${notesDir}/${cause.message}`);
      }
    }
    if (notes.length < files.length) continue;

    const versions = collectPackageVersions(read, dir);
    if (versions.unreadable?.length) {
      problems.push(`${dir}: ${versions.unreadable.join(', ')} is not valid JSON.`);
      continue;
    }
    const from = declaredVersionOf(versions);
    if (from === undefined) {
      problems.push(
        `${dir} has change notes but declares no version, so there is nothing to release. Delete the notes, or declare a version.`
      );
      continue;
    }
    if (semver.valid(from) === null) {
      problems.push(`${dir}: version "${from}" is not semver.`);
      continue;
    }
    const declared = [
      versions.manifest,
      versions.plugin,
      versions.packageJson,
      versions.packageLock,
    ]
      .filter((v) => v?.version !== undefined)
      .map((v) => v!);
    const disagree = declared.find((v) => v.version !== from);
    if (disagree) {
      problems.push(
        `${dir}: ${disagree.file} says ${disagree.version}, not ${from}. Make every version file agree first (npm run check).`
      );
      continue;
    }

    const bump = highestBump(notes);
    const to = semver.inc(from, bump)!;
    const changelog = path.posix.join(dir, 'CHANGELOG.md');
    const keepsChangelog = read(changelog) !== undefined;
    if (keepsChangelog && hasSection(read(changelog)!, to)) {
      problems.push(`${changelog} already has a "## ${to}" section.`);
      continue;
    }
    releases.push({
      dir,
      from,
      to,
      bump,
      notes,
      versionFiles: declared.map((v) => v.file),
      changelog: keepsChangelog ? changelog : undefined,
    });
  }
  return { releases, problems };
}

/**
 * The package folders to release, found the way `check:bump` finds packages:
 * each marketplace entry whose `source` is a folder there under `plugins/`, then each
 * `plugins/<dir>` no entry covers. Sorted, each once.
 *
 * @param repoRoot - Absolute path to the repository root.
 */
export function releasableDirs(repoRoot: string): string[] {
  const entries = entriesAt(workingTreeReader(repoRoot));
  const dirs = new Set<string>();
  for (const dir of entries.values()) {
    if (!dir.startsWith(`${PLUGINS_DIR}/`) || path.posix.normalize(dir) !== dir) continue;
    const abs = path.join(repoRoot, dir);
    if (existsSync(abs) && statSync(abs).isDirectory()) dirs.add(dir);
  }
  for (const name of pluginDirs(repoRoot)) {
    const dir = path.posix.join(PLUGINS_DIR, name);
    // The check judges a note by the entry that owns it, so the release must too.
    if (ownerOf(entries, path.posix.join(notesDirOf(dir), 'x')) === undefined) dirs.add(dir);
  }
  return [...dirs].sort();
}

/**
 * Why the release can't run on this working tree, or undefined when it can:
 * anything uncommitted under `plugins/` would either ship unreviewed or be
 * left out of what the check sees.
 *
 * @param repoRoot - Absolute path to the repository root.
 */
function uncommittedPlugins(repoRoot: string): string | undefined {
  let out: string;
  try {
    out = execFileSync(
      'git',
      ['-C', repoRoot, 'status', '--porcelain', '--untracked-files=all', '--', `${PLUGINS_DIR}/`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
  } catch {
    return `${repoRoot} is not a git checkout git can read, so the release can't tell what is committed.`;
  }
  const lines = out.split('\n').filter((line) => line.trim());
  if (lines.length === 0) return undefined;
  const shown = lines.slice(0, 5).map((line) => line.slice(3));
  return `There are uncommitted changes under ${PLUGINS_DIR}/ (${shown.join(', ')}${lines.length > 5 ? `, and ${lines.length - 5} more` : ''}). Commit or remove them, then run the release on a clean branch from origin/main.`;
}

/**
 * Carry out a plan with no problems.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @param plan - From {@link planRelease}.
 * @throws When the plan has problems.
 */
export function applyRelease(repoRoot: string, plan: ReleasePlan): void {
  if (plan.problems.length > 0) throw new Error('The release has problems; nothing was written.');
  // Every file the release writes must be a plain file in the package, like the notes:
  // writeFileSync follows a symlink. Checked for all of them before anything is written.
  for (const release of plan.releases) {
    for (const file of [
      ...release.versionFiles,
      ...(release.changelog ? [release.changelog] : []),
    ]) {
      if (!lstatSync(path.join(repoRoot, file)).isFile()) {
        throw new Error(`${file} is a symlink or not a regular file; nothing was written.`);
      }
    }
  }
  for (const release of plan.releases) {
    for (const file of release.versionFiles) {
      const abs = path.join(repoRoot, file);
      let text = readFileSync(abs, 'utf8');
      text = setJsonString(text, ['version'], release.to);
      if (file.endsWith('/package-lock.json')) {
        const lock = JSON.parse(text) as { packages?: Record<string, { version?: unknown }> };
        if (typeof lock.packages?.['']?.version === 'string') {
          text = setJsonString(text, ['packages', '', 'version'], release.to);
        }
      }
      writeFileSync(abs, text, 'utf8');
    }
    if (release.changelog) {
      const abs = path.join(repoRoot, release.changelog);
      writeFileSync(
        abs,
        prependSection(readFileSync(abs, 'utf8'), release.to, release.notes),
        'utf8'
      );
    }
    const notesDir = path.join(repoRoot, notesDirOf(release.dir));
    for (const note of release.notes) rmSync(path.join(notesDir, note.file));
    // Leave no empty folders behind: git can't hold them anyway.
    for (const dir of [notesDir, path.dirname(notesDir)]) {
      if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
    }
  }
}

/**
 * Replace one string value in a JSON text, leaving every other byte as it was
 * (so a hand-formatted manifest keeps its layout).
 *
 * @param text - A JSON document.
 * @param keyPath - Object keys from the root to the value.
 * @param value - The new string.
 * @throws When the path does not lead to a string.
 */
export function setJsonString(text: string, keyPath: readonly string[], value: string): string {
  const span = findStringSpan(text, keyPath);
  if (!span) throw new Error(`No string at ${JSON.stringify(keyPath)} to replace.`);
  const next = text.slice(0, span[0]) + JSON.stringify(value) + text.slice(span[1]);
  // Prove only that one value moved.
  const expected = JSON.parse(text) as Record<string, unknown>;
  let target: Record<string, unknown> = expected;
  for (const key of keyPath.slice(0, -1)) target = target[key] as Record<string, unknown>;
  target[keyPath[keyPath.length - 1]!] = value;
  if (JSON.stringify(JSON.parse(next)) !== JSON.stringify(expected)) {
    throw new Error(`Replacing ${JSON.stringify(keyPath)} changed more than that value.`);
  }
  return next;
}

/** The `[start, end)` of the string literal at `keyPath`, or undefined. */
function findStringSpan(text: string, keyPath: readonly string[]): [number, number] | undefined {
  let i = 0;
  let found: [number, number] | undefined;
  const ws = () => {
    while (i < text.length && /\s/.test(text[i]!)) i++;
  };
  const string = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (at: readonly string[]): void => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      ws();
      if (text[i] === '}') {
        i++;
        return;
      }
      for (;;) {
        ws();
        const key = string();
        ws();
        i++; // ':'
        const child = [...at, key];
        ws();
        const start = i;
        const isTarget =
          found === undefined &&
          child.length === keyPath.length &&
          child.every((k, n) => k === keyPath[n]);
        value(child);
        if (isTarget && text[start] === '"') found = [start, i];
        ws();
        if (text[i++] === '}') return;
      }
    } else if (c === '[') {
      i++;
      ws();
      if (text[i] === ']') {
        i++;
        return;
      }
      for (;;) {
        value([...at, '\0']);
        ws();
        if (text[i++] === ']') return;
      }
    } else if (c === '"') {
      string();
    } else {
      while (i < text.length && !/[\s,\]}]/.test(text[i]!)) i++;
    }
  };
  value([]);
  return found;
}
