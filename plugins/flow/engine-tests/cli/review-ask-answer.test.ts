/**
 * `flow review`, `flow ask`, `flow answer`, `flow autonomy` and `flow report
 * review-brief` (spec `flow-multiproject` §7.5, §7.7): driven through `main`
 * against a real temp git project with a bare `origin`, a fake forge that
 * records every call, the fake tracker, and a temp DorkOS home holding the
 * project's autonomy dial. Only `git remote get-url origin` is answered by the
 * test (a GitHub address); every other git call is real.
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { autonomyCopyPath } from '../../scripts/autonomy.ts';
import { realProcessRunner, type ProcessRunner } from '../../scripts/cli/context.ts';
import { shouldRespondToComment } from '../../scripts/comment-response.ts';
import { FlowConfigSchema } from '../../scripts/config-schema.ts';
import type { DrainState } from '../../scripts/drain/state.ts';
import { EXIT, TrackerError } from '../../scripts/errors.ts';
import type { FlowRun } from '../../scripts/flow-run.ts';
import { main } from '../../scripts/flow.ts';
import {
  LaunchError,
  type HostName,
  type LaunchRequest,
  type Launcher,
} from '../../scripts/launchers/types.ts';
import {
  ForgeError,
  type Forge,
  type ForgeTarget,
  type ReviewInput,
} from '../../scripts/forge/types.ts';
import { canonicalProjectRoot } from '../../scripts/main-checkout.ts';
import { FakeTracker } from '../../scripts/tracker/fake.ts';
import { recordingGuard, refusal, type RecordingGuard } from '../fixtures/land/recording-guard.ts';
import { ACME_TEAM, AGENT_USER, item, makeProject, type WriteProject } from './write-harness.ts';

const MARKER = '— 🤖 /flow';
const NOW = '2026-09-26T12:00:00.000Z';

let project: WriteProject;
let origin: string;
let dorkHome: string;
/** The arm guard every run gets unless a test passes its own. */
let armGuard: RecordingGuard;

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

/** Write the project's autonomy dial where the Flow extension would. */
function dial(value: Record<string, unknown>): void {
  const file = autonomyCopyPath(dorkHome, canonicalProjectRoot(project.dir));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

/** A fake forge recording its calls; `head` is the branch's head on origin. */
function fakeForge(
  opts: {
    head?: string | null;
    pr?: boolean;
    failing?: string[] | string[][];
    pending?: number | number[];
    /** How many checks the head reported at all; absent: as many as `pending` says, at least 1. */
    reported?: number;
    /** What `requiredChecks` answers; `'missing'` leaves the method off, `'throw'` fails it. */
    required?: string[] | null | 'missing' | 'throw';
    /** The names of the reported checks. */
    checkNames?: string[];
    /** The PR's head per `prStatus` call (default `head`); a list is used in turn. */
    prHead?: string | string[];
    /** `prStatus` throws this forge error. */
    statusError?: string;
  } = {}
) {
  const calls: { method: string; arg?: unknown }[] = [];
  const forge: Forge = {
    repo: 'acme/app',
    async branchHead() {
      return opts.head ?? null;
    },
    async prForBranch() {
      return opts.pr === false
        ? null
        : { number: 7, url: 'https://github.com/acme/app/pull/7', headSha: opts.head ?? null };
    },
    async createPr() {
      throw new Error('review never opens a PR');
    },
    async prStatus(pr) {
      calls.push({ method: 'prStatus', arg: pr });
      if (opts.statusError !== undefined) throw new ForgeError(opts.statusError);
      const prHead = Array.isArray(opts.prHead) ? opts.prHead.shift() : opts.prHead;
      const failing = Array.isArray(opts.failing?.[0])
        ? ((opts.failing as string[][]).shift() ?? [])
        : ((opts.failing as string[] | undefined) ?? []);
      const pendingChecks = Array.isArray(opts.pending)
        ? (opts.pending.shift() ?? 0)
        : (opts.pending ?? 0);
      return {
        state: 'open',
        failing: failing.map((name) => ({ name, url: null })),
        pendingChecks,
        checksReported: opts.reported ?? Math.max(1, pendingChecks),
        ...(opts.checkNames === undefined ? {} : { checkNames: opts.checkNames }),
        armed: false,
        queued: false,
        headSha: prHead ?? opts.head ?? 'feedface',
        base: 'work',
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
    async review(pr: number, input: ReviewInput) {
      calls.push({ method: 'review', arg: [pr, input] });
      return 'reviewed';
    },
  };
  const required = opts.required;
  if (required !== 'missing') {
    forge.requiredChecks = async (base) => {
      calls.push({ method: 'requiredChecks', arg: base });
      if (required === 'throw') throw new ForgeError('gh: HTTP 403');
      return required === undefined ? [] : required;
    };
  }
  return { forge, calls, factory: (_t: ForgeTarget) => forge };
}

/** A launcher that records each start and starts nothing (or throws `fail`). */
function fakeLauncher(host: HostName, starts: { req: LaunchRequest }[], fail?: Error): Launcher {
  return {
    host,
    supports: () => ({ ok: true }),
    probe: async () => ({ ok: true }),
    async start(req) {
      if (fail) throw fail;
      starts.push({ req });
      return { host, runtime: req.runtime, sessionId: req.sessionId, account: null, cwd: req.cwd };
    },
    send: async (handle) => ({ result: 'delivered', handle }),
    state: async () => ({ kind: 'busy' }),
    stop: async () => 'stopped',
  } as Launcher;
}

/**
 * `ps`'s two reads for a chain from this process upward, for the person gate.
 * Tests run under anything (an agent, CI), so the real chain is never read.
 */
function psFor(...exes: string[]): ProcessRunner {
  const chain = [process.pid, ...exes.map((_, i) => 900000 + i)];
  const rows = ['node', ...exes].map((exe, i) => ({
    pid: chain[i],
    ppid: chain[i + 1] ?? 1,
    exe,
  }));
  return async (_cmd, args) => ({
    code: 0,
    stdout: rows
      .map((row) =>
        args.join(' ').includes('comm=')
          ? `${row.pid} ${row.ppid} ttys007 ${row.exe}\n`
          : `${row.pid} ${row.exe} --a-secret-argument\n`
      )
      .join(''),
    stderr: '',
  });
}

/** Real git, except `remote get-url origin` answers a GitHub address. */
function runnerWith(ps: ProcessRunner): ProcessRunner {
  return async (cmd, args, opts) => {
    if (cmd === 'git' && args.join(' ') === 'remote get-url origin') {
      return { code: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '' };
    }
    if (cmd === '/bin/ps') return ps(cmd, args, opts);
    return realProcessRunner(cmd, args, opts);
  };
}

/** Run `flow <argv> --json` in the project. */
async function flow(
  argv: string[],
  options: {
    forge?: ReturnType<typeof fakeForge>;
    tracker?: FakeTracker;
    now?: string;
    clock?: () => Date;
    launcher?: (host: HostName) => Launcher;
    cwd?: string;
    sleep?: (ms: number) => Promise<void>;
    guard?: RecordingGuard;
    env?: Record<string, string>;
    /** What `ps` answers. Default: a person's terminal. */
    ps?: ProcessRunner;
    /** What standard input holds, for `--text-file -`. */
    stdin?: string;
  } = {}
) {
  const forge = options.forge ?? fakeForge();
  const tracker = options.tracker ?? new FakeTracker({ team: ACME_TEAM, items: [] });
  tracker.backlog.user ??= AGENT_USER;
  let out = '';
  let err = '';
  // A person's review (`--approve`/`--changes` without `--by reviewer-agent`)
  // runs from a person's shell, as DorkOS runs it (DOR-3716); the gate's own
  // tests pass `env` to run it from an agent's.
  const personReview = argv[0] === 'review' && !argv.some((a) => a.includes('reviewer-agent'));
  const code = await main([...argv, '--json'], {
    env:
      options.env ??
      (personReview
        ? person()
        : { FLOW_SESSION_ID: 'session-abcdef123456', CLAUDECODE: '1', DORK_HOME: dorkHome }),
    cwd: options.cwd ?? project.dir,
    now: options.clock ?? (() => new Date(options.now ?? NOW)),
    stdout: { write: (c: string) => (out += c) },
    stderr: { write: (c: string) => (err += c) },
    createAdapter: async () => tracker.adapter,
    runProcess: runnerWith(options.ps ?? psFor('-zsh', 'login', 'Terminal')),
    createForge: forge.factory,
    armGuard: (options.guard ?? armGuard).guard,
    // --wait polls with the host's sleep; a test never waits for real.
    io: {
      sleep: options.sleep ?? (async () => undefined),
      stdin: {
        isTTY: false,
        read: async () => {
          if (options.stdin === undefined) throw new Error('nothing should read standard input');
          return options.stdin;
        },
      },
    },
    ...(options.launcher === undefined ? {} : { createLauncher: options.launcher }),
  });
  return { code, json: JSON.parse(out) as Record<string, unknown>, stderr: err, forge, tracker };
}

/**
 * Security M1 on DOR-3712: the refusal is read by the agent it stops, so it
 * says to stop and ask the person in DorkOS, and never names the retry that
 * works (another shell, a changed environment). The advice for people lives
 * in the docs and `--help` only.
 */
function expectStopAndAsk(stderr: string): void {
  expect(stderr).toContain('Stop');
  expect(stderr).toContain('ask the person to answer it in DorkOS');
  for (const hint of ['plain terminal', 'terminal', 'environment', 'shell without', 'unset']) {
    expect(stderr.toLowerCase()).not.toContain(hint);
  }
}

/** A person's shell, as DorkOS runs `flow answer`: no agent runtime, no session (DOR-3712). */
const person = (): Record<string, string> => ({ DORK_HOME: dorkHome });

/** The project's journal, as text; empty when nothing was written. */
function journalText(): string {
  const file = path.join(project.dir, '.dork', 'flow', 'journal.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

/** The journal's lines about a person acting (DOR-3718). */
function personLines(): Record<string, unknown>[] {
  return journalText()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.kind === 'person.act');
}

/** The ACME-12 run, at `stage`, with extra fields. */
function writeRun(fields: Partial<FlowRun> = {}): void {
  const run: FlowRun = {
    issueId: 'id-ACME-12',
    identifier: 'ACME-12',
    sessionId: 'session-abcdef123456',
    worktreePath: project.dir,
    branch: 'work',
    stage: 'review',
    status: 'waiting_for_review',
    attemptCount: 0,
    workerPid: 1,
    startedAt: '2026-09-26T10:00:00.000Z',
    ...fields,
  };
  project.writeRuns({ 'id-ACME-12': run });
}

/** Hold the run store's lock, as another flow command would; returns the release. */
function holdStoreLock(): () => void {
  const lock = path.join(project.dir, '.dork', 'flow', 'flow-state.json.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  return () => rmSync(lock, { force: true });
}

function stored(): FlowRun {
  return project.runs()['id-ACME-12'];
}

function started(labels: string[] = ['type/task', 'agent/claimed']) {
  return item('ACME-12', {
    stateCategory: 'started',
    stateName: 'In Progress',
    labels,
    agentDisposition: 'claimed',
  });
}

function drain(overrides: Partial<DrainState> = {}): DrainState {
  return {
    v: 1,
    rev: 3,
    phase: 'watching',
    worker: null,
    reviewer: null,
    pushedSha: null,
    reviewedSha: null,
    verdict: null,
    reviewRound: 1,
    pr: null,
    rearmedFor: null,
    nudges: 0,
    wakeAfter: null,
    handoffs: [],
    parkedReason: null,
    ...overrides,
  };
}

/** Comments the tracker received, in order. */
function comments(tracker: FakeTracker): string[] {
  return tracker.writes.flatMap((call) =>
    call.method === 'comment' ? [(call as { body: string }).body] : []
  );
}

beforeEach(() => {
  armGuard = recordingGuard();
  project = makeProject();
  origin = `${project.dir}-origin.git`;
  dorkHome = mkdtempSync(path.join(tmpdir(), 'flow-dorkhome-'));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'work', origin]);
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'work');
});

afterEach(() => {
  project.cleanup();
  rmSync(origin, { recursive: true, force: true });
  rmSync(dorkHome, { recursive: true, force: true });
});

describe('flow review --approve by a person', () => {
  // Purpose: a person's 👍 ships: a plain comment without the agent's marker,
  // an approval on the forge, and an arm when mergeOnApproval is on (the
  // default). Nothing is closed or moved.
  it('comments, approves the PR and arms it, and closes nothing', async () => {
    writeRun();
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234def'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(comments(tracker)).toEqual(['Shipped from DorkOS.']);
    expect(tracker.writes.some((call) => call.method === 'applyWorkState')).toBe(false);
    expect(result.forge.calls).toContainEqual({
      method: 'review',
      arg: [7, { event: 'approve', body: 'Shipped from DorkOS.' }],
    });
    expect(result.forge.calls).toContainEqual({ method: 'arm', arg: [7, 'abc1234def'] });
    expect(result.json).toMatchObject({ verdict: 'approved', by: 'person', armed: true });
  });

  // Purpose: the arm guard (DOR-3262) is asked about the commit as approved,
  // before anything is posted.
  it('asks the arm guard about the approved commit before posting anything', async () => {
    writeRun();
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const guard = recordingGuard(() => {
      // Nothing posted yet when the guard is asked.
      expect(comments(tracker)).toEqual([]);
      return { ok: true, preArm: [], merge: 'queue' };
    });
    const result = await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
      guard,
    });
    expect(result.code).toBe(EXIT.ok);
    // The person named 7 characters; the guard is held to that, not to the head
    // it prefix-matched (the real guard refuses a short SHA).
    expect(guard.requests.map((r) => [r.pr, r.reviewedSha, r.worktree])).toEqual([
      [7, 'abc1234', project.dir],
    ]);
  });

  // Purpose: a refusal still ships the approval, but arms nothing and says why,
  // so a person merges it once that is settled. Exit 0: it shipped, and the
  // DorkOS inbox reads exit 5 on a review as "did not ship" and would offer 👍 again.
  it('approves but does not arm when the guard refuses', async () => {
    writeRun();
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234def'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
      guard: recordingGuard(() => refusal('freeze')),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(comments(tracker)).toEqual(['Shipped from DorkOS.']);
    expect(result.forge.calls.some((call) => call.method === 'arm')).toBe(false);
    expect(result.json).toMatchObject({
      verdict: 'approved',
      armed: false,
      armRefused: { reason: 'freeze' },
    });
    expect(String(result.json.note)).toMatch(/did not arm PR #7 \(freeze\)/);
  });

  // Purpose: with mergeOnApproval off nothing is armed, so the guard is not asked.
  it('does not ask the guard when nothing will be armed', async () => {
    project.config({
      tracker: 'fake',
      identity: { agent: 'agent-1' },
      gates: { review: { mergeOnApproval: false } },
    });
    writeRun();
    const guard = recordingGuard();
    await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234def'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def' }),
      guard,
    });
    expect(guard.requests).toEqual([]);
  });

  // Purpose: with mergeOnApproval off, a person merges: nothing is armed.
  it('leaves the merge to a person when mergeOnApproval is off', async () => {
    project.config({
      tracker: 'fake',
      identity: { agent: 'agent-1' },
      gates: { review: { mergeOnApproval: false } },
    });
    writeRun();
    const result = await flow(['review', 'ACME-12', '--approve'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(result.forge.calls.some((call) => call.method === 'arm')).toBe(false);
  });

  // Purpose: the gate is only answered at the gate.
  it('refuses an item that is not at the review gate (exit 5)', async () => {
    writeRun({ stage: 'execute', status: 'running' });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['review', 'ACME-12', '--approve'], { tracker });
    expect(result.code).toBe(EXIT.precondition);
    expect(comments(tracker)).toEqual([]);
  });
});

