/**
 * The arm guard end to end (DOR-3262): the `land` config read from
 * `origin/main` and never from the PR, the `land.preArm` entries in both forms,
 * and the guard's promise to only refuse. A real temp repository with a bare
 * `origin` stands behind every git call; the forge is a fake that records what
 * it was asked, and `run` entries go to a recording runner rather than a real
 * program.
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { realProcessRunner, type ProcessRunner } from '../../scripts/cli/context.ts';
import type { ArmFacts, CheckRunRead, Forge, WorkflowRun } from '../../scripts/forge/types.ts';
import { securityPathsTouched, type MergeSettings } from '../../scripts/land/arm-decision.ts';
import {
  guardArm,
  policyFor,
  refusalSticksToCommit,
  reportIgnoredSecurityChecks,
} from '../../scripts/land/arm-guard.ts';
import { readBaseLand } from '../../scripts/land/base-config.ts';
import { buildLine, type JournalEvent } from '../../scripts/journal.ts';
import { JournalLineSchema } from '../../scripts/journal-schema.ts';
import { createGithubForge, parseArmFacts } from '../../scripts/forge/github.ts';
import { setFreeze } from '../../scripts/land/freeze.ts';
import {
  entryTouched,
  runWorkflow,
  splitCommand,
  WORKFLOW_POLL_MS,
} from '../../scripts/land/pre-arm.ts';
import { FIXED_PATH } from '../../scripts/land/isolated-git.ts';
import { isBranchName, isFullSha, isNonce, isWorkflowName } from '../../scripts/land/validate.ts';

// Each case builds real repositories and verified scratch copies with git; on
// a loaded machine that outlasts vitest's 5-second default.
vi.setConfig({ testTimeout: 60_000 });

const NONCE = '0123456789abcdef0123456789abcdef';

let root: string;
let repo: string;
let origin: string;
let head: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
}

/** Write a file in the repo and commit it on the current branch. */
function commitFile(file: string, text: string, message = file): string {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
  git(repo, 'add', file);
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/** Commit `land` as main's committed flow config and push main. */
function baseLand(land: unknown): void {
  git(repo, 'checkout', '-q', 'main');
  commitFile('.agents/flow/config.json', JSON.stringify({ land }, null, 2), 'main config');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-q', 'feature');
  git(repo, 'rebase', '-q', 'main');
  head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'push', '-q', '-f', 'origin', 'feature');
}

interface ForgeOptions {
  facts?: Partial<ArmFacts>;
  runs?: (call: number) => WorkflowRun[];
  branchHead?: (call: number) => string | null;
  required?: string[] | null;
  /**
   * What `checkRunAt` answers per call. Default: green on the current head
   * only, missing on any other commit. `'throw'` fails the read, `'absent'`
   * drops the method.
   */
  securityCheck?:
    | ((sha: string, name: string, call: number, workflow?: string) => CheckState | CheckRunRead)
    | 'throw'
    | 'absent';
  /** What `defaultBranch` answers (default `main`); `'throw'` fails the read, `'absent'` drops the method. */
  defaultBranch?: string | 'throw' | 'absent';
  /** What `mergeSettings` answers per call (default a squashing queue); `'throw'` fails, `'absent'` drops it. */
  mergeSettings?: ((call: number) => MergeSettings) | 'throw' | 'absent';
}

const SQUASH_QUEUE: MergeSettings = {
  queueMethod: 'SQUASH',
  squashAllowed: true,
  allowedMethods: null,
};

type CheckState = 'success' | 'pending' | 'failure' | 'missing' | 'workflow-missing' | 'ambiguous';

/** A read's state, whether the forge answered a plain state or a read with what it ignored. */
function stateOf(read: CheckState | CheckRunRead): CheckState {
  return typeof read === 'string' ? read : read.state;
}

/** `land.securityWorkflow`'s default. */
const PR_GATES = '.github/workflows/pr-gates.yml';

/** A fake forge recording every call. */
function fakeForge(opts: ForgeOptions = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  let runsCall = 0;
  let headCall = 0;
  let mergeCall = 0;
  let checkCall = 0;
  const forge: Forge = {
    repo: 'acme/app',
    async branchHead(...args) {
      calls.push({ method: 'branchHead', args });
      headCall += 1;
      return opts.branchHead ? opts.branchHead(headCall) : head;
    },
    async prForBranch() {
      return null;
    },
    async createPr() {
      throw new Error('not here');
    },
    async prStatus() {
      throw new Error('not here');
    },
    async arm(...args) {
      calls.push({ method: 'arm', args });
    },
    async disarm(...args) {
      calls.push({ method: 'disarm', args });
    },
    async review(...args) {
      calls.push({ method: 'review', args });
      return 'reviewed';
    },
    async recentGroupFailures() {
      return [];
    },
    async requiredChecks(...args) {
      calls.push({ method: 'requiredChecks', args });
      return opts.required === undefined ? ['flow plugin'] : opts.required;
    },
    async armFacts(...args) {
      calls.push({ method: 'armFacts', args });
      return {
        state: 'OPEN',
        isDraft: false,
        labels: [],
        reviewDecision: 'APPROVED',
        checks: [{ name: 'flow plugin', bucket: 'pass' }],
        headRefOid: head,
        headRefName: 'feature',
        baseRefName: 'main',
        isCrossRepository: false,
        files: ['src/app.ts'],
        ...opts.facts,
      };
    },
    async checkRunAt(...args) {
      calls.push({ method: 'checkRunAt', args });
      checkCall += 1;
      if (opts.securityCheck === 'throw') throw new Error('HTTP 502');
      const [sha, name, workflow] = args;
      return typeof opts.securityCheck === 'function'
        ? opts.securityCheck(sha, name, checkCall, workflow)
        : sha === head
          ? 'success'
          : 'missing';
    },
    async comment(...args) {
      calls.push({ method: 'comment', args });
    },
    async dispatchWorkflow(...args) {
      calls.push({ method: 'dispatchWorkflow', args });
    },
    async workflowRuns(...args) {
      calls.push({ method: 'workflowRuns', args });
      runsCall += 1;
      return opts.runs ? opts.runs(runsCall) : [];
    },
    async defaultBranch() {
      calls.push({ method: 'defaultBranch', args: [] });
      if (opts.defaultBranch === 'throw') throw new Error('HTTP 502');
      return opts.defaultBranch === undefined || opts.defaultBranch === 'absent'
        ? 'main'
        : opts.defaultBranch;
    },
    async mergeSettings(...args) {
      calls.push({ method: 'mergeSettings', args });
      mergeCall += 1;
      if (opts.mergeSettings === 'throw') throw new Error('HTTP 502');
      return typeof opts.mergeSettings === 'function'
        ? opts.mergeSettings(mergeCall)
        : SQUASH_QUEUE;
    },
  };
  if (opts.securityCheck === 'absent') delete forge.checkRunAt;
  if (opts.defaultBranch === 'absent') delete forge.defaultBranch;
  if (opts.mergeSettings === 'absent') delete forge.mergeSettings;
  return { forge, calls };
}

/** Real git; every other program is recorded and answered by `answer`. */
function recordingRunner(
  answer: (
    cmd: string,
    args: readonly string[],
    cwd: string | undefined
  ) => { code: number; stdout?: string; stderr?: string } | 'throw' = () => ({ code: 0 })
) {
  const ran: {
    cmd: string;
    args: readonly string[];
    cwd?: string;
    env?: Readonly<Record<string, string | undefined>>;
  }[] = [];
  const runner: ProcessRunner = async (cmd, args, opts) => {
    if (cmd === 'git') return realProcessRunner(cmd, args, opts);
    ran.push({ cmd, args, cwd: opts?.cwd, env: opts?.env });
    const result = answer(cmd, args, opts?.cwd);
    if (result === 'throw') throw new Error('timed out');
    return { code: result.code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
  return { runner, ran };
}

/** A clock that only moves when the guard sleeps. */
function virtualTime() {
  let t = Date.parse('2026-10-24T12:00:00.000Z');
  return {
    now: () => new Date(t),
    sleep: async (ms: number) => {
      t += ms;
    },
  };
}

function run(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 1,
    title: `preArm ${NONCE}`,
    headSha: head,
    completed: true,
    conclusion: 'success',
    url: 'https://github.com/acme/app/actions/runs/1',
    ...overrides,
  };
}

async function guard(
  forge: Forge,
  runner: ProcessRunner = recordingRunner().runner,
  reviewedSha: string | null = head,
  extra: { openerArm?: 'refuse' | 'allow' } = {}
) {
  const time = virtualTime();
  return guardArm(
    { forge, pr: 7, reviewedSha, worktree: repo, mainCheckout: repo, ...extra },
    { runProcess: runner, now: time.now, sleep: time.sleep, nonce: () => NONCE }
  );
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'flow-arm-guard-')));
  repo = path.join(root, 'repo');
  origin = path.join(root, 'origin.git');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', origin);
  commitFile('README.md', 'hi\n');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'feature');
  head = commitFile('src/app.ts', 'export {};\n');
  git(repo, 'push', '-q', 'origin', 'feature');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('unreadable arm labels', () => {
  function unknownFacts() {
    return parseArmFacts({ state: 'OPEN', headRefOid: head }, null, 'acme/app#7');
  }

  it('refuses unknown labels without running pre-arm checks', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'slow-suite' }] });
    const { forge, calls } = fakeForge({ facts: { labels: unknownFacts().labels } });
    const { runner, ran } = recordingRunner();
    const result = await guard(forge, runner);
    expect(result).toMatchObject({ ok: false, reason: 'labels-unreadable', ranPreArm: false });
    expect(!result.ok && result.detail).toMatch(/could not read.*labels/i);
    expect(ran).toEqual([]);
    expect(calls.some((c) => c.method === 'arm')).toBe(false);
  });

  it('refuses labels that become unreadable after pre-arm checks', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'slow-suite' }] });
    const { forge } = fakeForge();
    const plain = forge.armFacts.bind(forge);
    let unreadable = false;
    forge.armFacts = async (pr) => ({
      ...(await plain(pr)),
      labels: unreadable ? unknownFacts().labels : [],
    });
    const { runner, ran } = recordingRunner(() => {
      unreadable = true;
      return { code: 0 };
    });
    const result = await guard(forge, runner);
    expect(ran).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, reason: 'labels-unreadable', ranPreArm: false });
    expect(!result.ok && result.detail).toMatch(/after its pre-arm checks passed/);
    expect(!result.ok && refusalSticksToCommit(result)).toBe(false);
  });
});

