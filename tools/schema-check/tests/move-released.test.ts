/**
 * `.github/workflows/move-released.yml`: its shape, and its push script run for
 * real against throwaway repositories. The script lives in the workflow because
 * the job that can write must run no file from this repository.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { Repo } from './git-repo.ts';

interface Step {
  id?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Workflow {
  on: unknown;
  permissions: unknown;
  concurrency: unknown;
  jobs: Record<
    string,
    { needs?: unknown; if?: string; outputs?: unknown; permissions?: unknown; steps: Step[] }
  >;
}

const file = fileURLToPath(
  new URL('../../../.github/workflows/move-released.yml', import.meta.url)
);
// The core schema, so `on:` stays a word and not a YAML 1.1 boolean.
const workflow = yaml.load(readFileSync(file, 'utf8'), { schema: yaml.CORE_SCHEMA }) as Workflow;
const { pick, move } = workflow.jobs as {
  pick: Workflow['jobs'][string];
  move: Workflow['jobs'][string];
};
const pickStep = pick.steps.at(-1)!;
const script = move.steps.at(-1)!.run!;

describe('move-released.yml, its shape', () => {
  it('starts on a push to main and nothing else', () => {
    expect(workflow.on).toEqual({ push: { branches: ['main'] } });
  });

  it('gives write access to the move job alone', () => {
    expect(Object.keys(workflow.jobs)).toEqual(['pick', 'move']);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(pick.permissions).toBeUndefined();
    expect(move.permissions).toEqual({ contents: 'write' });
  });

  it('runs one at a time and never cancels a run', () => {
    expect(workflow.concurrency).toEqual({ group: 'move-released', 'cancel-in-progress': false });
  });

  it('pins every action to a commit', () => {
    const uses = [...pick.steps, ...move.steps].flatMap((step) => step.uses ?? []);
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^actions\/[\w-]+@[0-9a-f]{40}$/);
  });

  it('puts no workflow value into a script', () => {
    for (const step of [...pick.steps, ...move.steps]) expect(step.run ?? '').not.toContain('${{');
  });

  it('gives the move job one checkout and one script, and the pick job no credentials', () => {
    expect(move.steps.map((step) => step.uses?.split('@')[0] ?? 'run')).toEqual([
      'actions/checkout',
      'run',
    ]);
    expect(move.steps[1]!.env).toEqual({ TARGET: '${{ needs.pick.outputs.sha }}' });
    expect(pick.steps[0]!.with).toMatchObject({ 'persist-credentials': false });
  });

  it('gives both jobs the whole history', () => {
    for (const job of [pick, move]) expect(job.steps[0]!.with).toMatchObject({ 'fetch-depth': 0 });
  });

  it('hands the picked commit from one job to the other', () => {
    // A misspelled link here reads as empty, which skips the move and stays green.
    expect(pickStep.id).toBe('pick');
    expect(pickStep.run).toBe(
      'sha=$(npm run --silent released:target)\necho "sha=$sha" >> "$GITHUB_OUTPUT"\n'
    );
    expect(pick.outputs).toEqual({ sha: '${{ steps.pick.outputs.sha }}' });
    expect(move.needs).toBe('pick');
    expect(move.if).toBe("${{ needs.pick.outputs.sha != '' }}");
  });

  it('runs only git and the shell in the move job, and never forces a push', () => {
    expect(script).not.toMatch(/\b(npm|npx|node|bash|sh|source|eval)\b|\.\//);
    // Its one other mention is in the advice printed when GitHub refuses.
    expect(script.match(/^\s*git push.*/gm)?.map((line) => line.trim())).toEqual([
      'git push origin "$TARGET:refs/heads/released" ||',
    ]);
    expect(script).not.toMatch(/--force|\s-f\b|"\+|push origin \+/);
  });
});

/** An origin whose `main` is three commits, with `released` at the first, and a clone of it. */
function setUp() {
  const origin = new Repo();
  const shas = ['one', 'two', 'three'].map((name) => origin.write({ [name]: name }).commit(name));
  origin.git('branch', 'released', shas[0]!);
  const clone = new Repo();
  clone.git('remote', 'add', 'origin', origin.root);
  clone.git('fetch', '-q', 'origin');
  const run = (target: string) => {
    // The options GitHub runs a `run:` step with.
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
      cwd: clone.root,
      env: { PATH: process.env.PATH, HOME: clone.root, TARGET: target },
      encoding: 'utf8',
    });
    return { status: result.status, out: result.stdout + result.stderr };
  };
  return { origin, clone, shas: shas as [string, string, string], run };
}