describe('flow review: only a person approves or sends back (DOR-3716)', () => {
  /** The agent shells and sessions a person's review refuses. */
  const AGENTS: [string, Record<string, string>][] = [
    ['Claude Code', { CLAUDECODE: '1' }],
    ['Codex', { CODEX_THREAD_ID: 'thread-1' }],
    ['OpenCode', { OPENCODE: '1' }],
    ['a runtime FLOW_RUNTIME names that flow does not know', { FLOW_RUNTIME: 'doe' }],
    ['a DorkOS agent turn (its agent token)', { DORKOS_AGENT_TOKEN: 'tok' }],
    ["the run's session", { FLOW_SESSION_ID: 'session-abcdef123456' }],
    ["the drain's worker", { FLOW_SESSION_ID: 'worker-1' }],
    ['the VERIFY reviewer', { FLOW_SESSION_ID: 'reviewer-1' }],
    ["the drain's reviewer", { FLOW_SESSION_ID: 'drain-reviewer-1' }],
    ['the session that asked its question', { FLOW_SESSION_ID: 'asker-1' }],
    ["its question's checker", { FLOW_SESSION_ID: 'checker-1' }],
    // Security's probe on DOR-3716: an agent that drops its runtime markers but
    // keeps its own session id. Every session variable present counts.
    [
      "the run's Claude Code session id, its markers dropped",
      { CLAUDE_CODE_SESSION_ID: 'session-abcdef123456' },
    ],
    [
      "the drain worker's Claude Code session id, its markers dropped",
      { CLAUDE_CODE_SESSION_ID: 'worker-1' },
    ],
  ];

  /** A run at the review gate whose drain worker and VERIFY reviewer have sessions. */
  function gatedRun(): void {
    writeRun({
      drain: drain({
        worker: {
          host: 'cli',
          runtime: 'claude-code',
          sessionId: 'worker-1',
          account: null,
          cwd: '/w',
        },
        reviewer: {
          host: 'cli',
          runtime: 'claude-code',
          sessionId: 'drain-reviewer-1',
          account: null,
          cwd: '/dr',
          sha: 'abc1234def',
          worktree: '/dr',
          tokenHash: 'y',
        },
      }),
      question: {
        text: 'Keep the old API?',
        choices: [
          { id: 'c1', label: 'Keep it' },
          { id: 'c2', label: 'Drop it' },
        ],
        pick: 'c1',
        why: 'Safer.',
        askedAt: '2026-09-26T11:00:00.000Z',
        decideBy: null,
        floor: [],
        answeredBy: 'person',
        checkAfter: null,
        askedBy: 'asker-1',
        checker: { host: 'cli', runtime: 'claude-code', sessionId: 'checker-1', cwd: '/c' },
      },
      review: {
        tokenHash: 'x',
        sha: 'abc1234def',
        verdict: null,
        reviewedSha: null,
        reviewer: { host: 'cli', runtime: 'claude-code', sessionId: 'reviewer-1', cwd: '/r' },
      },
    } as Partial<FlowRun>);
  }

  /** Security M1 on DOR-3712, again: stop and ask the person, never how to retry. */
  function expectStopAndAsk(stderr: string, what: string): void {
    expect(stderr).toContain('Stop');
    expect(stderr).toContain(`ask the person to ${what} in DorkOS`);
    for (const hint of ['terminal', 'environment', 'shell without', 'unset']) {
      expect(stderr.toLowerCase()).not.toContain(hint);
    }
  }

  // Purpose: an agent never ships as the person. With mergeOnApproval on and an
  // open PR, a refused approve posts nothing, approves nothing, never asks the
  // arm guard and never arms. Fails if either gate is dropped or moved after
  // the arm.
  it.each(AGENTS)('refuses --approve from %s, and never arms', async (_name, env) => {
    gatedRun();
    const before = stored();
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const guard = recordingGuard();
    const result = await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234def'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
      guard,
      env: { DORK_HOME: dorkHome, ...env },
    });
    expect(result.code).toBe(EXIT.precondition);
    expectStopAndAsk(result.stderr, 'approve it');
    expect(result.forge.calls.filter((c) => c.method === 'arm' || c.method === 'review')).toEqual(
      []
    );
    expect(guard.requests).toEqual([]);
    expect(comments(tracker)).toEqual([]);
    expect(stored()).toEqual(before);
  });

  it.each(AGENTS)('refuses --changes from %s', async (_name, env) => {
    gatedRun();
    const before = stored();
    const tracker = new FakeTracker({
      team: ACME_TEAM,
      items: [started(['type/task', 'agent/claimed', 'stage/verify'])],
    });
    const result = await flow(['review', 'ACME-12', '--changes', '--note', 'Redo it.'], {
      tracker,
      env: { DORK_HOME: dorkHome, ...env },
    });
    expect(result.code).toBe(EXIT.precondition);
    expectStopAndAsk(result.stderr, 'send it back');
    expect(
      result.forge.calls.filter((c) => ['review', 'disarm', 'comment'].includes(c.method))
    ).toEqual([]);
    expect(comments(tracker)).toEqual([]);
    expect(tracker.writes.filter((c) => c.method === 'applyWorkState')).toEqual([]);
    expect(stored()).toEqual(before);
  });

  // Purpose (DOR-3718): the same process-ancestry check as flow answer.
  it.each<[string, string[]]>([
    ['--approve', ['--approve', '--by', 'person']],
    ['--changes', ['--changes', '--note', 'Not this.']],
  ])('refuses %s with no markers when an agent is in the process chain', async (_name, flags) => {
    writeRun();
    const forge = fakeForge({ head: 'feedface' });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['review', 'ACME-12', ...flags], {
      forge,
      tracker,
      ps: psFor('/bin/zsh', '/opt/homebrew/bin/opencode'),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(result.stderr).toContain('opencode');
    expect(comments(tracker)).toEqual([]);
    expect(forge.calls).toEqual([]);
  });

  it('refuses an agent before reading the note from standard input', async () => {
    writeRun();
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['review', 'ACME-12', '--changes', '--note-file', '-'], {
      forge: fakeForge({ head: 'feedface' }),
      tracker,
      env: { ...person(), CLAUDECODE: '1' },
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(result.json.error).toMatchObject({ kind: 'person-gate' });
  });

  it("reads a person's note from standard input with --note-file -", async () => {
    writeRun();
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['review', 'ACME-12', '--changes', '--note-file', '-'], {
      forge: fakeForge({ head: 'feedface' }),
      tracker,
      stdin: 'Make the banner smaller.\n',
    });
    expect(result.code).toBe(EXIT.ok);
    expect(comments(tracker)[0]).toContain('Make the banner smaller.');
    expect(personLines()).toEqual([
      expect.objectContaining({ kind: 'person.act', verb: 'review', item: 'ACME-12' }),
    ]);
    expect(journalText()).not.toContain('Make the banner smaller.');
  });

  it("still ships from a person's shell, arming the approved commit", async () => {
    gatedRun();
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234def'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
      env: person(),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(result.forge.calls).toContainEqual({ method: 'arm', arg: [7, 'abc1234def'] });
  });
});

describe('flow review on a busy store (DOR-3775)', () => {
  it('posts nothing for an approval it could not start, and says busy', async () => {
    writeRun({ shipWait: { sha: 'abc1234', since: NOW, checkedAt: NOW } });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const release = holdStoreLock();
    const result = await flow(['review', 'ACME-12', '--approve', '--by', 'person'], { tracker });
    release();
    expect(result.code).toBe(EXIT.precondition);
    expect(result.json.error).toMatchObject({ kind: 'busy' });
    expect(comments(tracker)).toEqual([]);
    expect(stored().shipWait).toBeDefined();
  });
});