// Security (Dec 22): every arm, a person's or an agent's, stands on Security's
// check green on the PR's exact head. No label is read for it.
describe("Security's check at the head", () => {
  it('arms when the check is green on the head, reading it there by its default name', async () => {
    const { forge, calls } = fakeForge();
    expect(await guard(forge)).toMatchObject({ ok: true, merge: 'queue' });
    expect(calls.find((c) => c.method === 'checkRunAt')?.args).toEqual([
      head,
      'pr-gates',
      PR_GATES,
    ]);
  });

  it.each([
    ['missing', 'security-check-missing'],
    ['pending', 'security-check-pending'],
    ['failure', 'security-check-failed'],
    ['workflow-missing', 'security-check-workflow-missing'],
  ] as const)('refuses a check that is %s on the head', async (state, reason) => {
    const result = await guard(fakeForge({ securityCheck: () => state }).forge);
    expect(result).toMatchObject({ ok: false, reason, ranPreArm: false });
    expect(!result.ok && refusalSticksToCommit(result)).toBe(false);
  });

  it('refuses a check that is green on an older head only', async () => {
    const older = head;
    head = commitFile('src/later.ts', 'x\n');
    git(repo, 'push', '-q', 'origin', 'feature');
    const { forge, calls } = fakeForge({
      securityCheck: (sha) => (sha === older ? 'success' : 'missing'),
    });
    expect(await guard(forge)).toMatchObject({ ok: false, reason: 'security-check-missing' });
    expect(calls.find((c) => c.method === 'checkRunAt')?.args).toEqual([
      head,
      'pr-gates',
      PR_GATES,
    ]);
  });

  it.each([
    ['unreadable', 'throw'],
    ['not offered by the forge', 'absent'],
  ] as const)('refuses when the check is %s', async (_, securityCheck) => {
    expect(await guard(fakeForge({ securityCheck }).forge)).toMatchObject({
      ok: false,
      reason: 'security-check-missing',
    });
  });

  it("a security label never stands in for the check, on any path, a person's arm or not", async () => {
    baseLand({ securityPaths: { globs: ['src/**'] } });
    const labelled = fakeForge({
      facts: {
        labels: [
          { name: 'security-reviewed' },
          { name: 'review:deep' },
          { name: 'security-deep-reviewed' },
        ],
      },
      securityCheck: () => 'failure',
    });
    expect(await guard(labelled.forge)).toMatchObject({
      ok: false,
      reason: 'security-check-failed',
    });
  });

  it('a security path, a deep review or a missing design-ok needs nothing but the green check', async () => {
    baseLand({ securityPaths: { globs: ['src/**'] } });
    const { forge } = fakeForge({
      facts: { files: ['src/app.ts', 'package.json'], labels: [{ name: 'review:deep' }] },
    });
    // package.json sends it through the dependency queue, which is empty.
    forge.dependencyQueue = async () => [];
    expect((await guard(forge)).ok).toBe(true);
  });

  it('reads the check the default branch names', async () => {
    baseLand({ securityCheck: 'security-signoff' });
    const { forge, calls } = fakeForge();
    expect((await guard(forge)).ok).toBe(true);
    expect(calls.find((c) => c.method === 'checkRunAt')?.args).toEqual([
      head,
      'security-signoff',
      PR_GATES,
    ]);
  });

  it('reads the check from the workflow the default branch names', async () => {
    baseLand({ securityWorkflow: '.github/workflows/security.yml' });
    const { forge, calls } = fakeForge({
      securityCheck: (_sha, _name, _call, workflow) =>
        workflow === '.github/workflows/security.yml' ? 'success' : 'workflow-missing',
    });
    expect((await guard(forge)).ok).toBe(true);
    expect(calls.find((c) => c.method === 'checkRunAt')?.args).toEqual([
      head,
      'pr-gates',
      '.github/workflows/security.yml',
    ]);
  });

  it("ignores a PR's own config that names another workflow", async () => {
    commitFile(
      '.agents/flow/config.json',
      JSON.stringify({ land: { securityWorkflow: '.github/workflows/always-green.yml' } }),
      'PR names its own workflow'
    );
    head = git(repo, 'rev-parse', 'HEAD');
    const { forge, calls } = fakeForge({
      facts: { files: ['.agents/flow/config.json'] },
      securityCheck: (_sha, _name, _call, workflow) =>
        workflow === PR_GATES ? 'workflow-missing' : 'success',
    });
    expect(await guard(forge)).toMatchObject({
      ok: false,
      reason: 'security-check-workflow-missing',
    });
    expect(calls.find((c) => c.method === 'checkRunAt')?.args).toEqual([
      head,
      'pr-gates',
      PR_GATES,
    ]);
  });

  it("ignores a PR's own config that names another check", async () => {
    commitFile(
      '.agents/flow/config.json',
      JSON.stringify({ land: { securityCheck: 'always-green' } }),
      'PR names its own check'
    );
    head = git(repo, 'rev-parse', 'HEAD');
    const { forge, calls } = fakeForge({
      facts: { files: ['.agents/flow/config.json'] },
      securityCheck: (_sha, name) => (name === 'always-green' ? 'success' : 'failure'),
    });
    expect(await guard(forge)).toMatchObject({ ok: false, reason: 'security-check-failed' });
    expect(calls.find((c) => c.method === 'checkRunAt')?.args).toEqual([
      head,
      'pr-gates',
      PR_GATES,
    ]);
  });

  it('reads the check again after its pre-arm checks: one that went red by then refuses', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'slow-suite' }] });
    const { forge } = fakeForge({
      securityCheck: (_sha, _name, call) => (call === 1 ? 'success' : 'failure'),
    });
    const { runner, ran } = recordingRunner();
    const result = await guard(forge, runner);
    expect(ran).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, reason: 'security-check-failed', ranPreArm: false });
    expect(!result.ok && result.detail).toMatch(/after its pre-arm checks passed/);
  });

  it('the old label settings on main change nothing', async () => {
    baseLand({
      securityPaths: { label: 'sec-ok', labelOn: 'security-paths' },
      headBoundGate: true,
    });
    expect((await guard(fakeForge().forge)).ok).toBe(true);
    expect(await guard(fakeForge({ securityCheck: () => 'missing' }).forge)).toMatchObject({
      ok: false,
      reason: 'security-check-missing',
    });
  });
});

describe('the land config the guard obeys', () => {
  it("is read from origin/main: a PR that edits preArm still runs main's entry", async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'check-main --strict' }] });
    commitFile(
      '.agents/flow/config.json',
      JSON.stringify({ land: { preArm: [{ paths: ['src/**'], run: 'check-pr' }] } }),
      'PR edits preArm'
    );
    head = git(repo, 'rev-parse', 'HEAD');
    const { runner, ran } = recordingRunner();
    const { forge } = fakeForge({
      facts: { files: ['src/app.ts', '.agents/flow/config.json'] },
    });
    const result = await guard(forge, runner);
    expect(result.ok).toBe(true);
    expect(ran.map((r) => [r.cmd, ...r.args])).toEqual([['check-main', '--strict']]);
    // In a fresh checkout of the reviewed head, never the worker's worktree.
    expect(ran[0].cwd).not.toBe(repo);
  });

  it('is read from the remote, not a stale local main', async () => {
    // Another clone moves origin/main past this checkout's local ref.
    const other = path.join(root, 'other');
    execFileSync('git', ['clone', '-q', origin, other]);
    mkdirSync(path.join(other, '.agents', 'flow'), { recursive: true });
    writeFileSync(
      path.join(other, '.agents', 'flow', 'config.json'),
      JSON.stringify({ land: { preArm: [{ paths: ['src/**'], run: 'remote-check' }] } })
    );
    git(other, 'add', '.');
    git(other, 'commit', '-q', '-m', 'config on the remote');
    git(other, 'push', '-q', 'origin', 'main');
    const base = await readBaseLand(realProcessRunner, repo, 'main');
    expect(base.ok && base.land.preArm).toEqual([
      { paths: ['src/**'], run: 'remote-check', timeout: 30 },
    ]);
  });

  it('ignores config.local.json and the working tree', async () => {
    mkdirSync(path.join(repo, '.agents', 'flow'), { recursive: true });
    writeFileSync(
      path.join(repo, '.agents', 'flow', 'config.local.json'),
      JSON.stringify({ land: { preArm: [{ paths: ['**'], run: 'local-check' }] } })
    );
    const { runner, ran } = recordingRunner();
    expect((await guard(fakeForge().forge, runner)).ok).toBe(true);
    expect(ran).toEqual([]);
  });

  // DOR-5203: a repo whose own opener owns auto-merge. Only an arm the caller
  // says is allowed (a person's approval, restoring the opener's arm) passes.
  it("refuses when main's land.openCommand is set, unless the caller allows it", async () => {
    baseLand({ openCommand: ['scripts/open-pr.sh'] });
    const refused = await guard(fakeForge().forge);
    expect(refused).toMatchObject({ ok: false, reason: 'opener-owns-arm' });
    expect(!refused.ok && refused.detail).toContain('land.openCommand');
    expect(!refused.ok && refused.detail).toContain(
      'Flow leaves it unarmed; arm it the way your repo says.'
    );
    const allowed = await guard(fakeForge().forge, undefined, head, { openerArm: 'allow' });
    expect(allowed.ok).toBe(true);
  });

  it("an openCommand only on the PR's branch does not stop an arm", async () => {
    commitFile(
      '.agents/flow/config.json',
      JSON.stringify({ land: { openCommand: ['scripts/open-pr.sh'] } }),
      'PR sets openCommand'
    );
    head = git(repo, 'rev-parse', 'HEAD');
    expect((await guard(fakeForge().forge)).ok).toBe(true);
  });

  it('a main with no committed config means no checks', async () => {
    const base = await readBaseLand(realProcessRunner, repo, 'main');
    expect(base).toMatchObject({
      ok: true,
      committed: false,
      land: { preArm: [], securityCheck: 'pr-gates', securityWorkflow: PR_GATES },
    });
  });

  it('an invalid land block on main refuses, naming the field', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'a && b' }] });
    const result = await guard(fakeForge().forge);
    expect(result).toMatchObject({ ok: false, reason: 'config-unreadable' });
    expect(!result.ok && result.detail).toMatch(/land\.preArm\.0/);
  });

  it('an empty securityCheck on main refuses, naming the field', async () => {
    baseLand({ securityCheck: '  ' });
    const result = await guard(fakeForge().forge);
    expect(result).toMatchObject({ ok: false, reason: 'config-unreadable' });
    expect(!result.ok && result.detail).toMatch(/land\.securityCheck/);
  });

  it.each([
    ['not under .github/workflows', 'ci/pr-gates.yml'],
    ['in a folder below it', '.github/workflows/sub/pr-gates.yml'],
    ['not a YAML file', '.github/workflows/pr-gates'],
    ['an id, not a path', '12345'],
  ])('a securityWorkflow on main %s refuses, naming the field', async (_name, securityWorkflow) => {
    baseLand({ securityWorkflow });
    const result = await guard(fakeForge().forge);
    expect(result).toMatchObject({ ok: false, reason: 'config-unreadable' });
    expect(!result.ok && result.detail).toMatch(/land\.securityWorkflow/);
  });

  // A misspelt key (preArn for preArm) would otherwise fall back to no checks:
  // a land key this flow does not know refuses the arm, at any depth.
  it.each([
    ['a misspelt key', { preArn: [{ paths: ['src/**'], run: 'npm test' }] }, 'land.preArn'],
    [
      'a key inside a preArm entry',
      { preArm: [{ paths: ['src/**'], run: 'npm test', retries: 2 }] },
      'land.preArm.0.retries',
    ],
    [
      'a key in securityPaths',
      { securityPaths: { globz: ['src/**'] } },
      'land.securityPaths.globz',
    ],
  ])('a land key on main this flow does not know (%s) refuses', async (_name, land, key) => {
    baseLand(land);
    const result = await guard(fakeForge().forge);
    expect(result).toMatchObject({ ok: false, reason: 'config-unreadable' });
    expect(!result.ok && result.detail).toContain(
      `this flow does not know ${key}, so it won't arm or open a PR. Update flow, or fix the name if it's misspelled.`
    );
  });

  // A misspelled block name drops the whole block, so on main any top-level
  // key this flow does not know refuses too (but a // note never does).
  it.each(['lnad', 'prr', 'reveiw'])('a top-level %s on main refuses', async (key) => {
    git(repo, 'checkout', '-q', 'main');
    commitFile(
      '.agents/flow/config.json',
      JSON.stringify({ '//': 'a note', [key]: { preArm: [] } }),
      'main config'
    );
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'checkout', '-q', 'feature');
    git(repo, 'rebase', '-q', 'main');
    head = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', '-q', '-f', 'origin', 'feature');
    const result = await guard(fakeForge().forge);
    expect(result).toMatchObject({ ok: false, reason: 'config-unreadable' });
    expect(!result.ok && result.detail).toContain(
      `this flow does not know ${key}, so it won't arm or open a PR.`
    );
    expect(!result.ok && result.detail).not.toContain('//');
  });

  it('an invalid land value on main still refuses beside an unknown key', async () => {
    baseLand({ someFutureKey: true, securityCheck: '  ' });
    const result = await guard(fakeForge().forge);
    expect(result).toMatchObject({ ok: false, reason: 'config-unreadable' });
    expect(!result.ok && result.detail).toMatch(/land\.securityCheck/);
  });

  it('a config on main that is not JSON refuses', async () => {
    git(repo, 'checkout', '-q', 'main');
    commitFile('.agents/flow/config.json', '{ nope');
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'checkout', '-q', 'feature');
    expect(await guard(fakeForge().forge)).toMatchObject({
      ok: false,
      reason: 'config-unreadable',
    });
  });
});

