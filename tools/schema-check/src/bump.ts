/**
 * Change notes on change: every versioned package whose files changed carries a
 * change note, or is being released.
 *
 * Claude Code resolves a plugin's version as `plugin.json`'s `version`, else the
 * marketplace entry's, else the commit SHA. Once a package declares a version,
 * a commit that leaves it alone never reaches anyone: installs compare versions,
 * see nothing new, and keep the old files. DorkOS resolves "latest" the same
 * way. So every change has to end up under a higher version.
 *
 * Authors no longer pick that version (`decisions/261223-055000-package-versions-are-set-at-release.md`): two
 * branches that each raised Flow to the same number could not both be right.
 * A change adds a note (`notes.ts`) and leaves every version alone; the release
 * (`release.ts`) raises the version by the largest bump its notes ask for,
 * writes the changelog section and deletes the notes. So a diff is one of two
 * shapes per package:
 *
 * - **A change**: it adds (or edits) at least one valid note, deletes none, and
 *   no version field moves.
 * - **A release**: the version rose by exactly the largest `bump:` of the notes
 *   it deletes, from the version at `base`; it adds no note; and the package's
 *   `CHANGELOG.md`, where it keeps one, gains a `## <new version>` section.
 *
 * Anything else fails. The version is compared with `base` itself, so a release
 * built on a `main` another release has since moved past fails, the same way
 * two hand bumps to one number used to. Notes are compared from the merge base,
 * like the changed files, so notes that landed on `main` after a branch forked
 * are not that branch's to add or delete.
 *
 * Packages are identified by their `.claude-plugin/marketplace.json` entry name,
 * the name people install. A directory move whose entry keeps its name is one
 * package. A folder that is there at both commits is also judged on its own
 * whenever no entry compares it with itself, so renaming, retargeting, swapping
 * or duplicating entries never hides a change to it. When an entry is missing at one
 * commit but its directory is still there and unclaimed (an entry dropped, a
 * folder newly listed, an unreadable `marketplace.json`), the package is
 * compared by directory instead. A directory no entry lists is judged by its
 * `plugins/<dir>` folder, under that path as its name.
 *
 * Every git call goes through `execFileSync` with an argv array, never a shell.
 *
 * @module bump
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import semver from 'semver';
import {
  type ChangeNote,
  NoteError,
  hasSection,
  highestBump,
  notesDirOf,
  parseNote,
} from './notes.ts';
import { entrySource } from './sources.ts';
import {
  PLUGINS_DIR,
  collectPackageVersions,
  declaredVersionOf,
  type PackageVersions,
  type ReadRepoFile,
} from './versions.ts';

/** One package whose change broke the rule, or an informational note. */
export interface BumpFinding {
  /** The package's marketplace entry name (its install identity). */
  pkg: string;
  /** What happened and why it matters, in plain words. */
  message: string;
  /** `error` fails CI; `note` is printed only. */
  level: 'error' | 'note';
}

/** Why a version has to go up, said once and the same way in every failure. */
const REASON = 'Claude Code and DorkOS only deliver a change to people when the version goes up.';

/** What to do instead of raising a version by hand. */
const HOW = 'See tools/schema-check/README.md, "Change notes".';

const MARKETPLACE_FILE = '.claude-plugin/marketplace.json';

/**
 * Run git in `repoRoot` and return its stdout.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @param args - Arguments after `git -C <repoRoot>`.
 */
