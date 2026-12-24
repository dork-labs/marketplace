/**
 * `land.openCommand` (DOR-5203): open a pull request through the repository's
 * own opener instead of a raw `gh pr create`. The argv template comes only from
 * the committed config on the default branch ({@link readBaseLand}); nothing
 * here takes a command from the PR's branch, `config.local.json` or a model.
 *
 * The program is a path from the repository root (never a bare command name)
 * and, before it runs, must be the default branch's file: a regular blob there
 * (mode 100755: executable, never a symlink), with the worktree's copy hashing to
 * the same blob, and no folder on the way to it, nor the file itself, a
 * symlink or outside the worktree. A PR that changes its own opener is refused:
 * a person opens that one by hand. Only the program is checked; the helpers it
 * calls are the repository's concern. It then runs in place, with no shell, in
 * the worktree, so it finds the helpers beside it.
 *
 * The PR is the first address of a pull request on this repository, on the
 * forge's host, in the program's standard output. A non-zero exit, a timeout
 * or no address is an error: flow never falls back to opening the PR itself.
 *
 * @module @dorkos/flow/land/open-command
 */

import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ProcessRunner } from '../cli/context.ts';
import { OPEN_COMMAND_PLACEHOLDERS } from '../config-schema.ts';
import { PreconditionError } from '../errors.ts';
import type { ForgePr } from '../forge/types.ts';

export { OPEN_COMMAND_PLACEHOLDERS };

/** How long the opener may take: it may compute labels and read the PR back. */
const OPEN_TIMEOUT_MS = 5 * 60_000;
/** How much of a failed opener's output an error carries. */
const OUTPUT_TAIL_CHARS = 2_000;
/** How long one git call may take. */
const GIT_TIMEOUT_MS = 60_000;

/** A placeholder's name. */
export type OpenCommandPlaceholder = (typeof OPEN_COMMAND_PLACEHOLDERS)[number];

/** What every opener error ends with: flow never opens the PR itself. */
export const OPENER_RETRY =
  'Flow did not open the PR another way. Fix the opener and run "flow pr" again; if the opener did open one, flow finds and records it.';

/**
 * Fill each `{name}` in the template. A value is put in as written, never read
 * again for placeholders, and no shell ever sees it.
 *
 * @param template - The argv template.
 * @param values - A value for every placeholder.
 * @returns The argv to run.
 */
export function substituteOpenCommand(
  template: readonly string[],
  values: Readonly<Record<OpenCommandPlaceholder, string>>
): string[] {
  const token = new RegExp(`\\{(${OPEN_COMMAND_PLACEHOLDERS.join('|')})\\}`, 'g');
  return template.map((arg) =>
    arg.replace(token, (_whole, name: OpenCommandPlaceholder) => values[name])
  );
}