describe('flow review --changes', () => {
  // Purpose: 👎 sends the work back with the note: a comment as the person, a
  // request for changes on the PR, and the run back at execute with its
  // session. Nothing is closed, released or reassigned.
  it('comments the note, requests changes and moves a run back to execute', async () => {
    writeRun();
    const tracker = new FakeTracker({
      team: ACME_TEAM,
      items: [started(['type/task', 'agent/claimed', 'stage/verify'])],
    });
    const result = await flow(
      ['review', 'ACME-12', '--changes', '--note', 'Use the new banner copy.'],
      { tracker }
    );
    expect(result.code).toBe(EXIT.ok);
    expect(comments(tracker)).toEqual(['Sent back: Use the new banner copy.']);
    expect(result.forge.calls).toContainEqual({
      method: 'review',
      arg: [7, { event: 'request-changes', body: 'Use the new banner copy.' }],
    });
    expect(stored()).toMatchObject({ stage: 'execute', sessionId: 'session-abcdef123456' });
    const writes = tracker.writes.filter((call) => call.method === 'applyWorkState');
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes)).not.toMatch(/completed|canceled|agent\/completed/);
  });

  // DOR-3775: the note is posted before the run is written, so a busy store is
  // "busy", not a refusal of the note; the row stays and the person sends again.
  it.each<[string, () => void]>([
    ['a run', () => writeRun()],
    [
      'a drain run',
      () =>
        writeRun({
          stage: 'verify',
          drain: drain({ pushedSha: 'abc1234def', verdict: 'clean', reviewedSha: 'abc1234def' }),
        }),
    ],
  ])('says busy when the store is locked after sending back %s', async (_name, write) => {
    write();
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const release = holdStoreLock();
    const result = await flow(['review', 'ACME-12', '--changes', '--note', 'Redo it.'], {
      tracker,
    });
    release();
    expect(result.code).toBe(EXIT.precondition);
    expect(result.json.error).toMatchObject({ kind: 'busy' });
  });

  // Purpose: a drain run goes back through the drain's own transition: a
  // CHANGES verdict at the pushed commit with the note as its findings, which
  // the drain hands to its worker.
  it('gives a drain run a CHANGES verdict with the note as its findings', async () => {
    writeRun({
      stage: 'verify',
      drain: drain({ pushedSha: 'abc1234def', verdict: 'clean', reviewedSha: 'abc1234def' }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['review', 'ACME-12', '--changes', '--note', 'Rename the flag.'], {
      tracker,
    });
    expect(result.code).toBe(EXIT.ok);
    expect(stored().drain).toMatchObject({
      phase: 'reviewing',
      verdict: 'changes',
      reviewedSha: 'abc1234def',
      reviewRound: 2,
      rev: 4,
    });
    const findings = path.join(project.dir, '.dork/flow/drain/reviews/2-abc1234.md');
    expect(readFileSync(findings, 'utf8')).toContain('Rename the flag.');
  });

  it('refuses a note over 2,000 characters (exit 2)', async () => {
    writeRun();
    const result = await flow(['review', 'ACME-12', '--changes', '--note', 'x'.repeat(2001)], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
    });
    expect(result.code).toBe(EXIT.usage);
  });
});

describe('flow review --approve --by reviewer-agent', () => {
  const clean = {
    tokenHash: 'h',
    sha: 'abc1234def',
    verdict: 'clean' as const,
    reviewedSha: 'abc1234def',
  };

  // Purpose: the reviewer agent ships only when the project lets it and a
  // token-bound clean verdict covers the branch head. It never approves on the
  // forge; its signed tracker comment is the record.
  it('ships with a clean review at the head, signed, without a forge approval', async () => {
    dial({ dial: 'tell' });
    writeRun({ review: clean });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
    });
    expect(result.code).toBe(EXIT.ok);
    const [body] = comments(tracker);
    expect(body).toContain('Shipped: the reviewer agent approved it (clean review at abc1234).');
    expect(body).toContain(MARKER);
    expect(result.forge.calls.some((call) => call.method === 'review')).toBe(false);
    expect(result.forge.calls).toContainEqual({ method: 'arm', arg: [7, 'abc1234def'] });
    // The arm guard was asked about the head the reviewer agent checked.
    expect(armGuard.requests.map((r) => r.reviewedSha)).toEqual(['abc1234def']);
  });

  // The guard refuses until Security's check is green at the head, for an
  // agent's approval and a person's alike. The refusal is kept for flow status
  // and the panel, and a later approval arms once the check is green.
  it("keeps the agent's refusal, and a later approval arms once the check is green", async () => {
    dial({ dial: 'tell' });
    writeRun({ review: clean });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const agent = await flow(['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
      guard: recordingGuard(() => refusal('security-check-pending')),
    });
    expect(agent.code).toBe(EXIT.ok);
    expect(agent.forge.calls.some((call) => call.method === 'arm')).toBe(false);
    expect(stored().armRefusal).toMatchObject({
      sha: 'abc1234def',
      reason: 'security-check-pending',
      detail: 'refused for the test (security-check-pending)',
    });
    const person = await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234def'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
      guard: recordingGuard(),
    });
    expect(person.code).toBe(EXIT.ok);
    expect(person.forge.calls).toContainEqual({ method: 'arm', arg: [7, 'abc1234def'] });
    expect(stored().armRefusal).toBeUndefined();
  });

  it("keeps a person's refusal on Security's check too", async () => {
    writeRun({ review: clean });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const person = await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234def'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
      guard: recordingGuard(() => refusal('security-check-failed')),
    });
    expect(person.code).toBe(EXIT.ok);
    expect(stored().armRefusal).toMatchObject({ reason: 'security-check-failed' });
  });

  // Purpose: each missing condition refuses, and nothing is posted.
  it.each([
    ['at Ask me first', () => dial({ dial: 'ask' }), clean, 'abc1234def'],
    ['with no dial chosen', () => undefined, clean, 'abc1234def'],
    ['with no recorded verdict', () => dial({ dial: 'auto' }), undefined, 'abc1234def'],
    ['with a verdict on an older commit', () => dial({ dial: 'auto' }), clean, 'ffff000aaaa'],
    [
      'with a CHANGES verdict',
      () => dial({ dial: 'auto' }),
      { ...clean, verdict: 'changes' as const },
      'abc1234def',
    ],
  ])('refuses %s (exit 5)', async (_name, setup, review, head) => {
    setup();
    writeRun(review === undefined ? {} : { review });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'], {
      tracker,
      forge: fakeForge({ head }),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(comments(tracker)).toEqual([]);
    expect(result.forge.calls.some((call) => call.method === 'arm')).toBe(false);
  });

  // Purpose: without a reviewer agent there is no checker, so Just do it still
  // cannot let an agent ship.
  it('refuses when review.adversarial is off, even at Just do it', async () => {
    project.config({
      tracker: 'fake',
      identity: { agent: 'agent-1' },
      review: { adversarial: false },
    });
    dial({ dial: 'auto' });
    writeRun({ review: clean });
    const result = await flow(['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def' }),
    });
    expect(result.code).toBe(EXIT.precondition);
  });

  it('refuses while the PR has failing checks', async () => {
    dial({ dial: 'auto' });
    writeRun({ review: clean });
    const result = await flow(['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def', failing: ['test'] }),
    });
    expect(result.code).toBe(EXIT.precondition);
  });
});

describe('flow report review-brief and verdict for VERIFY', () => {
  // Purpose: VERIFY's reviewer records a verdict only with the token its brief
  // carried, and only for the commit the brief was for. Nothing else counts.
  it('records a token-bound verdict and refuses a wrong token or another commit', async () => {
    const head = git('rev-parse', 'HEAD');
    writeRun({ stage: 'verify', status: 'running' });
    const brief = await flow([
      'report',
      'ACME-12',
      'review-brief',
      '--sha',
      'HEAD',
      '--session',
      'verify-orchestrator',
    ]);
    expect(brief.code).toBe(EXIT.ok);
    const token = brief.json.token as string;
    expect(stored().review).toMatchObject({ sha: head, verdict: null });
    expect(JSON.stringify(stored())).not.toContain(token);

    const wrong = await flow([
      'report',
      'ACME-12',
      'verdict',
      '--sha',
      head,
      '--token',
      'nope',
      '--clean',
    ]);
    expect(wrong.code).toBe(EXIT.precondition);
    const other = await flow([
      'report',
      'ACME-12',
      'verdict',
      '--sha',
      'deadbee',
      '--token',
      token,
      '--clean',
    ]);
    expect(other.json).toMatchObject({ stale: true });
    expect(stored().review?.verdict).toBeNull();

    const ok = await flow([
      'report',
      'ACME-12',
      'verdict',
      '--sha',
      head,
      '--token',
      token,
      '--clean',
    ]);
    expect(ok.code).toBe(EXIT.ok);
    expect(stored().review).toMatchObject({ verdict: 'clean', reviewedSha: head });
  });
});