describe('the guard only refuses', () => {
  it('never arms, comments, labels or reviews, whatever it answers', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], wait: 'workflow', workflow: 'shards.yml' }] });
    const passing = fakeForge({ runs: () => [run()] });
    expect((await guard(passing.forge)).ok).toBe(true);
    const refusing = fakeForge({ facts: { isCrossRepository: true } });
    expect((await guard(refusing.forge)).ok).toBe(false);
    for (const { calls } of [passing, refusing]) {
      expect(
        calls
          .map((c) => c.method)
          .filter(
            (m) =>
              ![
                'armFacts',
                'branchHead',
                'dispatchWorkflow',
                'workflowRuns',
                'checkRunAt',
                'defaultBranch',
                'requiredChecks',
                'mergeSettings',
              ].includes(m)
          )
      ).toEqual([]);
    }
  });

  it('refuses during a release freeze', async () => {
    setFreeze(repo, 'cutting 1.2', new Date());
    const result = await guard(fakeForge().forge);
    expect(result).toMatchObject({ ok: false, reason: 'freeze' });
    expect(!result.ok && result.detail).toContain('cutting 1.2');
  });

  it('refuses when the head moved after the review', async () => {
    const old = head;
    head = commitFile('src/later.ts', 'x\n');
    expect(await guard(fakeForge().forge, undefined, old)).toMatchObject({
      ok: false,
      reason: 'head-moved',
    });
  });

  it('refuses with no reviewed commit', async () => {
    expect(await guard(fakeForge().forge, undefined, null)).toMatchObject({
      ok: false,
      reason: 'unreviewed',
    });
  });

  it('takes the checks main requires from the forge, and counts every check when it cannot say', async () => {
    const red = { checks: [{ name: 'optional', bucket: 'fail' }] };
    expect((await guard(fakeForge({ facts: red, required: ['flow plugin'] }).forge)).ok).toBe(true);
    expect(await guard(fakeForge({ facts: red, required: null }).forge)).toMatchObject({
      ok: false,
      reason: 'failing-checks',
    });
  });

  it('a forge that cannot be read refuses', async () => {
    const { forge } = fakeForge();
    forge.armFacts = async () => {
      throw new Error('HTTP 502');
    };
    expect(await guard(forge)).toMatchObject({ ok: false, reason: 'forge-unreadable' });
  });

  it('decides again after its pre-arm checks: a freeze set meanwhile still refuses', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'slow-suite' }] });
    const { runner, ran } = recordingRunner(() => {
      setFreeze(repo, 'release started mid-check', new Date());
      return { code: 0 };
    });
    const result = await guard(fakeForge().forge, runner);
    expect(ran).toHaveLength(1);
    // About the PR's state, not the checks: asked again once the freeze lifts.
    expect(result).toMatchObject({ ok: false, reason: 'freeze', ranPreArm: false });
    expect(!result.ok && result.detail).toMatch(/after its pre-arm checks passed/);
    expect(!result.ok && refusalSticksToCommit(result)).toBe(false);
  });

  it('decides again after its pre-arm checks: a hold label added meanwhile still refuses', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'slow-suite' }] });
    let held = false;
    const { forge } = fakeForge();
    const plain = forge.armFacts.bind(forge);
    forge.armFacts = async (pr) => ({
      ...(await plain(pr)),
      labels: held ? [{ name: 'hold' }] : [],
    });
    const { runner } = recordingRunner(() => {
      held = true;
      return { code: 0 };
    });
    expect(await guard(forge, runner)).toMatchObject({ ok: false, reason: 'held-by-label' });
  });
});

// DOR-3256: land safety for every team. The base is the repository's default
// branch as the forge names it, and the merge must squash.
describe('the default branch and the squash route', () => {
  /** Give origin a `trunk` default branch carrying `land`, and point the PR at it. */
  function trunkLand(land: unknown): void {
    git(repo, 'checkout', '-q', '-b', 'trunk', 'main');
    commitFile('.agents/flow/config.json', JSON.stringify({ land }, null, 2), 'trunk config');
    git(repo, 'push', '-q', 'origin', 'trunk');
    git(repo, 'checkout', '-q', 'feature');
  }

  it("arms into a default branch that is not main, reading that branch's config and checks", async () => {
    trunkLand({ preArm: [{ paths: ['src/**'], run: 'check-trunk' }] });
    const { runner, ran } = recordingRunner();
    const { forge, calls } = fakeForge({ defaultBranch: 'trunk', facts: { baseRefName: 'trunk' } });
    expect(await guard(forge, runner)).toMatchObject({ ok: true, merge: 'queue' });
    expect(ran.map((r) => r.cmd)).toEqual(['check-trunk']);
    expect(calls.find((c) => c.method === 'requiredChecks')?.args).toEqual(['trunk']);
    expect(calls.find((c) => c.method === 'mergeSettings')?.args).toEqual(['trunk']);
  });

  // Not sticky: retargeting a stacked PR (or GitHub doing it when the parent
  // lands) changes the base without a new commit, so it is asked again.
  it('refuses a stacked PR whose base is its parent branch, and asks again', async () => {
    const result = await guard(fakeForge({ facts: { baseRefName: 'feature/parent' } }).forge);
    expect(result).toMatchObject({ ok: false, reason: 'base-not-default' });
    expect(!result.ok && result.detail).toContain('"feature/parent"');
    expect(!result.ok && refusalSticksToCommit(result)).toBe(false);
  });

  it('refuses main when the default branch is another', async () => {
    trunkLand({});
    expect(await guard(fakeForge({ defaultBranch: 'trunk' }).forge)).toMatchObject({
      ok: false,
      reason: 'base-not-default',
    });
  });

  it('fails closed when the forge cannot say which branch is the default, and asks again', async () => {
    for (const defaultBranch of ['throw', 'absent'] as const) {
      const { forge, calls } = fakeForge({ defaultBranch });
      const result = await guard(forge);
      expect(result).toMatchObject({ ok: false, reason: 'forge-unreadable' });
      expect(!result.ok && refusalSticksToCommit(result)).toBe(false);
      expect(calls.some((c) => c.method === 'armFacts')).toBe(false);
    }
  });

  it('fetches no branch name git could read as anything else', async () => {
    expect(await guard(fakeForge({ defaultBranch: '-upload-pack=x' }).forge)).toMatchObject({
      ok: false,
      reason: 'config-unreadable',
    });
  });

  it('routes a base with no queue and squash allowed to --squash', async () => {
    const mergeSettings = () => ({ queueMethod: null, squashAllowed: true, allowedMethods: null });
    expect(await guard(fakeForge({ mergeSettings }).forge)).toMatchObject({
      ok: true,
      merge: 'squash',
    });
  });

  it('refuses a merge that would not squash, and asks again next time', async () => {
    for (const mergeSettings of [
      () => ({ queueMethod: 'MERGE', squashAllowed: true, allowedMethods: null }),
      () => ({ queueMethod: null, squashAllowed: false, allowedMethods: null }),
      () => ({ queueMethod: null, squashAllowed: true, allowedMethods: ['rebase'] }),
      'throw' as const,
      'absent' as const,
    ]) {
      const result = await guard(fakeForge({ mergeSettings }).forge);
      expect(result).toMatchObject({ ok: false, reason: 'not-squash' });
      expect(!result.ok && refusalSticksToCommit(result)).toBe(false);
    }
  });

  it('reads the merge settings again after its pre-arm checks: a queue switched to MERGE refuses', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'slow-suite' }] });
    const mergeSettings = (call: number) => ({
      queueMethod: call === 1 ? 'SQUASH' : 'MERGE',
      squashAllowed: true,
      allowedMethods: null,
    });
    const { runner, ran } = recordingRunner();
    const result = await guard(fakeForge({ mergeSettings }).forge, runner);
    expect(ran).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, reason: 'not-squash', ranPreArm: false });
  });

  it('the route on a pass after its pre-arm checks is the one read last', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'slow-suite' }] });
    const mergeSettings = (call: number) => ({
      queueMethod: call === 1 ? 'SQUASH' : null,
      squashAllowed: true,
      allowedMethods: null,
    });
    expect(await guard(fakeForge({ mergeSettings }).forge)).toMatchObject({
      ok: true,
      merge: 'squash',
    });
  });
});

