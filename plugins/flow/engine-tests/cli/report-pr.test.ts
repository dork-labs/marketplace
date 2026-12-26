/**
 * `flow report` and `flow pr` (spec `flow-handoff-dispatch` §4.5, §4.6, task
 * 3.2): driven through `main` with the shipped verb table against a real temp
 * git project with a bare `origin`, a fake forge that records every call, and
 * the fake tracker. Only `git remote get-url origin` is answered by the test
 * (a GitHub address), so the forge resolves while every other git call is real.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ParsedArgs } from '../../scripts/cli/args.ts';
import {
  createVerbContext,
  realProcessRunner,
  type ProcessRunner,
} from '../../scripts/cli/context.ts';
import type { DrainState } from '../../scripts/drain/state.ts';
import { EXIT } from '../../scripts/errors.ts';
import type { FlowRun } from '../../scripts/flow-run.ts';
import { main } from '../../scripts/flow.ts';
import type { OpenPr } from '../../scripts/forge/open-prs.ts';
import type { CreatePrInput, Forge, ForgePr, ForgeTarget } from '../../scripts/forge/types.ts';
import { FakeTracker } from '../../scripts/tracker/fake.ts';
import { recordingGuard, refusal, type RecordingGuard } from '../fixtures/land/recording-guard.ts';
import { ACME_TEAM, AGENT_USER, item, makeProject, type WriteProject } from './write-harness.ts';

/** The plugin folder. */
const FLOW_ROOT = path.resolve(import.meta.dirname, '..', '..');

const TOKEN = '0123456789abcdef0123456789abcdef';
const TOKEN_HASH = createHash('sha256').update(TOKEN).digest('hex');

let project: WriteProject;
let origin: string;
/** The arm guard every run gets; a test swaps it to see a refusal. */
let armGuard: RecordingGuard | null;