export function git(repoRoot: string, args: string[]): string {
  return execFileSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * A reader over one git revision; undefined when the path does not exist there.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @param rev - Any revision git understands.
 */
export function readerAt(repoRoot: string, rev: string): ReadRepoFile {
  return (relPath) => {
    try {
      return git(repoRoot, ['show', `${rev}:${relPath}`]);
    } catch {
      return undefined;
    }
  };
}

/**
 * Whether a directory exists at a revision.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @param rev - Any revision git understands.
 * @param dir - Repo-relative directory.
 */
function dirExistsAt(repoRoot: string, rev: string, dir: string): boolean {
  try {
    git(repoRoot, ['cat-file', '-e', `${rev}:${dir}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The entries directly inside `dir` at a revision, by file name.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @param rev - A commit SHA.
 * @param dir - Repo-relative directory.
 */
function namesAt(repoRoot: string, rev: string, dir: string): Set<string> {
  const out = git(repoRoot, ['ls-tree', '--name-only', '-z', rev, '--', `${dir}/`]);
  return new Set(
    out
      .split('\0')
      .filter((entry) => entry.startsWith(`${dir}/`))
      .map((entry) => entry.slice(dir.length + 1))
  );
}

/**
 * The marketplace entries at one revision, as a map from entry name to
 * directory. A relative path and this repository's `git-subdir` object read the
 * same (`sources.ts`), so switching an entry between them changes nothing here.
 * An entry whose source fails the check isn't in the map, so its folder is
 * covered as an unlisted `plugins/<dir>`. The release (`release.ts`) finds
 * packages through this too, so the check and the release never disagree about
 * which directory is which package.
 *
 * @param read - A reader over the revision.
 */
export function entriesAt(read: ReadRepoFile): Map<string, string> {
  return readEntries(read, 'local');
}

/** The entries whose source is `kind`, from name to the directory it names. */
function readEntries(read: ReadRepoFile, kind: 'local' | 'invalid'): Map<string, string> {
  const entries = new Map<string, string>();
  const raw = read(MARKETPLACE_FILE);
  if (raw === undefined) return entries;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return entries;
  }
  const plugins = (parsed as { plugins?: unknown } | null)?.plugins;
  if (!Array.isArray(plugins)) return entries;
  for (const entry of plugins) {
    const { name, source } = (entry ?? {}) as { name?: unknown; source?: unknown };
    const from = entrySource(source);
    if (typeof name !== 'string' || from.kind !== kind || from.dir === undefined) continue;
    entries.set(name, from.dir);
  }
  return entries;
}

/**
 * Resolve a revision to a commit SHA, refusing anything that is not one. The
 * revision is never handed to git where it could be read as an option.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @param rev - The revision the caller named.
 * @throws When `rev` is not a commit in this repository.
 */
export function resolveCommit(repoRoot: string, rev: string): string {
  // `--end-of-options` makes git read even `--output=<file>` as a revision name.
  const refused = new Error(`"${rev}" is not a commit in this repository.`);
  try {
    return git(repoRoot, [
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${rev}^{commit}`,
    ]).trim();
  } catch {
    throw refused;
  }
}

/**
 * The files under `plugins/` touched between the merge base of `base` and
 * `head`, and `head`. Three-dot, so commits that landed on the base branch after
 * this branch forked never count.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @param base - The base commit.
 * @param head - The head commit.
 */
function changedPluginFiles(repoRoot: string, base: string, head: string): string[] {
  const out = git(repoRoot, ['diff', '--name-only', '-z', '--no-renames', `${base}...${head}`]);
  return out.split('\0').filter((file) => file.startsWith(`${PLUGINS_DIR}/`));
}

/**
 * The entry whose source directory holds `file`, the deepest one when sources
 * nest.
 *
 * @param entries - Entry name to source directory, at one revision.
 * @param file - A repo-relative file path.
 */
export function ownerOf(entries: Map<string, string>, file: string): string | undefined {
  let owner: string | undefined;
  let depth = -1;
  for (const [name, dir] of entries) {
    if (file.startsWith(`${dir}/`) && dir.length > depth) {
      owner = name;
      depth = dir.length;
    }
  }
  return owner;
}

/** Whether any entry points at `dir`. */
function lists(entries: Map<string, string>, dir: string): boolean {
  return [...entries.values()].includes(dir);
}

/** Every version field a package declares, as one comparable string. */
function versionFields(v: PackageVersions): string {
  return JSON.stringify([
    v.manifest?.version,
    v.plugin?.version,
    v.packageJson?.version,
    v.packageLock?.version,
  ]);
}

/** The files a release may change at a package's root, besides its notes. */
const RELEASE_FILES = [
  '.claude-plugin/plugin.json',
  '.dork/manifest.json',
  'package.json',
  'package-lock.json',
  'CHANGELOG.md',
];

/**
 * A version file with its version fields taken out, so two revisions compare
 * equal when only the version moved. Undefined when absent; the raw text when
 * it is not a JSON object.
 *
 * @param raw - The file's contents.
 */
function withoutVersions(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
  const doc = parsed as Record<string, unknown>;
  delete doc.version;
  const root = (doc.packages as Record<string, Record<string, unknown>> | undefined)?.[''];
  if (root !== null && typeof root === 'object') delete root.version;
  return JSON.stringify(doc);
}

/** One package to judge: how it is named, and where it lives at each revision. */
export interface ChangedPackage {
  pkg: string;
  baseDir?: string;
  headDir?: string;
  /** The changed files attributed to it. */
  files: string[];
}

/**
 * The packages that own `files`, each paired with where it lives at `baseSha`
 * and at `headSha`. `check:bump` and the released-branch check (`released.ts`)
 * both pair packages through this, so they never disagree about which folder is
 * which package.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @param baseSha - The commit compared from.
 * @param headSha - The commit compared to.
 * @param files - The changed files under `plugins/`.
 */
export function changedPackages(
  repoRoot: string,
  baseSha: string,
  headSha: string,
  files: string[]
): ChangedPackage[] {
  const readBase = readerAt(repoRoot, baseSha);
  const readHead = readerAt(repoRoot, headSha);
  const baseEntries = entriesAt(readBase);
  const headEntries = entriesAt(readHead);

  // A listed package is its entry name. Where its entry is missing at one
  // revision, it is new or deleted, unless its directory is still there and no
  // other entry claims it (an entry dropped, a folder newly listed, or an
  // unreadable marketplace.json): then it is compared by directory. A renamed
  // entry keeps its directory claimed, so the folder pass below covers it.
  const entryPackage = (name: string): ChangedPackage => {
    let baseDir = baseEntries.get(name);
    let headDir = headEntries.get(name);
    if (headDir === undefined && baseDir !== undefined && !lists(headEntries, baseDir)) {
      if (dirExistsAt(repoRoot, headSha, baseDir)) headDir = baseDir;
    }
    if (baseDir === undefined && headDir !== undefined && !lists(baseEntries, headDir)) {
      if (dirExistsAt(repoRoot, baseSha, headDir)) baseDir = headDir;
    }
    return { pkg: name, baseDir, headDir, files: [] };
  };

  // An entry whose source fails the check is in neither map above, but the
  // folder it names still ties a moved package's two ends together, so the move
  // reads as one package and not as a deleted one plus a new one.
  const badBase = readEntries(readBase, 'invalid');
  const badHead = readEntries(readHead, 'invalid');
  const movedFrom = (dir: string): string | undefined => {
    for (const [name, headDir] of badHead) {
      const from = baseEntries.get(name) ?? badBase.get(name);
      if (headDir !== dir || from === undefined || dirExistsAt(repoRoot, headSha, from)) continue;
      if (dirExistsAt(repoRoot, baseSha, from)) return from;
    }
    return undefined;
  };
  const movedTo = (dir: string): string | undefined => {
    for (const [name, baseDir] of badBase) {
      const to = headEntries.get(name) ?? badHead.get(name);
      if (baseDir === dir && to !== undefined && dirExistsAt(repoRoot, headSha, to)) return to;
    }
    return undefined;
  };

  // Keyed by kind, so an unlisted folder can never be mistaken for an entry
  // that happens to share its name.
  const packages = new Map<string, ChangedPackage>();
  /** The changed files in each folder an entry names at either revision. */
  const listedDirs = new Map<string, string[]>();
  for (const file of files) {
    const owners = new Set(
      [ownerOf(baseEntries, file), ownerOf(headEntries, file)].filter(
        (name): name is string => name !== undefined
      )
    );
    for (const name of owners) {
      if (!packages.has(`entry:${name}`)) packages.set(`entry:${name}`, entryPackage(name));
      packages.get(`entry:${name}`)!.files.push(file);
    }
    const ownerDirs = new Set(
      [baseEntries, headEntries].flatMap((entries) => {
        const owner = ownerOf(entries, file);
        return owner === undefined ? [] : [entries.get(owner)!];
      })
    );
    for (const dir of ownerDirs) listedDirs.set(dir, [...(listedDirs.get(dir) ?? []), file]);
    if (owners.size > 0) continue;
    // Listed nowhere: judge it by its folder, `plugins/<dir>`.
    const dir = file.split('/').slice(0, 2).join('/');
    if (dir === file) continue;
    if (!packages.has(`dir:${dir}`)) {
      packages.set(`dir:${dir}`, {
        pkg: dir,
        baseDir: dirExistsAt(repoRoot, baseSha, dir) ? dir : movedFrom(dir),
        headDir: dirExistsAt(repoRoot, headSha, dir) ? dir : movedTo(dir),
        files: [],
      });
    }
    packages.get(`dir:${dir}`)!.files.push(file);
  }

  // An entry can be renamed, retargeted, swapped or listed twice, so that no
  // entry compares a changed folder with itself. Judge that folder on its own.
  const judged = new Set(
    [...packages.values()].filter((p) => p.baseDir === p.headDir).map((p) => p.headDir)
  );
  for (const [dir, dirFiles] of listedDirs) {
    if (judged.has(dir)) continue;
    if (!dirExistsAt(repoRoot, baseSha, dir) || !dirExistsAt(repoRoot, headSha, dir)) continue;
    packages.set(`dir:${dir}`, { pkg: dir, baseDir: dir, headDir: dir, files: dirFiles });
  }

  return [...packages.values()].sort((a, b) => a.pkg.localeCompare(b.pkg));
}

/**
 * Judge every package changed between `base` and `head` in the git repo at
 * `repoRoot`.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @param base - The revision the change is measured from (a PR's base, a merge
 *   queue entry's base, or the commit before a push).
 * @param head - The revision holding the change.
 * @returns One finding per changed package that failed the rule (`error`) or is
 *   worth a word (`note`); packages that passed are not listed.
 * @throws When `base` or `head` is not a commit in the repository.
 */
export function checkVersionBumps(repoRoot: string, base: string, head: string): BumpFinding[] {
  const baseSha = resolveCommit(repoRoot, base);
  const headSha = resolveCommit(repoRoot, head);
  const files = changedPluginFiles(repoRoot, baseSha, headSha);
  if (files.length === 0) return [];
  const forkSha = git(repoRoot, ['merge-base', baseSha, headSha]).trim();

  const readBase = readerAt(repoRoot, baseSha);
  const readFork = readerAt(repoRoot, forkSha);
  const readHead = readerAt(repoRoot, headSha);

  const findings: BumpFinding[] = [];
  for (const { pkg, baseDir, headDir, files: pkgFiles } of changedPackages(
    repoRoot,
    baseSha,
    headSha,
    files
  )) {
    // A new package has nothing to release past; a deleted one has nothing to raise.
    if (baseDir === undefined || headDir === undefined) continue;
    const error = (message: string) => findings.push({ pkg, level: 'error', message });

    const headVersions = collectPackageVersions(readHead, headDir);
    const broken = (headVersions.unreadable ?? []).find(
      (file) =>
        file.endsWith('/.claude-plugin/plugin.json') || file.endsWith('/.dork/manifest.json')
    );
    if (broken !== undefined) {
      error(
        `${pkg}: ${broken} is not valid JSON, so its version can't be read and the change can't be checked. ${REASON}`
      );
      continue;
    }

    // An unreadable file at base reads as "no version": fixing it is opting in.
    const before = declaredVersionOf(collectPackageVersions(readBase, baseDir));
    const after = declaredVersionOf(headVersions);
    if (before === undefined && after === undefined) {
      findings.push({
        pkg,
        level: 'note',
        message: `${pkg} declares no version, so Claude Code serves it by commit and every change already reaches people. Declare a version to opt in to version-based updates.`,
      });
      continue;
    }
    if (before === undefined) continue; // Declaring a first version opts in.
    if (after === undefined) {
      error(`${pkg}: its version (${before}) was removed. ${REASON}`);
      continue;
    }
    const invalid = [before, after].find((v) => semver.valid(v) === null);
    if (invalid !== undefined) {
      error(
        `${pkg}: version "${invalid}" is not semver, so the change can't be checked. ${REASON}`
      );
      continue;
    }

    // Notes, from where this branch forked to its head.
    const forkNotesDir = notesDirOf(baseDir);
    const headNotesDir = notesDirOf(headDir);
    const forkNotes = namesAt(repoRoot, forkSha, forkNotesDir);
    const headNotes = namesAt(repoRoot, headSha, headNotesDir);
    const added = [...headNotes].filter(
      (name) =>
        !forkNotes.has(name) ||
        readFork(`${forkNotesDir}/${name}`) !== readHead(`${headNotesDir}/${name}`)
    );
    const deleted = [...forkNotes].filter((name) => !headNotes.has(name)).sort();

    const parse = (dir: string, name: string, read: ReadRepoFile): ChangeNote | undefined => {
      try {
        return parseNote(name, read(path.posix.join(dir, name)) ?? '');
      } catch (cause) {
        if (!(cause instanceof NoteError)) throw cause;
        error(`${pkg}: change note ${path.posix.join(dir, cause.message)}`);
        return undefined;
      }
    };

    const released =
      versionFields(collectPackageVersions(readFork, baseDir)) !== versionFields(headVersions);

    if (!released) {
      // Each malformed note is its own error.
      for (const name of added.sort()) parse(headNotesDir, name, readHead);
      if (deleted.length > 0) {
        error(
          `${pkg}: deletes change note(s) ${deleted.join(', ')} but its version stays ${after}. Only a release deletes notes. ${HOW}`
        );
      }
      if (added.length === 0) {
        error(
          `${pkg} changed without a change note. Add ${headNotesDir}/<YYMMDD-HHMMSS>-<slug>.md and leave its version (${after}) alone; the release raises it. ${HOW}`
        );
      }
      continue;
    }

    // A release.
    if (added.length > 0) {
      error(
        `${pkg}: a release can't add or edit a change note (${added.sort().join(', ')}). Land the note in its own pull request. ${HOW}`
      );
    }
    if (deleted.length === 0) {
      error(
        `${pkg}: its version moved to ${after} with no change notes behind it. Don't raise a version by hand: add a change note, and the release raises it. ${HOW}`
      );
      continue;
    }
    // A release is versions, the changelog and the notes it deletes, nothing
    // else: anything more would ship without a note of its own, reviewed as
    // part of a release nobody reads for code.
    const extra = pkgFiles
      .filter((file) => {
        if (file.startsWith(`${forkNotesDir}/`) || file.startsWith(`${headNotesDir}/`))
          return false;
        if (baseDir !== headDir) return true;
        const rel = file.slice(headDir.length + 1);
        if (!RELEASE_FILES.includes(rel)) return true;
        if (rel === 'CHANGELOG.md') return false;
        return withoutVersions(readFork(file)) !== withoutVersions(readHead(file));
      })
      .sort();
    if (extra.length > 0) {
      const shown =
        extra.slice(0, 5).join(', ') + (extra.length > 5 ? `, and ${extra.length - 5} more` : '');
      error(
        `${pkg}: a release may change only its version fields, CHANGELOG.md and the notes it deletes, but this one also changes ${shown}. Land code changes in their own pull request with a change note. ${HOW}`
      );
    }
    const notes = deleted.map((name) => parse(forkNotesDir, name, readFork));
    if (notes.some((note) => note === undefined)) continue;
    const bump = highestBump(notes as ChangeNote[]);
    const expected = semver.inc(before, bump)!;
    if (semver.lt(after, before)) {
      error(`${pkg}: its version went down from ${before} to ${after}. ${REASON}`);
    } else if (semver.eq(after, before)) {
      error(
        `${pkg}: releases ${deleted.length} change note(s) but its version stays ${before}, which the base already has. If another release went out first, run the release again on current main. ${HOW}`
      );
    } else if (after !== expected) {
      error(
        `${pkg}: its notes ask for a ${bump} release, ${before} to ${expected}, but the version is ${after}. ${HOW}`
      );
    }
    const changelogFile = path.posix.join(headDir, 'CHANGELOG.md');
    const changelog = readHead(changelogFile);
    const forkChangelog = readFork(path.posix.join(baseDir, 'CHANGELOG.md'));
    const keptChangelog =
      forkChangelog !== undefined ||
      readBase(path.posix.join(baseDir, 'CHANGELOG.md')) !== undefined;
    if (changelog === undefined) {
      // Deleting the changelog would otherwise pass as "keeps none".
      if (keptChangelog) {
        error(
          `${pkg}: the release to ${after} deletes ${changelogFile}. A release adds a "## ${after}" section to it instead.`
        );
      }
    } else if (
      !hasSection(changelog, after) ||
      (forkChangelog !== undefined && hasSection(forkChangelog, after))
    ) {
      error(`${pkg}: the release to ${after} adds no "## ${after}" section to ${changelogFile}.`);
    }
    // A note still here was on main before this release's diff began. In a
    // pull request that means the release missed it; in the merge queue it can
    // also be one that landed after the release was built. Either way it ships
    // in the next release, so it is said, not failed.
    const kept = [...headNotes].filter((name) => forkNotes.has(name)).sort();
    if (kept.length > 0) {
      findings.push({
        pkg,
        level: 'note',
        message: `${pkg}: change note(s) ${kept.join(', ')} stay for the next release.`,
      });
    }
  }
  return findings;
}
