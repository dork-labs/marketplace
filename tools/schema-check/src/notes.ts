/**
 * Change notes: how a change to a versioned package says what it changed,
 * without choosing the version that ships it.
 *
 * A note is `plugins/<pkg>/changelog/unreleased/<YYMMDD-HHMMSS>-<slug>.md`:
 *
 * ```markdown
 * ---
 * bump: patch
 * ---
 *
 * - What changed, for a person who installed the package.
 * ```
 *
 * Every change adds its own uniquely named file, so two branches never write
 * the same lines, and no author picks a version on a branch. The release
 * (`release.ts`) turns a package's notes into its next version and changelog
 * section, then deletes them. Model: dorkos `changelog/README.md`.
 *
 * Anything a release could not place exactly is refused here rather than
 * guessed at.
 *
 * @module notes
 */

import path from 'node:path';

/** Where a package keeps its notes, relative to the package directory. */
export const NOTES_DIR = 'changelog/unreleased';

/** A note's file name: a UTC `YYMMDD-HHMMSS` timestamp, then a kebab-case slug. */
export const NOTE_NAME = /^\d{6}-\d{6}-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

/** The bumps a note may ask for, smallest first. */
export const BUMPS = ['patch', 'minor'] as const;

/** One bump a note may ask for. */
export type Bump = (typeof BUMPS)[number];

/** One parsed note. */
export interface ChangeNote {
  /** The file name inside `changelog/unreleased/`. */
  file: string;
  /** The bump it asks for. */
  bump: Bump;
  /** The changelog lines it contributes, trimmed of blank lines at either end. */
  body: string[];
}

/** A note that could not be read, and why, in one plain sentence. */
export class NoteError extends Error {}

const FENCE = /^\s*(`{3,}|~{3,})/;

/**
 * The notes folder of one package.
 *
 * @param pkgDir - Repo-relative package directory, e.g. `plugins/flow`.
 */
export function notesDirOf(pkgDir: string): string {
  return path.posix.join(pkgDir, NOTES_DIR);
}

/**
 * Parse one note. Throws {@link NoteError} naming what to fix.
 *
 * @param file - The note's file name (no directory).
 * @param text - Its contents.
 */
export function parseNote(file: string, text: string): ChangeNote {
  const fail = (why: string) => new NoteError(`${file} ${why}`);
  if (!NOTE_NAME.test(file))
    throw fail(
      'is not named <YYMMDD-HHMMSS>-<slug>.md (a UTC timestamp, then lowercase words joined by hyphens).'
    );
  if (text.includes('\r')) throw fail('has Windows line endings; save it with LF only.');
  const lines = text.split('\n');
  if (lines[0] !== '---')
    throw fail('must start with a --- line, then "bump: patch" or "bump: minor".');
  const close = lines.indexOf('---', 1);
  if (close < 0) throw fail('opens its frontmatter with --- and never closes it.');

  let bump: Bump | undefined;
  for (const line of lines.slice(1, close)) {
    if (!line.trim()) continue;
    const match = /^bump:\s*(\S+)\s*$/.exec(line);
    if (!match) throw fail(`has frontmatter other than "bump:" ("${line.trim().slice(0, 60)}").`);
    if (bump !== undefined) throw fail('says "bump:" twice.');
    const value = match[1]!;
    if (value === 'major')
      throw fail(
        'asks for a major release. There is no path for a major version today: it needs a reviewed change to tools/schema-check first.'
      );
    if (!(BUMPS as readonly string[]).includes(value))
      throw fail(`says "bump: ${value}"; use patch or minor.`);
    bump = value as Bump;
  }
  if (bump === undefined) throw fail('has no "bump: patch" or "bump: minor" line.');

  const body = trimBlank(lines.slice(close + 1));
  let fenced = false;
  let bullets = 0;
  for (const line of body) {
    if (FENCE.test(line)) fenced = !fenced;
    if (fenced) continue;
    if (/^#{1,6}\s/.test(line))
      throw fail('has a # heading, which would split the changelog section; use bullets.');
    if (/^[-*]\s+\S/.test(line)) bullets++;
  }
  // An unclosed fence would swallow every section below it in the changelog.
  if (fenced) throw fail('opens a ``` code fence and never closes it.');
  if (bullets === 0) throw fail('has no bullet ("- ...") saying what changed.');
  return { file, bump, body };
}

/**
 * The largest bump a set of notes asks for.
 *
 * @param notes - At least one parsed note.
 */
export function highestBump(notes: readonly ChangeNote[]): Bump {
  return notes.some((note) => note.bump === 'minor') ? 'minor' : 'patch';
}

/**
 * The bold line a package's changelog opens each section with, taken from its
 * own latest one (Flow's "**Reinstall Flow to receive this change.**"), or
 * undefined when the package keeps no such line.
 *
 * @param changelog - The package's `CHANGELOG.md`.
 */
export function changelogLead(changelog: string): string | undefined {
  for (const line of changelog.split('\n')) {
    const match = /^\*\*Reinstall (.+?) to receive this (?:change|fix)\.\*\*$/.exec(line);
    if (match) return `**Reinstall ${match[1]} to receive this change.**`;
  }
  return undefined;
}

/**
 * Whether a changelog has a section for `version`.
 *
 * @param changelog - A `CHANGELOG.md`.
 * @param version - An `X.Y.Z` version.
 */
export function hasSection(changelog: string, version: string): boolean {
  return changelog.split('\n').some((line) => line.trim() === `## ${version}`);
}

/**
 * Add a `## <version>` section above the newest one, in the package's own
 * format: the version heading, the package's lead line when it keeps one, then
 * every note's lines in file-name (so written) order.
 *
 * @param changelog - The package's `CHANGELOG.md`.
 * @param version - The new version.
 * @param notes - The notes this release ships, in any order.
 */
export function prependSection(
  changelog: string,
  version: string,
  notes: readonly ChangeNote[]
): string {
  const lead = changelogLead(changelog);
  const sorted = [...notes].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const section = [
    `## ${version}`,
    '',
    ...(lead ? [lead, ''] : []),
    ...sorted.flatMap((note) => note.body),
    '',
    '',
  ].join('\n');
  const lines = changelog.split('\n');
  const first = lines.findIndex((line) => /^## /.test(line));
  if (first < 0) return `${changelog.replace(/\n*$/, '\n\n')}${section.replace(/\n+$/, '\n')}`;
  return [
    ...lines.slice(0, first),
    ...section.split('\n').slice(0, -1),
    ...lines.slice(first),
  ].join('\n');
}

function trimBlank(lines: readonly string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start]?.trim()) start++;
  while (end > start && !lines[end - 1]?.trim()) end--;
  return lines.slice(start, end);
}
