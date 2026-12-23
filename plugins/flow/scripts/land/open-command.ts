/**
 * `land.openCommand` (DOR-5203): open a pull request through the repository's
 * own opener instead of a raw `gh pr create`. The argv template comes only from
 * the committed config on the default branch ({@link readBaseLand}); nothing
 * here takes a command from the PR's branch, `config.local.json` or a model.
 *
 * The command runs with no shell, in the worktree, with its placeholders
 * (`{title}`, `{bodyFile}`, `{base}`, `{head}`) filled in. A program given as a
 * path is resolved from the worktree's root and must be a tracked file with no
 * change the reviewed commit does not have, so the opener that runs is the one
 * that was reviewed. The PR is the first address of a pull request on this
 * repository in its standard output. A non-zero exit, a timeout or no address
 * is an error: flow never falls back to opening the PR itself.
 *
 * @module @dorkos/flow/land/open-command
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

/** A placeholder's name. */
export type OpenCommandPlaceholder = (typeof OPEN_COMMAND_PLACEHOLDERS)[number];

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

/**
 * The first address of a pull request on `repo` in an opener's output. Other
 * addresses (a compare page, another repository's PR) are skipped.
 *
 * @param stdout - The opener's standard output.
 * @param repo - The repository, `owner/name`.
 * @returns The PR's number and address, or `null` when there is none.
 */
export function findPrUrl(stdout: string, repo: string): { number: number; url: string } | null {
  const pattern = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)\/pull\/(\d+)/g;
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
  /** The reviewed commit, which the worktree's opener script must match. */
  reviewedSha: string;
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

/** What to do after a failed opener, for every error below. */
const RETRY =
  'flow did not open the PR another way; fix the opener and run "flow pr" again (if it did open a PR, flow finds and records it)';

/**
 * Make sure an opener given as a path is the reviewed one: a tracked file with
 * no change the reviewed commit does not have.
 */
async function checkProgram(
  runProcess: ProcessRunner,
  input: OpenWithCommandInput,
  program: string
): Promise<string> {
  if (!program.includes('/')) return program;
  const resolved = path.resolve(input.worktree, program);
  const git = (args: string[]) =>
    runProcess('git', args, { cwd: input.worktree, timeoutMs: 60_000 }).catch(() => ({
      code: -1,
      stdout: '',
      stderr: '',
    }));
  const tracked = await git(['ls-files', '--error-unmatch', '--', program]);
  if (tracked.code !== 0) {
    throw new PreconditionError(
      `land.openCommand names ${program}, which is not a tracked file in ${input.worktree}; ${RETRY}`
    );
  }
  const same = await git(['diff', '--quiet', input.reviewedSha, '--', program]);
  if (same.code !== 0) {
    throw new PreconditionError(
      `${program} has changes that are not in the reviewed commit ${input.reviewedSha.slice(0, 7)}; commit and push them for review, or undo them; ${RETRY}`
    );
  }
  return resolved;
}

/**
 * Open the PR through the repository's opener.
 *
 * @param runProcess - Runs the opener and git with no shell.
 * @param input - The template, worktree and PR.
 * @returns The PR the opener printed.
 * @throws {PreconditionError} When the opener is not the reviewed one, fails,
 *   or prints no PR address for this repository.
 */
export async function openWithCommand(
  runProcess: ProcessRunner,
  input: OpenWithCommandInput
): Promise<ForgePr> {
  const [program] = input.template;
  if (program === undefined) throw new PreconditionError(`land.openCommand is empty; ${RETRY}`);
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
      throw new PreconditionError(
        `the repository's opener (${program}) did not run: ${(error as Error).message}; ${RETRY}`
      );
    }
    if (result.code !== 0) {
      const output = tail(result.stdout, result.stderr);
      throw new PreconditionError(
        `the repository's opener ${program} exited ${result.code}${output ? `: ${output}` : ''}; ${RETRY}`
      );
    }
    const found = findPrUrl(result.stdout, input.repo);
    if (found === null) {
      const output = tail(result.stdout, '');
      throw new PreconditionError(
        `the repository's opener ${program} printed no pull request address for ${input.repo}${output ? ` (it printed: ${output})` : ''}; ${RETRY}`
      );
    }
    return { number: found.number, url: found.url, headSha: null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
