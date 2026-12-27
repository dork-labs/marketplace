/**
 * Where a marketplace entry's `source` points. Every package in the catalog is
 * a folder in this repository, and this is the one place that reads which, so
 * every check covers the same packages.
 *
 * An entry names its folder with exactly this object, and no other field:
 *
 *     { "source": "git-subdir", "url": "https://github.com/dork-labs/marketplace",
 *       "path": "plugins/<name>", "ref": "released" }
 *
 * Any other object fails the check (`validate.ts`). The string `./plugins/<name>`
 * is read too, because commits from before the switch to `released` have it, but
 * an entry can't use it any more (`released-entries.ts`).
 *
 * @module sources
 */

import path from 'node:path';

/** The fields of an object source that have one allowed value each. */
const FIXED_FIELDS = {
  source: 'git-subdir',
  url: 'https://github.com/dork-labs/marketplace',
  ref: 'released',
} as const;

/** A package folder: `plugins/<name>`, one level deep, never a dot name. */
const PACKAGE_DIR = /^plugins\/[\w-][\w.-]*$/;

/** What an entry's `source` points at. */
export type EntrySource =
  /** A folder in this repository, repo-relative. A string source can name any folder. */
  | { kind: 'local'; dir: string }
  /**
   * Anything the catalog doesn't allow. `dir` is the package folder its `path`
   * still names, if any, so the other checks keep covering that folder.
   */
  | { kind: 'invalid'; message: string; dir?: string };

/**
 * Read a marketplace entry's `source`.
 *
 * @param source - The value as it stands in `marketplace.json`.
 */
export function entrySource(source: unknown): EntrySource {
  if (typeof source === 'string') {
    return { kind: 'local', dir: source.replace(/^(\.\/)+/, '').replace(/\/+$/, '') };
  }
  const fields = (typeof source === 'object' && source !== null ? source : {}) as Record<
    string,
    unknown
  >;
  const wrong = Object.entries(FIXED_FIELDS)
    .filter(([key, value]) => fields[key] !== value)
    .map(([key]) => key);
  const named = typeof fields.path === 'string' ? fields.path : '';
  if (!PACKAGE_DIR.test(named)) wrong.push('path');
  const extra = Object.keys(fields).filter(
    (key) => key !== 'path' && !Object.hasOwn(FIXED_FIELDS, key)
  );
  if (wrong.length === 0 && extra.length === 0) return { kind: 'local', dir: named };

  // Read the folder loosely here: this source fails either way, and a folder
  // it still names must not drop out of the other checks.
  const loose = path.posix.normalize(named).replace(/\/$/, '');
  const dir = PACKAGE_DIR.test(loose) ? loose : undefined;
  const problems = [
    ...(wrong.length > 0 ? [`${wrong.join(', ')} missing or different`] : []),
    ...(extra.length > 0 ? [`${extra.join(', ')} not allowed`] : []),
  ];
  return {
    kind: 'invalid',
    message: `its source is not one this catalog accepts (${problems.join('; ')}). Write exactly ${releasedSource(dir ?? 'plugins/<name>')}, with no other field.`,
    dir,
  };
}

/**
 * The one source the catalog accepts for a folder, as text for a message.
 *
 * @param dir - The package folder, `plugins/<name>`.
 */
export function releasedSource(dir: string): string {
  const { source, url, ref } = FIXED_FIELDS;
  return JSON.stringify({ source, url, path: dir, ref });
}

/**
 * The package folder a marketplace entry's `source` names, `plugins/<name>`, or
 * '' when it names none. A source that fails the check still gives its folder.
 *
 * @param source - A marketplace entry's `source`.
 */
export function sourceDir(source: unknown): string {
  // One `./` and one trailing slash at most: a string spelled any other way is
  // refused by the allowed-tools check rather than tidied up.
  const dir =
    typeof source === 'string'
      ? source.replace(/^\.\//, '').replace(/\/$/, '')
      : entrySource(source).dir;
  return dir !== undefined && PACKAGE_DIR.test(dir) ? dir : '';
}
