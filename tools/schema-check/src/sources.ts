/**
 * Where a marketplace entry's `source` points: a folder in this repository, or
 * somebody else's package. The one place that decides it, so every check
 * covers the same packages.
 *
 * An entry can name a package here in two ways: the string `./plugins/<name>`,
 * or a `git-subdir` object holding this repository's own address, the folder,
 * and the ref people install from:
 *
 *     { "source": "git-subdir", "url": "https://github.com/dork-labs/marketplace",
 *       "path": "plugins/<name>", "ref": "released" }
 *
 * Both are read as the local folder.
 *
 * @module sources
 */

/** This repository, as GitHub's `owner/repo`, lower case. */
const THIS_REPO = 'dork-labs/marketplace';

/** The one ref an object source for this repository may name. */
const RELEASED_REF = 'released';

/** Hosts GitHub serves this repository's git address on. */
const GITHUB_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'www.github.com',
  'ssh.github.com',
]);

/** A package folder: `plugins/<name>`, one level deep, never a dot name. */
const PACKAGE_DIR = /^plugins\/[\w-][\w.-]*$/;

/** The fields an object source for this repository has, all of them required. */
const SELF_FIELDS: ReadonlySet<string> = new Set(['source', 'url', 'path', 'ref']);

/** What an entry's `source` points at. */
export type EntrySource =
  /** A folder in this repository, repo-relative. A string source can name any folder. */
  | { kind: 'local'; dir: string }
  /** Another repository or registry. Nothing here reads its files. */
  | { kind: 'remote' }
  /**
   * This repository, written in a way the catalog doesn't allow. `dir` is set
   * when the folder is still clear (only the ref is wrong, say), so the other
   * checks keep covering that package.
   */
  | { kind: 'invalid'; message: string; dir?: string };

/**
 * Whether a git address is this repository, in any spelling: `https`, `ssh` or
 * `git@github.com:`, any letter case, with or without `.git` or a trailing
 * slash, or the `owner/repo` shorthand a `github` source uses.
 *
 * @param address - A source's `url` or `repo`.
 */
function isThisRepo(address: unknown): boolean {
  if (typeof address !== 'string') return false;
  let full = address;
  const scp = /^([^/:@\s]+@[^/:@\s]+):(?!\/\/)(.*)$/.exec(address);
  if (scp) full = `ssh://${scp[1]}/${scp[2]}`;
  else if (/^[^/:@\s]+\/[^/:@\s]+$/.test(address)) full = `https://github.com/${address}`;
  try {
    const url = new URL(full);
    if (!GITHUB_HOSTS.has(url.hostname.toLowerCase().replace(/\.$/, ''))) return false;
    const repo = decodeURIComponent(url.pathname).split('/').filter(Boolean).join('/');
    return repo.toLowerCase().replace(/\.git$/, '') === THIS_REPO;
  } catch {
    return false;
  }
}

/**
 * Read a marketplace entry's `source`.
 *
 * @param source - The value as it stands in `marketplace.json`.
 */
export function entrySource(source: unknown): EntrySource {
  if (typeof source === 'string') {
    return { kind: 'local', dir: source.replace(/^(\.\/)+/, '').replace(/\/+$/, '') };
  }
  if (typeof source !== 'object' || source === null) return { kind: 'remote' };
  const fields = source as Record<string, unknown>;
  if (!isThisRepo(fields.source === 'github' ? fields.repo : fields.url)) return { kind: 'remote' };

  const dir =
    typeof fields.path === 'string' && PACKAGE_DIR.test(fields.path) ? fields.path : undefined;
  const problems: string[] = [];
  if (fields.source !== 'git-subdir') {
    problems.push(
      `a ${JSON.stringify(fields.source)} source points at the whole repository, not one package`
    );
  } else {
    if (dir === undefined) {
      problems.push(
        `path is ${JSON.stringify(fields.path) ?? 'missing'}, not one folder under plugins/`
      );
    }
    if (fields.ref !== RELEASED_REF) {
      problems.push(`ref is ${JSON.stringify(fields.ref) ?? 'missing'}, not "${RELEASED_REF}"`);
    }
    const extra = Object.keys(fields).filter((key) => !SELF_FIELDS.has(key));
    if (extra.length > 0) problems.push(`it sets ${extra.join(', ')}, which must be left out`);
  }
  if (problems.length === 0) return { kind: 'local', dir: dir! };
  const write = {
    source: 'git-subdir',
    url: `https://github.com/${THIS_REPO}`,
    path: dir ?? 'plugins/<name>',
    ref: RELEASED_REF,
  };
  return {
    kind: 'invalid',
    message: `its source is this repository, but ${problems.join('; ')}. Write ${JSON.stringify(write)}.`,
    dir: fields.source === 'git-subdir' ? dir : undefined,
  };
}

/**
 * The folder in this repository a `source` names, or undefined for a remote
 * source or one whose folder isn't clear.
 *
 * @param source - A marketplace entry's `source`.
 */
export function localDir(source: unknown): string | undefined {
  const read = entrySource(source);
  return read.kind === 'remote' ? undefined : read.dir;
}

/**
 * The package folder a marketplace entry's `source` points at, `plugins/<name>`,
 * or '' for anything else.
 *
 * @param source - A marketplace entry's `source`.
 */
export function sourceDir(source: unknown): string {
  // One `./` and one trailing slash at most: a string spelled any other way is
  // refused by the allowed-tools check rather than tidied up.
  const dir =
    typeof source === 'string' ? source.replace(/^\.\//, '').replace(/\/$/, '') : localDir(source);
  return dir !== undefined && PACKAGE_DIR.test(dir) ? dir : '';
}