const releasedOf = (origin: Repo) => origin.git('rev-parse', 'released');

describe('move-released.yml, its push script', () => {
  it('moves released forward', () => {
    const { origin, shas, run } = setUp();
    expect(run(shas[1])).toMatchObject({ status: 0 });
    expect(releasedOf(origin)).toBe(shas[1]);
  });

  it('succeeds and changes nothing when run again for the same commit', () => {
    const { origin, shas, run } = setUp();
    run(shas[1]);
    const again = run(shas[1]);
    expect(again).toMatchObject({ status: 0 });
    expect(again.out).toContain('already contains');
    expect(releasedOf(origin)).toBe(shas[1]);
  });

  it('succeeds and never moves back when an older run finishes late', () => {
    const { origin, shas, run } = setUp();
    run(shas[2]);
    expect(run(shas[1])).toMatchObject({ status: 0 });
    expect(releasedOf(origin)).toBe(shas[2]);
  });

  it('sees main as it is now, not as it was cloned', () => {
    const { origin, run } = setUp();
    const fourth = origin.write({ four: 'four' }).commit('four');
    expect(run(fourth)).toMatchObject({ status: 0 });
    expect(releasedOf(origin)).toBe(fourth);
  });

  it.each([
    ['empty', ''],
    ['a branch name', 'main'],
    ['a short SHA', 'abcdef1'],
    ['an option', '--force'],
    ['a SHA with a second line', `${'a'.repeat(40)}\n--force`],
    ['a SHA with a leading +', `+${'a'.repeat(40)}`],
  ])('refuses %s', (_, target) => {
    const { origin, shas, run } = setUp();
    const result = run(target);
    expect(result.status).toBe(1);
    // Said without the value, which could otherwise carry a workflow command.
    expect(result.out).toBe('::error::The commit to move to is not a full commit SHA.\n');
    expect(releasedOf(origin)).toBe(shas[0]);
  });

  it('refuses a commit that does not exist', () => {
    const { origin, shas, run } = setUp();
    expect(run('a'.repeat(40)).status).toBe(1);
    expect(releasedOf(origin)).toBe(shas[0]);
  });

  it('refuses a commit that is not on main', () => {
    const { origin, clone, shas, run } = setUp();
    origin.git('checkout', '-q', '-b', 'side', shas[0]);
    const side = origin.write({ side: 'side' }).commit('side');
    origin.git('checkout', '-q', 'main');
    clone.git('fetch', '-q', 'origin');
    const result = run(side);
    expect(result.status).toBe(1);
    expect(result.out).toContain('is not on main');
    expect(releasedOf(origin)).toBe(shas[0]);
  });

  it('refuses to go on from a released that is not on main', () => {
    const { origin, shas, run } = setUp();
    origin.git('checkout', '-q', 'released');
    const moved = origin.write({ side: 'side' }).commit('side');
    origin.git('checkout', '-q', 'main');
    const result = run(shas[1]);
    expect(result.status).toBe(1);
    expect(result.out).toContain('Something else moved it');
    expect(releasedOf(origin)).toBe(moved);
  });

  it('never creates released', () => {
    const { origin, shas, run } = setUp();
    origin.git('branch', '-D', 'released');
    const result = run(shas[1]);
    expect(result.status).toBe(1);
    expect(result.out).toContain('There is no released branch');
    expect(origin.git('branch', '--list', 'released')).toBe('');
  });

  it('names the commit, what people still get and the way out when the push is refused', () => {
    const { origin, shas, run } = setUp();
    const hook = path.join(origin.root, '.git/hooks/pre-receive');
    writeFileSync(hook, '#!/bin/sh\necho "refusing: workflow" >&2\nexit 1\n', { mode: 0o755 });
    const result = run(shas[1]);
    expect(result.status).toBe(1);
    expect(result.out).toContain('refusing: workflow');
    expect(result.out).toContain(`::error::GitHub did not accept the move to ${shas[1]}.`);
    expect(result.out).toContain(`still at the previous release, ${shas[0]}`);
    expect(result.out).toContain(`never forced: git push origin ${shas[1]}:refs/heads/released`);
    expect(result.out).not.toContain('Moved released');
    expect(releasedOf(origin)).toBe(shas[0]);
  });

  it('says so when GitHub cannot be asked, rather than calling the branch missing', () => {
    const { origin, clone, shas, run } = setUp();
    clone.git('remote', 'set-url', 'origin', path.join(origin.root, 'gone'));
    const result = run(shas[1]);
    expect(result.status).toBe(1);
    expect(result.out).toContain('Could not ask GitHub');
    expect(result.out).not.toContain('There is no released branch');
  });
});