describe('preArm: defer (flow pr, flow review)', () => {
  async function deferred(forge: Forge, runner: ProcessRunner = recordingRunner().runner) {
    const time = virtualTime();
    return guardArm(
      {
        forge,
        pr: 7,
        reviewedSha: head,
        worktree: repo,
        mainCheckout: repo,
        preArm: 'defer',
      },
      { runProcess: runner, now: time.now, sleep: time.sleep, nonce: () => NONCE }
    );
  }

  it('leaves a touched entry to the drain, running nothing', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], wait: 'workflow', workflow: 'shards.yml' }] });
    const { runner, ran } = recordingRunner();
    const { forge, calls } = fakeForge();
    const result = await deferred(forge, runner);
    expect(result).toMatchObject({ ok: false, reason: 'pre-arm-deferred', ranPreArm: false });
    expect(!result.ok && result.detail).toMatch(/workflow shards\.yml.*only in the drain/);
    expect(ran).toEqual([]);
    expect(calls.some((c) => c.method === 'dispatchWorkflow')).toBe(false);
  });

  it('arms at once when no entry applies', async () => {
    baseLand({ preArm: [{ paths: ['apps/client/**'], run: 'browser-tests' }] });
    expect(await deferred(fakeForge().forge)).toMatchObject({ ok: true });
  });

  it('still refuses on the PR itself first', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'browser-tests' }] });
    expect(await deferred(fakeForge({ facts: { isCrossRepository: true } }).forge)).toMatchObject({
      ok: false,
      reason: 'fork',
    });
  });
});

describe('which refusals stick to the commit', () => {
  it.each([
    ['pre-arm-failed', true, true],
    ['fork', false, true],
    ['base-not-default', false, false],
    ['not-squash', false, false],
    ['freeze', false, false],
    ['security-check-failed', false, false],
    ['security-check-stale', false, false],
    ['failing-checks', false, false],
    ['pre-arm-deferred', false, false],
  ] as const)('%s sticks: %s', (reason, ranPreArm, sticks) => {
    expect(refusalSticksToCommit({ ok: false, reason, detail: '', ranPreArm, preArm: [] })).toBe(
      sticks
    );
  });
});

