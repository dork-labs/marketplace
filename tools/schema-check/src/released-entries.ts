/**
 * An entry whose source names the `released` ref installs from that branch, not
 * from the commit being checked. So its folder has to be on `released` already,
 * or the catalog lists a package nobody can install. A package's files land and
 * are released first; its entry comes second.
 *
 * `released` is read from the remote-tracking ref. In CI, `actions/checkout`
 * with `fetch-depth: 0` brings it on every event schema-check.yml runs on. With
 * no such entry in the catalog, nothing here runs git. With one, a `released`
 * that can't be read is a failure, never a pass.
 *
 * @module released-entries
 */

import path from 'node:path';
import { git, resolveCommit } from './bump.ts';
import { isRecord, readJson } from './declarations.ts';
import { entrySource } from './sources.ts';
import type { Finding } from './validate.ts';

const MARKETPLACE_FILE = '.claude-plugin/marketplace.json';

/** Where a clone keeps the `released` branch. */
const RELEASED_REF = 'refs/remotes/origin/released';

/**
 * Check that every entry in the `released` form names a folder that is on the
 * `released` branch. An entry whose source fails is `validate.ts`'s finding.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @returns One finding per folder that isn't there, or one if `released` can't be read.
 */
export function checkReleasedEntries(repoRoot: string): Finding[] {
  const wanted = releasedDirs(repoRoot);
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

/** Every entry in the `released` form, from name to folder. */
function releasedDirs(repoRoot: string): Map<string, string> {
  const dirs = new Map<string, string>();
  const catalog = readJson(path.join(repoRoot, MARKETPLACE_FILE));
  const plugins = isRecord(catalog) ? catalog.plugins : undefined;
  if (!Array.isArray(plugins)) return dirs;
  for (const entry of plugins) {
    if (!isRecord(entry) || typeof entry.source === 'string') continue;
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