describe('move-released.yml, its pick script', () => {
  const schemaCheck = fileURLToPath(new URL('..', import.meta.url));

  /** Runs the real step, command included, on the clone's history. */
  function runPick(clone: Repo) {
    const output = path.join(clone.root, 'github-output');
    writeFileSync(output, '');
    const result = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-eo', 'pipefail', '-c', pickStep.run!],
      {
        cwd: schemaCheck,
        // The command reads the repository it sits in; GIT_DIR points git at the clone.
        env: { ...process.env, GIT_DIR: path.join(clone.root, '.git'), GITHUB_OUTPUT: output },
        encoding: 'utf8',
      }
    );
    return { status: result.status, err: result.stderr, output: readFileSync(output, 'utf8') };
  }

  it('hands over the commit to move to', () => {
    const { clone, shas } = setUp();
    expect(runPick(clone)).toMatchObject({ status: 0, output: `sha=${shas[2]}\n` });
  });

  it('hands over nothing when released stays', () => {
    const { origin, clone, shas } = setUp();
    origin.git('update-ref', 'refs/heads/released', shas[2]);
    clone.git('fetch', '-q', 'origin');
    const result = runPick(clone);
    expect(result).toMatchObject({ status: 0, output: 'sha=\n' });
    expect(result.err).toContain('Nothing to move');
  });

  it('hands over nothing when there is no released branch, and says where it would start', () => {
    const { origin, clone, shas } = setUp();
    origin.git('branch', '-D', 'released');
    clone.git('fetch', '-q', '--prune', 'origin');
    const result = runPick(clone);
    expect(result).toMatchObject({ status: 0, output: 'sha=\n' });
    expect(result.err).toContain(`It would start at ${shas[2]}.`);
  });

  /** The lines the runner would act on: `::` first on a line, or `##[` anywhere. */
  const commandsIn = (text: string) =>
    text.split(/[\r\n]/).filter((line) => line.trim().startsWith('::') || line.includes('##['));

  it('warns about a release that stays behind, and not about other commits', () => {
    const { origin, clone } = setUp();
    const note = '261201-120000-first.md';
    origin.plugin('a', '1.0.0').commit();
    origin.plugin('a', '1.1.0').note('b', note).commit();
    const release = origin.git('rev-parse', 'HEAD');
    origin.write({ four: 'four' }).commit();
    origin.git('update-ref', 'refs/heads/released', 'HEAD~2');
    clone.git('fetch', '-q', 'origin');
    const result = runPick(clone);
    expect(result).toMatchObject({ status: 0, output: 'sha=\n' });
    expect(commandsIn(result.err)).toEqual([
      `::warning::${release} released plugins/a, but released can't move to it. plugins/b has 1 change note(s) waiting for a release.`,
    ]);
  });

  it('never prints a workflow command the repository wrote', () => {
    const { origin, clone } = setUp();
    const bad = '1.0.0\r\n::error::x ##[error]y';
    origin.plugin('a', '1.0.0').commit();
    origin.git('update-ref', 'refs/heads/released', 'HEAD');
    origin.plugin('a', bad).commit();
    clone.git('fetch', '-q', 'origin');
    const result = runPick(clone);
    expect(result.err).toContain("one isn't semver");
    expect(commandsIn(result.err)).toEqual([]);
  });

  it.each([
    ['at the start of a line', '\n::error::x', '::error::x'],
    ['inside a line', '##[error]x', '## [error]x'],
  ])('never prints a workflow command from an error message, %s', (_, catalog, shown) => {
    const { origin, clone } = setUp();
    // Read only when there is no released branch; the parse error quotes the file.
    origin.git('branch', '-D', 'released');
    origin.write({ '.claude-plugin/marketplace.json': catalog }).commit();
    clone.git('fetch', '-q', '--prune', 'origin');
    const result = runPick(clone);
    expect(result).toMatchObject({ status: 1, output: '' });
    expect(result.err).toContain(shown);
    expect(commandsIn(result.err)).toEqual([]);
  });

  it('fails when released is not on main', () => {
    const { origin, clone } = setUp();
    origin.git('checkout', '-q', 'released');
    origin.write({ side: 'side' }).commit('side');
    clone.git('fetch', '-q', 'origin');
    const result = runPick(clone);
    expect(result).toMatchObject({ status: 1, output: '' });
    expect(result.err).toContain('is not on main');
  });
});