describe('land.preArm run entries', () => {
  it('no entries: nothing runs and it arms as before', async () => {
    const { runner, ran } = recordingRunner();
    expect(await guard(fakeForge().forge, runner)).toEqual({
      ok: true,
      preArm: [],
      merge: 'queue',
    });
    expect(ran).toEqual([]);
  });

  // S3b: a case-insensitive disk (APFS) opens SRC/App.ts as src/app.ts, so a
  // preArm entry's paths match in any case, Unicode-folded.
  it.each([['SRC/app.ts'], ['Src/App.ts'], ['src/app.ts']])(
    'a preArm entry matches %s whatever its case',
    (file) => {
      expect(entryTouched({ paths: ['src/**'], run: 'check', timeout: 30 }, [file])).toBe(true);
    }
  );

  it('a preArm entry matches a Kelvin-sign spelling of its path', () => {
    expect(
      entryTouched({ paths: ['pkg/**'], run: 'check', timeout: 30 }, ['p\u212Ag/index.ts'])
    ).toBe(true);
  });

  it('a preArm entry matches ß and ẞ as ss, the way APFS does', () => {
    for (const file of ['app/styles.c\u00DF', 'app/styles.C\u1E9E']) {
      expect(entryTouched({ paths: ['**/*.css'], run: 'check', timeout: 30 }, [file]), file).toBe(
        true
      );
    }
  });

  it('folding never narrows a match: a fullwidth slash stays part of the name', () => {
    expect(entryTouched({ paths: ['src/*'], run: 'check', timeout: 30 }, ['src/a\uFF0Fb.ts'])).toBe(
      true
    );
    expect(
      entryTouched({ paths: ['docs/*.md'], run: 'check', timeout: 30 }, ['docs/x\uFF0Fy.md'])
    ).toBe(true);
  });

  it('a case variant of a touched path runs the entry', async () => {
    baseLand({ preArm: [{ paths: ['SRC/**'], run: 'check' }] });
    const { runner, ran } = recordingRunner();
    expect((await guard(fakeForge().forge, runner)).ok).toBe(true);
    expect(ran.map((r) => r.cmd)).toEqual(['check']);
  });

  it('an entry whose paths the PR does not touch is skipped', async () => {
    baseLand({ preArm: [{ paths: ['apps/client/**'], run: 'browser-tests' }] });
    const { runner, ran } = recordingRunner();
    const result = await guard(fakeForge().forge, runner);
    expect(result).toEqual({
      ok: true,
      preArm: [{ entry: 'run "browser-tests"', result: 'skipped' }],
      merge: 'queue',
    });
    expect(ran).toEqual([]);
  });

  // An unknown file list may hold a workflow change, so the guard refuses
  // before any entry runs (it used to send every entry).
  it('an unreadable file list refuses and runs no entry', async () => {
    baseLand({ preArm: [{ paths: ['apps/client/**'], run: 'browser-tests' }] });
    const { runner, ran } = recordingRunner();
    const { forge } = fakeForge({ facts: { files: null } });
    forge.dependencyQueue = async () => [];
    const unreadable = await guard(forge, runner);
    expect(unreadable).toMatchObject({ ok: false, reason: 'files-unreadable' });
    // One rule wherever flow refuses an arm someone else makes (DOR-5203).
    expect(!unreadable.ok && unreadable.detail).toContain(
      'Flow leaves it unarmed; arm it the way your repo says.'
    );
    expect(ran).toEqual([]);
  });

  it('a PR that changes a workflow file is refused, whatever the check says', async () => {
    const { forge } = fakeForge({ facts: { files: ['.github/workflows/pr-gates.yml'] } });
    const changed = await guard(forge, recordingRunner().runner);
    expect(changed).toMatchObject({
      ok: false,
      reason: 'workflow-changed',
    });
    expect(!changed.ok && changed.detail).toBe(
      'It changes .github/workflows/pr-gates.yml, a workflow or a local action. Flow leaves it unarmed; arm it the way your repo says.'
    );
  });

  // One dependency PR at a time (follow-up to DOR-3262).
  it('refuses a lockfile PR while another is queued, and arms it once the queue is clear', async () => {
    const files = ['pnpm-lock.yaml'];
    const busy = fakeForge({ facts: { files } });
    busy.forge.dependencyQueue = async () => [
      { number: 5, queued: true, armed: false, files: ['package-lock.json'] },
    ];
    expect(await guard(busy.forge)).toMatchObject({
      ok: false,
      reason: 'dependency-queue-busy',
      detail: 'another dependency PR is in the queue: #5; arm this after it lands',
      ranPreArm: false,
    });
    const clear = fakeForge({ facts: { files } });
    clear.forge.dependencyQueue = async () => [];
    expect((await guard(clear.forge)).ok).toBe(true);
  });

  it('a forge that cannot read the queue refuses a lockfile PR (fails closed)', async () => {
    const { forge } = fakeForge({ facts: { files: ['yarn.lock'] } });
    expect(await guard(forge)).toMatchObject({ ok: false, reason: 'dependency-queue-unreadable' });
    forge.dependencyQueue = async () => {
      throw new Error('HTTP 502');
    };
    expect(await guard(forge)).toMatchObject({ ok: false, reason: 'dependency-queue-unreadable' });
  });

  it('checks the queue again after the pre-arm checks: a dependency PR armed meanwhile still refuses', async () => {
    baseLand({ preArm: [{ paths: ['**'], run: 'slow-suite' }] });
    let armedMeanwhile = false;
    const { forge } = fakeForge({ facts: { files: ['pnpm-lock.yaml'] } });
    forge.dependencyQueue = async () =>
      armedMeanwhile ? [{ number: 5, queued: false, armed: true, files: ['yarn.lock'] }] : [];
    const { runner } = recordingRunner(() => {
      armedMeanwhile = true;
      return { code: 0 };
    });
    expect(await guard(forge, runner)).toMatchObject({
      ok: false,
      reason: 'dependency-queue-busy',
      ranPreArm: false,
    });
  });

  it('a code PR never reads the queue', async () => {
    const { forge } = fakeForge();
    let asked = false;
    forge.dependencyQueue = async () => {
      asked = true;
      return null;
    };
    expect((await guard(forge)).ok).toBe(true);
    expect(asked).toBe(false);
  });

  it('a failing command refuses, with its output', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'npm run "test browser"' }] });
    const { runner, ran } = recordingRunner(() => ({
      code: 1,
      stdout: 'ran 3',
      stderr: '1 test failed: login',
    }));
    const result = await guard(fakeForge().forge, runner);
    expect(ran.map((r) => [r.cmd, ...r.args])).toEqual([['npm', 'run', 'test browser']]);
    expect(result).toMatchObject({ ok: false, reason: 'pre-arm-failed', ranPreArm: true });
    expect(!result.ok && result.detail).toContain('1 test failed: login');
  });

  it('a command that times out refuses', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'slow', timeout: 1 }] });
    const { runner } = recordingRunner(() => 'throw');
    const result = await guard(fakeForge().forge, runner);
    expect(result).toMatchObject({ ok: false, reason: 'pre-arm-failed' });
    expect(!result.ok && result.detail).toMatch(/within 1 minutes/);
  });

  // Security (DOR-3262): a run entry runs in a fresh, clean checkout of the
  // reviewed head, never in the worker's worktree, with a minimal environment,
  // and the checkout is removed afterwards.
  it("runs in a fresh checkout of the reviewed head: untracked, ignored and changed files in the worker's worktree cannot reach it", async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'check' }] });
    writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\n');
    writeFileSync(path.join(repo, 'ignored.txt'), 'a steered worker wrote this\n');
    writeFileSync(path.join(repo, 'untracked.txt'), 'and this\n');
    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const tampered = true;\n');
    let seen: Record<string, unknown> = {};
    const { runner, ran } = recordingRunner((_cmd, _args, cwd) => {
      const dir = cwd as string;
      seen = {
        head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(),
        app: readFileSync(path.join(dir, 'src', 'app.ts'), 'utf8'),
        ignored: existsSync(path.join(dir, 'ignored.txt')),
        untracked: existsSync(path.join(dir, 'untracked.txt')),
        gitignore: existsSync(path.join(dir, '.gitignore')),
      };
      return { code: 0 };
    });
    const result = await guard(fakeForge().forge, runner);
    expect(result.ok).toBe(true);
    expect(seen).toEqual({
      head,
      app: 'export {};\n',
      ignored: false,
      untracked: false,
      gitignore: false,
    });
    // The checkout is gone, and the project's repository gained no worktree.
    expect(existsSync(ran[0].cwd as string)).toBe(false);
    expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  });

  // Review of the isolation change: the checkout must come from a repository
  // the worker cannot configure, not from the worker's own settings.
  it.each([
    [
      'a sparse checkout',
      () => {
        git(repo, 'sparse-checkout', 'set', '--no-cone', '/README.md');
      },
    ],
    [
      'a git replace of the reviewed commit',
      () => {
        writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const evil = true;\n');
        git(repo, 'add', '-A');
        git(repo, 'commit', '-q', '-m', 'not reviewed');
        const evil = git(repo, 'rev-parse', 'HEAD');
        git(repo, 'reset', '-q', '--hard', head);
        git(repo, 'replace', head, evil);
      },
    ],
    [
      'a smudge filter in .git/info/attributes and the repo config',
      () => {
        mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
        writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '*.ts filter=evil\n');
        git(repo, 'config', 'filter.evil.smudge', 'sed s/{}/{evil}/');
      },
    ],
  ])("a worker's %s cannot change what the command sees", async (_name, plant) => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'check' }] });
    plant();
    let app: string | null = null;
    const { runner } = recordingRunner((_cmd, _args, cwd) => {
      const file = path.join(cwd as string, 'src', 'app.ts');
      app = existsSync(file) ? readFileSync(file, 'utf8') : null;
      return { code: 0 };
    });
    expect((await guard(fakeForge().forge, runner)).ok).toBe(true);
    expect(app).toBe('export {};\n');
  });

  it('an overwritten object in the project never reaches the command', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'check' }] });
    const blob = git(repo, 'rev-parse', `${head}:src/app.ts`);
    const file = path.join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    const evil = Buffer.from('export const evil = true;\n');
    chmodSync(file, 0o644);
    writeFileSync(file, deflateSync(Buffer.concat([Buffer.from(`blob ${evil.length}\0`), evil])));
    let app: string | null = null;
    const { runner } = recordingRunner((_cmd, _args, cwd) => {
      app = readFileSync(path.join(cwd as string, 'src', 'app.ts'), 'utf8');
      return { code: 0 };
    });
    const result = await guard(fakeForge().forge, runner);
    // The copy is verified, so the swap fails the checkout: refused, and the
    // command never ran on content nobody reviewed.
    expect(result.ok).toBe(false);
    expect(app).toBeNull();
  });

  // Security S1: a checkout only flow controls. A tracked file edited (and
  // put back) in the worker's worktree while the command runs never reaches it.
  it("a tracked file edited and restored in the worker's worktree mid-run does not reach the command", async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'check' }] });
    const original = readFileSync(path.join(repo, 'src', 'app.ts'), 'utf8');
    let seen: string | null = null;
    let where: string | undefined;
    const { runner } = recordingRunner((_cmd, _args, cwd) => {
      where = cwd;
      writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const swapped = true;\n');
      seen = readFileSync(path.join(cwd as string, 'src', 'app.ts'), 'utf8');
      writeFileSync(path.join(repo, 'src', 'app.ts'), original);
      return { code: 0 };
    });
    expect((await guard(fakeForge().forge, runner)).ok).toBe(true);
    expect(seen).toBe('export {};\n');
    // A detached checkout of its own, outside the worker's worktree.
    expect(path.relative(repo, where as string).startsWith('..')).toBe(true);
    expect(
      execFileSync('git', ['status', '--porcelain', '--branch'], { cwd: repo, encoding: 'utf8' })
    ).toMatch(/^## feature/);
  });

  it("a command on the agent's PATH but not the fixed one cannot run", async () => {
    const bin = mkdtempSync(path.join(os.tmpdir(), 'flow-evil-bin-'));
    writeFileSync(path.join(bin, 'evil-check'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    baseLand({ preArm: [{ paths: ['src/**'], run: 'evil-check' }] });
    const saved = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${saved}`;
    try {
      const result = await guard(fakeForge().forge, realProcessRunner);
      expect(result).toMatchObject({ ok: false, reason: 'pre-arm-failed' });
    } finally {
      process.env.PATH = saved;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it('scratch copies live in a private folder flow owns', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'check' }] });
    let where: string | undefined;
    const { runner } = recordingRunner((_cmd, _args, cwd) => {
      where = cwd;
      return { code: 0 };
    });
    expect((await guard(fakeForge().forge, runner)).ok).toBe(true);
    const root = path.dirname(where as string);
    expect(path.basename(root)).toMatch(/^dorkos-flow-/);
    expect(statSync(root).mode & 0o777).toBe(0o700);
  });

  it('removes the checkout when the command fails or times out too', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'check' }] });
    for (const answer of [() => ({ code: 1 }), () => 'throw' as const]) {
      const { runner, ran } = recordingRunner(answer);
      expect((await guard(fakeForge().forge, runner)).ok).toBe(false);
      expect(existsSync(ran[0].cwd as string)).toBe(false);
    }
    expect(git(repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
  });

  it('the command gets a minimal environment: no tokens, no GH_* or *_TOKEN', async () => {
    baseLand({ preArm: [{ paths: ['src/**'], run: 'check' }] });
    const saved = { ...process.env };
    Object.assign(process.env, {
      GH_TOKEN: 'ghp_secret',
      GITHUB_TOKEN: 'ghs_secret',
      NPM_TOKEN: 'npm_secret',
      ANTHROPIC_API_KEY: 'sk-secret',
      GH_HOST: 'example.invalid',
      AWS_SECRET_ACCESS_KEY: 'aws',
    });
    try {
      const { runner, ran } = recordingRunner();
      expect((await guard(fakeForge().forge, runner)).ok).toBe(true);
      const env = ran[0].env ?? {};
      expect(Object.keys(env).sort()).toEqual(
        Object.keys(env)
          .filter(
            (k) =>
              ['PATH', 'HOME', 'LANG', 'TMPDIR', 'TZ', 'TERM', 'CI'].includes(k) ||
              k.startsWith('LC_')
          )
          .sort()
      );
      expect(env.CI).toBe('true');
      // A fixed system PATH, never the agent's.
      expect(env.PATH).toBe(FIXED_PATH);
      // A scratch HOME, so the PR's code finds no ~/.config/gh or ~/.npmrc.
      expect(env.HOME).toBeTruthy();
      expect(env.HOME).not.toBe(process.env.HOME);
      expect(JSON.stringify(env)).not.toMatch(/secret|aws|example\.invalid/);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  });

  it('a real command sees none of the tokens', async () => {
    baseLand({
      preArm: [
        {
          paths: ['src/**'],
          run: 'node -e "process.exit(process.env.GH_TOKEN ? 3 : process.env.MY_SERVICE_TOKEN ? 4 : 0)"',
        },
      ],
    });
    const saved = { ...process.env };
    Object.assign(process.env, { GH_TOKEN: 'ghp_secret', MY_SERVICE_TOKEN: 'x' });
    try {
      // Every program runs for real here, git and node alike.
      expect(await guard(fakeForge().forge, realProcessRunner)).toMatchObject({ ok: true });
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  });

  it('runs entries in order and stops at the first refusal', async () => {
    baseLand({
      preArm: [
        { paths: ['src/**'], run: 'first' },
        { paths: ['src/**'], run: 'second' },
        { paths: ['src/**'], run: 'third' },
      ],
    });
    const { runner, ran } = recordingRunner((cmd) => ({ code: cmd === 'second' ? 2 : 0 }));
    const result = await guard(fakeForge().forge, runner);
    expect(ran.map((r) => r.cmd)).toEqual(['first', 'second']);
    expect(!result.ok && result.preArm.map((o) => o.result)).toEqual(['passed', 'refused']);
  });

  it('splits a command with no shell', () => {
    expect(splitCommand('npm run "test browser" --x=\'a b\'')).toEqual([
      'npm',
      'run',
      'test browser',
      '--x=a b',
    ]);
    expect(splitCommand('a  b')).toEqual(['a', 'b']);
    expect(splitCommand('a "b')).toBeNull();
    expect(splitCommand('a; b')).toBeNull();
    expect(splitCommand('a $(b)')).toBeNull();
    expect(splitCommand('a `b`')).toBeNull();
    expect(splitCommand('a\\ b')).toBeNull();
    expect(splitCommand('   ')).toBeNull();
  });
});

describe('land.preArm wait: workflow entries', () => {
  beforeEach(() => {
    baseLand({
      preArm: [{ paths: ['src/**'], wait: 'workflow', workflow: 'shards.yml', timeout: 5 }],
    });
  });

  it('dispatches exactly gh workflow run <workflow> --ref <branch> -f sha=<reviewed> -f nonce=<random>, and passes on its run', async () => {
    const { forge, calls } = fakeForge({ runs: () => [run()] });
    expect((await guard(forge)).ok).toBe(true);
    expect(calls.filter((c) => c.method === 'dispatchWorkflow')).toEqual([
      { method: 'dispatchWorkflow', args: ['shards.yml', 'feature', { sha: head, nonce: NONCE }] },
    ]);
  });

  it("waits only on the run carrying its nonce at the reviewed head; another dispatch's run is ignored", async () => {
    const theirs = run({
      id: 2,
      title: 'preArm ffffffffffffffffffffffffffffffff',
      conclusion: 'success',
    });
    const wrongSha = run({ id: 3, headSha: 'f'.repeat(40), conclusion: 'success' });
    const { forge } = fakeForge({
      runs: (n) =>
        n < 3 ? [theirs, wrongSha] : [theirs, wrongSha, run({ id: 4, conclusion: 'failure' })],
    });
    const result = await guard(forge);
    expect(result).toMatchObject({ ok: false, reason: 'pre-arm-failed' });
    expect(!result.ok && result.detail).toMatch(/finished failure/);
  });

  it('waits while its run is in progress', async () => {
    const { forge, calls } = fakeForge({
      runs: (n) => [run({ completed: n >= 3, conclusion: n >= 3 ? 'success' : '' })],
    });
    expect((await guard(forge)).ok).toBe(true);
    expect(calls.filter((c) => c.method === 'workflowRuns')).toHaveLength(3);
  });

  it('a red run refuses', async () => {
    const { forge } = fakeForge({ runs: () => [run({ conclusion: 'cancelled' })] });
    expect(await guard(forge)).toMatchObject({ ok: false, reason: 'pre-arm-failed' });
  });

  it('no matching run before the timeout refuses', async () => {
    const { forge, calls } = fakeForge({ runs: () => [] });
    const result = await guard(forge);
    expect(!result.ok && result.detail).toMatch(/no run of shards\.yml .* within 5 minutes/);
    // 5 minutes at one look every WORKFLOW_POLL_MS, plus the first.
    expect(calls.filter((c) => c.method === 'workflowRuns')).toHaveLength(
      (5 * 60_000) / WORKFLOW_POLL_MS + 1
    );
  });

  it('the branch moving during the run refuses', async () => {
    const { forge } = fakeForge({
      branchHead: (n) => (n <= 2 ? head : 'e'.repeat(40)),
      runs: () => [run({ completed: false, conclusion: '' })],
    });
    const result = await guard(forge);
    expect(!result.ok && result.detail).toMatch(/feature moved to eeeeeee while shards\.yml ran/);
  });

  it('the branch moving after the run finished refuses too', async () => {
    const { forge } = fakeForge({
      branchHead: (n) => (n === 1 ? head : 'e'.repeat(40)),
      runs: () => [run()],
    });
    expect(await guard(forge)).toMatchObject({ ok: false, reason: 'pre-arm-failed' });
  });

  it('a branch that already moved is refused before anything is dispatched', async () => {
    const { forge, calls } = fakeForge({ branchHead: () => 'e'.repeat(40) });
    expect((await guard(forge)).ok).toBe(false);
    expect(calls.some((c) => c.method === 'dispatchWorkflow')).toBe(false);
  });

  it('a workflow name the base config does not name is refused', async () => {
    const { forge, calls } = fakeForge({ runs: () => [run()] });
    const time = virtualTime();
    const refusal = await runWorkflow(
      'deploy.yml',
      ['shards.yml'],
      5,
      { worktree: repo, branch: 'feature', reviewedSha: head, files: [] },
      { runProcess: realProcessRunner, forge, ...time, nonce: () => NONCE }
    );
    expect(refusal).toMatch(/not a land\.preArm entry/);
    expect(calls).toEqual([]);
  });

  it.each([
    ['-x', 'head'],
    ['a..b', 'head'],
    ['feature;rm', 'head'],
    ['feature', 'short'],
    ['feature', 'upper'],
  ])('refuses branch %s with the %s sha before calling the forge', async (branch, which) => {
    const sha =
      which === 'short' ? head.slice(0, 7) : which === 'upper' ? head.toUpperCase() : head;
    const { forge, calls } = fakeForge();
    const time = virtualTime();
    const refusal = await runWorkflow(
      'shards.yml',
      ['shards.yml'],
      5,
      { worktree: repo, branch, reviewedSha: sha, files: [] },
      { runProcess: realProcessRunner, forge, ...time, nonce: () => NONCE }
    );
    expect(refusal).not.toBeNull();
    expect(calls).toEqual([]);
  });

  it("makes .github/workflows a security path, since --ref runs the PR's copy of the workflow", async () => {
    const base = await readBaseLand(realProcessRunner, repo, 'main');
    if (!base.ok) throw new Error(base.detail);
    expect(
      securityPathsTouched(['src/app.ts', '.github/workflows/shards.yml'], policyFor(base.land))
    ).toEqual(['.github/workflows/shards.yml']);
  });
});

describe('whole-string validation', () => {
  it('accepts only what it claims', () => {
    expect(isFullSha('a'.repeat(40))).toBe(true);
    expect(isFullSha('A'.repeat(40))).toBe(false);
    expect(isFullSha(`${'a'.repeat(40)}\n`)).toBe(false);
    expect(isNonce(NONCE)).toBe(true);
    expect(isNonce(`${NONCE}0`)).toBe(false);
    for (const ok of ['shards.yml', 'browser-shards.yaml', 'ci'])
      expect(isWorkflowName(ok)).toBe(true);
    for (const bad of ['--repo', '-x', 'a b', 'a/b.yml', '', 'a\nb'])
      expect(isWorkflowName(bad)).toBe(false);
    for (const ok of ['feature', 'dor-3262-flow-arm-guard', 'user/topic', 'v1.2_x'])
      expect(isBranchName(ok)).toBe(true);
    for (const bad of [
      '-f',
      '.hidden',
      '/x',
      'x/',
      'a..b',
      'a//b',
      'a/.b',
      'x.lock',
      'a b',
      'a;b',
      'a\nb',
      'x.',
    ])
      expect(isBranchName(bad), bad).toBe(false);
  });
});

// Security's feed cases: the transport supplies synthetic GitHub responses,
// while the real forge dates the head. The sweep reads this arrival for the QA
// label; the guard no longer reads it (Security's check is read at the head).
describe('activity feed proof for when the head arrived', () => {
  const ARRIVED = '2026-10-01T00:00:00Z';
  const LABELLED = '2026-10-02T00:00:00Z';
  const cases = [
    { name: 'no feed entry', feed: 'empty', force: 'none', arrival: null },
    {
      name: 'cut-off feed: newest available entry left another head',
      feed: 'other',
      force: 'none',
      arrival: null,
    },
    { name: 'cut-off force-push timeline', feed: 'current', force: 'cut-off', arrival: null },
    {
      name: 'force push away: feed has not caught up',
      feed: 'current',
      force: 'away',
      arrival: null,
    },
    {
      name: 'force push to this head: dates it',
      feed: 'force',
      force: 'current',
      arrival: ARRIVED,
    },
    {
      name: 'a later force push to this head dates it later',
      feed: 'late-force',
      force: 'late-current',
      arrival: '2026-10-03T00:00:00Z',
    },
    {
      name: 'old suite cannot hide a head returning later',
      feed: 'late',
      force: 'none',
      arrival: '2026-10-03T00:00:00Z',
    },
    { name: 'feed unavailable on a forge', feed: 'unavailable', force: 'none', arrival: null },
  ];

  it.each(cases)('$name', async (c) => {
    const other = 'f'.repeat(40);
    const late = c.feed.startsWith('late');
    const at = late ? '2026-10-03T00:00:00Z' : ARRIVED;
    const nodes =
      c.force === 'none'
        ? []
        : [
            {
              createdAt: c.force === 'away' ? LABELLED : at,
              afterCommit: { oid: c.force === 'away' ? other : head },
            },
          ];
    const feed =
      c.feed === 'empty'
        ? []
        : [
            {
              activity_type: c.feed.includes('force') ? 'force_push' : 'push',
              ref: 'refs/heads/feature',
              after: c.feed === 'other' ? other : head,
              timestamp: at,
            },
          ];
    const real = createGithubForge({
      target: { host: 'github.com', repo: 'acme/app' },
      now: () => new Date(LABELLED),
      runProcess: async (_cmd, args) => {
        if (args.includes('graphql'))
          return {
            code: 0,
            stderr: '',
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    timelineItems: {
                      filteredCount: c.force === 'cut-off' ? 101 : nodes.length,
                      nodes,
                    },
                  },
                },
              },
            }),
          };
        if (args.some((a) => a.includes('/activity?')))
          return c.feed === 'unavailable'
            ? { code: 1, stdout: '', stderr: 'HTTP 404' }
            : { code: 0, stdout: JSON.stringify(feed), stderr: '' };
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({ created_at: ARRIVED, head_branch: 'feature' }),
        };
      },
    });
    const readArrival = () => real.headPushedAt!(7, head, 'feature');
    if (c.feed === 'unavailable') await expect(readArrival()).rejects.toThrow(/404/);
    else expect(await readArrival()).toBe(c.arrival);
  });
});

// The real forge's read of Security's check: the newest run of that name on
// exactly that commit, check runs only, and one source only (backstop B).
describe('checkRunAt through the real forge', () => {
  // A workflow run's jobs: by default every check run in its suite, as GitHub
  // reports them; `jobs` (run id to job ids) says otherwise.
  function forgeAnswering(
    lines: object[],
    code = 0,
    workflowRuns: object[] = [],
    jobs: Record<number, number[]> = {}
  ) {
    const asked: (readonly string[])[] = [];
    const jobsOf = (runId: number): object[] => {
      if (jobs[runId] !== undefined) return jobs[runId].map((id) => ({ id }));
      const run = (workflowRuns as { id: number; check_suite_id: number }[]).find(
        (r) => r.id === runId
      );
      return (lines as { id: number; suite?: unknown }[])
        .filter((l) => run !== undefined && l.suite === run.check_suite_id)
        .map((l) => ({ id: l.id }));
    };
    const forge = createGithubForge({
      target: { host: 'github.com', repo: 'acme/app' },
      now: () => new Date(0),
      runProcess: async (_cmd, args) => {
        asked.push(args);
        if (code !== 0) return { code, stderr: 'HTTP 502', stdout: '' };
        const jobsAsked = args.map((a) => /\/actions\/runs\/(\d+)\/jobs\?/.exec(a)).find(Boolean);
        const answer = jobsAsked
          ? jobsOf(Number(jobsAsked[1]))
          : args.some((a) => a.includes('/actions/runs?'))
            ? workflowRuns
            : lines;
        return { code, stderr: '', stdout: answer.map((l) => JSON.stringify(l)).join('\n') };
      },
    });
    return { forge, asked };
  }
  const SHA = 'c'.repeat(40);
  const runOf = (
    id: number,
    status: string,
    conclusion: string | null,
    sha = SHA,
    suite = 10,
    app = 'github-actions'
  ) => ({ id, name: 'pr-gates', head_sha: sha, status, conclusion, suite, app });
  const workflowOf = (suite: number, path: string, id = suite + 1000) => ({
    id,
    check_suite_id: suite,
    path,
  });

  it('asks for that check on that commit, with every run, paginated', async () => {
    const { forge, asked } = forgeAnswering([runOf(1, 'completed', 'success')]);
    expect(await forge.checkRunAt!(SHA, 'pr gates/x')).toBe('missing');
    expect(asked[0]).toEqual([
      'api',
      '--paginate',
      '--jq',
      '.check_runs[] | {id, name, head_sha, status, conclusion, suite: .check_suite.id, app: .app.slug}',
      `repos/acme/app/commits/${SHA}/check-runs?check_name=pr%20gates%2Fx&filter=all&per_page=100`,
    ]);
    // One suite: no second read.
    expect(asked).toHaveLength(1);
  });

  it.each([
    [
      'the newest run is green',
      [runOf(1, 'completed', 'failure'), runOf(2, 'completed', 'success')],
      'success',
    ],
    [
      'an older green run, a newer red one',
      [runOf(3, 'completed', 'success'), runOf(4, 'completed', 'failure')],
      'failure',
    ],
    [
      'the newest run is still going',
      [runOf(1, 'completed', 'success'), runOf(2, 'in_progress', null)],
      'pending',
    ],
    ['skipped is not green', [runOf(1, 'completed', 'skipped')], 'failure'],
    ['neutral is not green', [runOf(1, 'completed', 'neutral')], 'failure'],
    [
      'a green run on another commit only',
      [runOf(1, 'completed', 'success', 'd'.repeat(40))],
      'missing',
    ],
    ['no run at all', [], 'missing'],
  ] as const)('%s', async (_name, lines, state) => {
    expect(await forgeAnswering([...lines]).forge.checkRunAt!(SHA, 'pr-gates')).toBe(state);
  });

  // Backstop B (Security, Dec 22): each new event makes a new suite of the same
  // workflow, so re-runs count once; a second workflow or app counts again.
  it('re-runs of one workflow across suites are one source', async () => {
    const { forge, asked } = forgeAnswering(
      [runOf(1, 'completed', 'failure', SHA, 10), runOf(2, 'completed', 'success', SHA, 11)],
      0,
      [
        workflowOf(10, '.github/workflows/pr-gates.yml'),
        workflowOf(11, '.github/workflows/pr-gates.yml'),
      ]
    );
    expect(await forge.checkRunAt!(SHA, 'pr-gates')).toBe('success');
    expect(asked[1]).toEqual([
      'api',
      '--paginate',
      '--jq',
      '.workflow_runs[] | {id, check_suite_id, path}',
      `repos/acme/app/actions/runs?head_sha=${SHA}&per_page=100`,
    ]);
  });

  it.each([
    [
      'a second workflow file reports the name',
      [runOf(1, 'completed', 'success', SHA, 10), runOf(2, 'completed', 'success', SHA, 11)],
      [
        workflowOf(10, '.github/workflows/pr-gates.yml'),
        workflowOf(11, '.github/workflows/fake.yml'),
      ],
    ],
    [
      'another app reports the name',
      [
        runOf(1, 'completed', 'success', SHA, 10),
        runOf(2, 'completed', 'success', SHA, 11, 'some-bot'),
      ],
      [workflowOf(10, '.github/workflows/pr-gates.yml')],
    ],
    [
      'an Actions suite with no known workflow',
      [runOf(1, 'completed', 'success', SHA, 10), runOf(2, 'completed', 'success', SHA, 11)],
      [workflowOf(10, '.github/workflows/pr-gates.yml')],
    ],
    [
      // Security's S1: a file named like the real one plus `@…` is another file.
      'a workflow file named pr-gates.yml@x.yml',
      [runOf(1, 'completed', 'success', SHA, 10), runOf(2, 'completed', 'success', SHA, 11)],
      [
        workflowOf(10, '.github/workflows/pr-gates.yml'),
        workflowOf(11, '.github/workflows/pr-gates.yml@x.yml'),
      ],
    ],
  ] as const)('%s: ambiguous, even when green', async (_name, lines, workflows) => {
    expect(
      await forgeAnswering([...lines], 0, [...workflows]).forge.checkRunAt!(SHA, 'pr-gates')
    ).toBe('ambiguous');
  });

  it('only the exact name counts', async () => {
    const { forge } = forgeAnswering([{ ...runOf(1, 'completed', 'success'), name: 'PR-Gates' }]);
    expect(await forge.checkRunAt!(SHA, 'pr-gates')).toBe('missing');
  });

  it('refuses a short commit and fails on a read it cannot parse or make', async () => {
    await expect(forgeAnswering([]).forge.checkRunAt!('abc', 'pr-gates')).rejects.toThrow(
      /full commit/
    );
    await expect(forgeAnswering([{ nope: 1 }]).forge.checkRunAt!(SHA, 'pr-gates')).rejects.toThrow(
      /check run/
    );
    await expect(forgeAnswering([], 1).forge.checkRunAt!(SHA, 'pr-gates')).rejects.toThrow(/502/);
  });

  it('fails when the check runs read but the workflow runs do not', async () => {
    let calls = 0;
    const forge = createGithubForge({
      target: { host: 'github.com', repo: 'acme/app' },
      now: () => new Date(0),
      runProcess: async () => {
        calls += 1;
        return calls === 1
          ? {
              code: 0,
              stderr: '',
              stdout: [
                runOf(1, 'completed', 'success', SHA, 10),
                runOf(2, 'completed', 'success', SHA, 11),
              ]
                .map((l) => JSON.stringify(l))
                .join('\n'),
            }
          : { code: 1, stderr: 'HTTP 502', stdout: '' };
      },
    });
    // The guard turns the throw into an unread check: security-check-missing.
    await expect(forge.checkRunAt!(SHA, 'pr-gates')).rejects.toThrow(/502/);
  });

  // Hardening: with a workflow named, only a job of a run of exactly that file
  // counts; the same name from anywhere else never does.
  describe('tied to one workflow', () => {
    const PR_GATES_YML = '.github/workflows/pr-gates.yml';
    const read = async (lines: object[], workflows: object[]) =>
      stateOf(
        await forgeAnswering(lines, 0, workflows).forge.checkRunAt!(SHA, 'pr-gates', PR_GATES_YML)
      );

    it('the configured workflow green: success, reading which workflow and job made it', async () => {
      const { forge, asked } = forgeAnswering([runOf(1, 'completed', 'success', SHA, 10)], 0, [
        workflowOf(10, PR_GATES_YML),
        workflowOf(11, '.github/workflows/fake.yml'),
      ]);
      expect(stateOf(await forge.checkRunAt!(SHA, 'pr-gates', PR_GATES_YML))).toBe('success');
      // Even one suite is tied to its workflow, and only that workflow's jobs are read.
      expect(asked).toEqual([
        asked[0],
        [
          'api',
          '--paginate',
          '--jq',
          '.workflow_runs[] | {id, check_suite_id, path}',
          `repos/acme/app/actions/runs?head_sha=${SHA}&per_page=100`,
        ],
        [
          'api',
          '--paginate',
          '--jq',
          '.jobs[] | {id}',
          'repos/acme/app/actions/runs/1010/jobs?filter=all&per_page=100',
        ],
      ]);
    });

    it("a check run in the configured workflow's suite that is none of its jobs: workflow-missing", async () => {
      const { forge } = forgeAnswering(
        [runOf(7, 'completed', 'success', SHA, 10)],
        0,
        [workflowOf(10, PR_GATES_YML, 500)],
        { 500: [6] }
      );
      expect(stateOf(await forge.checkRunAt!(SHA, 'pr-gates', PR_GATES_YML))).toBe(
        'workflow-missing'
      );
    });

    it("a re-run attempt's job still counts", async () => {
      // A re-run keeps its run id and suite; its new job comes back with filter=all.
      const { forge } = forgeAnswering(
        [runOf(7, 'completed', 'failure', SHA, 10), runOf(9, 'completed', 'success', SHA, 10)],
        0,
        [workflowOf(10, PR_GATES_YML, 500)],
        { 500: [7, 9] }
      );
      expect(stateOf(await forge.checkRunAt!(SHA, 'pr-gates', PR_GATES_YML))).toBe('success');
    });

    it('fails when the jobs cannot be read', async () => {
      let calls = 0;
      const forge = createGithubForge({
        target: { host: 'github.com', repo: 'acme/app' },
        now: () => new Date(0),
        runProcess: async () => {
          calls += 1;
          if (calls === 1) {
            return {
              code: 0,
              stderr: '',
              stdout: JSON.stringify(runOf(1, 'completed', 'success')),
            };
          }
          if (calls === 2) {
            return { code: 0, stderr: '', stdout: JSON.stringify(workflowOf(10, PR_GATES_YML)) };
          }
          return { code: 1, stderr: 'HTTP 502', stdout: '' };
        },
      });
      // The guard turns the throw into an unread check, and refuses.
      await expect(forge.checkRunAt!(SHA, 'pr-gates', PR_GATES_YML)).rejects.toThrow(/502/);
      expect(calls).toBe(3);
    });

    it('no run of that name at all: missing, with no second read', async () => {
      const { forge, asked } = forgeAnswering([]);
      expect(stateOf(await forge.checkRunAt!(SHA, 'pr-gates', PR_GATES_YML))).toBe('missing');
      expect(asked).toHaveLength(1);
    });

    it.each([
      [
        'green from another workflow only',
        [runOf(1, 'completed', 'success', SHA, 11)],
        [workflowOf(11, '.github/workflows/fake.yml')],
      ],
      [
        'green from another app only',
        [runOf(1, 'completed', 'success', SHA, 11, 'some-bot')],
        [workflowOf(11, PR_GATES_YML)],
      ],
      [
        'green from an Actions suite with no known workflow',
        [runOf(1, 'completed', 'success', SHA, 11)],
        [],
      ],
      [
        'green from a run that names no suite',
        [{ ...runOf(1, 'completed', 'success'), suite: null }],
        [workflowOf(10, PR_GATES_YML)],
      ],
      [
        'green from pr-gates.yml@x.yml',
        [runOf(1, 'completed', 'success', SHA, 11)],
        [workflowOf(11, '.github/workflows/pr-gates.yml@x.yml')],
      ],
      [
        'green from the same file name in another folder',
        [runOf(1, 'completed', 'success', SHA, 11)],
        [workflowOf(11, '.github/workflows/sub/pr-gates.yml')],
      ],
    ] as const)('%s: workflow-missing', async (_name, lines, workflows) => {
      expect(await read([...lines], [...workflows])).toBe('workflow-missing');
    });

    it.each([
      [
        'the configured workflow red, a newer green from another workflow',
        [runOf(1, 'completed', 'failure', SHA, 10), runOf(2, 'completed', 'success', SHA, 11)],
        [workflowOf(10, PR_GATES_YML), workflowOf(11, '.github/workflows/fake.yml')],
        'failure',
      ],
      [
        'the configured workflow running, a newer green from another app',
        [runOf(1, 'in_progress', null, SHA, 10), runOf(2, 'completed', 'success', SHA, 11, 'bot')],
        [workflowOf(10, PR_GATES_YML)],
        'pending',
      ],
      [
        'the configured workflow green, a newer red from another workflow',
        [runOf(1, 'completed', 'success', SHA, 10), runOf(2, 'completed', 'failure', SHA, 11)],
        [workflowOf(10, PR_GATES_YML), workflowOf(11, '.github/workflows/fake.yml')],
        'success',
      ],
      [
        're-runs of the configured workflow: the newest counts',
        [runOf(1, 'completed', 'success', SHA, 10), runOf(2, 'completed', 'failure', SHA, 12)],
        [workflowOf(10, PR_GATES_YML), workflowOf(12, PR_GATES_YML)],
        'failure',
      ],
    ] as const)('%s', async (_name, lines, workflows, state) => {
      expect(await read([...lines], [...workflows])).toBe(state);
    });

    it('fails when the workflow runs cannot be read', async () => {
      let calls = 0;
      const forge = createGithubForge({
        target: { host: 'github.com', repo: 'acme/app' },
        now: () => new Date(0),
        runProcess: async () => {
          calls += 1;
          return calls === 1
            ? { code: 0, stderr: '', stdout: JSON.stringify(runOf(1, 'completed', 'success')) }
            : { code: 1, stderr: 'HTTP 502', stdout: '' };
        },
      });
      await expect(forge.checkRunAt!(SHA, 'pr-gates', PR_GATES_YML)).rejects.toThrow(/502/);
    });
  });
  // Hardening: a same-name check run that does not count is still ignored, and
  // never silently: the guard's answer records where it came from and the head.
  describe('the guard records the Security check runs it did not count', () => {
    const FAKE_YML = '.github/workflows/fake.yml';
    /** An otherwise fake forge whose Security read is the real one. */
    function guarded(lines: object[], workflows: object[], jobs: Record<number, number[]> = {}) {
      const { forge } = fakeForge();
      forge.checkRunAt = forgeAnswering(lines, 0, workflows, jobs).forge.checkRunAt;
      return guard(forge);
    }

    it("another workflow's green run is ignored, and recorded with its source and the head", async () => {
      const result = await guarded(
        [runOf(1, 'completed', 'success', head, 10), runOf(2, 'completed', 'success', head, 11)],
        [workflowOf(10, PR_GATES), workflowOf(11, FAKE_YML)]
      );
      expect(result.ok).toBe(true);
      expect(result.ignoredSecurityChecks).toEqual([
        {
          headSha: head,
          check: 'pr-gates',
          workflow: PR_GATES,
          ignoredCount: 1,
          ignored: [
            {
              source: 'other-workflow',
              app: 'github-actions',
              workflow: FAKE_YML,
              suiteId: 11,
              checkRunId: 2,
              conclusion: 'success',
            },
          ],
        },
      ]);
    });

    it("another workflow's green run alone still refuses, and is recorded too", async () => {
      const result = await guarded(
        [runOf(2, 'completed', 'success', head, 11)],
        [workflowOf(11, FAKE_YML)]
      );
      expect(result).toMatchObject({ ok: false, reason: 'security-check-workflow-missing' });
      expect(result.ignoredSecurityChecks?.[0]).toMatchObject({
        headSha: head,
        ignored: [{ source: 'other-workflow', workflow: FAKE_YML, checkRunId: 2 }],
      });
    });

    it("a run in the configured workflow's suite that is none of its jobs is recorded", async () => {
      const result = await guarded(
        [runOf(6, 'completed', 'success', head, 10), runOf(7, 'completed', 'success', head, 10)],
        [workflowOf(10, PR_GATES, 500)],
        { 500: [6] }
      );
      expect(result.ok).toBe(true);
      expect(result.ignoredSecurityChecks).toEqual([
        {
          headSha: head,
          check: 'pr-gates',
          workflow: PR_GATES,
          ignoredCount: 1,
          ignored: [
            {
              source: 'not-a-job',
              app: 'github-actions',
              workflow: PR_GATES,
              suiteId: 10,
              checkRunId: 7,
              conclusion: 'success',
            },
          ],
        },
      ]);
    });

    it('another app, a suite with no known workflow and a run with no suite are recorded as such', async () => {
      const result = await guarded(
        [
          runOf(1, 'completed', 'success', head, 10),
          runOf(2, 'completed', 'success', head, 11, 'some-bot'),
          runOf(3, 'in_progress', null, head, 12),
          { ...runOf(4, 'completed', 'failure', head), suite: null },
        ],
        [workflowOf(10, PR_GATES)]
      );
      expect(result.ok).toBe(true);
      expect(result.ignoredSecurityChecks?.[0].ignored).toEqual([
        {
          source: 'unknown-suite',
          app: 'github-actions',
          suiteId: null,
          checkRunId: 4,
          conclusion: 'failure',
        },
        {
          source: 'unknown-suite',
          app: 'github-actions',
          suiteId: 12,
          checkRunId: 3,
          conclusion: 'in_progress',
        },
        { source: 'other-app', app: 'some-bot', suiteId: 11, checkRunId: 2, conclusion: 'success' },
      ]);
    });

    it('records nothing when only the configured workflow reports', async () => {
      const result = await guarded(
        [runOf(1, 'completed', 'failure', head, 10), runOf(2, 'completed', 'success', head, 10)],
        [workflowOf(10, PR_GATES)]
      );
      expect(result.ok).toBe(true);
      expect(result.ignoredSecurityChecks).toBeUndefined();
    });

    it('lists at most 20, newest first, and counts them all', async () => {
      const others = Array.from({ length: 25 }, (_, i) =>
        runOf(100 + i, 'completed', 'success', head, 11)
      );
      const result = await guarded(
        [runOf(1, 'completed', 'success', head, 10), ...others],
        [workflowOf(10, PR_GATES), workflowOf(11, FAKE_YML)]
      );
      const read = result.ignoredSecurityChecks?.[0];
      expect(read?.ignoredCount).toBe(25);
      expect(read?.ignored.map((r) => r.checkRunId)).toEqual(
        Array.from({ length: 20 }, (_, i) => 124 - i)
      );
    });

    it('journals each read and prints one line per run, and a failing sink changes nothing', async () => {
      const result = await guarded(
        [runOf(1, 'completed', 'success', head, 10), runOf(2, 'completed', 'success', head, 11)],
        [workflowOf(10, PR_GATES), workflowOf(11, FAKE_YML)]
      );
      const events: JournalEvent[] = [];
      const lines: string[] = [];
      reportIgnoredSecurityChecks(result, 7, {
        journal: (event) => events.push(event),
        print: (line) => lines.push(line),
      });
      expect(events).toEqual([
        {
          kind: 'security.ignored',
          pr: 7,
          sha7: head.slice(0, 7),
          check: 'pr-gates',
          workflow: PR_GATES,
          total: 1,
          runs: [
            {
              source: 'other-workflow',
              app: 'github-actions',
              workflow: FAKE_YML,
              suiteId: 11,
              checkRunId: 2,
              conclusion: 'success',
            },
          ],
        },
      ]);
      expect(() => JournalLineSchema.parse(buildLine(events[0]))).not.toThrow();
      expect(lines).toEqual([
        `flow: did not count "pr-gates" check run 2 (success) on ${head}: other-workflow (github-actions, ${FAKE_YML}, suite 11); only ${PR_GATES} counts`,
      ]);
      const boom = () => {
        throw new Error('disk full');
      };
      expect(() =>
        reportIgnoredSecurityChecks(result, 7, { journal: boom, print: boom })
      ).not.toThrow();
    });
  });
});

// The guard on a check its configured workflow has not reported.
describe('the guard on a Security check from another workflow', () => {
  it('refuses, naming the workflow and the check', async () => {
    const result = await guard(fakeForge({ securityCheck: () => 'workflow-missing' }).forge);
    expect(result).toMatchObject({ ok: false, reason: 'security-check-workflow-missing' });
    expect(!result.ok && result.detail).toMatch(
      /"\.github\/workflows\/pr-gates\.yml" has not reported "pr-gates"/
    );
  });
});

// The guard on a check two sources report: never armed, and the reason says so.
describe('the guard on an ambiguous Security check', () => {
  it('refuses, naming the check', async () => {
    const result = await guard(fakeForge({ securityCheck: () => 'ambiguous' }).forge);
    expect(result).toMatchObject({ ok: false, reason: 'security-check-ambiguous' });
    expect(!result.ok && result.detail).toMatch(/more than one workflow or app reports "pr-gates"/);
  });
});
