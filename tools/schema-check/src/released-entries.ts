/**
 * Every catalog entry installs from the `released` branch. The path form,
 * `./plugins/<name>`, would install from the tip of `main`, released or not, so
 * an entry can't use it. The other checks still read it, because commits from
 * before the switch have it.
 *
 * An entry whose source names the `released` ref installs from that branch, not
 * from the commit being checked. So its folder has to be on `released` already,
 * or the catalog lists a package nobody can install. A package's files land and
 * are released first; its entry comes second.
 *
 * `released` is read from the remote-tracking ref. In CI, `actions/checkout`
 * with `fetch-depth: 0` brings it on every event schema-check.yml runs on. With
 * no entry in that form, nothing here runs git. With one, a `released` that
 * can't be read is a failure, never a pass.
 *
 * @module released-entries
 */

import path from 'node:path';
import { git, resolveCommit } from './bump.ts';
import { isRecord, readJson } from './declarations.ts';
import { entrySource, releasedSource } from './sources.ts';
import type { Finding } from './validate.ts';

const MARKETPLACE_FILE = '.claude-plugin/marketplace.json';

/** Where a clone keeps the `released` branch. */
const RELEASED_REF = 'refs/remotes/origin/released';

/**
 * Check that every entry uses the `released` form, and that its folder is on
 * the `released` branch. An object source that fails is `validate.ts`'s finding.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @returns One finding per entry in the path form, then one per folder that
 *   isn't there, or a single one if `released` can't be read.
 */
export function checkReleasedEntries(repoRoot: string): Finding[] {
  const entries = catalogEntries(repoRoot);
  return [...checkForm(entries), ...checkFolders(repoRoot, releasedDirs(entries))];
}

/** One finding per entry in the path form. */
function checkForm(entries: Record<string, unknown>[]): Finding[] {
  return entries
    .filter((entry) => typeof entry.source === 'string')
    .map((entry) => ({
      file: MARKETPLACE_FILE,
      message: `The entry "${String(entry.name)}" names a path, so it would install from the tip of main, released or not. Write its source as exactly ${releasedSource(`plugins/${String(entry.name)}`)}.`,
    }));
}

/** One finding per wanted folder that isn't on `released`. */
function checkFolders(repoRoot: string, wanted: Map<string, string>): Finding[] {
  if (wanted.size === 0) return [];

  let folders: Set<string>;
  try {
    folders = foldersAt(repoRoot, resolveCommit(repoRoot, RELEASED_REF), [...wanted.values()]);
  } catch {
    return [
      {
        file: MARKETPLACE_FILE,
        message: `This catalog has entries that install from the released branch, but this clone can't read ${RELEASED_REF}, so nothing shows their folders are there. Run "git fetch origin released:${RELEASED_REF}"; in CI, checkout must keep fetch-depth: 0.`,
      },
    ];
  }

  return [...wanted]
    .filter(([, dir]) => !folders.has(dir))
    .map(([name, dir]) => ({
      file: MARKETPLACE_FILE,
      message: `The entry "${name}" installs from the released branch, but ${dir} is not a folder there yet, so nobody could install it. Merge the package's files and let released move to them first, then add this entry.`,
    }));
}

/** The catalog's entries, leaving out anything that isn't an object. */
function catalogEntries(repoRoot: string): Record<string, unknown>[] {
  const catalog = readJson(path.join(repoRoot, MARKETPLACE_FILE));
  const plugins = isRecord(catalog) ? catalog.plugins : undefined;
  return Array.isArray(plugins) ? plugins.filter(isRecord) : [];
}

/** Every entry in the `released` form, from name to folder. */
function releasedDirs(entries: Record<string, unknown>[]): Map<string, string> {
  const dirs = new Map<string, string>();
  for (const entry of entries) {
    if (typeof entry.source === 'string') continue;
    const read = entrySource(entry.source);
    if (read.kind === 'local') dirs.set(String(entry.name), read.dir);
  }
  return dirs;
}

/** Which of `dirs` are folders at `commit`; a file or a symlink there is not one. */
function foldersAt(repoRoot: string, commit: string, dirs: string[]): Set<string> {
  const listed = git(repoRoot, ['ls-tree', '--full-tree', '-z', commit, '--', ...dirs]);
  return new Set(
    listed
      .split('\0')
      .map((line) => line.split('\t'))
      .filter(([meta]) => meta?.startsWith('040000 tree '))
      .map(([, dir]) => dir!)
  );
}