describe('flow ask', () => {
  const ASK = [
    'ask',
    'ACME-12',
    '--question',
    'Should the old API keep working?',
    '--choice',
    'Keep it',
    '--choice',
    'Drop it',
    '--pick',
    '1',
    '--why',
    'It changes how sessions load; keeping it is safer.',
  ];

  // Purpose: at Ask me first (or with no dial chosen) the question waits for a
  // person: no deadline, the pick marked, needs-input on the item.
  it('parks a question for a person with no deadline at Ask me first', async () => {
    writeRun({ stage: 'execute', status: 'running' });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(ASK, { tracker });
    expect(result.code).toBe(EXIT.ok);
    expect(result.json).toMatchObject({ answeredBy: 'person', answeredByAtDeadline: null });
    expect(stored().question).toMatchObject({
      pick: 'c1',
      decideBy: null,
      answeredBy: 'person',
      choices: [
        { id: 'c1', label: 'Keep it' },
        { id: 'c2', label: 'Drop it' },
      ],
    });
    const [body] = comments(tracker);
    expect(body).toContain('1. Keep it (my pick)');
    expect(body).toContain(MARKER);
    expect(tracker.backlog.items[0].labels).toContain('agent/needs-input');
  });

  // Purpose: a retry after the question went through must not ask twice, and
  // `commented` says which run posted it. A copy by someone else is not ours.
  it('posts the question once across a retry, and says which run posted it', async () => {
    writeRun({ stage: 'execute', status: 'running' });
    const tracker = new FakeTracker({
      team: ACME_TEAM,
      members: ['someone-else'],
      items: [started()],
    });
    const dry = await flow([...ASK, '--dry-run'], { tracker });
    expect(dry.json).toMatchObject({ commented: false });
    expect(comments(tracker)).toHaveLength(0);
    const first = await flow(ASK, { tracker });
    expect(first.json).toMatchObject({ commented: true });
    const retry = await flow(ASK, { tracker });
    expect(retry.code).toBe(EXIT.ok);
    expect(retry.json).toMatchObject({ commented: false });
    expect(comments(tracker)).toHaveLength(1);

    tracker.backlog.comments!['ACME-12']![0].author = 'someone-else';
    const copied = await flow(ASK, { tracker });
    expect(copied.json).toMatchObject({ commented: true });
    expect(comments(tracker)).toHaveLength(2);
  });

  // Purpose: at Tell me after a question off the floor gets the project's wait
  // (4 hours unless the dial says otherwise); silence then means the pick.
  it('sets the deadline from the dial at Tell me after', async () => {
    dial({ dial: 'tell', questionDeadlineMinutes: 60 });
    writeRun({ stage: 'execute', status: 'running' });
    const result = await flow(ASK, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(stored().question?.decideBy).toBe('2026-09-26T13:00:00.000Z');
    expect(result.json.answeredByAtDeadline).toBe('agent-default');
  });

  // Purpose: a floor question is never settled by a deadline: it has none,
  // and the reviewer agent may check the pick once the person's wait is over.
  it('gives a floor question no deadline and a time the reviewer agent may check it', async () => {
    dial({ dial: 'tell' });
    writeRun({ stage: 'execute', status: 'running' });
    const refused = await flow(
      [...ASK, '--floor', 'outward-facing', '--decide-by', '2026-09-26T15:00:00Z'],
      {
        tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      }
    );
    expect(refused.code).toBe(EXIT.usage);
    const result = await flow([...ASK, '--floor', 'outward-facing'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(stored().question).toMatchObject({
      decideBy: null,
      floor: ['outward-facing'],
      checkAfter: '2026-09-26T16:00:00.000Z',
    });
  });

  // Purpose: at Just do it the agent does not ask off the floor; it goes ahead
  // with its pick. A secrets-or-spend question still waits for a person.
  it('refuses a question off the floor at Just do it, but not a spend', async () => {
    dial({ dial: 'auto' });
    writeRun({ stage: 'execute', status: 'running' });
    const refused = await flow(ASK, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
    });
    expect(refused.code).toBe(EXIT.precondition);
    const spend = await flow([...ASK, '--floor', 'secrets-or-spend'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
    });
    expect(spend.code).toBe(EXIT.ok);
    expect(spend.json).toMatchObject({ answeredBy: 'person', answeredByAtDeadline: null });
  });

  // DOR-3809: needs-input replaces an item's agent/* label, so the count grows
  // only on an item that carries none: here an attended run's item with 99
  // labels and no agent/* one. needs-input is the 100th, and the re-read after
  // the write hits the tracker's one-page limit. The comment and the label have
  // landed by then, so the question must be on the run too, never left
  // half-written, and the person is told why flow can't go on.
  const atTheLimit = () => {
    const extra = Array.from({ length: 98 }, (_, i) => `area/a${i}`);
    const tracker = new FakeTracker({
      team: ACME_TEAM,
      items: [started(['type/task', ...extra])],
    });
    tracker.backlog.maxReadableLabels = 100;
    expect(tracker.backlog.items[0].labels).toHaveLength(99);
    expect(tracker.backlog.items[0].labels.some((l) => l.startsWith('agent/'))).toBe(false);
    return tracker;
  };

  it('records the question when the label write landed but the re-read hit the label limit', async () => {
    writeRun({ stage: 'execute', status: 'running' });
    const tracker = atTheLimit();
    const result = await flow(ASK, { tracker });
    expect(comments(tracker)).toHaveLength(1);
    expect(tracker.backlog.items[0].labels).toContain('agent/needs-input');
    expect(stored().question).toMatchObject({ text: 'Should the old API keep working?' });
    expect(result.code).toBe(EXIT.tracker);
    expect(result.stderr).toContain(
      "The question is posted and recorded on ACME-12. Flow can't read the item back, so it won't see an answer until it can: ACME-12 has 100 or more labels"
    );
  });

  // With no run on this machine there is nothing to record, so it says posted only.
  it('says only "posted" at the label limit when the item has no run here', async () => {
    const tracker = atTheLimit();
    const result = await flow(ASK, { tracker });
    expect(comments(tracker)).toHaveLength(1);
    expect(project.runs()).toEqual({});
    expect(result.code).toBe(EXIT.tracker);
    expect(result.stderr).toContain(
      "The question is posted on ACME-12. Flow can't read the item back"
    );
    expect(result.stderr).not.toContain('and recorded');
  });

  // Purpose: a drain run parks for a person, like `flow report blocked`.
  it('parks a drain run until someone answers', async () => {
    writeRun({ stage: 'execute', status: 'running', drain: drain({ phase: 'working' }) });
    const result = await flow(ASK, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(stored().drain).toMatchObject({
      phase: 'parked',
      parkedFor: 'person',
      parkedFrom: 'working',
      rev: 4,
    });
  });

  it('refuses a choice DorkOS could not show on a button (exit 2)', async () => {
    writeRun({ stage: 'execute', status: 'running' });
    const long = [...ASK];
    long[5] = 'A choice that is far too long to fit on one button';
    expect(
      (await flow(long, { tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }) })).code
    ).toBe(EXIT.usage);
  });
});

describe('flow answer', () => {
  const question = (overrides: Record<string, unknown> = {}) => ({
    text: 'Should the old API keep working?',
    choices: [
      { id: 'c1', label: 'Keep it' },
      { id: 'c2', label: 'Drop it' },
    ],
    pick: 'c1',
    why: 'Safer.',
    askedAt: '2026-09-26T11:00:00.000Z',
    decideBy: '2026-09-26T15:00:00.000Z',
    floor: [],
    answeredBy: 'person',
    checkAfter: null,
    ...overrides,
  });
  const parked = () => started(['type/task', 'agent/claimed', 'agent/needs-input']);

  // Purpose: a person's answer from DorkOS is posted without the agent's marker,
  // so the comment rules count it as the reply, and recorded on the run.
  it("posts a person's answer the comment rules count as the reply", async () => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()], user: { id: 'mira' } });
    const result = await flow(['answer', 'ACME-12', '--text', 'Drop it.'], {
      tracker,
      env: person(),
    });
    expect(result.code).toBe(EXIT.ok);
    const [body] = comments(tracker);
    expect(body).toBe('Drop it.\n\nAnswered in DorkOS.');
    expect(body).not.toContain(MARKER);
    const config = FlowConfigSchema.parse({});
    const decision = shouldRespondToComment(
      { author: 'mira', authorIsTrusted: true, mentions: [], body },
      {
        item: parked(),
        ownership: 'unassigned',
        identity: { agent: 'agent-1', reviewer: 'mira', marker: config.identity.marker },
      },
      config.comments
    );
    expect(decision.action).not.toBe('ignore');
    expect(stored().question?.answer).toEqual({ text: 'Drop it.', at: NOW, by: 'person' });
  });

  // Purpose (DOR-3712): only a person answers with --text. An agent's shell
  // carries its runtime's markers, so flow refuses it before reading the
  // tracker, records nothing and posts nothing. Fails if the gate is dropped.
  it.each<[string, Record<string, string>]>([
    ['Claude Code', { CLAUDECODE: '1' }],
    ['Claude Code by its entry point', { CLAUDE_CODE_ENTRYPOINT: 'cli' }],
    ['Codex', { CODEX_THREAD_ID: 'thread-1' }],
    ['OpenCode', { OPENCODE: '1' }],
    ['a runtime named by FLOW_RUNTIME', { FLOW_RUNTIME: 'codex' }],
    ['a runtime FLOW_RUNTIME names that flow does not know', { FLOW_RUNTIME: 'doe' }],
    ['a DorkOS agent turn (its agent token)', { DORKOS_AGENT_TOKEN: 'tok' }],
  ])('refuses --text from inside %s, saying how a person answers', async (_name, markers) => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const result = await flow(['answer', 'ACME-12', '--text', 'Drop it.'], {
      tracker,
      env: { ...person(), ...markers },
    });
    expect(result.code).toBe(EXIT.precondition);
    expectStopAndAsk(result.stderr);
    expect(comments(tracker)).toEqual([]);
    expect(stored().question?.answer).toBeUndefined();
  });

  // Purpose (DOR-3718): `env -i` empties the environment and leaves the parent
  // chain, so an agent's shell with no markers at all is still refused. The
  // refusal is the same one: stop and ask, never how to get past it.
  it("refuses --text with no markers when an agent is in the caller's process chain", async () => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const result = await flow(['answer', 'ACME-12', '--text', 'Drop it.'], {
      tracker,
      env: person(),
      ps: psFor('/usr/bin/env', '/bin/zsh', '/opt/x/claude', 'DorkOS Helper'),
    });
    expect(result.code).toBe(EXIT.precondition);
    expectStopAndAsk(result.stderr);
    expect(result.stderr).toContain('claude-code');
    expect(result.json.error).toMatchObject({ kind: 'person-gate' });
    expect(comments(tracker)).toEqual([]);
    expect(stored().question?.answer).toBeUndefined();
  });

  // Purpose (DOR-3718): the check never refuses a person because it could not
  // look. It says so in the record instead.
  it.each<[string, ProcessRunner]>([
    ['exits non-zero', async () => ({ code: 1, stdout: '', stderr: 'no' })],
    [
      'cannot start',
      async () => {
        throw new Error('ENOENT');
      },
    ],
  ])("still takes a person's answer when ps %s", async (_name, ps) => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const result = await flow(['answer', 'ACME-12', '--text', 'Drop it.'], {
      tracker,
      env: person(),
      ps,
    });
    expect(result.code).toBe(EXIT.ok);
    expect(personLines()).toEqual([
      expect.objectContaining({ verb: 'answer', tty: 'unknown', parent: 'unknown' }),
    ]);
  });

  // Purpose (DOR-3718, Security's Should): an answer's text no longer needs a
  // file on disk. Its words reach flow on standard input.
  it('reads the answer from standard input with --text-file -', async () => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const result = await flow(['answer', 'ACME-12', '--text-file', '-'], {
      tracker,
      env: person(),
      stdin: '  Drop it.\n',
    });
    expect(result.code).toBe(EXIT.ok);
    expect(stored().question?.answer?.text).toBe('Drop it.');
  });

  it('refuses an empty standard input as an empty answer', async () => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const result = await flow(['answer', 'ACME-12', '--text-file', '-'], {
      tracker,
      env: person(),
      stdin: ' \n',
    });
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toContain('the answer is empty');
  });

  // The gate comes first: an agent is refused without flow waiting on a stream
  // it may never close. The default `flow` harness throws if stdin is read.
  it('refuses an agent before reading standard input', async () => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const result = await flow(['answer', 'ACME-12', '--text-file', '-'], {
      tracker,
      env: { ...person(), CLAUDECODE: '1' },
    });
    expect(result.code).toBe(EXIT.precondition);
    expectStopAndAsk(result.stderr);
  });

  // Purpose (DOR-3718, Security's Should): each person's answer leaves a local
  // record of the terminal and parent it came from, and never the answer's
  // words or the parent's arguments.
  it("records the caller's tty and parent, with no answer text and no arguments", async () => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const result = await flow(['answer', 'ACME-12', '--text', 'A very private answer.'], {
      tracker,
      env: person(),
      ps: psFor('/bin/-zsh', 'login'),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(personLines()).toEqual([
      expect.objectContaining({
        kind: 'person.act',
        verb: 'answer',
        item: 'ACME-12',
        tty: 'ttys007',
        parent: '-zsh',
      }),
    ]);
    expect(journalText()).not.toContain('A very private answer.');
    expect(journalText()).not.toContain('--a-secret-argument');
  });

  it('records nothing for a pick, or a dry run', async () => {
    writeRun({
      stage: 'execute',
      status: 'running',
      question: question({ decideBy: '2026-09-26T11:30:00.000Z', answeredBy: 'agent-default' }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    expect(
      (
        await flow(['answer', 'ACME-12', '--text', 'Drop it.', '--dry-run'], {
          tracker,
          env: person(),
        })
      ).code
    ).toBe(EXIT.ok);
    expect(
      (await flow(['answer', 'ACME-12', '--pick', '--by', 'agent-default'], { tracker })).code
    ).toBe(EXIT.ok);
    expect(personLines()).toEqual([]);
  });

  it.each<[string, Record<string, string>]>([
    ['the session that asked', { FLOW_SESSION_ID: 'worker-session' }],
    ["the run's worker", { FLOW_SESSION_ID: 'session-abcdef123456' }],
    // The same sessions as flow review refuses (person-gate.ts).
    ["the drain's worker", { FLOW_SESSION_ID: 'drain-worker-1' }],
    ["the drain's reviewer", { FLOW_SESSION_ID: 'drain-reviewer-1' }],
    ['the VERIFY reviewer', { FLOW_SESSION_ID: 'verify-reviewer-1' }],
    ["the question's checker", { FLOW_SESSION_ID: 'checker-1' }],
    // Security's probe: markers dropped, the runtime's own session id kept.
    [
      "the asker's Claude Code session id, its markers dropped",
      { CLAUDE_CODE_SESSION_ID: 'worker-session' },
    ],
  ])('refuses --text from %s, even with no runtime markers', async (_name, session) => {
    writeRun({
      stage: 'execute',
      status: 'running',
      question: question({
        askedBy: 'worker-session',
        checker: { host: 'cli', runtime: 'claude-code', sessionId: 'checker-1', cwd: '/c' },
      }),
      drain: drain({
        phase: 'parked',
        worker: {
          host: 'cli',
          runtime: 'claude-code',
          sessionId: 'drain-worker-1',
          account: null,
          cwd: '/w',
        },
        reviewer: {
          host: 'cli',
          runtime: 'claude-code',
          sessionId: 'drain-reviewer-1',
          account: null,
          cwd: '/dr',
          sha: 'abc1234def',
          worktree: '/dr',
          tokenHash: 'y',
        },
      }),
      review: {
        tokenHash: 'x',
        sha: 'abc1234def',
        verdict: null,
        reviewedSha: null,
        reviewer: {
          host: 'cli',
          runtime: 'claude-code',
          sessionId: 'verify-reviewer-1',
          cwd: '/r',
        },
      },
    } as Partial<FlowRun>);
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const result = await flow(['answer', 'ACME-12', '--text', 'Drop it.'], {
      tracker,
      env: { ...person(), ...session },
    });
    expect(result.code).toBe(EXIT.precondition);
    expectStopAndAsk(result.stderr);
    expect(comments(tracker)).toEqual([]);
    expect(stored().question?.answer).toBeUndefined();
  });

  it('takes --text-file from a person too, and refuses it from an agent', async () => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const file = path.join(project.dir, 'answer.txt');
    writeFileSync(file, 'Drop it.\n');
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const agent = await flow(['answer', 'ACME-12', '--text-file', file], { tracker });
    expect(agent.code).toBe(EXIT.precondition);
    expect(comments(tracker)).toEqual([]);
    const ok = await flow(['answer', 'ACME-12', '--text-file', file], { tracker, env: person() });
    expect(ok.code).toBe(EXIT.ok);
    expect(stored().question?.answer?.by).toBe('person');
  });

  // Purpose: whoever answers first wins; the second finds it settled (exit 5).
  it('refuses an item that no longer waits for an answer', async () => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(['answer', 'ACME-12', '--text', 'Drop it.'], {
      tracker,
      env: person(),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(comments(tracker)).toEqual([]);
  });

  // Purpose: the pick stands only after the deadline, once, posted as the agent.
  it('takes the pick at the deadline, and only once', async () => {
    writeRun({ stage: 'execute', status: 'running', question: question() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const early = await flow(['answer', 'ACME-12', '--pick', '--by', 'agent-default'], { tracker });
    expect(early.code).toBe(EXIT.precondition);
    const due = await flow(['answer', 'ACME-12', '--pick', '--by', 'agent-default'], {
      tracker,
      now: '2026-09-26T15:00:00.000Z',
    });
    expect(due.code).toBe(EXIT.ok);
    const [body] = comments(tracker);
    expect(body).toContain(
      'No answer by Sep 26, 15:00 UTC, so going with "Keep it" (the agent\'s pick).'
    );
    expect(body).toContain(MARKER);
    expect(stored().question?.answer?.by).toBe('agent-default');
    const again = await flow(['answer', 'ACME-12', '--pick', '--by', 'agent-default'], {
      tracker,
      now: '2026-09-26T16:00:00.000Z',
    });
    expect(again.code).toBe(EXIT.precondition);
  });

  // Purpose: a floor question is never settled by its deadline; the reviewer
  // agent checks it with the token from --check-pick, and only that token.
  it("lets only the reviewer agent's checked token settle a floor question", async () => {
    writeRun({
      stage: 'execute',
      status: 'running',
      question: question({
        decideBy: null,
        floor: ['outward-facing'],
        checkAfter: '2026-09-26T13:00:00.000Z',
      }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parked()] });
    const late = '2026-09-27T00:00:00.000Z';
    expect(
      (await flow(['answer', 'ACME-12', '--pick', '--by', 'agent-default'], { tracker, now: late }))
        .code
    ).toBe(EXIT.precondition);
    // Before the wait is over, even an independent session cannot check it.
    expect(
      (await flow(['ask', 'ACME-12', '--check-pick', '--session', 'reviewer-1'], { tracker })).code
    ).toBe(EXIT.precondition);
    const check = await flow(['ask', 'ACME-12', '--check-pick', '--session', 'reviewer-1'], {
      tracker,
      now: late,
    });
    expect(check.code).toBe(EXIT.ok);
    const token = check.json.token as string;
    const wrong = await flow(
      [
        'answer',
        'ACME-12',
        '--pick',
        '--by',
        'reviewer-agent',
        '--token',
        'x',
        '--session',
        'reviewer-1',
      ],
      {
        tracker,
        now: late,
      }
    );
    expect(wrong.code).toBe(EXIT.precondition);
    const right = await flow(
      [
        'answer',
        'ACME-12',
        '--pick',
        '--by',
        'reviewer-agent',
        '--token',
        token,
        '--session',
        'reviewer-1',
      ],
      {
        tracker,
        now: late,
      }
    );
    expect(right.code).toBe(EXIT.ok);
    expect(stored().question?.answer?.by).toBe('reviewer-agent');
  });
});

describe('flow autonomy', () => {
  // Purpose: with no dial chosen flow asks first, except that failing checks
  // are still fixed as they always were.
  it("reads Ask me first with no dial, keeping today's retries", async () => {
    const result = await flow(['autonomy']);
    expect(result.code).toBe(EXIT.ok);
    expect(result.json).toMatchObject({
      source: 'missing',
      kinds: {
        ship: { stop: 'ask', answeredBy: 'person' },
        questions: { stop: 'ask' },
        sort: { stop: 'ask' },
        retry: { stop: 'tell' },
      },
    });
    // Review finding 11: the summary says what really happens with no dial chosen.
    expect(result.json.summary).toContain('fixes failing checks on its own');
  });

  // Purpose: VERIFY asks `--kind ship` to learn whether the reviewer agent may
  // answer the gate.
  it('says the reviewer agent answers ship past Ask me first', async () => {
    dial({ dial: 'tell' });
    const result = await flow(['autonomy', '--kind', 'ship']);
    expect(result.json).toMatchObject({
      source: 'copy',
      kind: 'ship',
      stop: 'tell',
      answeredBy: 'reviewer-agent',
    });
    expect((await flow(['autonomy', '--kind', 'everything'])).code).toBe(EXIT.usage);
    expect(existsSync(autonomyCopyPath(dorkHome, canonicalProjectRoot(project.dir)))).toBe(true);
  });
});

describe('review fixes (DOR-2528 FIX-FIRST)', () => {
  const parkedItem = () => started(['type/task', 'agent/claimed', 'agent/needs-input']);
  const TOKEN = '0123456789abcdef0123456789abcdef';
  const floorQuestion = (overrides: Record<string, unknown> = {}) => ({
    text: 'Publish the post?',
    choices: [
      { id: 'c1', label: 'Publish' },
      { id: 'c2', label: 'Hold' },
    ],
    pick: 'c1',
    why: 'Safer.',
    askedAt: '2026-09-26T11:00:00.000Z',
    askedBy: 'worker-session',
    decideBy: null,
    floor: ['outward-facing'],
    answeredBy: 'person',
    checkAfter: '2026-09-26T11:30:00.000Z',
    ...overrides,
  });

  // Finding 3: a question about secrets or spending is a person's alone, read
  // from its triggers, whatever the stored fields claim: no check is handed
  // out and no pick is taken, even with a token planted by hand.
  it('refuses every pick path on a spend, whatever the record says', async () => {
    const { createHash } = await import('node:crypto');
    writeRun({
      stage: 'execute',
      status: 'running',
      question: floorQuestion({
        floor: ['secrets-or-spend'],
        answeredBy: 'reviewer-agent',
        decideBy: '2026-09-26T11:30:00.000Z',
        checkTokenHash: createHash('sha256').update(TOKEN).digest('hex'),
      }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
    const as = ['--session', 'reviewer-1'];
    expect((await flow(['ask', 'ACME-12', '--check-pick', ...as], { tracker })).code).toBe(
      EXIT.precondition
    );
    expect(
      (
        await flow(
          ['answer', 'ACME-12', '--pick', '--by', 'reviewer-agent', '--token', TOKEN, ...as],
          { tracker }
        )
      ).code
    ).toBe(EXIT.precondition);
    expect(
      (await flow(['answer', 'ACME-12', '--pick', '--by', 'agent-default', ...as], { tracker }))
        .code
    ).toBe(EXIT.precondition);
    expect(comments(tracker)).toEqual([]);
  });

  // Finding 3: the session that asked (or did the work) cannot hand its own
  // pick to the reviewer agent, nor answer as the reviewer agent.
  it('refuses a check or a reviewer answer from the asking session', async () => {
    writeRun({ stage: 'execute', status: 'running', question: floorQuestion() });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
    expect(
      (await flow(['ask', 'ACME-12', '--check-pick', '--session', 'worker-session'], { tracker }))
        .code
    ).toBe(EXIT.precondition);
    expect((await flow(['ask', 'ACME-12', '--check-pick'], { tracker })).code).toBe(
      EXIT.precondition
    );
    const check = await flow(['ask', 'ACME-12', '--check-pick', '--session', 'reviewer-1'], {
      tracker,
    });
    expect(check.code).toBe(EXIT.ok);
    const self = await flow(
      [
        'answer',
        'ACME-12',
        '--pick',
        '--by',
        'reviewer-agent',
        '--token',
        check.json.token as string,
        '--session',
        'worker-session',
      ],
      { tracker }
    );
    expect(self.code).toBe(EXIT.precondition);
    expect(stored().question?.answer).toBeUndefined();
  });

  // Finding 3: VERIFY's token is minted by a session other than the one that
  // wrote the code.
  it("refuses a review brief from the run's own session", async () => {
    writeRun({ stage: 'verify', status: 'running' });
    const own = await flow(['report', 'ACME-12', 'review-brief', '--sha', 'HEAD']);
    expect(own.code).toBe(EXIT.precondition);
    expect(stored().review).toBeUndefined();
  });

  // Finding 5: two paths settling one question: the second must lose and post
  // nothing. Here the DorkOS deadline records the pick between this answer's
  // read and its write.
  it('loses cleanly when another path answers first', async () => {
    writeRun({
      stage: 'execute',
      status: 'running',
      question: floorQuestion({
        floor: [],
        checkAfter: null,
        decideBy: '2026-09-26T15:00:00.000Z',
      }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
    let read = false;
    const getItem = tracker.adapter.getItem.bind(tracker.adapter);
    tracker.adapter.getItem = async (...args: Parameters<typeof getItem>) => {
      read = true;
      return getItem(...args);
    };
    let raced = false;
    const clock = () => {
      if (read && !raced) {
        raced = true;
        const run = stored();
        project.writeRuns({
          'id-ACME-12': {
            ...run,
            question: {
              ...run.question!,
              answer: { text: 'Keep it', at: NOW, by: 'agent-default' },
            },
          },
        });
      }
      return new Date(NOW);
    };
    const result = await flow(['answer', 'ACME-12', '--text', 'Hold it.'], {
      tracker,
      clock,
      env: person(),
    });
    expect(result.code).toBe(EXIT.precondition);
    // Re-review nit: the loser says it lost the race, not that nothing waited.
    expect(result.stderr).toContain('got there first');
    expect(result.json.error).toMatchObject({ kind: 'settled' });
    expect(comments(tracker)).toEqual([]);
    expect(stored().question?.answer?.by).toBe('agent-default');
  });

  // DOR-3775: DorkOS clears a row only on a refusal that says someone answered.
  it.each<[string, string[], Record<string, unknown>, string]>([
    ['not-waiting when the label is gone', ['type/task', 'agent/claimed'], {}, 'not-waiting'],
    [
      'settled when the question has an answer',
      ['type/task', 'agent/claimed', 'agent/needs-input'],
      { answer: { text: 'Keep it', at: NOW, by: 'person' } },
      'settled',
    ],
    [
      'settled when it has an answer and the label is gone too',
      ['type/task', 'agent/claimed'],
      { answer: { text: 'Keep it', at: NOW, by: 'person' } },
      'settled',
    ],
  ])('calls the question %s', async (_name, labels, extra, kind) => {
    writeRun({
      stage: 'execute',
      status: 'running',
      question: floorQuestion({ floor: [], checkAfter: null, ...extra }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started(labels)] });
    const result = await flow(['answer', 'ACME-12', '--text', 'Hold it.'], {
      tracker,
      env: person(),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(result.json.error).toMatchObject({ kind });
  });

  it('says not-waiting when the item is gone, and not on a tracker outage', async () => {
    writeRun({
      stage: 'execute',
      status: 'running',
      question: floorQuestion({ floor: [], checkAfter: null }),
    });
    const gone = await flow(['answer', 'ACME-12', '--text', 'Hold it.'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [] }),
      env: person(),
    });
    expect(gone.code).toBe(EXIT.precondition);
    expect(gone.json.error).toMatchObject({ kind: 'not-waiting' });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
    tracker.adapter.getItem = async () => {
      throw new TrackerError('the tracker did not answer', { kind: 'unreachable' });
    };
    const down = await flow(['answer', 'ACME-12', '--text', 'Hold it.'], {
      tracker,
      env: person(),
    });
    expect(down.code).toBe(EXIT.tracker);
    expect(down.json.error).not.toMatchObject({ kind: 'not-waiting' });
  });

  // DOR-3777's drop leaves a run with no question. A person's words there would
  // resume nothing, so flow must not post them and say the work goes on.
  it("refuses a person's words on a run with no open question, posting nothing", async () => {
    writeRun({ stage: 'execute', status: 'running' });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
    const result = await flow(['answer', 'ACME-12', '--text', 'Hold it.'], {
      tracker,
      env: person(),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(result.json.error).not.toHaveProperty('kind');
    expect(result.stderr).toContain(
      "nothing was posted. Stop. Ask the person to reply on the item from a tracker account other than flow's, or to hand it back with `flow release ACME-12` so it starts over."
    );
    expect(comments(tracker)).toEqual([]);
  });

  // DOR-3795: the drain never counts flow's own comment as the reply, so a
  // parked drain run with no question would resume on nothing. The drain test
  // in runner.test.ts drives the whole park; this pins the refusal.
  it("refuses a person's words on a parked drain run with no question, posting nothing", async () => {
    writeRun({
      stage: 'execute',
      status: 'running',
      drain: drain({ phase: 'parked', parkedAt: '2026-09-26T11:00:00.000Z' }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
    const result = await flow(['answer', 'ACME-12', '--text', 'Fix it.'], {
      tracker,
      env: person(),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(result.json.error).not.toHaveProperty('kind');
    expect(result.stderr).toContain(
      "nothing was posted. Stop. Ask the person to reply on the item from a tracker account other than flow's, or to hand it back with `flow release ACME-12` so it starts over."
    );
    expect(comments(tracker)).toEqual([]);
    expect(stored().question).toBeUndefined();
  });

  // DOR-3795: the drain reads only the question asked for the current park,
  // so an open question left from an earlier park would take the words and
  // resume nothing.
  it("refuses a person's words on a drain run whose question is from an earlier park", async () => {
    writeRun({
      stage: 'execute',
      status: 'running',
      question: { ...floorQuestion({ floor: [] }), askedAt: '2026-09-26T10:30:00.000Z' },
      drain: drain({ phase: 'parked', parkedAt: '2026-09-26T11:00:00.000Z' }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
    const result = await flow(['answer', 'ACME-12', '--text', 'Fix it.'], {
      tracker,
      env: person(),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(comments(tracker)).toEqual([]);
    expect(stored().question?.answer).toBeUndefined();
  });

  it('does not call a pick that may not stand yet settled', async () => {
    writeRun({
      stage: 'execute',
      status: 'running',
      question: floorQuestion({
        floor: [],
        checkAfter: null,
        decideBy: '2099-09-26T15:00:00.000Z',
      }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
    const result = await flow(['answer', 'ACME-12', '--pick', '--by', 'agent-default'], {
      tracker,
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(result.json.error).not.toHaveProperty('kind');
  });

  // DOR-3775: a person's answer that met a busy lock wasn't recorded, and flow
  // says so in a way DorkOS can tell from "someone else answered".
  it('records and posts nothing on a busy store, and the retry goes through', async () => {
    writeRun({
      stage: 'execute',
      status: 'running',
      question: floorQuestion({ floor: [], checkAfter: null }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
    const release = holdStoreLock();
    const busy = await flow(['answer', 'ACME-12', '--text', 'Hold it.'], {
      tracker,
      env: person(),
    });
    release();
    expect(busy.code).toBe(EXIT.precondition);
    expect(busy.json.error).toMatchObject({ kind: 'busy' });
    expect(comments(tracker)).toEqual([]);
    expect(stored().question?.answer).toBeUndefined();
    expect(personLines()).toEqual([]);

    const retry = await flow(['answer', 'ACME-12', '--text', 'Hold it.'], {
      tracker,
      env: person(),
    });
    expect(retry.code).toBe(EXIT.ok);
    expect(stored().question?.answer?.text).toBe('Hold it.');
    expect(comments(tracker)).toHaveLength(1);
  });

  // The retry DOR-3775 added only runs the verb again, so a spend's pick must meet
  // the same refusal on every try: never "busy", and never recorded.
  it("refuses a spend's pick while the store is busy and on every retry after", async () => {
    writeRun({
      stage: 'execute',
      status: 'running',
      question: floorQuestion({
        floor: ['secrets-or-spend'],
        checkAfter: null,
        decideBy: '2026-09-26T11:30:00.000Z',
      }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
    const pick = ['answer', 'ACME-12', '--pick', '--by', 'agent-default'];
    const release = holdStoreLock();
    const busy = await flow(['answer', 'ACME-12', '--text', 'Hold it.'], {
      tracker,
      env: person(),
    });
    expect(busy.json.error).toMatchObject({ kind: 'busy' });
    const whileBusy = await flow(pick, { tracker });
    release();
    const retry = await flow(pick, { tracker });
    for (const refused of [whileBusy, retry]) {
      expect(refused.code).toBe(EXIT.precondition);
      expect(refused.json.error).not.toHaveProperty('kind');
      expect(refused.stderr).toContain('only a person answers it');
    }
    expect(stored().question?.answer).toBeUndefined();
    expect(comments(tracker)).toEqual([]);
  });

  // A new question takes the old one's place, and any answer still on it.
  describe("flow ask over a person's answer nothing has used", () => {
    const dropped = () =>
      journalText()
        .split('\n')
        .filter((line) => line.includes('"answer.dropped"'));
    const overAnswer = async (
      answer: Record<string, unknown>,
      fields: object = {},
      during: () => () => void = () => () => {}
    ) => {
      writeRun({
        stage: 'execute',
        status: 'running',
        question: floorQuestion({ floor: [], checkAfter: null, answer, ...fields }),
      });
      const tracker = new FakeTracker({ team: ACME_TEAM, items: [parkedItem()] });
      const release = during();
      const result = await flow(
        [
          'ask',
          'ACME-12',
          '--question',
          'Which one?',
          '--choice',
          'A',
          '--choice',
          'B',
          '--pick',
          '1',
          '--why',
          'Safer.',
        ],
        { tracker }
      );
      release();
      return result;
    };
    const at = '2026-09-26T11:40:00.000Z';

    it('leaves one line for the person, without the words', async () => {
      const result = await overAnswer({ text: 'Private words.', at, by: 'person' });
      expect(result.code).toBe(EXIT.ok);
      expect(stored().question?.answer).toBeUndefined();
      expect(dropped()).toHaveLength(1);
      expect(JSON.parse(dropped()[0])).toMatchObject({ item: 'ACME-12' });
      expect(journalText()).not.toContain('Private words.');
    });

    it('leaves none when the store was busy, as nothing was dropped', async () => {
      const result = await overAnswer({ text: 'No', at, by: 'person' }, {}, holdStoreLock);
      expect(result.code).not.toBe(EXIT.ok);
      expect(stored().question?.answer?.text).toBe('No');
      expect(dropped()).toEqual([]);
    });

    it("leaves none for an agent's pick, or an answer already handed over", async () => {
      await overAnswer({ text: 'Pick', at, by: 'agent-default' });
      await overAnswer({ text: 'No', at, by: 'person' }, { answerHandedOverAt: at });
      expect(dropped()).toEqual([]);
    });
  });

  // Finding 10: the floor the deadline was promised on is the one the pick is
  // judged by. A trigger the project took off its floor gets a deadline, and
  // the pick then stands at it.
  it('judges the pick by the same floor that set the deadline', async () => {
    project.config({
      tracker: 'fake',
      identity: { agent: 'agent-1' },
      involvement: { calibration: { alwaysAsk: ['scope-change'] } },
    });
    dial({ dial: 'tell', questionDeadlineMinutes: 60 });
    writeRun({ stage: 'execute', status: 'running' });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const ask = await flow(
      [
        'ask',
        'ACME-12',
        '--question',
        'Rename it?',
        '--choice',
        'Yes',
        '--choice',
        'No',
        '--pick',
        '1',
        '--why',
        'Clearer.',
        '--floor',
        'outward-facing',
      ],
      { tracker }
    );
    expect(ask.code).toBe(EXIT.ok);
    expect(stored().question).toMatchObject({ floor: [], decideBy: '2026-09-26T13:00:00.000Z' });
    const pick = await flow(['answer', 'ACME-12', '--pick', '--by', 'agent-default'], {
      tracker,
      now: '2026-09-26T13:00:00.000Z',
    });
    expect(pick.code).toBe(EXIT.ok);
  });

  // Finding 11: with no run, nothing keeps a deadline, so none is promised;
  // and a deadline without its zone is refused.
  it('promises no deadline without a run, and wants a zone on --decide-by', async () => {
    dial({ dial: 'tell' });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const ask = [
      'ask',
      'ACME-12',
      '--question',
      'Rename it?',
      '--choice',
      'Yes',
      '--choice',
      'No',
      '--pick',
      '1',
      '--why',
      'Clearer.',
    ];
    const result = await flow(ask, { tracker });
    expect(result.code).toBe(EXIT.ok);
    expect(result.json).toMatchObject({ answeredBy: 'person', answeredByAtDeadline: null });
    expect(comments(tracker)[0]).toContain("I won't go ahead until you answer.");
    writeRun({ stage: 'execute', status: 'running' });
    const noZone = await flow([...ask, '--decide-by', '2026-09-26T15:00:00'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
    });
    expect(noZone.code).toBe(EXIT.usage);
  });

  // DOR-3262: land.preArm checks never run inside flow review (DorkOS stops it
  // after a few minutes). A drain run approved at its reviewed commit is handed
  // to the drain, which runs them and arms; the approval ships either way.
  it('hands a drain run whose pre-arm checks apply to the drain', async () => {
    const pr = {
      repo: 'acme/app',
      number: 7,
      url: 'https://github.com/acme/app/pull/7',
      armed: false,
      disarmedForReview: false,
      armRefusedAt: 'abc1234def',
    };
    writeRun({
      stage: 'verify',
      drain: drain({
        phase: 'watching',
        pushedSha: 'abc1234def',
        verdict: 'clean',
        reviewedSha: 'abc1234def',
        pr,
      }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const guard = recordingGuard(() => refusal('pre-arm-deferred'));
    const result = await flow(['review', 'ACME-12', '--approve'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
      guard,
    });
    expect(result.code).toBe(EXIT.ok);
    expect(guard.requests[0].preArm).toBe('defer');
    // A person's approval may arm even where the repo's own opener owns auto-merge (DOR-5203).
    expect(guard.requests[0].openerArm).toBe('allow');
    expect(comments(tracker)).toEqual(['Shipped from DorkOS.']);
    expect(result.forge.calls.some((call) => call.method === 'arm')).toBe(false);
    expect(result.json).toMatchObject({ armed: false, armHandedToDrain: true, armRefused: null });
    expect(String(result.json.note)).toMatch(
      /The drain arms PR #7 as soon as flow's arm guard allows it/
    );
    // One rule for every arm, so the guard is asked once.
    expect(guard.requests).toHaveLength(1);
    // A fresh request: a pre-arm refusal recorded before is cleared.
    expect(stored().drain?.pr).toMatchObject({
      number: 7,
      armed: false,
      disarmedForReview: true,
      armRefusedAt: null,
    });
  });

  // Security's check turns green on its own once Security signs off the head,
  // and the drain asks again each pass, so a refusal on it is a hand-off.
  it.each([
    'security-check-missing',
    'security-check-pending',
    'security-check-failed',
    'security-check-stale',
  ] as const)("hands a drain run waiting on Security's check to the drain: %s", async (slug) => {
    writeRun({
      stage: 'verify',
      drain: drain({
        phase: 'watching',
        pushedSha: 'abc1234def',
        verdict: 'clean',
        reviewedSha: 'abc1234def',
        pr: {
          repo: 'acme/app',
          number: 7,
          url: 'https://github.com/acme/app/pull/7',
          armed: false,
          disarmedForReview: false,
        },
      }),
    });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const guard = recordingGuard(() => refusal(slug));
    const result = await flow(['review', 'ACME-12', '--approve'], {
      tracker,
      forge: fakeForge({ head: 'abc1234def' }),
      guard,
    });
    expect(result.code).toBe(EXIT.ok);
    expect(guard.requests).toHaveLength(1);
    // Handed to the drain, and the person still sees what it waits on.
    expect(result.json).toMatchObject({
      armed: false,
      armHandedToDrain: true,
      armRefused: { reason: slug },
    });
    expect(String(result.json.note)).toMatch(/The drain arms PR #7 once this is settled/);
    expect(stored().drain?.pr).toMatchObject({ armed: false, disarmedForReview: true });
  });

  it('hands a drain run blocked by another dependency PR to the drain, not to a person', async () => {
    writeRun({
      stage: 'verify',
      drain: drain({
        phase: 'watching',
        pushedSha: 'abc1234def',
        verdict: 'clean',
        reviewedSha: 'abc1234def',
        pr: {
          repo: 'acme/app',
          number: 7,
          url: 'https://github.com/acme/app/pull/7',
          armed: false,
          disarmedForReview: false,
        },
      }),
    });
    const result = await flow(['review', 'ACME-12', '--approve'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def' }),
      guard: recordingGuard(() => refusal('dependency-queue-busy')),
    });
    expect(result.json).toMatchObject({ armed: false, armHandedToDrain: true, armRefused: null });
    expect(String(result.json.note)).not.toMatch(/Merge it yourself/);
    expect(stored().drain?.pr).toMatchObject({ disarmedForReview: true });
  });

  it('a run outside the drain whose pre-arm checks apply is left for a person to merge', async () => {
    writeRun();
    const result = await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234def'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def' }),
      guard: recordingGuard(() => refusal('pre-arm-deferred')),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(result.json).toMatchObject({
      armed: false,
      armHandedToDrain: false,
      armRefused: { reason: 'pre-arm-deferred' },
    });
    expect(String(result.json.note)).toMatch(/Merge it yourself/);
  });

  // Finding 4: a person ships the commit they saw. A drain run arms the
  // reviewed commit; any other run arms the head the person names with
  // --head, and a head that moved since is refused.
  it('arms only the commit the person approved', async () => {
    writeRun({
      stage: 'verify',
      drain: drain({
        phase: 'watching',
        pushedSha: 'abc1234def',
        verdict: 'clean',
        reviewedSha: 'abc1234def',
      }),
    });
    const drained = await flow(['review', 'ACME-12', '--approve'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def' }),
    });
    expect(drained.code).toBe(EXIT.ok);
    expect(drained.forge.calls).toContainEqual({ method: 'arm', arg: [7, 'abc1234def'] });
    const drainMoved = await flow(['review', 'ACME-12', '--approve'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'feed999' }),
    });
    expect(drainMoved.code).toBe(EXIT.precondition);
    expect(drainMoved.forge.calls.some((call) => call.method === 'arm')).toBe(false);

    writeRun();
    const moved = await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234def'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'feed999' }),
    });
    expect(moved.code).toBe(EXIT.precondition);
    expect(moved.forge.calls.some((call) => call.method === 'arm')).toBe(false);

    const unknown = await flow(['review', 'ACME-12', '--approve'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'feed999' }),
    });
    expect(unknown.code).toBe(EXIT.ok);
    expect(unknown.json.armed).toBe(false);
    expect(unknown.forge.calls.some((call) => call.method === 'arm')).toBe(false);
  });

  // Finding 11: the reviewer agent ships only when the checks passed: not
  // while any still runs, and not without a PR whose checks it can read.
  it('lets the reviewer agent ship only past passed checks', async () => {
    project.config({
      tracker: 'fake',
      identity: { agent: 'agent-1' },
      gates: { review: { mergeOnApproval: false } },
    });
    dial({ dial: 'auto' });
    const clean = {
      tokenHash: 'h',
      sha: 'abc1234def',
      verdict: 'clean' as const,
      reviewedSha: 'abc1234def',
    };
    writeRun({ review: clean });
    const pending = await flow(['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def', pending: 1 }),
    });
    expect(pending.code).toBe(EXIT.precondition);
    const noPr = await flow(['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def', pr: false }),
    });
    expect(noPr.code).toBe(EXIT.precondition);
  });

  // The review.approved journal line records who shipped it.
  it('journals a reviewer agent approval as review.approved', async () => {
    dial({ dial: 'auto' });
    writeRun({
      review: { tokenHash: 'h', sha: 'abc1234def', verdict: 'clean', reviewedSha: 'abc1234def' },
    });
    const result = await flow(['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def' }),
    });
    expect(result.code).toBe(EXIT.ok);
    const journal = readFileSync(path.join(project.dir, '.dork', 'flow', 'journal.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(journal).toContainEqual(
      expect.objectContaining({
        kind: 'review.approved',
        by: 'reviewer-agent',
        sha7: 'abc1234',
        item: 'ACME-12',
      })
    );
  });

  // DOR-5203: only a person's approval may arm where the repo's own opener owns
  // auto-merge. The reviewer agent's ship asks as itself and is refused, and
  // nothing hands the arm to the drain.
  it("a reviewer agent's approval never arms a PR the repo's opener owns", async () => {
    dial({ dial: 'auto' });
    writeRun({
      stage: 'verify',
      review: { tokenHash: 'h', sha: 'abc1234def', verdict: 'clean', reviewedSha: 'abc1234def' },
      drain: drain({
        phase: 'watching',
        pushedSha: 'abc1234def',
        verdict: 'clean',
        reviewedSha: 'abc1234def',
        pr: {
          repo: 'acme/app',
          number: 7,
          url: 'https://github.com/acme/app/pull/7',
          armed: false,
          disarmedForReview: false,
          openedBy: 'land.openCommand',
          openerArmed: false,
        },
      }),
    });
    // The real guard's rule: on an opener repo, only `allow` goes on.
    const guard = recordingGuard((request) =>
      request.openerArm === 'allow'
        ? { ok: true, preArm: [], merge: 'queue' }
        : refusal('opener-owns-arm')
    );
    const result = await flow(['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def' }),
      guard,
    });
    expect(result.code).toBe(EXIT.ok);
    expect(guard.requests.map((r) => r.openerArm)).toEqual(['refuse']);
    expect(result.forge.calls.some((call) => call.method === 'arm')).toBe(false);
    expect(result.json).toMatchObject({ armed: false, armRefused: { reason: 'opener-owns-arm' } });
    expect(stored().drain?.pr).toMatchObject({ armed: false, disarmedForReview: false });
  });
});

describe('re-review fixes (DOR-2528)', () => {
  const clean = {
    tokenHash: 'h',
    sha: 'abc1234def',
    verdict: 'clean' as const,
    reviewedSha: 'abc1234def',
  };

  // N2: DorkOS's handler ships with `flow review --approve --by person` and no
  // --head; the run's clean reviewed commit is what gets armed.
  it("arms the run's clean reviewed commit when no --head is given", async () => {
    writeRun({ review: clean });
    const result = await flow(['review', 'ACME-12', '--approve'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def' }),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(result.forge.calls).toContainEqual({ method: 'arm', arg: [7, 'abc1234def'] });
  });

  // N2: with no known commit, say what happened without asking anyone to type a flag.
  // Third review: DorkOS's handler passes --head, the commit the ask showed,
  // so a person's 👍 on a run with no recorded review still arms that commit.
  it('arms the commit the ask showed, passed with --head', async () => {
    writeRun();
    const result = await flow(['review', 'ACME-12', '--approve', '--head', 'abc1234def'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def' }),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(result.forge.calls).toContainEqual({ method: 'arm', arg: [7, 'abc1234def'] });
  });

  it('explains an approval it could not arm, without asking for a flag', async () => {
    writeRun();
    let text = '';
    const result = await flow(['review', 'ACME-12', '--approve'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def' }),
    });
    expect(result.code).toBe(EXIT.ok);
    text = JSON.stringify(result.json);
    expect(result.json.armed).toBe(false);
    // Third review: say what is true, not a promise nothing keeps.
    expect(result.json.note).toBe(
      "Approved. Merge it yourself; flow didn't turn on auto-merge because it couldn't tell which commit you approved."
    );
    expect(text).not.toContain('--head');
  });

  // N4: when the PR will be armed, checks still running are fine (the forge's
  // auto-merge waits for them); failing ones are not.
  it('lets the reviewer agent ship past running checks when the PR is armed', async () => {
    dial({ dial: 'auto' });
    writeRun({ review: clean });
    const result = await flow(['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: 'abc1234def', pending: 2 }),
    });
    expect(result.code).toBe(EXIT.ok);
    expect(result.forge.calls).toContainEqual({ method: 'arm', arg: [7, 'abc1234def'] });
  });

  // N4: without the arm every check must pass, and --wait is the retry point:
  // it waits for the checks instead of handing the gate to a person.
  it('waits for the checks with --wait when the PR will not be armed', async () => {
    project.config({
      tracker: 'fake',
      identity: { agent: 'agent-1' },
      gates: { review: { mergeOnApproval: false } },
    });
    dial({ dial: 'auto' });
    writeRun({ review: clean });
    const result = await flow(
      ['review', 'ACME-12', '--approve', '--by', 'reviewer-agent', '--wait'],
      {
        tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
        forge: fakeForge({ head: 'abc1234def', pending: [2, 1, 0] }),
      }
    );
    expect(result.code).toBe(EXIT.ok);
    expect(result.json).toMatchObject({ verdict: 'approved', by: 'reviewer-agent' });
  });

  // N4: VERIFY's reviewer runs as a session of its own, started through the
  // launcher, in its own worktree; the token is only in its brief.
  it("launches VERIFY's reviewer as its own session with the token only in its brief", async () => {
    const head = git('rev-parse', 'HEAD');
    writeRun({ stage: 'verify', status: 'running' });
    const starts: { req: LaunchRequest }[] = [];
    const result = await flow(['report', 'ACME-12', 'review-launch', '--sha', 'HEAD'], {
      launcher: (host) => fakeLauncher(host, starts),
    });
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(starts).toHaveLength(1);
    const { req } = starts[0];
    expect(req.role).toBe('reviewer');
    expect(req.cwd).not.toBe(project.dir);
    expect(git('-C', req.cwd, 'rev-parse', 'HEAD')).toBe(head);
    const brief = readFileSync(req.promptFile, 'utf8');
    const token = /--token ([0-9a-f]{32})/.exec(brief)?.[1] as string;
    expect(token).toBeDefined();
    expect(JSON.stringify(result.json)).not.toContain(token);
    expect(stored().review?.tokenHash).toBe(
      (await import('node:crypto')).createHash('sha256').update(token).digest('hex')
    );
    // The launched reviewer's verdict (from its own worktree) is token-bound.
    const verdict = await flow(
      ['report', 'ACME-12', 'verdict', '--sha', head, '--token', token, '--clean'],
      { cwd: req.cwd }
    );
    expect(verdict.code, verdict.stderr).toBe(EXIT.ok);
    expect(stored().review).toMatchObject({ verdict: 'clean', reviewedSha: head });
  });

  // Third review: the launched reviewer's session is recorded, so it can be
  // reached or stopped.
  it('records the launched reviewer on the run', async () => {
    writeRun({ stage: 'verify', status: 'running' });
    const starts: { req: LaunchRequest }[] = [];
    const result = await flow(['report', 'ACME-12', 'review-launch', '--sha', 'HEAD'], {
      launcher: (host) => fakeLauncher(host, starts),
    });
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(stored().review?.reviewer).toMatchObject({
      sessionId: starts[0].req.sessionId,
      cwd: starts[0].req.cwd,
    });
  });

  // Third review: a failed launch never removes a worktree it did not add
  // (an earlier launch's, a live reviewer's).
  it('keeps a worktree it did not add when the launch fails', async () => {
    writeRun({ stage: 'verify', status: 'running' });
    const first: { req: LaunchRequest }[] = [];
    await flow(['report', 'ACME-12', 'review-launch', '--sha', 'HEAD'], {
      launcher: (host) => fakeLauncher(host, first),
    });
    const existing = first[0].req.cwd;
    const again = await flow(['report', 'ACME-12', 'review-launch', '--sha', 'HEAD'], {
      launcher: (host) => fakeLauncher(host, [], new LaunchError('unavailable', 'no claude')),
    });
    expect(again.code).toBe(EXIT.precondition);
    expect(existsSync(existing)).toBe(true);
  });

  // A launch that fails leaves nothing behind.
  it('leaves no review behind when the reviewer does not start', async () => {
    writeRun({ stage: 'verify', status: 'running' });
    const result = await flow(['report', 'ACME-12', 'review-launch', '--sha', 'HEAD'], {
      launcher: (host) => fakeLauncher(host, [], new LaunchError('unavailable', 'no claude')),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(stored().review).toBeUndefined();
  });
});

describe('the reviewer agent ships with auto-merge off (DOR-2535)', () => {
  const HEAD = 'abc1234def';
  const clean = { tokenHash: 'h', sha: HEAD, verdict: 'clean' as const, reviewedSha: HEAD };
  const ship = ['review', 'ACME-12', '--approve', '--by', 'reviewer-agent'];

  /** Auto-merge off, the dial at Just do it, and a clean review at HEAD. */
  function setUp(review: Record<string, unknown> = {}): void {
    project.config({
      tracker: 'fake',
      identity: { agent: 'agent-1' },
      gates: { review: { mergeOnApproval: false, ...review } },
    });
    dial({ dial: 'auto' });
    writeRun({ review: clean });
  }

  /** `NOW` plus `minutes`. */
  function later(minutes: number): string {
    return new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
  }

  // Purpose: one call that blocks for hours outlives an agent's command
  // timeout. Without --wait the check returns at once, posts nothing, and saves
  // the retry point. Fails if the verb sleeps, ships, or forgets the wait.
  it('returns pending at once, posts nothing, and saves the retry point', async () => {
    setUp();
    let slept = 0;
    const result = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 2 }),
      sleep: async () => {
        slept += 1;
      },
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(result.json).toMatchObject({
      ok: false,
      verdict: 'pending',
      checks: { state: 'pending', pending: 2, waitingSince: NOW },
      retryRecorded: true,
    });
    expect(slept).toBe(0);
    expect(comments(result.tracker)).toEqual([]);
    expect(result.forge.calls.filter((c) => c.method === 'prStatus')).toHaveLength(1);
    expect(stored().shipWait).toEqual({ sha: HEAD, since: NOW, checkedAt: NOW });
  });

  // Purpose: the drain's next tick runs the same command; once the checks
  // passed it ships exactly once and the retry point is gone, so the tick stops.
  it('ships on a later check once the checks passed, and clears the retry point', async () => {
    setUp();
    await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 1 }),
    });
    expect(stored().shipWait).toBeDefined();
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(ship, {
      tracker,
      forge: fakeForge({ head: HEAD, pending: 0 }),
      now: later(5),
    });
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(result.json).toMatchObject({ verdict: 'approved', armed: false, checks: null });
    expect(comments(tracker)).toHaveLength(1);
    expect(stored().shipWait).toBeUndefined();
  });

  // Purpose: a check that fails while the reviewer agent waits is a refusal,
  // and a refusal ends the wait, so the drain hands the gate to a person once
  // instead of re-checking forever.
  it('refuses a failing check and clears the retry point', async () => {
    setUp();
    await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 1 }),
    });
    const result = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, failing: ['test'] }),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(result.json.verdict).toBeUndefined();
    expect(result.stderr + JSON.stringify(result.json)).toContain('failing checks (test)');
    expect(stored().shipWait).toBeUndefined();
  });

  // Purpose: a repo with no CI reports no checks, ever. With none required it
  // waits out the grace from the FIRST look (kept across calls), then ships and
  // says plainly that no checks ran. Fails if "no checks" is pending forever or
  // passes at once.
  it('counts no checks as passed after the grace when none are required, and says so', async () => {
    setUp();
    const first = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 1, reported: 0 }),
    });
    expect(first.code).toBe(EXIT.precondition);
    expect((first.json.checks as { why: string }).why).toContain(
      'none are required, so flow counts that as passed in about 10 minutes'
    );
    const early = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 1, reported: 0 }),
      now: later(9),
    });
    expect(early.code).toBe(EXIT.precondition);
    expect(stored().shipWait?.since).toBe(NOW);
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const result = await flow(ship, {
      tracker,
      forge: fakeForge({ head: HEAD, pending: 1, reported: 0 }),
      now: later(10),
    });
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(result.json).toMatchObject({ verdict: 'approved', checks: 'none' });
    expect(result.json.note).toContain(
      'No checks ran on PR #7, and work requires none, so flow counted that as passed after 10 minutes.'
    );
    expect(comments(tracker)).toHaveLength(1);
    expect(stored().shipWait).toBeUndefined();
  });

  // Purpose: a wait saved for an older commit says nothing about this one: the
  // grace restarts for the new head.
  it('restarts the no-checks grace for a new head', async () => {
    setUp();
    writeRun({
      review: clean,
      shipWait: { sha: '0ld0ld0', since: later(-60), checkedAt: later(-50) },
    });
    const result = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 1, reported: 0 }),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(stored().shipWait).toEqual({ sha: HEAD, since: NOW, checkedAt: NOW });
  });

  // Purpose: "no checks" passes only when the base requires none, the forge
  // can tell, and the setting allows it. Each case stays pending past the grace.
  it.each([
    [
      'a required check has not started',
      { required: ['build'] },
      {},
      'not started on PR #7 (build)',
    ],
    ['the forge cannot list required checks', { required: 'missing' as const }, {}, 'cannot tell'],
    ['reading required checks fails', { required: 'throw' as const }, {}, 'HTTP 403'],
    ['the setting is null', {}, { noChecksPassAfterMinutes: null }, 'never counts that as passed'],
  ])('keeps no checks pending when %s', async (_name, forgeOpts, review, why) => {
    setUp(review);
    writeRun({ review: clean, shipWait: { sha: HEAD, since: later(-120), checkedAt: later(-1) } });
    const result = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 1, reported: 0, ...forgeOpts }),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(result.json.verdict).toBe('pending');
    expect((result.json.checks as { why: string }).why).toContain(why);
  });

  // Purpose: --wait still works for a person, and its waiting counts toward the
  // no-checks grace even on a clock that does not move.
  it('--wait waits out the no-checks grace in one call', async () => {
    setUp();
    let slept = 0;
    const result = await flow([...ship, '--wait-minutes', '15'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 1, reported: 0 }),
      sleep: async () => {
        slept += 1;
      },
    });
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(result.json.checks).toBe('none');
    expect(slept).toBe(10);
  });

  // Purpose: a --wait that runs out returns pending with the retry point saved,
  // so the drain picks it up, the same as a --wait an agent's timeout killed.
  it('--wait that runs out leaves the retry point', async () => {
    setUp();
    const result = await flow([...ship, '--wait-minutes', '2'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 3 }),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect((result.json.checks as { why: string }).why).toContain('after 2 minutes of waiting');
    expect(stored().shipWait?.sha).toBe(HEAD);
  });

  // Purpose: a dry run writes nothing, the retry point included.
  it('saves nothing on a dry run', async () => {
    setUp();
    const result = await flow([...ship, '--dry-run'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 1 }),
    });
    expect(result.json).toMatchObject({ verdict: 'pending', retryRecorded: false });
    expect(stored().shipWait).toBeUndefined();
  });

  // Purpose: a person who ships or sends the work back ends the reviewer
  // agent's wait too.
  it('clears the retry point when a person ships', async () => {
    setUp();
    writeRun({ review: clean, shipWait: { sha: HEAD, since: NOW, checkedAt: NOW } });
    const result = await flow(['review', 'ACME-12', '--approve'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD }),
    });
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(stored().shipWait).toBeUndefined();
  });

  // Review fix 3: a push since the reviewer agent checked HEAD must not be
  // approved under HEAD's review (nor inherit its no-checks clock).
  it('refuses when the PR moves to another commit, mid-wait or between ticks', async () => {
    setUp();
    const midWait = await flow([...ship, '--wait-minutes', '5'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 1, prHead: [HEAD, 'beef0001'] }),
    });
    expect(midWait.code).toBe(EXIT.precondition);
    expect(midWait.stderr + JSON.stringify(midWait.json)).toContain('moved to beef000');
    expect(stored().shipWait).toBeUndefined();
    writeRun({ review: clean, shipWait: { sha: HEAD, since: later(-60), checkedAt: later(-1) } });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const later_ = await flow(ship, {
      tracker,
      forge: fakeForge({ head: HEAD, pending: 1, reported: 0, prHead: 'beef0001' }),
    });
    expect(later_.code).toBe(EXIT.precondition);
    expect(comments(tracker)).toEqual([]);
  });

  // Review fix 4: a refusal from anywhere ends the wait, so step 2a stops
  // handing the same item to a person every tick.
  it('clears the wait when the run has left the gate or the item is closed', async () => {
    setUp();
    writeRun({
      review: clean,
      stage: 'execute',
      status: 'running',
      shipWait: { sha: HEAD, since: NOW, checkedAt: NOW },
    });
    const left = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD }),
    });
    expect(left.code).toBe(EXIT.precondition);
    expect(stored().shipWait).toBeUndefined();
    writeRun({ review: clean, shipWait: { sha: HEAD, since: NOW, checkedAt: NOW } });
    const closed = await flow(ship, {
      tracker: new FakeTracker({
        team: ACME_TEAM,
        items: [item('ACME-12', { stateCategory: 'completed', stateName: 'Done' })],
      }),
      forge: fakeForge({ head: HEAD }),
    });
    expect(closed.code).toBe(EXIT.precondition);
    expect(stored().shipWait).toBeUndefined();
  });

  // Re-review (a): the wait is found whatever case the identifier was typed in.
  it('clears the wait for an identifier typed in another case', async () => {
    setUp();
    writeRun({
      review: clean,
      stage: 'execute',
      status: 'running',
      shipWait: { sha: HEAD, since: NOW, checkedAt: NOW },
    });
    const result = await flow(['review', 'acme-12', '--approve', '--by', 'reviewer-agent'], {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD }),
    });
    expect(result.code).toBe(EXIT.precondition);
    expect(stored().shipWait).toBeUndefined();
  });

  // Re-review (b): a store that cannot be written while clearing the wait
  // never replaces the refusal (exit 5) with an internal error.
  it('keeps the refusal when the wait cannot be cleared', async () => {
    setUp();
    writeRun({
      review: clean,
      stage: 'execute',
      status: 'running',
      shipWait: { sha: HEAD, since: NOW, checkedAt: NOW },
    });
    const dir = path.join(project.dir, '.dork', 'flow');
    chmodSync(dir, 0o555);
    try {
      const result = await flow(ship, {
        tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
        forge: fakeForge({ head: HEAD }),
      });
      expect(result.code, result.stderr).toBe(EXIT.precondition);
      expect(result.stderr + JSON.stringify(result.json)).toContain(
        'not waiting at the review gate'
      );
    } finally {
      chmodSync(dir, 0o755);
    }
  });

  // Review fix 4: a forge outage is not a refusal: the wait stays for the next tick.
  it('keeps the wait when the forge cannot be read (exit 4)', async () => {
    setUp();
    writeRun({ review: clean, shipWait: { sha: HEAD, since: NOW, checkedAt: NOW } });
    const result = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, statusError: 'gh: HTTP 502' }),
    });
    expect(result.code).toBe(EXIT.tracker);
    expect(stored().shipWait).toEqual({ sha: HEAD, since: NOW, checkedAt: NOW });
  });

  // Review fix 6: the wait ends BEFORE the comment, so a later tick can never
  // ship (and comment) twice; a comment that fails puts the wait back.
  it('ends the wait before posting, and restores it when posting fails', async () => {
    setUp();
    writeRun({ review: clean, shipWait: { sha: HEAD, since: NOW, checkedAt: NOW } });
    const tracker = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    const post = tracker.adapter.comment.bind(tracker.adapter);
    let waitAtPost: unknown = 'unread';
    tracker.adapter.comment = async (...args: Parameters<typeof post>) => {
      waitAtPost = stored().shipWait;
      return post(...args);
    };
    const shipped = await flow(ship, { tracker, forge: fakeForge({ head: HEAD, pending: 0 }) });
    expect(shipped.code, shipped.stderr).toBe(EXIT.ok);
    expect(waitAtPost).toBeUndefined();

    writeRun({ review: clean, shipWait: { sha: HEAD, since: NOW, checkedAt: NOW } });
    const down = new FakeTracker({ team: ACME_TEAM, items: [started()] });
    down.adapter.comment = async () => {
      throw new TrackerError('tracker unreachable');
    };
    const failed = await flow(ship, {
      tracker: down,
      forge: fakeForge({ head: HEAD, pending: 0 }),
    });
    expect(failed.code).toBe(EXIT.tracker);
    expect(stored().shipWait).toEqual({ sha: HEAD, since: NOW, checkedAt: NOW });
  });

  // Review fix 8: an optional check passing does not stand in for a required
  // one that never reported.
  it('waits for a required check that never reported, even when others passed', async () => {
    setUp();
    const missing = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({
        head: HEAD,
        pending: 0,
        reported: 1,
        checkNames: ['lint'],
        required: ['build'],
      }),
    });
    expect(missing.code).toBe(EXIT.precondition);
    expect((missing.json.checks as { why: string }).why).toContain('not started on PR #7 (build)');
    const present = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({
        head: HEAD,
        pending: 0,
        reported: 2,
        checkNames: ['lint', 'build'],
        required: ['build'],
      }),
    });
    expect(present.code, present.stderr).toBe(EXIT.ok);
  });

  // Purpose: the default setup (auto-merge on) is untouched: running or absent
  // checks never hold the ship, nothing is saved, and required checks are not read.
  it('leaves auto-merge-on projects as they were', async () => {
    dial({ dial: 'auto' });
    writeRun({ review: clean });
    const result = await flow(ship, {
      tracker: new FakeTracker({ team: ACME_TEAM, items: [started()] }),
      forge: fakeForge({ head: HEAD, pending: 1, reported: 0 }),
    });
    expect(result.code, result.stderr).toBe(EXIT.ok);
    expect(result.json).toMatchObject({ armed: true, checks: null });
    expect(result.forge.calls.some((c) => c.method === 'requiredChecks')).toBe(false);
    expect(stored().shipWait).toBeUndefined();
  });
});