/** A string matched literally inside a regular expression. */
function literal(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The first address of a pull request on `repo`, on `host`, in an opener's
 * output. Other addresses (a compare page, another repository's PR, another
 * host) are skipped.
 *
 * @param stdout - The opener's standard output.
 * @param host - The forge's host (`github.com`, or a GitHub Enterprise host).
 * @param repo - The repository, `owner/name`.
 * @returns The PR's number and address, or `null` when there is none.
 */
export function findPrUrl(
  stdout: string,
  host: string,
  repo: string
): { number: number; url: string } | null {
  const pattern = new RegExp(
    `https://${literal(host)}/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)/pull/(\\d+)`,
    'gi'
  );
  for (const match of stdout.matchAll(pattern)) {
    if (`${match[1]}/${match[2]}`.toLowerCase() === repo.toLowerCase()) {
      return { number: Number(match[3]), url: match[0] };
    }
  }
  return null;
}

/** What {@link openWithCommand} opens. */
export interface OpenWithCommandInput {
  /** The argv template from the default branch's `land.openCommand`. */
  template: readonly string[];
  /** The worktree to run it in. */
  worktree: string;
  /** The default branch's commit the template was read at: the opener must match it. */
  baseSha: string;
  /** The reviewed commit (to tell a PR that changes its opener from a local edit). */
  reviewedSha: string;
  /** The forge's host. */
  host: string;
  /** The repository, `owner/name`. */
  repo: string;
  /** The branch with the work. */
  head: string;
  /** The branch it merges into. */
  base: string;
  /** The PR title. */
  title: string;
  /** The PR body, already signed. */
  body: string;
}

/** The last {@link OUTPUT_TAIL_CHARS} characters of an opener's output. */
function tail(stdout: string, stderr: string): string {
  const text = `${stdout}${stdout && stderr ? '\n' : ''}${stderr}`.trim();
  return text.length > OUTPUT_TAIL_CHARS ? `…${text.slice(-OUTPUT_TAIL_CHARS)}` : text;
}

/** An opener error: what went wrong, the retry advice, then the output when there is any. */
function openerError(what: string, output = ''): PreconditionError {
  return new PreconditionError(`${what} ${OPENER_RETRY}${output ? ` It printed: ${output}` : ''}`);
}

/** The blob `program` has at `commit` (`git ls-tree`), or `null` when it is not there. */
async function treeEntry(
  git: (args: string[]) => Promise<{ code: number; stdout: string }>,
  commit: string,
  program: string
): Promise<{ mode: string; type: string; sha: string } | null> {
  const listed = await git(['ls-tree', commit, '--', program]);
  const match = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(listed.stdout);
  if (listed.code !== 0 || match === null) return null;
  return { mode: match[1], type: match[2], sha: match[3] };
}

/**
 * Make sure the program is the default branch's opener, and return the path
 * to run.
 */
async function checkProgram(
  runProcess: ProcessRunner,
  input: OpenWithCommandInput,
  program: string
): Promise<string> {
  const git = (args: string[]) =>
    // --no-replace-objects: a local `git replace` must not stand in for the
    // opener the default branch really has.
    runProcess('git', ['--no-replace-objects', ...args], {
      cwd: input.worktree,
      timeoutMs: GIT_TIMEOUT_MS,
    }).catch(() => ({ code: -1, stdout: '', stderr: '' }));
  const refuse = (why: string) =>
    new PreconditionError(
      `${program}, the repo's opener (land.openCommand), ${why} ${OPENER_RETRY}`
    );

  const onBase = await treeEntry(git, input.baseSha, program);
  if (onBase === null) {
    throw refuse(`is not a committed file on ${input.base}, so flow will not run it.`);
  }
  if (onBase.type !== 'blob' || (onBase.mode !== '100644' && onBase.mode !== '100755')) {
    throw refuse(`is a symlink or not a regular file on ${input.base}, so flow will not run it.`);
  }
  // Without its exec bit on the default branch it could only fail to start.
  if (onBase.mode !== '100755') {
    throw refuse(`is not executable on ${input.base}, so flow will not run it.`);
  }

  // No symlink on the way to it, and nothing outside the worktree.
  const root = realpathSync(input.worktree);
  const segments = program.split('/');
  for (let i = 1; i <= segments.length; i += 1) {
    const here = path.join(input.worktree, ...segments.slice(0, i));
    let link: boolean;
    try {
      link = lstatSync(here).isSymbolicLink();
    } catch {
      throw refuse(`is missing from this worktree, so flow will not run it.`);
    }
    if (link) throw refuse(`passes through a symlink in this worktree, so flow will not run it.`);
  }
  const resolved = path.join(input.worktree, program);
  if (!realpathSync(resolved).startsWith(`${root}${path.sep}`)) {
    throw refuse(`is outside this worktree, so flow will not run it.`);
  }

  // The worktree's copy hashed as it is on disk, with no filter git config could add.
  const hashed = await git(['hash-object', '--no-filters', '--', program]);
  const sha = hashed.stdout.trim();
  if (hashed.code === 0 && sha === onBase.sha) return resolved;
  const onHead = await treeEntry(git, input.reviewedSha, program);
  if (hashed.code === 0 && onHead !== null && onHead.sha === sha) {
    throw new PreconditionError(
      `This PR changes ${program}, the repo's opener (land.openCommand), so flow will not run it. Open this PR by hand, the way the repo says.`
    );
  }
  throw refuse(`differs in this worktree from the one on ${input.base}, so flow will not run it.`);
}

/**
 * Open the PR through the repository's opener.
 *
 * @param runProcess - Runs the opener and git with no shell.
 * @param input - The template, worktree and PR.
 * @returns The PR the opener printed.
 * @throws {PreconditionError} When the opener is not the default branch's,
 *   fails, or prints no PR address for this repository.
 */
export async function openWithCommand(
  runProcess: ProcessRunner,
  input: OpenWithCommandInput
): Promise<ForgePr> {
  const [program] = input.template;
  if (program === undefined) throw openerError('land.openCommand is empty.');
  // At the start of an argument, a title like `--draft` could be read as an
  // option by an opener that parses loosely; inside `--title={title}` it stays
  // the value.
  if (
    input.title.startsWith('-') &&
    input.template.slice(1).some((arg) => arg.startsWith('{title}'))
  ) {
    throw new PreconditionError(
      `The PR title starts with "-", so the repo's opener (land.openCommand) could read it as an option. Change the title and run "flow pr" again.`
    );
  }
  const executable = await checkProgram(runProcess, input, program);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'flow-open-'));
  const bodyFile = path.join(dir, 'body.md');
  try {
    writeFileSync(bodyFile, input.body, { mode: 0o600 });
    const [, ...args] = substituteOpenCommand(input.template, {
      title: input.title,
      bodyFile,
      base: input.base,
      head: input.head,
    });
    let result;
    try {
      result = await runProcess(executable, args, {
        cwd: input.worktree,
        timeoutMs: OPEN_TIMEOUT_MS,
        processGroup: true,
      });
    } catch (error) {
      throw openerError(`The opener ${program} did not run: ${(error as Error).message}.`);
    }
    if (result.code !== 0) {
      throw openerError(
        `The opener ${program} exited ${result.code}.`,
        tail(result.stdout, result.stderr)
      );
    }
    const found = findPrUrl(result.stdout, input.host, input.repo);
    if (found === null) {
      throw openerError(
        `The opener ${program} printed no PR address for ${input.repo}.`,
        tail(result.stdout, '')
      );
    }
    return { number: found.number, url: found.url, headSha: null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