/** Run git in the project with a fixed identity. */
function git(...args: string[]): string {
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
    { cwd: project.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
}

/** Commit an empty change and return the new HEAD. */
function commit(message: string): string {
  git('commit', '-q', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}

/** A fake forge recording its calls. */
function fakeForge(
  opts: { existing?: ForgePr | null; armed?: boolean; openPrs?: OpenPr[] | Error } = {}
) {
  const calls: { method: string; arg?: unknown }[] = [];
  const targets: ForgeTarget[] = [];
  const forge: Forge = {
    repo: 'acme/app',
    async branchHead() {
      return null;
    },
    async prForBranch(branch) {
      calls.push({ method: 'prForBranch', arg: branch });
      return opts.existing ?? null;
    },
    async createPr(input: CreatePrInput) {
      calls.push({ method: 'createPr', arg: input });
      return { number: 7, url: 'https://github.com/acme/app/pull/7', headSha: null };
    },
    async prStatus(pr) {
      calls.push({ method: 'prStatus', arg: pr });
      return {
        state: 'open',
        failing: [],
        armed: opts.armed ?? false,
        queued: false,
        headSha: 'x',
        base: 'main',
      };
    },
    async arm(pr, sha) {
      calls.push({ method: 'arm', arg: [pr, sha] });
    },
    async disarm(pr) {
      calls.push({ method: 'disarm', arg: pr });
    },
    async armFacts(): Promise<never> {
      throw new Error('the arm guard is injected in this test; nothing reads armFacts');
    },
    async openPrs() {
      const prs = opts.openPrs ?? [];
      if (prs instanceof Error) throw prs;
      return prs;
    },
    async comment(pr: number, body: string) {
      calls.push({ method: 'comment', arg: [pr, body] });
    },
    async dispatchWorkflow(): Promise<never> {
      throw new Error('the arm guard is injected in this test; nothing dispatches');
    },
    async workflowRuns() {
      return [];
    },
    async recentGroupFailures() {
      return [];
    },
    async review(pr, input) {
      calls.push({ method: 'review', arg: [pr, input] });
      return 'reviewed' as const;
    },
  };
  return { forge, calls, targets, factory: (t: ForgeTarget) => (targets.push(t), forge) };
}

/** `n` open PRs, oldest first, numbered from 100. */
function openPrs(n: number): OpenPr[] {
  return Array.from({ length: n }, (_, i) => ({
    number: 100 + i,
    title: `PR ${100 + i}`,
    url: `https://github.com/acme/app/pull/${100 + i}`,
    createdAt: `2026-09-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
    author: 'kai',
    headRefName: `other-${i}`,
    headSha: 'b'.repeat(40),
    baseRefName: 'main',
    isDraft: false,
    labels: [],
    armed: false,
  }));
}

/** What the arm guard reads about PR 7, touching `files`. */
function facts(files: string[]) {
  return {
    state: 'OPEN',
    isDraft: false,
    labels: [],
    reviewDecision: '',
    checks: [],
    headRefOid: 'x',
    headRefName: 'work',
    baseRefName: 'main',
    isCrossRepository: false,
    files,
  };
}

/** Real git, except `remote get-url origin` answers a GitHub address. */
const runner: ProcessRunner = async (cmd, args, opts) => {
  if (cmd === 'git' && args.join(' ') === 'remote get-url origin') {
    return { code: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '' };
  }
  return realProcessRunner(cmd, args, opts);
};

/** Run `flow <argv> --json` in the project. */
async function flow(
  argv: string[],
  forge = fakeForge(),
  tracker: FakeTracker = new FakeTracker({ team: ACME_TEAM, items: [claimedItem()] })
) {
  tracker.backlog.user ??= AGENT_USER;
  let out = '';
  let err = '';
  const code = await main([...argv, '--json'], {
    env: { FLOW_SESSION_ID: 'session-abcdef123456', CLAUDECODE: '1' },
    cwd: project.dir,
    now: () => new Date('2026-09-26T12:00:00.000Z'),
    stdout: { write: (c: string) => (out += c) },
    stderr: { write: (c: string) => (err += c) },
    createAdapter: async () => tracker.adapter,
    runProcess: runner,
    createForge: forge.factory,
    ...(armGuard === null ? {} : { armGuard: armGuard.guard }),
  });
  return { code, json: JSON.parse(out) as Record<string, unknown>, stderr: err, forge, tracker };
}

function claimedItem() {
  return item('ACME-12', {
    stateCategory: 'started',
    stateName: 'In Progress',
    labels: ['type/task', 'agent/claimed'],
    agentDisposition: 'claimed',
  });
}

function drain(overrides: Partial<DrainState> = {}): DrainState {
  return {
    v: 1,
    rev: 3,
    phase: 'working',
    worker: null,
    reviewer: null,
    pushedSha: null,
    reviewedSha: null,
    verdict: null,
    reviewRound: 0,
    pr: null,
    rearmedFor: null,
    nudges: 0,
    wakeAfter: null,
    handoffs: [],
    parkedReason: null,
    ...overrides,
  };
}

function reviewer(sha: string) {
  return {
    host: 'cli' as const,
    sessionId: 'rev-1',
    account: null,
    cwd: '/tmp/review',
    sha,
    worktree: '/tmp/review',
    tokenHash: TOKEN_HASH,
  };
}

/** Write the ACME-12 run with this drain and checkpoint, and the item's type when given. */
function writeRun(d: DrainState, checkpointSha?: string, type?: string): void {
  const run: FlowRun = {
    issueId: 'id-ACME-12',
    identifier: 'ACME-12',
    ...(type === undefined ? {} : { type }),
    sessionId: 'session-abcdef123456',
    worktreePath: project.dir,
    branch: 'work',
    stage: 'execute',
    status: 'running',
    attemptCount: 0,
    workerPid: -1,
    startedAt: '2026-09-26T10:00:00.000Z',
    host: 'cli',
    ...(checkpointSha ? { checkpointSha, checkpointAt: '2026-09-26T11:00:00.000Z' } : {}),
    drain: d,
  };
  project.writeRuns({ 'id-ACME-12': run });
}

function stored(): DrainState {
  return project.runs()['id-ACME-12'].drain as DrainState;
}

beforeEach(() => {
  armGuard = recordingGuard();
  project = makeProject();
  origin = `${project.dir}-origin.git`;
  execFileSync('git', ['init', '-q', '--bare', '-b', 'work', origin]);
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'work');
  git('fetch', '-q', 'origin');
  git('remote', 'set-head', 'origin', 'work');
});

afterEach(() => {
  project.cleanup();
  execFileSync('rm', ['-rf', origin]);
});

describe('flow report pushed', () => {
  // A commit that is not on origin is refused: the reviewer would review nothing.
  it('refuses an unpushed SHA', async () => {
    const sha = commit('local only');
    writeRun(drain(), sha);
    const r = await flow(['report', 'ACME-12', 'pushed']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('push first');
    expect(stored()).toMatchObject({ pushedSha: null, rev: 3 });
  });

  // A pushed commit with no checkpoint at it is refused, naming both checkpoint triggers.
  it('refuses a SHA without a checkpoint', async () => {
    const old = git('rev-parse', 'HEAD');
    commit('pushed');
    git('push', '-q', 'origin', 'work');
    writeRun(drain(), old);
    const r = await flow(['report', 'ACME-12', 'pushed']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('--trigger task');
    expect(r.stderr).toContain('--trigger fix');
    expect(stored().rev).toBe(3);
  });

  // A pushed, checkpointed commit is recorded and rev bumps by one.
  it('records the push and bumps rev', async () => {
    const sha = commit('pushed');
    git('push', '-q', 'origin', 'work');
    writeRun(drain(), sha);
    const r = await flow(['report', 'ACME-12', 'pushed']);
    expect(r.code).toBe(0);
    expect(stored()).toMatchObject({ pushedSha: sha, rev: 4 });
    expect(r.forge.calls).toEqual([]);
  });

  // DOR-3261: a drain worker hands a bug to review only with its proof test at the pushed commit.
  describe('for a bug (type signal on the run)', () => {
    /** Commit a proof test, push it, and write the red and green output. */
    function bugFix(): { base: string; sha: string } {
      const base = git('rev-parse', 'HEAD');
      mkdirSync(path.join(project.dir, 'tests'), { recursive: true });
      writeFileSync(path.join(project.dir, 'tests', 'fold.test.ts'), 'test("every fold");\n');
      git('add', 'tests/fold.test.ts');
      const sha = commit('proof test and fix');
      git('push', '-q', 'origin', 'work');
      writeFileSync(path.join(project.dir, 'red.txt'), 'FAIL 1');
      writeFileSync(path.join(project.dir, 'green.txt'), 'PASS 1');
      return { base, sha };
    }
    const record = (base: string) => [
      'proof',
      'ACME-12',
      '--tests',
      './tests/fold.test.ts',
      '--class',
      'every path comparison folds case',
      '--command',
      'npm test',
      '--red-file',
      'red.txt',
      '--green-file',
      'green.txt',
      '--base',
      base,
    ];

    it('refuses a bug with no proof, recording nothing', async () => {
      const { sha } = bugFix();
      writeRun(drain(), sha, 'signal');
      const r = await flow(['report', 'ACME-12', 'pushed']);
      expect(r.code).toBe(EXIT.precondition);
      expect(r.stderr).toContain('is a bug fix with no proof test');
      expect(stored()).toMatchObject({ pushedSha: null, rev: 3 });
    });

    it('records the push of a bug whose proof is at that commit', async () => {
      const { base, sha } = bugFix();
      writeRun(drain(), sha, 'signal');
      expect((await flow(record(base))).code).toBe(0);
      const r = await flow(['report', 'ACME-12', 'pushed']);
      expect(r.code).toBe(0);
      expect(stored()).toMatchObject({ pushedSha: sha, rev: 4 });
    });

    it('refuses once a later push moves past the proof', async () => {
      const { base } = bugFix();
      expect((await flow(record(base))).code).toBe(0);
      const later = commit('review fix');
      git('push', '-q', 'origin', 'work');
      writeRun(drain(), later, 'signal');
      const r = await flow(['report', 'ACME-12', 'pushed']);
      expect(r.code).toBe(EXIT.precondition);
      expect(r.stderr).toContain('record it again');
    });

    it('takes a waiver at the pushed commit in place of a proof, and says so', async () => {
      // Purpose: PM ruling — the drain's gate never dead-ends a worker either.
      const { sha } = bugFix();
      writeRun(drain(), sha, 'signal');
      expect((await flow(['proof', 'ACME-12', '--waive', 'no harness for this path'])).code).toBe(
        0
      );
      const r = await flow(['report', 'ACME-12', 'pushed']);
      expect(r.code).toBe(0);
      expect(r.json).toMatchObject({
        proof: { kind: 'waiver', reason: 'no harness for this path' },
      });
      expect(stored()).toMatchObject({ pushedSha: sha, rev: 4 });
    });

    it('does not count a waiver from an older commit after a new push', async () => {
      bugFix();
      expect((await flow(['proof', 'ACME-12', '--waive', 'no harness'])).code).toBe(0);
      const later = commit('review fix');
      git('push', '-q', 'origin', 'work');
      writeRun(drain(), later, 'signal');
      const r = await flow(['report', 'ACME-12', 'pushed']);
      expect(r.code).toBe(EXIT.precondition);
      expect(r.stderr).toContain('the waiver for ACME-12 was recorded at');
      expect(stored()).toMatchObject({ pushedSha: null, rev: 3 });
    });

    it('asks nothing of a task, or of a run claimed before the type was recorded', async () => {
      const { sha } = bugFix();
      writeRun(drain(), sha, 'task');
      expect((await flow(['report', 'ACME-12', 'pushed'])).code).toBe(0);
      writeRun(drain(), sha);
      expect((await flow(['report', 'ACME-12', 'pushed'])).code).toBe(0);
    });
  });

  // A push onto an armed PR disarms it, so unreviewed commits cannot merge.
  it('disarms an armed PR', async () => {
    const sha = commit('fix');
    git('push', '-q', 'origin', 'work');
    const pr = { repo: 'acme/app', number: 7, url: 'u', armed: true, disarmedForReview: false };
    writeRun(drain({ phase: 'watching', pr }), sha);
    const r = await flow(['report', 'ACME-12', 'pushed']);
    expect(r.code).toBe(0);
    expect(r.forge.calls).toEqual([{ method: 'disarm', arg: 7 }]);
    expect(r.forge.targets).toEqual([{ host: 'github.com', repo: 'acme/app' }]);
    expect(stored().pr).toMatchObject({ armed: false, disarmedForReview: true });
    expect(stored().rev).toBe(4);
  });
});

describe('flow report verdict', () => {
  let sha: string;
  beforeEach(() => {
    sha = commit('reviewed');
    git('push', '-q', 'origin', 'work');
  });

  // Without the token, or with the wrong one, no verdict is recorded (exit 5).
  it('refuses a missing or wrong token', async () => {
    writeRun(drain({ phase: 'reviewing', pushedSha: sha, reviewer: reviewer(sha) }), sha);
    for (const token of [[], ['--token', 'not-the-token']]) {
      const r = await flow(['report', 'ACME-12', 'verdict', '--sha', sha, ...token, '--clean']);
      expect(r.code).toBe(EXIT.precondition);
    }
    expect(stored()).toMatchObject({ verdict: null, rev: 3 });
  });

  // No reviewer slot means no token can match.
  it('refuses when no review is running', async () => {
    writeRun(drain({ phase: 'reviewing', pushedSha: sha }), sha);
    const r = await flow([
      'report',
      'ACME-12',
      'verdict',
      '--sha',
      sha,
      '--token',
      TOKEN,
      '--clean',
    ]);
    expect(r.code).toBe(EXIT.precondition);
  });

  // A verdict on an older push is stale: warned, exit 0, nothing written.
  it('ignores a stale verdict', async () => {
    const older = git('rev-parse', 'HEAD~1');
    writeRun(drain({ phase: 'reviewing', pushedSha: sha, reviewer: reviewer(older) }), sha);
    const before = readFileSync(path.join(project.dir, '.dork/flow/flow-state.json'), 'utf8');
    const r = await flow([
      'report',
      'ACME-12',
      'verdict',
      '--sha',
      older,
      '--token',
      TOKEN,
      '--clean',
    ]);
    expect(r.code).toBe(0);
    expect(r.json.stale).toBe(true);
    expect(r.stderr).toContain('stale');
    expect(readFileSync(path.join(project.dir, '.dork/flow/flow-state.json'), 'utf8')).toBe(before);
  });

  // A clean verdict records verdict, reviewedSha, the next round, and bumps rev.
  it('records a clean verdict', async () => {
    writeRun(drain({ phase: 'reviewing', pushedSha: sha, reviewer: reviewer(sha) }), sha);
    const r = await flow([
      'report',
      'ACME-12',
      'verdict',
      '--sha',
      sha,
      '--token',
      TOKEN,
      '--clean',
    ]);
    expect(r.code).toBe(0);
    expect(stored()).toMatchObject({ verdict: 'clean', reviewedSha: sha, reviewRound: 1, rev: 4 });
  });

  // --changes copies the findings into the worker's worktree under the round and short SHA.
  it('copies findings for --changes', async () => {
    writeRun(
      drain({ phase: 'reviewing', pushedSha: sha, reviewer: reviewer(sha), reviewRound: 1 }),
      sha
    );
    const findings = path.join(project.dir, 'findings.md');
    writeFileSync(findings, '1. Handle the empty case.\n');
    const r = await flow([
      'report',
      'ACME-12',
      'verdict',
      '--sha',
      sha,
      '--token',
      TOKEN,
      '--changes',
      '--findings-file',
      findings,
    ]);
    expect(r.code).toBe(0);
    const copy = path.join(project.dir, `.dork/flow/drain/reviews/2-${sha.slice(0, 7)}.md`);
    expect(readFileSync(copy, 'utf8')).toBe('1. Handle the empty case.\n');
    expect(stored()).toMatchObject({ verdict: 'changes', reviewRound: 2, rev: 4 });
  });
});

describe('flow report blocked', () => {
  // The question goes to the tracker as a signed comment with the needs-input label, and the run parks.
  it('posts, labels and parks', async () => {
    writeRun(drain());
    writeFileSync(path.join(project.dir, 'q.md'), 'Which export format?\n\nCSV or TSV.\n');
    const r = await flow(['report', 'ACME-12', 'blocked', '--question-file', 'q.md']);
    expect(r.code).toBe(0);
    expect(r.tracker.writes.map((c) => c.method)).toEqual(['comment', 'applyWorkState']);
    const [comment, write] = r.tracker.writes as unknown as [{ body: string }, { change: object }];
    expect(comment.body).toMatch(/^Which export format\?[\s\S]*<!-- agent:provenance \{.*\} -->$/);
    // It says plainly how the run resumes.
    expect(comment.body).toContain('Reply to this comment to resume');
    expect(write.change).toEqual({ agentLabel: 'agent/needs-input' });
    expect(stored()).toMatchObject({
      phase: 'parked',
      parkedReason: 'the worker asked a question: Which export format?',
      parkedAt: '2026-09-26T12:00:00.000Z',
      rev: 4,
    });
  });
  // Purpose: a question is the one park that waits on a person, and a reader
  // (the DorkOS panel) tells it from flow's own parks by `parkedFor`. Fails if
  // the blocked report stops recording it.
  it('records that the park waits on a person', async () => {
    writeRun(drain());
    writeFileSync(path.join(project.dir, 'q.md'), 'Which export format?\n');
    const r = await flow(['report', 'ACME-12', 'blocked', '--question-file', 'q.md']);
    expect(r.code).toBe(0);
    expect(stored()).toMatchObject({ phase: 'parked', parkedFor: 'person' });
  });
  // Purpose: asking the same question again after someone replied must post it
  // again, so the drain anchors the next answer on the new question and the old
  // reply does not resume the run. Fails if the dedupe checks the last 10
  // comments instead of only the latest one.
  it('re-asks the same question after a reply, and skips only an exact retry', async () => {
    writeRun(drain());
    writeFileSync(path.join(project.dir, 'q.md'), 'Which export format?\n');
    const tracker = new FakeTracker({
      team: ACME_TEAM,
      members: ['mira'],
      items: [claimedItem()],
    });
    const first = await flow(
      ['report', 'ACME-12', 'blocked', '--question-file', 'q.md'],
      undefined,
      tracker
    );
    expect(first.code).toBe(0);
    const asked = (tracker.backlog.comments?.['ACME-12'] ?? []).length;
    // A retry right away (the question is still the latest comment) posts nothing.
    writeRun(drain());
    await flow(['report', 'ACME-12', 'blocked', '--question-file', 'q.md'], undefined, tracker);
    expect(tracker.backlog.comments?.['ACME-12']).toHaveLength(asked);
    // After a team member replies, the same question is posted again.
    tracker.backlog.comments!['ACME-12']!.push({
      id: 'reply',
      author: 'mira',
      authorIsTrusted: false,
      body: 'CSV.',
      createdAt: '2026-09-26T12:01:00.000Z',
    });
    writeRun(drain());
    await flow(['report', 'ACME-12', 'blocked', '--question-file', 'q.md'], undefined, tracker);
    expect(tracker.backlog.comments?.['ACME-12']).toHaveLength(asked + 2);
  });
});

describe('flow pr', () => {
  let head: string;
  beforeEach(() => {
    head = commit('work');
    git('push', '-q', 'origin', 'work');
    writeFileSync(path.join(project.dir, 'body.md'), 'Adds CSV export.\n');
  });
  const args = ['pr', 'ACME-12', '--title', 'Export CSV', '--body-file', 'body.md'];

  // No verdict, or a CHANGES verdict, opens nothing.
  it('refuses without a clean verdict', async () => {
    for (const verdict of [null, 'changes'] as const) {
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict }), head);
      const r = await flow(args);
      expect(r.code).toBe(EXIT.precondition);
      expect(r.stderr).toContain('no CLEAN review');
      expect(r.forge.calls).toEqual([]);
    }
  });

  // A clean verdict on a commit that is no longer origin's head opens nothing.
  it('refuses when the head moved after the verdict', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    commit('after review');
    git('push', '-q', 'origin', 'work');
    const r = await flow(args);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.forge.calls).toEqual([]);
    expect(stored().pr).toBeNull();
  });

  // A clean verdict at the head opens the PR into origin's default branch, signed, and records it.
  it('opens and records the PR', async () => {
    writeRun(
      drain({ phase: 'pr-ready', pushedSha: head, reviewedSha: head, verdict: 'clean' }),
      head
    );
    const r = await flow(args);
    expect(r.code).toBe(0);
    const create = r.forge.calls.find((c) => c.method === 'createPr')?.arg as CreatePrInput;
    expect(create).toMatchObject({ head: 'work', base: 'work', title: 'Export CSV' });
    expect(create.body).toMatch(
      /^Adds CSV export\.\n\n<!-- agent:provenance \{"v":2,.*"chat":"dork:chat:session-"\}/
    );
    expect(create.body).not.toContain('"host"');
    expect(r.forge.calls.some((c) => c.method === 'arm')).toBe(false);
    expect(stored().pr).toEqual({
      repo: 'acme/app',
      number: 7,
      url: 'https://github.com/acme/app/pull/7',
      armed: false,
      disarmedForReview: false,
      openedBy: 'flow',
    });
    expect(stored().rev).toBe(4);
  });

  // --arm arms the new PR and records it armed.
  it('arms with --arm', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    const r = await flow([...args, '--arm']);
    expect(r.code).toBe(0);
    // Tied to the reviewed commit, the head it checked.
    expect(r.forge.calls.filter((c) => c.method === 'arm')).toEqual([
      { method: 'arm', arg: [7, head] },
    ]);
    expect(stored().pr?.armed).toBe(true);
  });

  // The open-PR cap (DOR-3341): at pr.maxOpen (8 by default) no new PR opens,
  // and the refusal names the PRs that hold the slots.
  it('refuses at the open-PR cap, naming the PRs holding the slots', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    const r = await flow(args, fakeForge({ openPrs: openPrs(8) }));
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toMatch(/8 pull requests are open, at the cap of 8/);
    expect(r.stderr).toMatch(/#100, #101, .*#107/);
    expect(r.forge.calls.some((c) => c.method === 'createPr')).toBe(false);
    expect(stored().pr).toBeNull();
  });

  it('an urgent (P0) item opens its PR at the cap', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    const urgent = new FakeTracker({ team: ACME_TEAM, items: [{ ...claimedItem(), priority: 1 }] });
    const r = await flow(args, fakeForge({ openPrs: openPrs(8) }), urgent);
    expect(r.code, r.stderr).toBe(0);
    expect(r.forge.calls.some((c) => c.method === 'createPr')).toBe(true);
  });

  it('an open-PR count that cannot be read refuses (fails closed)', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    const r = await flow(args, fakeForge({ openPrs: new Error('gh: HTTP 502') }));
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toMatch(/could not count the open pull requests \(gh: HTTP 502\)/);
    expect(r.forge.calls.some((c) => c.method === 'createPr')).toBe(false);
  });

  it('under the cap the PR opens and reports its review route', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    const r = await flow(args, fakeForge({ openPrs: openPrs(7) }));
    expect(r.code, r.stderr).toBe(0);
    // This fake cannot list the files, so the route is standard with Security on.
    expect(r.json.route).toMatchObject({ class: 'standard', steps: { security: true, qa: true } });
  });

  // A PR already open for the branch is recorded, not duplicated, and the verb exits 5 naming it.
  it('records an existing PR on a retry', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    const forge = fakeForge({
      existing: { number: 9, url: 'https://github.com/acme/app/pull/9', headSha: head },
      armed: true,
    });
    const r = await flow(args, forge);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('https://github.com/acme/app/pull/9');
    expect(forge.calls.some((c) => c.method === 'createPr')).toBe(false);
    expect(stored().pr).toMatchObject({ number: 9, armed: true });
    expect(stored().rev).toBe(4);
  });

  // The arm guard (DOR-3262) is asked about the reviewed commit before the arm.
  it('asks the arm guard about the reviewed commit before arming', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    const r = await flow([...args, '--arm']);
    expect(armGuard?.requests).toEqual([
      { forge: r.forge.forge, pr: 7, reviewedSha: head, worktree: project.dir, preArm: 'defer' },
    ]);
    expect(r.json.armRefused).toBeNull();
  });

  // A refusal leaves the PR open and unarmed, says why, and records it waiting
  // to re-arm so the drain asks again. It is not a failed `flow pr` (exit 0).
  it('opens the PR but does not arm it when the guard refuses', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    armGuard = recordingGuard(() => refusal('security-check-failed'));
    const r = await flow([...args, '--arm']);
    expect(r.code).toBe(0);
    expect(r.forge.calls.some((c) => c.method === 'createPr')).toBe(true);
    expect(r.forge.calls.some((c) => c.method === 'arm')).toBe(false);
    expect(r.json).toMatchObject({
      ok: true,
      pr: { number: 7, armed: false },
      armRefused: { reason: 'security-check-failed' },
    });
    expect(stored().pr).toEqual({
      repo: 'acme/app',
      number: 7,
      url: 'https://github.com/acme/app/pull/7',
      armed: false,
      disarmedForReview: true,
      openedBy: 'flow',
    });
  });

  // land.preArm checks are left to the drain: the PR is recorded waiting to
  // arm, and the guard is asked with preArm: defer.
  it('leaves land.preArm checks to the drain', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    armGuard = recordingGuard(() => refusal('pre-arm-deferred'));
    const r = await flow([...args, '--arm']);
    expect(armGuard?.requests[0].preArm).toBe('defer');
    expect(r.json.armRefused).toMatchObject({ reason: 'pre-arm-deferred' });
    expect(stored().pr).toEqual({
      repo: 'acme/app',
      number: 7,
      url: 'https://github.com/acme/app/pull/7',
      armed: false,
      disarmedForReview: true,
      openedBy: 'flow',
    });
  });

  // Recorded waiting before the guard runs, so a command stopped mid-guard still
  // leaves the drain a PR to arm.
  it('records the PR waiting to arm before it asks the guard', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    let seen: unknown;
    armGuard = recordingGuard(() => {
      seen = stored().pr;
      return { ok: true, preArm: [], merge: 'queue' };
    });
    await flow([...args, '--arm']);
    expect(seen).toMatchObject({ armed: false, disarmedForReview: true });
    expect(stored().pr).toMatchObject({ armed: true, disarmedForReview: false });
  });

  // Re-running flow pr on the PR it opened keeps the drain's re-arm.
  it('a re-run on the existing PR keeps it waiting to arm', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    armGuard = recordingGuard(() => refusal('pre-arm-failed', true));
    await flow([...args, '--arm']);
    const forge = fakeForge({
      existing: { number: 7, url: 'https://github.com/acme/app/pull/7', headSha: head },
    });
    const again = await flow(args, forge);
    expect(again.code).toBe(EXIT.precondition);
    expect(stored().pr).toMatchObject({
      armed: false,
      disarmedForReview: true,
      armRefusedAt: head,
    });
  });

  // A refusal from a land.preArm check also records the commit it refused.
  it('records the commit a pre-arm check refused', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    armGuard = recordingGuard(() => refusal('pre-arm-failed', true));
    await flow([...args, '--arm']);
    expect(stored().pr).toMatchObject({
      armed: false,
      disarmedForReview: true,
      armRefusedAt: head,
    });
  });

  // With no guard injected, the real one runs. This fake forge cannot name the
  // default branch, so the guard refuses: the default is never "allow".
  it('runs the real guard by default, which refuses what it cannot read', async () => {
    writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
    armGuard = null;
    const r = await flow([...args, '--arm']);
    expect(r.code).toBe(0);
    expect(r.forge.calls.some((c) => c.method === 'arm')).toBe(false);
    expect(r.json.armRefused).toMatchObject({ reason: 'forge-unreadable' });
  });

  // The real guard (no guard injected) also refuses on this machine's
  // settings, before it reads the forge: a misspelled merge-on-approval key,
  // or a config.local.json that is not JSON. `flow pr` refuses those before
  // it opens, so the guard is driven here directly.
  it.each([
    [
      'a misspelled gates.review key',
      JSON.stringify({ gates: { review: { mergeOnAprovl: false } } }),
      'gates.review.mergeOnAprovl',
    ],
    ['a config.local.json that is not JSON', '{ nope', 'config.local.json'],
  ])('the real guard refuses %s, and nothing arms', async (_why, local, named) => {
    writeFileSync(path.join(project.dir, '.agents', 'flow', 'config.local.json'), local);
    const calls: string[] = [];
    const forge = new Proxy({} as Forge, {
      get: (_target, method) => () => {
        calls.push(String(method));
        throw new Error('the forge must not be read');
      },
    });
    const ctx = createVerbContext(
      { verb: 'pr', positionals: [], flags: {}, json: true } as unknown as ParsedArgs,
      {
        env: {},
        cwd: project.dir,
        now: () => new Date('2026-09-26T12:00:00.000Z'),
        stdout: { write: () => undefined },
        stderr: { write: () => undefined },
        createAdapter: async () => new FakeTracker({ team: ACME_TEAM, items: [] }).adapter,
        runProcess: runner,
      },
      FLOW_ROOT,
      () => undefined
    );
    const armRefused = await ctx.armGuard({
      forge,
      pr: 7,
      reviewedSha: head,
      worktree: project.dir,
    });
    expect(armRefused).toMatchObject({ ok: false, reason: 'config-unreadable' });
    expect(!armRefused.ok && armRefused.detail).toContain(named);
    expect(calls).toEqual([]);
    expect(calls.includes('arm')).toBe(false);
  });

  describe('naming the reviewer', () => {
    /** Push a main whose committed flow config holds `land`. */
    function mainConfig(land: unknown): void {
      const clone = `${project.dir}-main`;
      rmSync(clone, { recursive: true, force: true });
      execFileSync('git', ['clone', '-q', origin, clone]);
      const run = (...a: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.email=t@example.invalid',
            '-c',
            'user.name=t',
            '-c',
            'commit.gpgsign=false',
            ...a,
          ],
          { cwd: clone, stdio: 'ignore' }
        );
      run('checkout', '-q', '--orphan', 'main');
      mkdirSync(path.join(clone, '.agents', 'flow'), { recursive: true });
      writeFileSync(path.join(clone, '.agents', 'flow', 'config.json'), JSON.stringify({ land }));
      run('add', '.agents/flow/config.json');
      run('commit', '-q', '-m', 'main config');
      run('push', '-q', 'origin', 'main');
      rmSync(clone, { recursive: true, force: true });
      // main is the default branch here, so the PR targets it and its list is
      // the one read (DOR-3256: the base's list, not a literal main's).
      execFileSync('git', ['--git-dir', origin, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
      execFileSync('git', ['fetch', '-q', 'origin', 'main'], { cwd: project.dir, stdio: 'ignore' });
      execFileSync('git', ['remote', 'set-head', 'origin', 'main'], {
        cwd: project.dir,
        stdio: 'ignore',
      });
    }

    function mentions(calls: { method: string; arg?: unknown }[]): string[] {
      return calls.filter((c) => c.method === 'comment').map((c) => (c.arg as [number, string])[1]);
    }

    /** This machine's reviewer handles, in config.local.json where handles belong. */
    function reviewers(land: unknown): void {
      writeFileSync(
        path.join(project.dir, '.agents', 'flow', 'config.local.json'),
        JSON.stringify({ land })
      );
    }

    // DOR-3724: flow arms this PR only with the security label, so an arm names
    // Security even when the PR touches no security path, or nobody ever labels it.
    it('names the security reviewer on --arm when the PR touches no security path', async () => {
      mainConfig({ securityPaths: { globs: ['docs-only/**'] } });
      reviewers({ reviewer: 'octocat', securityPaths: { reviewer: 'acme-security' } });
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      const forge = fakeForge();
      forge.forge.armFacts = async () => facts(['src/app.ts']);
      const r = await flow([...args, '--arm'], forge);
      expect(mentions(r.forge.calls)[0]).toMatch(
        /^@acme-security: flow arms this PR only once "pr-gates" is green on its head/
      );
      expect(r.json.mention).toMatchObject({ reviewer: '@acme-security', route: 'security' });
    });

    // DOR-3768: a refused --arm is kept for flow status and the panel.
    it('keeps a refused --arm on the run', async () => {
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      armGuard = recordingGuard(() => refusal('security-check-missing'));
      const r = await flow([...args, '--arm'], fakeForge());
      expect(r.json.armRefused).toMatchObject({ reason: 'security-check-missing' });
      expect(Object.values(project.runs())[0].armRefusal).toMatchObject({
        sha: head,
        reason: 'security-check-missing',
      });
    });

    it('mentions land.reviewer on the new PR', async () => {
      reviewers({ reviewer: 'octocat' });
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      const r = await flow(args);
      expect(r.code).toBe(0);
      const [body] = mentions(r.forge.calls);
      expect(body).toMatch(
        new RegExp(`^@octocat: this PR is ready for your review at ${head.slice(0, 7)}\\.`)
      );
      expect(body).toContain('agent:provenance');
      expect(r.json.mention).toEqual({ reviewer: '@octocat', route: 'default', posted: true });
    });

    it("routes a PR that touches a security path on main's list to the security reviewer", async () => {
      mainConfig({ securityPaths: { globs: ['src/**'] } });
      reviewers({ reviewer: 'octocat', securityPaths: { reviewer: '@acme-security' } });
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      const forge = fakeForge();
      forge.forge.armFacts = async () => facts(['src/app.ts']);
      const r = await flow(args, forge);
      expect(mentions(r.forge.calls)[0]).toMatch(/^@acme-security: this PR touches security paths/);
      expect(r.json.mention).toMatchObject({ reviewer: '@acme-security', route: 'security' });
    });

    it('a security list set only on this machine does not route', async () => {
      mainConfig({});
      reviewers({
        reviewer: 'octocat',
        securityPaths: { globs: ['src/**'], reviewer: 'acme-security' },
      });
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      const forge = fakeForge();
      forge.forge.armFacts = async () => facts(['src/app.ts']);
      const r = await flow(args, forge);
      expect(r.json.mention).toMatchObject({ reviewer: '@octocat', route: 'default' });
    });

    it('a package manifest routes to the security reviewer too', async () => {
      mainConfig({});
      reviewers({ reviewer: 'octocat', securityPaths: { reviewer: 'acme-security' } });
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      const forge = fakeForge();
      forge.forge.armFacts = async () => facts(['package.json']);
      const r = await flow(args, forge);
      expect(r.json.mention).toMatchObject({ reviewer: '@acme-security', route: 'security' });
    });

    it('a PR that touches none goes to the default reviewer', async () => {
      mainConfig({ securityPaths: { globs: ['src/**'] } });
      reviewers({ reviewer: 'octocat', securityPaths: { reviewer: 'acme-security' } });
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      const forge = fakeForge();
      forge.forge.armFacts = async () => facts(['docs/readme.md']);
      const r = await flow(args, forge);
      expect(r.json.mention).toMatchObject({ reviewer: '@octocat', route: 'default' });
    });

    it("when flow cannot read the files or main's list, the security reviewer is named", async () => {
      reviewers({ reviewer: 'octocat', securityPaths: { reviewer: 'acme-security' } });
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      // No main on origin, and this fake's armFacts throws.
      const r = await flow(args);
      expect(r.json.mention).toMatchObject({ reviewer: '@acme-security', route: 'security' });
      mainConfig({});
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      const again = await flow(args);
      expect(again.json.mention).toMatchObject({ reviewer: '@acme-security', route: 'security' });
    });

    it('names nobody when no reviewer is set', async () => {
      mainConfig({});
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      const r = await flow(args);
      expect(mentions(r.forge.calls)).toEqual([]);
      expect(r.json.mention).toBeNull();
    });

    it('a mention that fails to post is reported, and the PR stays open', async () => {
      reviewers({ reviewer: 'octocat' });
      writeRun(drain({ pushedSha: head, reviewedSha: head, verdict: 'clean' }), head);
      const forge = fakeForge();
      forge.forge.comment = async () => {
        throw new Error('HTTP 502');
      };
      const r = await flow(args, forge);
      expect(r.code).toBe(0);
      expect(r.json.mention).toEqual({
        reviewer: '@octocat',
        route: 'default',
        posted: false,
        error: 'HTTP 502',
      });
      expect(r.stderr).toContain('could not mention @octocat');
    });
  });
});

describe('both verbs leave other drains alone', () => {
  // A drain written by a newer flow is refused, never rewritten.
  it('refuses a newer drain', async () => {
    const sha = commit('x');
    git('push', '-q', 'origin', 'work');
    writeRun({ v: 2 } as unknown as DrainState, sha);
    const r = await flow(['report', 'ACME-12', 'pushed']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('newer flow');
    expect(existsSync(path.join(project.dir, '.dork/flow/flow-state.json'))).toBe(true);
    expect(project.runs()['id-ACME-12'].drain).toEqual({ v: 2 });
  });
});
