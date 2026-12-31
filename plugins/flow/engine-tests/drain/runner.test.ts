/**
 * `flow drain` end to end with fakes (spec `flow-handoff-dispatch` §4, task
 * 3.5): driven through `main` with the shipped verb table, against a real temp
 * git project with a bare `origin` and a temp DorkOS home. The launcher, the
 * forge and the tracker are fakes that record every call; git is real, except
 * that `git remote get-url origin` answers a GitHub address so the forge
 * resolves. The worker's and reviewer's own verbs (`flow checkpoint`, `flow
 * report`, `flow pr`, `flow done`) run for real, so the review gate is the
 * shipped one.
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { realProcessRunner, type ProcessRunner } from '../../scripts/cli/context.ts';
import { drain, type DrainOptions } from '../../scripts/cli/drain.ts';
import { grantFile, makeGrant } from '../../scripts/drain-bypass.ts';
import { BRIEF_VARS, renderBrief, renderTemplate } from '../../scripts/drain/briefs.ts';
import { cappedHandle, prStatusFact, REVIEWER_BRIEF_PATH } from '../../scripts/drain/runner.ts';
import type { DrainState } from '../../scripts/drain/state.ts';
import { dueForSnapshot } from '../../scripts/drain/usage-sample.ts';
import { EXIT } from '../../scripts/errors.ts';
import type { FlowRun } from '../../scripts/flow-run.ts';
import { openFlowStateFile } from '../../scripts/flow-state-file.ts';
import { main, VERBS } from '../../scripts/flow.ts';
import type { CreatePrInput, Forge, PrStatus } from '../../scripts/forge/types.ts';
import { LaunchError, type SessionState } from '../../scripts/launchers/types.ts';
import { createDorkosLauncher } from '../../scripts/launchers/dorkos.ts';
import * as claim from '../../scripts/cli/claim.ts';
import { fakeLaunchers, type LauncherLog, type LauncherScript } from './recording-launchers.ts';
import { FakeTracker } from '../../scripts/tracker/fake.ts';
import { guardArm } from '../../scripts/land/arm-guard.ts';
import { recordingGuard, refusal, type RecordingGuard } from '../fixtures/land/recording-guard.ts';
import { ACME_TEAM, item, makeProject, type WriteProject } from '../cli/write-harness.ts';

// Every case drives real git and several CLI runs; a loaded machine needs the room.
vi.setConfig({ testTimeout: 60_000 });

const FLOW_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const T0 = Date.parse('2026-09-26T12:00:00.000Z');

let project: WriteProject;
let origin: string;
let dorkHome: string;
let clock: number;
/** Runs during the continuous drain's sleep between passes. */
let onSleep: (() => void) | undefined;
let load: { load1: number; cpus: number };
/** The supervisor's own extra environment (a test may run it on another account). */
let supervisorEnv: Record<string, string>;

/** Run git in `cwd` with a fixed identity. */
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

/** A fake forge whose createPr and arm check the review gate at call time. */
function fakeForge() {
  const calls: { method: string; arg?: unknown }[] = [];
  const violations: string[] = [];
  let armed = false;
  let prNumber: number | null = null;
  const status: Partial<PrStatus> = {};
  /** The ACME-1 branch head on origin (what the PR's head is). */
  const head = () => {
    const run = Object.values(project.runs()).find((r) => r.identifier === 'ACME-1');
    return git(project.dir, 'ls-remote', 'origin', `refs/heads/${run?.branch}`).split(/\s+/)[0];
  };
  /** The gate the whole drain exists for: a clean verdict at the branch head on origin. */
  const gate = (what: string) => {
    const d = Object.values(project.runs()).find((r) => r.identifier === 'ACME-1')?.drain;
    if (!d || d.verdict !== 'clean' || d.reviewedSha !== head()) {
      violations.push(
        `${what} without a clean review at the head (${d?.verdict} at ${d?.reviewedSha}, head ${head})`
      );
    }
  };
  const forge: Forge = {
    repo: 'acme/app',
    async branchHead() {
      return null;
    },
    async prForBranch() {
      calls.push({ method: 'prForBranch' });
      return prNumber === null ? null : { number: prNumber, url: `u/${prNumber}`, headSha: head() };
    },
    async createPr(input: CreatePrInput) {
      calls.push({ method: 'createPr', arg: input });
      gate('createPr');
      prNumber = 7;
      return { number: 7, url: 'https://github.com/acme/app/pull/7', headSha: null };
    },
    async prStatus(pr) {
      calls.push({ method: 'prStatus', arg: pr });
      return {
        state: 'open',
        failing: [],
        armed,
        queued: false,
        headSha: head(),
        base: 'work',
        fromFork: false,
        ...status,
      };
    },
    async arm(pr, sha) {
      calls.push({ method: 'arm', arg: [pr, sha] });
      gate('arm');
      // As GitHub does with --match-head-commit: another head refuses the arm.
      if (sha !== head()) {
        violations.push(`arm at ${sha} while the head is ${head()}`);
        throw new Error('head changed');
      }
      armed = true;
    },
    async disarm(pr) {
      calls.push({ method: 'disarm', arg: pr });
      armed = false;
    },
    async armFacts(): Promise<never> {
      throw new Error('the arm guard is injected in this test; nothing reads armFacts');
    },
    async openPrs() {
      if (prNumber === null) return [];
      const run = Object.values(project.runs()).find((r) => r.identifier === 'ACME-1');
      return [
        {
          number: prNumber,
          title: 'ACME-1',
          url: `u/${prNumber}`,
          createdAt: '2026-01-01T00:00:00Z',
          author: 'flow-bot',
          headRefName: run?.branch ?? 'acme-1',
          headSha: head(),
          baseRefName: 'work',
          isDraft: false,
          labels: [],
          armed,
        },
      ];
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
  /** A PR that exists on the forge but no run has recorded yet (flow pr mid-flight). */
  const openPr = () => {
    prNumber = 7;
  };
  return { forge, calls, violations, status, head, openPr };
}

/** Real git, except `remote get-url origin` answers a GitHub address. */
const runner: ProcessRunner = async (cmd, args, opts) => {
  if (cmd === 'git' && args.join(' ') === 'remote get-url origin') {
    return { code: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '' };
  }
  if (cmd === 'ps') return { code: 0, stdout: '  4242\n', stderr: '' };
  // The person gate's ancestry read: tests run under anything, so never the real chain.
  if (cmd === '/bin/ps') return { code: 1, stdout: '', stderr: '' };
  if (cmd === 'git' && args[0] === 'merge-base') await world.onMergeBase?.();
  return realProcessRunner(cmd, args, opts);
};

/** The world one test drives. */
interface World {
  managed?: ReturnType<typeof createDorkosLauncher>;
  tracker: FakeTracker;
  log: LauncherLog;
  script: LauncherScript;
  forge: ReturnType<typeof fakeForge>;
  options: DrainOptions;
  onMergeBase?: () => Promise<void>;
}

let world: World;
/** The arm guard every pass gets; a test swaps it to see a refusal. */
let armGuard: RecordingGuard;

/** Run `flow <argv> --json` with the fakes; `drain` gets the test's options. */
async function flow(argv: string[], cwd = project.dir, env?: Record<string, string>) {
  let out = '';
  let err = '';
  const verbs = VERBS.map((verb) =>
    verb.name === 'drain'
      ? {
          ...verb,
          load: async () => ({
            run: (ctx: Parameters<typeof drain>[0]) => drain(ctx, world.options),
          }),
        }
      : verb
  );
  const code = await main([...argv, '--json'], {
    env: env ?? {
      FLOW_SESSION_ID: 'supervisor-session',
      CLAUDECODE: '1',
      DORK_HOME: dorkHome,
      ...supervisorEnv,
    },
    cwd,
    now: () => new Date(clock),
    stdout: { write: (c: string) => (out += c) },
    stderr: { write: (c: string) => (err += c) },
    createAdapter: async () => world.tracker.adapter,
    runProcess: runner,
    createForge: () => world.forge.forge,
    armGuard: armGuard.guard,
    createLauncher: world.managed ? () => world.managed! : fakeLaunchers(world.log, world.script),
    // A private OS home, so `default` (machine-wide, rev 6d) never reads the real ~/.claude.
    io: {
      load: () => load,
      sleep: async () => {
        onSleep?.();
      },
      osHome: path.join(dorkHome, 'os-home'),
    },
    verbs,
  });
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(out) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { code, json, stdout: out, stderr: err };
}

/** One `flow drain --tick` pass, on the cli host unless `extra` names another. */
function tick(...extra: string[]) {
  const host = extra.includes('--host') ? [] : ['--host', 'cli'];
  return flow(['drain', '--tick', '--parallel', '1', ...host, ...extra]);
}

/** The run for an item. */
function runOf(identifier: string): FlowRun {
  const run = Object.values(project.runs()).find((r) => r.identifier === identifier);
  if (!run) throw new Error(`no run for ${identifier}`);
  return run;
}

/** Its drain. */
function drainOf(identifier: string): DrainState {
  return runOf(identifier).drain as DrainState;
}

const BODY = [
  '## Done',
  '',
  '- A task.',
  '',
  '## Next',
  '',
  '- The next task.',
  '',
  '## Open questions',
  '',
  'None.',
  '',
  '## Next command',
  '',
  '```sh',
  'flow report ACME-1 pushed',
  '```',
  '',
].join('\n');

/** The worker commits, checkpoints, pushes and reports; returns the SHA. */
async function workerPushes(identifier: string, label: string, trigger = 'task'): Promise<string> {
  const run = runOf(identifier);
  const wt = run.worktreePath;
  writeFileSync(path.join(wt, `${label}.txt`), label);
  git(wt, 'add', `${label}.txt`);
  git(wt, 'commit', '-q', '-m', label);
  const body = path.join(wt, '.dork', 'flow', 'drain', 'checkpoint-body.md');
  mkdirSync(path.dirname(body), { recursive: true });
  writeFileSync(body, BODY);
  const checkpoint = await flow(
    [
      'checkpoint',
      identifier,
      '--trigger',
      trigger,
      ...(trigger === 'task' ? ['--task', label] : []),
      '--body-file',
      body,
    ],
    wt
  );
  expect(checkpoint.code, checkpoint.stderr).toBe(0);
  git(wt, 'push', '-q', 'origin', run.branch);
  const report = await flow(['report', identifier, 'pushed'], wt);
  expect(report.code, report.stderr).toBe(0);
  return git(wt, 'rev-parse', 'HEAD');
}

/** The latest reviewer start. */
function lastReviewer() {
  const start = world.log.starts.filter((s) => s.req.role === 'reviewer').at(-1);
  if (!start) throw new Error('no reviewer started');
  return start;
}

/** The reviewer records its verdict with the token from its own brief. */
async function reviewerSays(
  identifier: string,
  sha: string,
  verdict: 'clean' | 'changes',
  request: { cwd: string; promptFile: string } = lastReviewer().req
) {
  const brief = readFileSync(request.promptFile, 'utf8');
  const token = /--token ([0-9a-f]{32})/.exec(brief)?.[1];
  expect(token).toBeDefined();
  const extra: string[] = ['--clean'];
  if (verdict === 'changes') {
    const findings = path.join(request.cwd, 'findings.md');
    writeFileSync(findings, '1. blocker: a.txt:1 breaks on empty input. Fix: guard it.\n');
    extra.splice(0, 1, '--changes', '--findings-file', findings);
  }
  const result = await flow(
    ['report', identifier, 'verdict', '--sha', sha, '--token', token as string, ...extra],
    request.cwd
  );
  expect(result.code, result.stderr).toBe(0);
}

/**
 * Register Claude Code accounts under the temp DorkOS home, each with a fleet
 * policy; `extra` adds fleet-wide fields (`handoff`, `crossRuntimeFallback`).
 */
function fleet(
  accounts: Record<string, Record<string, unknown>>,
  extra: Record<string, unknown> = {}
): void {
  const put = (rel: string, value: unknown) => {
    const file = path.join(dorkHome, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  };
  put('config.json', {
    runtimes: {
      claudeCode: {
        accounts: Object.keys(accounts).map((id) => ({
          id,
          path: path.join(dorkHome, 'claude', id),
          label: `Label ${id}`,
        })),
      },
    },
  });
  put('flow/fleet.json', {
    v: 1,
    ...extra,
    accounts: Object.fromEntries(
      Object.entries(accounts).map(([id, e]) => [`claude-code:${id}`, e])
    ),
  });
}

/** The project config, with drain settings on top. */
function configure(drainSettings: Record<string, unknown> = {}): void {
  project.config({
    tracker: 'fake',
    identity: { agent: 'agent-1' },
    autonomy: { wipCap: { global: 10, perProject: 10 } },
    models: { bindings: { workhorse: 'model-x' } },
    drain: drainSettings,
  });
}

beforeEach(() => {
  armGuard = recordingGuard();
  project = makeProject();
  origin = `${project.dir}-origin.git`;
  execFileSync('git', ['init', '-q', '--bare', '-b', 'work', origin]);
  git(project.dir, 'remote', 'add', 'origin', origin);
  git(project.dir, 'push', '-q', 'origin', 'work');
  git(project.dir, 'fetch', '-q', 'origin');
  git(project.dir, 'remote', 'set-head', 'origin', 'work');
  dorkHome = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'flow-drain-home-')));
  clock = T0;
  onSleep = undefined;
  load = { load1: 0.5, cpus: 8 };
  supervisorEnv = {};
  configure();
  world = {
    tracker: new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1'), item('ACME-2')],
    }),
    log: { starts: [], sends: [], stops: [] },
    script: { states: new Map() },
    forge: fakeForge(),
    options: {},
  };
});

afterEach(() => {
  project.cleanup();
  rmSync(origin, { recursive: true, force: true });
  rmSync(dorkHome, { recursive: true, force: true });
});

describe('flow drain: one item from pick to closing', () => {
  const changedSlots = ['changed worker', 'changed reviewer'];
  it.each(['replaced', 'uncertain worker', 'uncertain reviewer', ...changedSlots, 'confirmed'])(
    'keeps independent canonical claims across a prepared DorkOS launch (%s)',
    async (outcome) => {
      fleet({}, { runtimes: ['codex'] });
      world.tracker = new FakeTracker({
        team: ACME_TEAM,
        user: { id: 'agent-1' },
        items: [item('ACME-1')],
      });
      const leaseSecret = 'r'.repeat(43);
      const acceptedMessageId = '01JABCDEFG1234567890ABCDEF';
      const ids: string[] = [];
      const released: FlowRun[] = [];
      let leaseId = '';
      let cancelled = 0;
      let replacement: FlowRun | undefined;
      world.managed = createDorkosLauncher({
        env: {
          DORK_HOME: dorkHome,
          DORKOS_API_URL: 'http://localhost:4242',
          DORKOS_API_KEY: 'api-fixture',
          DORKOS_AGENT_TOKEN: 'agent-fixture',
        },
        osHome: dorkHome,
        now: () => clock,
        sleep: async () => {},
        startTimeoutMs: 0,
        fetch: async (url, init) => {
          const op = new URL(String(url)).pathname.split('/').at(-1)!;
          if (op === 'health') return Response.json({});
          if (op === 'capabilities')
            return Response.json({
              v: 1,
              preparedStart: { version: 1, sameChatId: true, ttlSeconds: 120 },
            });
          if (op === 'starts') {
            expect(JSON.parse(String(init?.body))).toMatchObject({
              runtime: 'codex',
              model: 'model-x',
            });
            if (outcome === 'replaced')
              await openFlowStateFile(project.dir).updateRun(runOf('ACME-1').issueId, (run) => ({
                ...run,
                branch: 'later-claim',
              }));
            leaseId = randomUUID();
            ids.push(randomUUID());
            return Response.json({
              v: 1,
              sessionId: ids.at(-1),
              leaseId,
              leaseSecret,
              expiresAt: clock + 120000,
            });
          }
          if (ids.includes(op))
            return Response.json({
              id: op,
              runtime: 'codex',
              account: null,
              status: { lifecycle: 'streaming' },
            });
          if (op === 'cancellations') cancelled++;
          if (op === 'releases') {
            released.push(runOf('ACME-1'));
            const role = ids.length === 1 ? 'worker' : 'reviewer';
            if (outcome === 'changed ' + role) {
              const store = openFlowStateFile(project.dir);
              const id = randomUUID();
              await store.updateRun(runOf('ACME-1').issueId, (run) => ({
                ...run,
                ...(role === 'worker' ? { sessionId: id } : {}),
                drain: {
                  ...run.drain!,
                  rev: run.drain!.rev + 1,
                  [role]: { ...run.drain![role]!, sessionId: id },
                },
              }));
              replacement = runOf('ACME-1');
            }
          }
          if (
            outcome === 'uncertain worker' ||
            (outcome === 'uncertain reviewer' && ids.length === 2)
          )
            throw new Error('Lost confirmation');
          return Response.json({
            v: 1,
            sessionId: ids.at(-1),
            leaseId,
            state: op === 'cancellations' ? 'canceled' : 'released',
            acceptedMessageId,
          });
        },
      });
      const pass = async () => {
        const result = await tick('--host', 'dorkos');
        expect(result.code, result.stderr).toBe(0);
        return result.stdout;
      };
      const first = await pass();
      expect(ids, first).toHaveLength(1);
      if (outcome === 'replaced') {
        expect(cancelled).toBe(1);
        expect(released).toHaveLength(0);
        expect(runOf('ACME-1').branch).toBe('later-claim');
        return;
      }
      expect(released[0]).toMatchObject({
        sessionId: ids[0],
        status: 'queued',
        drain: {
          worker: { pending: true, sessionId: ids[0], launchPath: 'prepared' },
        },
      });
      const worker = drainOf('ACME-1').worker;
      if (outcome === 'changed worker') {
        expect(runOf('ACME-1')).toEqual(replacement);
        expect(cancelled).toBe(0);
        expect(released).toHaveLength(1);
        expect(first).not.toContain('claimed on');
        expect(first).toContain('Could not attach worker session ' + ids[0]);
        return;
      }
      if (outcome === 'uncertain worker') {
        clock += 180_000;
        expect(await pass()).toContain('pending confirmation');
        expect(runOf('ACME-1')).toEqual(released[0]);
        const reported = await workerPushes('ACME-1', 'first');
        expect(await pass()).toContain('pending confirmation');
        expect(drainOf('ACME-1')).toMatchObject({ pushedSha: reported, worker });
        expect(released).toHaveLength(1);
        return;
      }
      expect(worker).toMatchObject({ sessionId: ids[0], acceptedMessageId });
      expect(worker?.pending).toBeUndefined();
      const sha = await workerPushes('ACME-1', 'first');
      const second = await pass();
      expect(ids, second).toHaveLength(2);
      expect(released[1].sessionId).toBe(ids[0]);
      const reviewer = released[1].drain!.reviewer!;
      expect(reviewer).toMatchObject({ sessionId: ids[1], pending: true, sha });
      expect(reviewer.tokenHash).toBeTruthy();
      expect(reviewer.cwd).toBe(reviewer.worktree);
      if (outcome === 'changed reviewer') {
        expect(runOf('ACME-1')).toEqual(replacement);
        expect(cancelled).toBe(0);
        expect(released).toHaveLength(2);
        expect(second).not.toContain('reviewer started at');
        expect(second).toContain('Could not attach reviewer session ' + ids[1]);
        return;
      }
      if (outcome === 'uncertain reviewer') {
        await reviewerSays('ACME-1', sha, 'clean', {
          cwd: reviewer.cwd,
          promptFile: path.join(reviewer.cwd, REVIEWER_BRIEF_PATH),
        });
        clock += 180_000;
        expect(await pass()).toContain('pending confirmation');
        expect(drainOf('ACME-1')).toMatchObject({ reviewedSha: sha, verdict: 'clean' });
        expect(drainOf('ACME-1').reviewer).toEqual(reviewer);
      } else {
        expect(drainOf('ACME-1').reviewer).toMatchObject({
          sessionId: ids[1],
          acceptedMessageId,
          sha,
          tokenHash: reviewer.tokenHash,
          worktree: reviewer.worktree,
        });
        expect(drainOf('ACME-1').reviewer?.pending).toBeUndefined();
      }
      expect(drainOf('ACME-1').worker).toEqual(worker);
      expect(released).toHaveLength(2);
      expect(JSON.stringify(project.runs())).not.toContain(leaseSecret);
    }
  );

  it('claims queued, reviews every push in a separate session, and opens and arms the PR only after a clean review at the head', async () => {
    // Purpose: the whole loop the drain exists for, with the forge fake
    // checking at every createPr and arm that a clean verdict covers the branch
    // head. A drain that opened or armed a PR early fails here.
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    let queuedAtStart: FlowRun | undefined;
    world.script.onStart = (req) => {
      if (req.role === 'worker') queuedAtStart = runOf('ACME-1');
    };

    // Pass 1: picked, claimed queued with the worker's intent, then started and running.
    let pass = await tick();
    expect(pass.code, pass.stderr).toBe(0);
    expect(queuedAtStart?.status).toBe('queued');
    expect(queuedAtStart?.drain?.worker).toMatchObject({ pending: true });
    const worker = world.log.starts[0];
    expect(worker.req).toMatchObject({ role: 'worker', runtime: 'claude-code', model: 'model-x' });
    expect(runOf('ACME-1')).toMatchObject({
      status: 'running',
      sessionId: worker.handle.sessionId,
      workerPid: worker.handle.pid,
      runtime: 'claude-code',
      host: 'cli',
    });
    expect(drainOf('ACME-1').worker).toMatchObject({ sessionId: worker.handle.sessionId });
    expect(drainOf('ACME-1').worker?.pending).toBeUndefined();
    expect(runOf('ACME-1').worktreePath).toBe(
      path.join(dorkHome, 'workspaces', 'app', 'ACME-1-title-of-acme-1')
    );
    expect(readFileSync(worker.req.promptFile, 'utf8')).not.toMatch(/\{\{/);
    expect(pass.stderr).toContain('claude-code sessions run on');

    // Push 1 -> a reviewer at that SHA, in its own session and detached worktree.
    const s1 = await workerPushes('ACME-1', 'one');
    pass = await tick();
    let reviewer = lastReviewer();
    expect(reviewer.req.sessionId).not.toBe(worker.req.sessionId);
    expect(git(reviewer.req.cwd, 'rev-parse', 'HEAD')).toBe(s1);
    expect(reviewer.req.cwd).not.toBe(runOf('ACME-1').worktreePath);
    // The token is only in the reviewer's brief; the store keeps its hash.
    const brief = readFileSync(reviewer.req.promptFile, 'utf8');
    const token = /--token ([0-9a-f]{32})/.exec(brief)?.[1] as string;
    expect(drainOf('ACME-1').reviewer?.tokenHash).toBe(
      createHash('sha256').update(token).digest('hex')
    );
    expect(JSON.stringify(project.runs())).not.toContain(token);

    // Changes -> the worker gets the findings; the reviewer is stopped and its worktree removed.
    await reviewerSays('ACME-1', s1, 'changes');
    pass = await tick();
    expect(world.log.sends.at(-1)?.text).toContain('reviews/1-');
    expect(world.log.stops.map((h) => h.sessionId)).toContain(reviewer.handle.sessionId);
    expect(existsSync(reviewer.req.cwd)).toBe(false);
    expect(drainOf('ACME-1').phase).toBe('fixing');

    // Push 2 -> a delta review from the last reviewed SHA.
    const s2 = await workerPushes('ACME-1', 'two', 'fix');
    await tick();
    reviewer = lastReviewer();
    expect(readFileSync(reviewer.req.promptFile, 'utf8')).toContain(`git diff ${s1} ${s2}`);

    // Clean -> the worker is told to open the PR; nothing was created or armed yet.
    expect(world.forge.calls.filter((c) => c.method === 'createPr' || c.method === 'arm')).toEqual(
      []
    );
    await reviewerSays('ACME-1', s2, 'clean');
    await tick();
    expect(world.log.sends.at(-1)?.text).toContain('flow.ts pr ACME-1');
    expect(drainOf('ACME-1').phase).toBe('pr-ready');

    // The worker opens and arms the PR through the gate.
    const bodyFile = path.join(runOf('ACME-1').worktreePath, 'pr-body.md');
    writeFileSync(bodyFile, 'What changes.\n');
    const pr = await flow(
      ['pr', 'ACME-1', '--title', 'Title of ACME-1', '--body-file', bodyFile, '--arm'],
      runOf('ACME-1').worktreePath
    );
    expect(pr.code, pr.stderr).toBe(0);
    await tick();
    expect(drainOf('ACME-1').phase).toBe('watching');

    // Red CI -> ci-red to the worker.
    world.forge.status.failing = [{ name: 'test', url: 'https://ci/1' }];
    await tick();
    expect(world.log.sends.at(-1)?.text).toContain('test');
    expect(drainOf('ACME-1').phase).toBe('fixing-ci');
    world.forge.status.failing = [];

    // A fix push disarms the PR, is reviewed, and is re-armed on clean.
    const s3 = await workerPushes('ACME-1', 'three', 'fix');
    expect(world.forge.calls.at(-1)).toEqual({ method: 'disarm', arg: 7 });
    await tick();
    await reviewerSays('ACME-1', s3, 'clean');
    // While the forge does not say the PR is ours, nothing arms it.
    world.forge.status.fromFork = undefined;
    const armsBefore = world.forge.calls.filter((c) => c.method === 'arm').length;
    await tick();
    expect(world.forge.calls.filter((c) => c.method === 'arm')).toHaveLength(armsBefore);
    world.forge.status.fromFork = false;
    await tick();
    expect(world.forge.calls.filter((c) => c.method === 'arm')).toEqual([
      { method: 'arm', arg: [7, s2] },
      { method: 'arm', arg: [7, s3] },
    ]);
    expect(drainOf('ACME-1')).toMatchObject({ phase: 'watching', pr: { armed: true } });
    // Both arms went through the arm guard first, each for its reviewed commit.
    expect(armGuard.requests.map((r) => [r.pr, r.reviewedSha])).toEqual([
      [7, s2],
      [7, s3],
    ]);
    // `flow pr --arm` asks as itself; the drain's re-arm only ever restores an
    // arm (its reducer decided), so it may go on where the repo's own opener
    // owns auto-merge (DOR-5203).
    expect(armGuard.requests.map((r) => r.openerArm)).toEqual([undefined, 'allow']);

    // Merged -> the worker is told to close; flow done -> its session is stopped.
    world.forge.status.state = 'merged';
    const merged = await tick();
    expect(world.log.sends.at(-1)?.text).toContain('flow.ts done ACME-1');
    // The merge's squash is checked (DOR-3262). This fake forge cannot say which
    // commit the merge made, so the pass says it could not check.
    expect(JSON.stringify(merged.json)).toContain('could not squash-check #7');
    expect(drainOf('ACME-1').phase).toBe('closing');
    const done = await flow(
      ['done', 'ACME-1', '--summary', 'Shipped.'],
      runOf('ACME-1').worktreePath
    );
    expect(done.code, done.stderr).toBe(0);
    // The worker's PR body was its only file git did not track (DOR-2469).
    rmSync(bodyFile);
    const worktree = runOf('ACME-1').worktreePath;
    const closed = await tick();
    expect(world.log.stops.map((h) => h.sessionId)).toContain(worker.handle.sessionId);
    // The stopped worker's worktree goes in the same pass; its branch stays.
    expect(existsSync(worktree)).toBe(false);
    expect(git(project.dir, 'branch', '--list', runOf('ACME-1').branch)).not.toBe('');
    expect(drainOf('ACME-1').cleanup).toMatchObject({ status: 'removed' });
    expect(JSON.stringify(closed.json)).toContain(`removed its worktree ${worktree}`);

    expect(world.forge.violations).toEqual([]);
    expect(world.log.starts.filter((s) => s.req.role === 'worker')).toHaveLength(1);
  }, 120_000);
});

describe("flow drain: a finished run's worker worktree (DOR-2469)", () => {
  /** A complete drain run for ACME-1 whose worker the drain stopped, in a real worktree. */
  function finishedRun(): { worktree: string } {
    const branch = 'ACME-1-title-of-acme-1';
    const worktree = path.join(dorkHome, 'workspaces', 'app', branch);
    mkdirSync(path.dirname(worktree), { recursive: true });
    git(project.dir, 'worktree', 'add', '-q', '-b', branch, worktree, 'origin/work');
    const head = git(worktree, 'rev-parse', 'HEAD');
    const worker = {
      host: 'cli',
      runtime: 'claude-code',
      sessionId: 'w-1',
      account: null,
      cwd: worktree,
    };
    world.script.states.set('w-1', { kind: 'exited', code: 0 });
    project.writeRuns({
      'id-ACME-1': {
        issueId: 'id-ACME-1',
        identifier: 'ACME-1',
        sessionId: 'w-1',
        worktreePath: worktree,
        branch,
        stage: 'done',
        status: 'complete',
        attemptCount: 0,
        workerPid: -1,
        startedAt: '2026-09-26T00:00:00.000Z',
        host: 'cli',
        runtime: 'claude-code',
        drain: {
          v: 1,
          rev: 4,
          phase: 'closing',
          worker: null,
          reviewer: null,
          pushedSha: head,
          reviewedSha: head,
          verdict: 'clean',
          reviewRound: 1,
          pr: { repo: 'acme/app', number: 7, url: 'u/7', armed: true, disarmedForReview: false },
          rearmedFor: null,
          nudges: 0,
          wakeAfter: null,
          handoffs: [],
          parkedReason: null,
          cleanup: { status: 'pending', worker },
        },
      } as FlowRun,
    });
    world.tracker = new FakeTracker({ team: ACME_TEAM, user: { id: 'agent-1' }, items: [] });
    return { worktree };
  }

  it('keeps one with uncommitted work, says why once, and never asks again', async () => {
    const { worktree } = finishedRun();
    writeFileSync(path.join(worktree, 'notes.txt'), 'unsaved\n');
    const first = await tick();
    expect(first.code, first.stderr).toBe(0);
    expect(existsSync(path.join(worktree, 'notes.txt'))).toBe(true);
    expect(drainOf('ACME-1').cleanup).toMatchObject({
      status: 'kept',
      reason: 'it has 1 uncommitted change',
    });
    expect(JSON.stringify(first.json)).toContain('kept its worktree');
    const second = await tick();
    expect(JSON.stringify(second.json)).not.toContain('worktree');
  }, 60_000);

  it('with --dry-run says what it would do and changes nothing', async () => {
    const { worktree } = finishedRun();
    const pass = await tick('--dry-run');
    expect(pass.code, pass.stderr).toBe(0);
    expect(JSON.stringify(pass.json)).toContain(`would remove its worktree ${worktree}`);
    expect(existsSync(worktree)).toBe(true);
    expect(drainOf('ACME-1').cleanup).toMatchObject({ status: 'pending' });
  }, 60_000);

  it('waits while its worker may still run, then removes it', async () => {
    const { worktree } = finishedRun();
    world.script.states.set('w-1', { kind: 'busy' });
    await tick();
    expect(existsSync(worktree)).toBe(true);
    expect(drainOf('ACME-1').cleanup).toMatchObject({ status: 'pending' });
    world.script.states.set('w-1', { kind: 'exited', code: 0 });
    await tick();
    expect(existsSync(worktree)).toBe(false);
    expect(drainOf('ACME-1').cleanup).toMatchObject({ status: 'removed' });
  }, 60_000);
});

describe('flow drain: the arm guard on a re-arm (DOR-3262)', () => {
  /** Carry ACME-1 to an armed PR at s1, then a reviewed fix push s2 waiting to re-arm. */
  async function toReArm() {
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    const s1 = await workerPushes('ACME-1', 'one');
    await tick();
    await reviewerSays('ACME-1', s1, 'clean');
    await tick();
    const bodyFile = path.join(runOf('ACME-1').worktreePath, 'pr-body.md');
    writeFileSync(bodyFile, 'What changes.\n');
    const pr = await flow(
      ['pr', 'ACME-1', '--title', 'Title of ACME-1', '--body-file', bodyFile, '--arm'],
      runOf('ACME-1').worktreePath
    );
    expect(pr.code, pr.stderr).toBe(0);
    await tick();
    const s2 = await workerPushes('ACME-1', 'two', 'fix');
    await tick();
    await reviewerSays('ACME-1', s2, 'clean');
    return s2;
  }

  const arms = () => world.forge.calls.filter((c) => c.method === 'arm');

  it('a refusal from the PR itself arms nothing now and asks again next pass', async () => {
    const s2 = await toReArm();
    expect(arms()).toHaveLength(1);
    armGuard = recordingGuard(() => refusal('freeze'));
    const pass = await tick();
    expect(arms()).toHaveLength(1);
    expect(JSON.stringify(pass.json)).toContain('did not arm #7');
    expect(drainOf('ACME-1').pr).toMatchObject({ armed: false, disarmedForReview: true });
    // DOR-3768: the refusal is kept, so flow status and the panel can say why.
    expect(runOf('ACME-1').armRefusal).toMatchObject({
      sha: s2,
      reason: 'freeze',
      detail: 'refused for the test (freeze)',
    });
    // The freeze lifts: the next pass asks again and arms the reviewed commit.
    armGuard = recordingGuard();
    await tick();
    expect(arms().at(-1)).toEqual({ method: 'arm', arg: [7, s2] });
    expect(runOf('ACME-1').armRefusal).toBeUndefined();
    expect(armGuard.requests.map((r) => r.reviewedSha)).toEqual([s2]);
  }, 120_000);

  // Dec 22: the drain's re-arm goes through the real guard, which waits for
  // Security's check green on the head; a label never stands in for it.
  it("the re-arm is refused until Security's check is green at the head, then arms", async () => {
    const s2 = await toReArm();
    const before = arms().length;
    let state: 'success' | 'pending' | 'failure' | 'missing' = 'missing';
    let greenOn: string | null = null;
    const forge = world.forge.forge;
    forge.armFacts = async () => ({
      state: 'OPEN',
      isDraft: false,
      labels: [{ name: 'security-reviewed' }],
      reviewDecision: '',
      checks: [],
      headRefOid: world.forge.head(),
      headRefName: runOf('ACME-1').branch,
      baseRefName: 'work',
      isCrossRepository: false,
      files: ['src/not-a-security-path.ts'],
    });
    forge.defaultBranch = async () => 'work';
    forge.requiredChecks = async () => [];
    forge.mergeSettings = async () => ({
      queueMethod: 'SQUASH',
      squashAllowed: true,
      allowedMethods: null,
    });
    forge.checkRunAt = async (sha) => (greenOn !== null && sha !== greenOn ? 'missing' : state);
    armGuard = {
      requests: [],
      guard: (request) =>
        guardArm(
          { ...request, mainCheckout: project.dir },
          { runProcess: runner, now: () => new Date(clock), sleep: async () => undefined }
        ),
    };

    // Not reported yet, though the PR carries the old security label.
    const none = await tick();
    expect(arms()).toHaveLength(before);
    expect(JSON.stringify(none.json)).toContain('did not arm #7');
    expect(JSON.stringify(none.json)).toContain('security-check-missing');
    expect(drainOf('ACME-1').pr).toMatchObject({ armed: false, disarmedForReview: true });

    // Green only on another commit.
    state = 'success';
    greenOn = 'f'.repeat(40);
    const older = await tick();
    expect(arms()).toHaveLength(before);
    expect(JSON.stringify(older.json)).toContain('security-check-missing');

    // Green on the head: the drain arms the reviewed commit.
    greenOn = null;
    await tick();
    expect(arms().at(-1)).toEqual({ method: 'arm', arg: [7, s2] });
  }, 120_000);

  // DOR-3756: a red security-review or security-gate is Security's turn, not a
  // red build. The run waits, the guard says why, and nothing arms while it is red.
  describe('a red check on a PR waiting to re-arm', () => {
    const red = (name: string) => ({ name, url: `https://ci/${name}` });
    const sentCiRed = (from: number) =>
      world.log.sends.slice(from).some((s) => s.text.includes('Checks are failing'));

    /** A run in `watching` with the PR unarmed: the guard refused its re-arm, waiting for Security's check. */
    async function toWatching() {
      const s2 = await toReArm();
      armGuard = recordingGuard(() => refusal('security-check-missing'));
      await tick();
      expect(drainOf('ACME-1').phase).toBe('watching');
      expect(drainOf('ACME-1').pr).toMatchObject({ armed: false, disarmedForReview: true });
      return s2;
    }

    it('waits at the guard on a red security-review, and arms only once it clears', async () => {
      const s2 = await toWatching();
      const before = arms().length;
      const sends = world.log.sends.length;
      armGuard = recordingGuard(() => refusal('security-check-missing'));
      world.forge.status.failing = [red('security-review')];

      const pass = await tick();
      expect(drainOf('ACME-1').phase).toBe('watching');
      expect(sentCiRed(sends)).toBe(false);
      expect(armGuard.requests.map((r) => r.reviewedSha)).toEqual([s2]);
      expect(JSON.stringify(pass.json)).toContain('security-check-missing');

      // Security signed off and the guard passes, but the red status hasn't turned yet.
      armGuard = recordingGuard();
      const lagging = await tick();
      expect(arms()).toHaveLength(before);
      expect(JSON.stringify(lagging.json)).toContain('security-check-red');
      expect(drainOf('ACME-1').pr).toMatchObject({ armed: false, disarmedForReview: true });

      world.forge.status.failing = [];
      await tick();
      expect(arms().at(-1)).toEqual({ method: 'arm', arg: [7, s2] });
    }, 120_000);

    it('a red security-gate from a hold label waits at the guard, and the guard says why', async () => {
      await toWatching();
      const before = arms().length;
      const sends = world.log.sends.length;
      armGuard = recordingGuard(() => refusal('held-by-label'));
      world.forge.status.failing = [red('security-gate'), red('security-review')];

      const pass = await tick();
      expect(drainOf('ACME-1').phase).toBe('watching');
      expect(sentCiRed(sends)).toBe(false);
      expect(JSON.stringify(pass.json)).toContain('held-by-label');
      expect(arms()).toHaveLength(before);
    }, 120_000);

    it('runs no land.preArm check while a Security check is red, and names the check', async () => {
      await toWatching();
      armGuard = recordingGuard(() => refusal('pre-arm-deferred'));
      world.forge.status.failing = [red('security-review')];
      const pass = await tick();
      expect(armGuard.requests.at(-1)).toMatchObject({ preArm: 'defer' });
      expect(JSON.stringify(pass.json)).toContain('security-check-red');

      world.forge.status.failing = [];
      armGuard = recordingGuard();
      await tick();
      expect(armGuard.requests.at(-1)?.preArm).toBeUndefined();
    }, 120_000);

    it('any other red check still goes to fix CI, required or not, naming only those', async () => {
      await toWatching();
      const before = arms().length;
      const sends = world.log.sends.length;
      world.forge.forge.requiredChecks = async () => ['flow plugin'];
      world.forge.status.failing = [red('security-review'), red('some-optional-job')];

      await tick();
      expect(drainOf('ACME-1').phase).toBe('fixing-ci');
      const sent = world.log.sends.slice(sends).at(-1)?.text ?? '';
      expect(sent).toContain('some-optional-job');
      expect(sent).not.toContain('security-review');
      expect(arms()).toHaveLength(before);
    }, 120_000);

    it('a red land.securityCheck (pr-gates) waits on Security: no worker, no CI fix', async () => {
      await toWatching();
      const before = arms().length;
      const sends = world.log.sends.length;
      world.forge.forge.requiredChecks = async () => ['flow plugin', 'pr-gates'];
      world.forge.status.failing = [red('pr-gates')];
      armGuard = recordingGuard(() => refusal('security-check-failed'));

      await tick();
      expect(drainOf('ACME-1').phase).toBe('watching');
      expect(sentCiRed(sends)).toBe(false);
      // Red: the guard is asked with its pre-arm checks deferred.
      expect(armGuard.requests.at(-1)).toMatchObject({ preArm: 'defer' });
      expect(arms()).toHaveLength(before);
    }, 120_000);

    it('a run set to ask first parks on a red build, never on a Security check', async () => {
      await toWatching();
      const hash = createHash('sha256')
        .update(realpathSync(project.dir))
        .digest('hex')
        .slice(0, 12);
      const file = path.join(dorkHome, 'flow', 'autonomy', `${hash}.json`);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ dial: 'ask' }));
      armGuard = recordingGuard(() => refusal('security-check-missing'));
      world.forge.status.failing = [red('security-review')];
      await tick();
      expect(drainOf('ACME-1').phase).toBe('watching');

      world.forge.status.failing = [red('flow plugin')];
      await tick();
      expect(drainOf('ACME-1').phase).toBe('parked');
    }, 120_000);

    it('an old red run of a Security check neither blocks the arm nor reaches the worker', async () => {
      const s2 = await toWatching();
      const sends = world.log.sends.length;
      armGuard = recordingGuard();
      world.forge.status.failing = [
        { ...red('security-gate'), superseded: true },
        { ...red('initialize'), workflow: 'security-review-initialize', superseded: true },
      ];
      await tick();
      expect(sentCiRed(sends)).toBe(false);
      expect(arms().at(-1)).toEqual({ method: 'arm', arg: [7, s2] });
      expect(armGuard.requests.at(-1)?.preArm).toBeUndefined();
    }, 120_000);

    it('the verdict workflow failing waits too, naming one check once', async () => {
      await toWatching();
      const before = arms().length;
      const sends = world.log.sends.length;
      armGuard = recordingGuard();
      world.forge.status.failing = [
        { ...red('initialize'), workflow: 'security-review-initialize' },
        { ...red('security-gate'), superseded: true },
        red('security-gate'),
        red('security-gate'),
      ];
      const pass = await tick();
      expect(sentCiRed(sends)).toBe(false);
      expect(arms()).toHaveLength(before);
      const said = JSON.stringify(pass.json);
      expect(said).toContain('initialize, security-gate is still red');
    }, 120_000);

    it('an innocent queue drop with a red Security check skips the arm, then asks again', async () => {
      const s2 = await toReArm();
      await tick();
      expect(drainOf('ACME-1').pr).toMatchObject({ armed: true });
      const before = arms().length;
      const sends = world.log.sends.length;
      await world.forge.forge.disarm(7);
      world.forge.forge.recentGroupFailures = async () => [
        { prs: [99], failing: ['security-gate'] } as never,
      ];
      world.forge.status.failing = [red('security-gate')];

      const dropped = await tick();
      expect(sentCiRed(sends)).toBe(false);
      expect(arms()).toHaveLength(before);
      expect(JSON.stringify(dropped.json)).toContain('security-check-red');
      expect(drainOf('ACME-1').pr).toMatchObject({ armed: false, disarmedForReview: true });

      world.forge.status.failing = [];
      await tick();
      expect(arms().at(-1)).toEqual({ method: 'arm', arg: [7, s2] });
    }, 120_000);

    // DOR-5203: the drain's re-arm asks the guard as a restore only when the run
    // says flow may restore one. A PR with no record of who opened it asks as
    // `refuse`; on a repo with its own opener the guard refuses, and that
    // refusal neither marks it waiting to re-arm nor lets a later pass arm it.
    it('re-arms a PR of unknown origin only as the guard allows, and never launders a refusal', async () => {
      await toReArm();
      await tick();
      expect(drainOf('ACME-1').pr).toMatchObject({ armed: true, openedBy: 'flow' });
      await openFlowStateFile(project.dir).updateRun(runOf('ACME-1').issueId, (run) => ({
        ...run,
        drain: {
          ...run.drain!,
          pr: { ...run.drain!.pr!, openedBy: undefined, disarmedForReview: false },
        },
      }));
      const before = arms().length;
      await world.forge.forge.disarm(7);
      world.forge.forge.recentGroupFailures = async () => [
        { prs: [99], failing: ['e2e'] } as never,
      ];
      world.forge.status.failing = [red('e2e')];
      armGuard = recordingGuard((request) =>
        request.openerArm === 'allow'
          ? { ok: true, preArm: [], merge: 'queue' }
          : refusal('opener-owns-arm')
      );

      await tick();
      expect(armGuard.requests.map((r) => r.openerArm)).toEqual(['refuse']);
      expect(arms()).toHaveLength(before);
      expect(drainOf('ACME-1').pr).toMatchObject({
        armed: false,
        disarmedForReview: false,
        openedBy: 'land.openCommand',
        openerArmed: false,
      });

      await tick();
      expect(arms()).toHaveLength(before);
      expect(armGuard.requests.map((r) => r.openerArm)).toEqual(['refuse']);
    }, 120_000);

    it('a PR the queue dropped still reports every red check', async () => {
      await toReArm();
      await tick();
      expect(drainOf('ACME-1').pr).toMatchObject({ armed: true });
      const sends = world.log.sends.length;
      await world.forge.forge.disarm(7);
      world.forge.status.failing = [red('security-gate')];

      await tick();
      expect(drainOf('ACME-1').phase).toBe('fixing-ci');
      expect(world.log.sends.slice(sends).at(-1)?.text).toContain('security-gate');
    }, 120_000);
  });

  it('a PR flow pr could not arm (a freeze) is armed by the drain once the freeze lifts', async () => {
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    const s1 = await workerPushes('ACME-1', 'one');
    await tick();
    await reviewerSays('ACME-1', s1, 'clean');
    await tick();
    const bodyFile = path.join(runOf('ACME-1').worktreePath, 'pr-body.md');
    writeFileSync(bodyFile, 'What changes.\n');
    armGuard = recordingGuard(() => refusal('freeze'));
    const pr = await flow(
      ['pr', 'ACME-1', '--title', 'Title of ACME-1', '--body-file', bodyFile, '--arm'],
      runOf('ACME-1').worktreePath
    );
    expect(pr.code, pr.stderr).toBe(0);
    expect(arms()).toEqual([]);
    await tick();
    expect(arms()).toEqual([]);
    armGuard = recordingGuard();
    await tick();
    expect(arms()).toEqual([{ method: 'arm', arg: [7, s1] }]);
    expect(drainOf('ACME-1').pr).toMatchObject({ armed: true, disarmedForReview: false });
  }, 120_000);

  it('runs the land.preArm checks flow pr left to it, then arms', async () => {
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    const s1 = await workerPushes('ACME-1', 'one');
    await tick();
    await reviewerSays('ACME-1', s1, 'clean');
    await tick();
    const bodyFile = path.join(runOf('ACME-1').worktreePath, 'pr-body.md');
    writeFileSync(bodyFile, 'What changes.\n');
    // The guard leaves preArm to whoever runs it; the drain's pass runs it.
    armGuard = recordingGuard((request) =>
      request.preArm === 'defer'
        ? refusal('pre-arm-deferred')
        : { ok: true, preArm: [], merge: 'queue' }
    );
    const pr = await flow(
      ['pr', 'ACME-1', '--title', 'Title of ACME-1', '--body-file', bodyFile, '--arm'],
      runOf('ACME-1').worktreePath
    );
    expect(pr.code, pr.stderr).toBe(0);
    expect(arms()).toEqual([]);
    await tick(); // pr-ready -> watching
    await tick(); // the re-arm, with the checks
    expect(armGuard.requests.map((r) => r.preArm ?? 'run')).toEqual(['defer', 'run']);
    expect(arms()).toEqual([{ method: 'arm', arg: [7, s1] }]);
  }, 120_000);

  it('after a land.preArm refusal, a new reviewed push is asked about again', async () => {
    await toReArm();
    armGuard = recordingGuard(() => refusal('pre-arm-failed', true));
    await tick();
    expect(drainOf('ACME-1').pr?.armRefusedAt).toBeTruthy();
    armGuard = recordingGuard();
    const s3 = await workerPushes('ACME-1', 'three', 'fix');
    await tick();
    await reviewerSays('ACME-1', s3, 'clean');
    await tick();
    expect(armGuard.requests.map((r) => r.reviewedSha)).toEqual([s3]);
    expect(arms().at(-1)).toEqual({ method: 'arm', arg: [7, s3] });
    expect(drainOf('ACME-1').pr).toMatchObject({ armed: true, armRefusedAt: null });
  }, 120_000);

  it('a refusal from a land.preArm check is not re-run every pass', async () => {
    await toReArm();
    armGuard = recordingGuard(() => refusal('pre-arm-failed', true));
    await tick();
    expect(drainOf('ACME-1').pr).toMatchObject({ armed: false, armRefusedAt: expect.any(String) });
    const asked = armGuard.requests.length;
    await tick();
    await tick();
    expect(armGuard.requests).toHaveLength(asked);
    expect(arms()).toHaveLength(1);
  }, 120_000);
});

describe('flow drain: filling slots', () => {
  it('puts two items on two rotation accounts, each with its own worktree', async () => {
    // Purpose: -n spreading reaches the launch: with one session per account,
    // two picks land on two accounts, and each run records its own.
    configure({ maxLivePerAccount: 1 });
    fleet({ a: { role: 'rotation' }, b: { role: 'rotation' } });
    const pass = await flow(['drain', '--tick', '--parallel', '2', '--host', 'cli']);
    expect(pass.code, pass.stderr).toBe(0);
    const accounts = world.log.starts.map((s) => s.req.account?.id);
    expect(new Set(accounts)).toEqual(new Set(['a', 'b']));
    expect(world.log.starts[0].req.account?.path).toBe(
      path.join(dorkHome, 'claude', accounts[0] as string)
    );
    expect(new Set([runOf('ACME-1').account, runOf('ACME-2').account])).toEqual(
      new Set(['a', 'b'])
    );
    expect(runOf('ACME-1').worktreePath).not.toBe(runOf('ACME-2').worktreePath);
  });

  it('launches nothing while the machine is busy', async () => {
    // Purpose: the load cap holds new launches back (running sessions are never stopped).
    load = { load1: 40, cpus: 8 };
    const pass = await flow(['drain', '--tick', '--parallel', '2', '--host', 'cli']);
    expect(pass.code, pass.stderr).toBe(0);
    expect(world.log.starts).toEqual([]);
    expect(project.runs()).toEqual({});
    expect(world.tracker.writes.filter((c) => c.method === 'applyWorkState')).toEqual([]);
  });

  it('releases the claim when the worker does not start', async () => {
    // Purpose: no run record may name a session that never started; the item
    // goes back to the ready queue at its stage.
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    world.script.failNext = new LaunchError('unavailable', 'the claude binary is not on PATH');
    const pass = await tick();
    expect(pass.code, pass.stderr).toBe(0);
    expect(project.runs()).toEqual({});
    const after = world.tracker.backlog.items.find((i) => i.identifier === 'ACME-1');
    expect(after?.labels).toContain('agent/ready');
    expect(after?.labels).not.toContain('agent/claimed');
    expect(JSON.stringify(pass.json)).toContain('did not start');
  });

  it('refuses a second drain while one holds the lock, and replaces a dead one', async () => {
    // Purpose: one supervisor per project; a crashed supervisor's lock must not block forever.
    const lock = path.join(project.dir, '.dork', 'flow', 'drain.lock');
    mkdirSync(path.dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 't', startedAt: 'x' }));
    const refused = await tick();
    expect(refused.code).toBe(EXIT.precondition);
    expect(refused.stderr).toContain(`a drain is already running, pid ${process.pid}`);
    expect(world.log.starts).toEqual([]);

    writeFileSync(lock, JSON.stringify({ pid: 999_999_999, token: 't', startedAt: 'x' }));
    const taken = await tick();
    expect(taken.code, taken.stderr).toBe(0);
    expect(world.log.starts).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);
  });

  it('lets --permission-mode lower the configured mode, never raise it', async () => {
    // Purpose: commands run `flow <verb>` without asking, so a steered agent
    // must not start sessions with every approval bypassed by passing a flag.
    configure({ permissionMode: 'acceptEdits' });
    const raised = await tick('--permission-mode', 'bypassPermissions');
    expect(raised.code).toBe(EXIT.usage);
    expect(raised.stderr).toContain('above drain.permissionMode');
    expect(world.log.starts).toEqual([]);

    const lowered = await tick('--permission-mode', 'default');
    expect(lowered.code, lowered.stderr).toBe(0);
    expect(world.log.starts[0]?.req.permissionMode).toBe('default');
  });

  it('refuses to start sessions on settings that are not committed', async () => {
    // Purpose: an agent that edited config.json must not steer the next
    // unattended run (DOR-3062).
    writeFileSync(
      path.join(project.dir, '.agents', 'flow', 'config.json'),
      JSON.stringify({ tracker: 'fake', identity: { agent: 'agent-1' }, drain: { parallel: 1 } })
    );
    const result = await tick();
    expect(result.code).toBe(EXIT.precondition);
    expect(result.stderr).toContain('changes that are not committed');
    expect(world.log.starts).toEqual([]);
  });

  it("caps a stored worker's mode at the mode resolved now when it resumes it", () => {
    // Purpose: a resume restarts the session from its stored handle, which the
    // run store holds and a project-editing command could change (DOR-3062).
    const worker = {
      host: 'cli' as const,
      runtime: 'claude-code' as const,
      sessionId: 's',
      account: null,
      cwd: '/w',
      permissionMode: 'bypassPermissions' as const,
    };
    expect(cappedHandle(worker, 'acceptEdits').permissionMode).toBe('acceptEdits');
    expect(
      cappedHandle({ ...worker, permissionMode: 'default' }, 'acceptEdits').permissionMode
    ).toBe('default');
  });

  it('a continuous drain checks again each pass, and stops on settings changed since', async () => {
    // Purpose: a revoke, a lapse or an edit takes effect without a restart.
    configure({ parallel: 1 });
    onSleep = () => {
      writeFileSync(
        path.join(project.dir, '.agents', 'flow', 'config.json'),
        JSON.stringify({ tracker: 'fake', identity: { agent: 'agent-1' }, drain: { parallel: 2 } })
      );
    };
    const result = await flow(['drain', '--parallel', '1', '--host', 'cli']);
    expect(world.log.starts).toHaveLength(1);
    expect(result.code).toBe(EXIT.precondition);
    expect(result.stderr).toContain('changes that are not committed');
  });

  it('starts in acceptEdits, saying why, when bypassPermissions has no grant', async () => {
    // Purpose: config an agent may edit cannot raise unattended sessions to
    // bypassPermissions on its own (DOR-3062).
    configure({ permissionMode: 'bypassPermissions' });
    const result = await tick();
    expect(result.code, result.stderr).toBe(0);
    expect(world.log.starts[0]?.req.permissionMode).toBe('acceptEdits');
    expect(result.stderr).toContain('no person has granted it for this project');
  });

  it("starts in bypassPermissions while a person's grant in DorkOS still holds", async () => {
    configure({ permissionMode: 'bypassPermissions' });
    const root = realpathSync(project.dir);
    const data = grantFile(dorkHome);
    mkdirSync(path.dirname(data), { recursive: true });
    writeFileSync(data, JSON.stringify({ [root]: makeGrant(root, new Date(clock)) }));
    const result = await tick('--permission-mode', 'bypassPermissions');
    expect(result.code, result.stderr).toBe(0);
    expect(world.log.starts[0]?.req.permissionMode).toBe('bypassPermissions');
  });

  it('--dry-run reports what it would do and writes nothing', async () => {
    // Purpose: a dry run is safe to run against a live project: no claim, no
    // run record, no worktree, no session, no lock.
    const pass = await flow(['drain', '--tick', '--parallel', '2', '--host', 'cli', '--dry-run']);
    expect(pass.code, pass.stderr).toBe(0);
    expect(JSON.stringify(pass.json)).toContain('would claim');
    expect(project.hasRunStore()).toBe(false);
    expect(world.log.starts).toEqual([]);
    expect(world.tracker.writes).toEqual([]);
    expect(existsSync(path.join(dorkHome, 'workspaces'))).toBe(false);
    expect(existsSync(path.join(project.dir, '.dork', 'flow', 'drain.lock'))).toBe(false);
  });

  it('exits 2 with no --parallel and drain.parallel 0', async () => {
    // Purpose: a drain never starts sessions nobody asked for.
    const result = await flow(['drain', '--tick']);
    expect(result.code).toBe(EXIT.usage);
    expect(result.stderr).toContain('set --parallel or drain.parallel');
  });
});

describe('flow drain: adopt before releasing', () => {
  it('adopts a worker a crashed pass started, instead of starting a second one', async () => {
    // Purpose: a pass that dies between start and recording leaves a queued run
    // with a pending intent; the next pass after the start timeout must find
    // and adopt that session, never release it or start another writer.
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    world.script.crashNext = true;
    world.options.findSession = async (probe) =>
      world.log.starts.find((s) => s.req.sessionId === probe.sessionId)?.handle ?? null;
    await tick();
    expect(runOf('ACME-1')).toMatchObject({ status: 'queued' });
    expect(drainOf('ACME-1').worker).toMatchObject({ pending: true });

    // Within the start timeout nothing happens: no second worker.
    clock = T0 + 30_000;
    await tick();
    expect(world.log.starts).toHaveLength(1);

    clock = T0 + 5 * 60_000;
    const pass = await tick();
    expect(pass.code, pass.stderr).toBe(0);
    expect(world.log.starts).toHaveLength(1);
    expect(runOf('ACME-1')).toMatchObject({
      status: 'running',
      sessionId: world.log.starts[0].handle.sessionId,
    });
    expect(drainOf('ACME-1').worker?.pending).toBeUndefined();
    expect(JSON.stringify(pass.json)).toContain('adopted the worker session');
  });

  it.each(['prepared', 'replaced'])(
    'leaves a worker claim %s during restart lookup untouched',
    async (change) => {
      fleet({}, { runtimes: ['codex'] });
      world.script.crashNext = true;
      await tick('--host', 'dorkos');
      const initial = runOf('ACME-1');
      const store = openFlowStateFile(project.dir);
      let replacement: FlowRun | undefined;
      world.options.findSession = async (probe) => {
        if (probe.sessionId !== initial.sessionId) return null;
        await store.updateRun(initial.issueId, (run) => ({
          ...run,
          branch: 'later-claim',
          drain: {
            ...run.drain!,
            rev: run.drain!.rev + 1,
            worker: change === 'prepared' ? { ...probe, launchPath: 'prepared' } : probe,
          },
        }));
        replacement = store.read()[initial.issueId];
        return world.log.starts[0].handle;
      };
      clock += 5 * 60_000;
      const pass = await tick('--host', 'dorkos');
      expect(pass.code, pass.stderr).toBe(0);
      expect(replacement?.branch).toBe('later-claim');
      expect(runOf('ACME-1')).toEqual(replacement);
      expect(JSON.stringify(pass.json)).not.toContain('adopted the worker session');
    }
  );

  it('releases a queued claim whose session is nowhere, and parks one on DorkOS instead', async () => {
    // Purpose: not found proves the worker never started on this machine, so
    // the claim goes back; on DorkOS session_start may have minted another id,
    // so not found proves nothing and the run parks with instructions.
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    world.script.crashNext = true;
    world.options.findSession = async () => null;
    await tick();
    clock = T0 + 5 * 60_000;
    load = { load1: 40, cpus: 8 }; // so the released item is not picked again in the same pass
    const released = await tick();
    expect(JSON.stringify(released.json)).toContain('released to ready');
    expect(project.runs()).toEqual({});
    expect(world.tracker.backlog.items[0].labels).toContain('agent/ready');
    load = { load1: 0.5, cpus: 8 };

    // DorkOS: parks.
    clock = T0;
    world.script.crashNext = true;
    await tick('--host', 'dorkos');
    clock = T0 + 5 * 60_000;
    const pass = await tick('--host', 'dorkos');
    expect(pass.code, pass.stderr).toBe(0);
    expect(drainOf('ACME-1')).toMatchObject({ phase: 'parked' });
    expect(drainOf('ACME-1').parkedReason).toContain('check DorkOS for a session');
    const labels = world.tracker.backlog.items[0].labels;
    expect(labels).toContain('agent/needs-input');
    expect(world.log.starts).toHaveLength(2);
    // The park comment says how the run resumes.
    const park = world.tracker.writes.filter((c) => c.method === 'comment').at(-1) as unknown as {
      body: string;
    };
    expect(park.body).toContain('Reply to this comment to resume');
  });
});

describe('flow drain: compare-and-set', () => {
  /** Start ACME-1 and report one push, ready for a reviewer. */
  async function pushedOnce(): Promise<string> {
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    return workerPushes('ACME-1', 'one');
  }

  /** Bump drain.rev as another writer would (a report landing). */
  function reportLands(): void {
    const run = runOf('ACME-1');
    const file = path.join(project.dir, '.dork', 'flow', 'flow-state.json');
    const runs = project.runs();
    runs[run.issueId] = {
      ...run,
      drain: { ...(run.drain as DrainState), rev: (run.drain as DrainState).rev + 1 },
    };
    writeFileSync(file, JSON.stringify(runs, null, 2));
  }

  it.each(['removed', 'replaced'])(
    'skips a worker whose claim was %s before launch',
    async (change) => {
      const store = openFlowStateFile(project.dir);
      const realClaim = claim.claimItem;
      let expected: FlowRun | undefined;
      const raced = vi.spyOn(claim, 'claimItem').mockImplementationOnce(async (...args) => {
        const result = await realClaim(...args);
        const { issueId } = result.record;
        if (change === 'removed') await store.removeRun(issueId);
        else await store.updateRun(issueId, (run) => ({ ...run, branch: 'replacement' }));
        expected = store.read()[issueId];
        return result;
      });
      try {
        const pass = await tick();
        expect(raced).toHaveBeenCalledOnce();
        expect(world.log.starts).toHaveLength(0);
        expect(JSON.stringify(pass.json)).toContain('worker claim changed');
        expect(Object.values(store.read())).toEqual(expected ? [expected] : []);
      } finally {
        raced.mockRestore();
      }
    }
  );

  it('keeps the replacement claim when a worker launch fails after it changed', async () => {
    const store = openFlowStateFile(project.dir);
    let replacement: FlowRun | undefined;
    world.script.failNext = async ({ identifier }) => {
      const { issueId } = runOf(identifier);
      await store.updateRun(issueId, (run) => ({ ...run, branch: 'replacement' }));
      replacement = store.read()[issueId];
      return new LaunchError('unavailable', 'the host is down');
    };
    const pass = await tick();
    expect(replacement).toBeDefined();
    expect(Object.values(store.read())).toEqual([replacement]);
    const item = world.tracker.backlog.items.find((i) => i.identifier === replacement?.identifier);
    expect(item?.labels).toContain('agent/claimed');
    expect(JSON.stringify(pass.json)).toContain('skipped release');
  });

  it('skips a reviewer replaced during worktree preparation and leaves its brief alone', async () => {
    await pushedOnce();
    const store = openFlowStateFile(project.dir);
    let expected: FlowRun | undefined;
    let brief = '';
    world.onMergeBase = async () => {
      const run = runOf('ACME-1');
      const reviewer = run.drain?.reviewer;
      if (!run.drain || !reviewer?.pending) return;
      await store.upsertRun({
        ...run,
        drain: { ...run.drain, reviewer: { ...reviewer, tokenHash: 'replacement' } },
      });
      expected = store.read()[run.issueId];
      brief = path.join(reviewer.worktree, '.dork/flow/drain/briefs/reviewer.md');
      mkdirSync(path.dirname(brief), { recursive: true });
      writeFileSync(brief, 'Replacement brief');
    };
    const pass = await tick();
    expect(expected).toBeDefined();
    expect(world.log.starts.map((s) => s.req.role)).toEqual(['worker']);
    expect(JSON.stringify(pass.json)).toContain('reviewer claim changed');
    expect(runOf('ACME-1')).toEqual(expected);
    expect(readFileSync(brief, 'utf8')).toBe('Replacement brief');
  });

  it('drops the decision when a report lands between the gather and the write', async () => {
    // Purpose: the supervisor never overwrites news it did not see; the
    // decision is made again next pass from the new facts.
    await pushedOnce();
    let landed = false;
    world.script.onState = () => {
      if (!landed) {
        landed = true;
        reportLands();
      }
    };
    const dropped = await tick();
    expect(JSON.stringify(dropped.json)).toContain('a report landed during the pass');
    expect(world.log.starts.filter((s) => s.req.role === 'reviewer')).toHaveLength(0);
    expect(drainOf('ACME-1').reviewer).toBeNull();

    await tick();
    expect(world.log.starts.filter((s) => s.req.role === 'reviewer')).toHaveLength(1);
  });

  it('keeps the launched reviewer when a report lands while it starts, and starts no second one', async () => {
    // Purpose: the handle write after a launch needs no unchanged rev; losing
    // it would start a second reviewer next pass.
    await pushedOnce();
    world.script.onStart = (req) => {
      if (req.role === 'reviewer') reportLands();
    };
    await tick();
    const reviewer = lastReviewer();
    expect(drainOf('ACME-1').reviewer).toMatchObject({ sessionId: reviewer.handle.sessionId });
    expect(drainOf('ACME-1').reviewer?.pending).toBeUndefined();

    world.script.onStart = undefined;
    await tick();
    expect(world.log.starts.filter((s) => s.req.role === 'reviewer')).toHaveLength(1);
  });
});

describe('flow drain: arming only the reviewed commit', () => {
  it.each([
    // The report landed and the forge still shows S2: only the locked re-check of
    // the reported push stands between the decision and an arm at S2.
    ['pushes and reports S3 while the forge still shows S2', true],
    // The push landed, not yet its report: only the forge's head stands in the way.
    ['pushes S3 without reporting it yet', false],
  ] as const)(
    'does not arm when the worker %s before the arm lands',
    async (_name, reports) => {
      // Purpose: the race behind the review gate. A pass decides to re-arm at the
      // reviewed S2; before the arm lands the worker pushes S3. The runner must
      // refuse to arm, and every arm names its commit.
      world.tracker = new FakeTracker({
        team: ACME_TEAM,
        user: { id: 'agent-1' },
        items: [item('ACME-1')],
      });
      await tick();
      const s1 = await workerPushes('ACME-1', 'one');
      await tick();
      await reviewerSays('ACME-1', s1, 'clean');
      await tick();
      const wt = runOf('ACME-1').worktreePath;
      writeFileSync(path.join(wt, 'pr-body.md'), 'What changes.\n');
      const pr = await flow(
        ['pr', 'ACME-1', '--title', 'T', '--body-file', path.join(wt, 'pr-body.md'), '--arm'],
        wt
      );
      expect(pr.code, pr.stderr).toBe(0);
      await tick();
      const s2 = await workerPushes('ACME-1', 'two', 'fix');
      expect(drainOf('ACME-1').pr).toMatchObject({ armed: false, disarmedForReview: true });
      await tick();
      await reviewerSays('ACME-1', s2, 'clean');

      // The pass that would re-arm at S2 stops the reviewer first; the worker's
      // next push and report land right then.
      let s3: string | null = null;
      world.script.onStop = async (handle) => {
        if (s3 === null && handle.sessionId === lastReviewer().handle.sessionId) {
          world.script.onStop = undefined;
          if (reports) {
            s3 = await workerPushes('ACME-1', 'three', 'fix');
            world.forge.status.headSha = s2; // the forge has not caught up
          } else {
            writeFileSync(path.join(wt, 'three.txt'), 'three');
            git(wt, 'add', 'three.txt');
            git(wt, 'commit', '-q', '-m', 'three');
            git(wt, 'push', '-q', 'origin', runOf('ACME-1').branch);
            s3 = git(wt, 'rev-parse', 'HEAD');
          }
        }
      };
      await tick();
      delete world.forge.status.headSha;
      expect(s3).not.toBeNull();
      const arms = world.forge.calls.filter((c) => c.method === 'arm').map((c) => c.arg);
      expect(arms).toEqual([[7, s1]]);
      expect(drainOf('ACME-1').pr).toMatchObject({ armed: false, disarmedForReview: true });
      expect(world.forge.violations).toEqual([]);

      if (reports) {
        // The next pass reviews S3; nothing arms until it is clean.
        await tick();
        expect(lastReviewer().req.cwd).toContain((s3 as unknown as string).slice(0, 7));
      }
    },
    120_000
  );

  it('disarms a push nobody reported on an armed PR', async () => {
    // Purpose: a worker that pushes without reporting must never leave an armed
    // PR merging a commit nobody reviewed.
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    const s1 = await workerPushes('ACME-1', 'one');
    await tick();
    await reviewerSays('ACME-1', s1, 'clean');
    await tick();
    const wt = runOf('ACME-1').worktreePath;
    writeFileSync(path.join(wt, 'pr-body.md'), 'What changes.\n');
    await flow(
      ['pr', 'ACME-1', '--title', 'T', '--body-file', path.join(wt, 'pr-body.md'), '--arm'],
      wt
    );
    await tick();
    // An unreported push.
    writeFileSync(path.join(wt, 'x.txt'), 'x');
    git(wt, 'add', 'x.txt');
    git(wt, 'commit', '-q', '-m', 'x');
    git(wt, 'push', '-q', 'origin', runOf('ACME-1').branch);
    await tick();
    expect(world.forge.calls.at(-1)).toEqual({ method: 'disarm', arg: 7 });
    expect(drainOf('ACME-1').pr).toMatchObject({ armed: false, disarmedForReview: true });
    expect(world.forge.violations).toEqual([]);
  }, 120_000);
});

describe('flow drain: parked runs', () => {
  it('a park the drain decides is timed, and stops the worker', async () => {
    // Purpose: only a reply after the park answers it, so the pass that parks
    // records when; and a parked run holds no live session.
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    const worker = runOf('ACME-1').sessionId;
    world.script.states.set(worker, { kind: 'idle' });
    for (const minute of [1, 2, 3]) {
      clock = T0 + minute * 60_000;
      await tick();
    }
    expect(drainOf('ACME-1')).toMatchObject({
      phase: 'parked',
      parkedFrom: 'working',
      parkedAt: new Date(T0 + 3 * 60_000).toISOString(),
    });
    expect(world.log.stops.map((h) => h.sessionId)).toContain(worker);
  });

  it('a parked run holds no slot, and an answered one is picked back up', async () => {
    // Purpose: a run waiting on a person must not block new work, and once the
    // person answers, the drain resumes it instead of leaving it parked forever.
    await tick();
    const first = runOf('ACME-1');
    const question = path.join(first.worktreePath, 'q.md');
    writeFileSync(question, 'Which format?\n');
    const blocked = await flow(
      ['report', 'ACME-1', 'blocked', '--question-file', question],
      first.worktreePath
    );
    expect(blocked.code, blocked.stderr).toBe(0);
    expect(drainOf('ACME-1')).toMatchObject({ phase: 'parked', parkedFrom: 'working' });

    // parallel 1: the parked run frees its slot, so ACME-2 starts.
    await tick();
    expect(runOf('ACME-2').status).toBe('running');

    // Neither a comment from before the park nor one by the agent itself is an answer.
    const comments = ((world.tracker.backlog.comments ??= {})['ACME-1'] ??= []);
    const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
    world.tracker.backlog.members = ['mira'];
    const say = (id: string, author: string, body: string, createdAt: string) =>
      comments.push({ id, author, authorIsTrusted: false, body, createdAt });
    say('old', 'mira', 'Earlier note.', at(-5));
    say('own', 'agent-1', 'Still waiting.', at(1));
    clock = T0 + 2 * 60_000;
    await tick();
    expect(drainOf('ACME-1').phase).toBe('parked');
    const acme1 = () => world.tracker.backlog.items.find((i) => i.identifier === 'ACME-1')!;
    expect(acme1().labels).toContain('agent/needs-input');

    // DOR-3669: a guest, an integration and a comment with no author are not
    // the team's answer. The run stays parked and the pass says why. The fake
    // reads trust from its member list, so the stored flag cannot vouch.
    say('guest', 'guest-1', 'Use XML.', at(1.5));
    say('bot', 'integration-bot', 'Use XML.', at(1.6));
    say('synced', '', 'Use XML.', at(1.7));
    comments.at(-1)!.authorIsTrusted = true;
    clock = T0 + 3 * 60_000;
    const outsiders = await tick();
    expect(drainOf('ACME-1').phase).toBe('parked');
    expect(acme1().labels).toContain('agent/needs-input');
    expect(outsiders.stderr).toContain('the comment by guest-1');
    expect(outsiders.stderr).toContain('the comment by integration-bot');
    expect(outsiders.stderr).toContain('a comment with no author');
    // This park has no question, so `flow answer` would refuse (DOR-3795): the
    // warning points at the tracker only.
    expect(outsiders.stderr).toContain(
      "A team member can reply on the item from a tracker account other than flow's."
    );
    expect(outsiders.stderr).not.toContain('from DorkOS');

    // Security M1 on #152: in shared mode (no reviewer) every agent posts as
    // the agent's account, so an unsigned reply from it, even a member's, is
    // never the answer. The run stays parked and the pass says how to answer.
    world.tracker.backlog.members = ['mira', 'agent-1'];
    say('forged', 'agent-1', 'Use JSON.', at(2.5));
    clock = T0 + 3.5 * 60_000;
    const forged = await tick();
    expect(drainOf('ACME-1').phase).toBe('parked');
    expect(acme1().labels).toContain('agent/needs-input');
    expect(forged.stderr).toContain('the account flow posts as');
    expect(forged.stderr).toContain(
      "Reply on the item from a tracker account other than flow's, or start it over with `flow release ACME-1`."
    );
    expect(forged.stderr).not.toContain('flow answer');

    // A person replies: the next pass lifts needs-input and resumes the run.
    say('answer', 'mira', 'Use CSV.', at(3));
    clock = T0 + 4 * 60_000;
    await tick();
    expect(drainOf('ACME-1')).toMatchObject({ phase: 'working', parkedReason: null });
    expect(acme1().labels).toContain('agent/claimed');
    expect(acme1().labels).not.toContain('agent/needs-input');
    const sent = world.log.sends.at(-1);
    expect(sent?.handle.sessionId).toBe(first.sessionId);
    expect(sent?.text).toContain('answered');
    expect(sent?.text).toContain('mira');
  }, 120_000);

  // DOR-3795: a run parked with `flow report blocked` has no question on
  // record. `flow answer --text` would post the words as flow's own account,
  // which the drain's answer search never counts, so they would resume
  // nothing. Flow refuses instead, posts nothing, and the run stays parked
  // until a person replies on the item from their own account.
  it('refuses flow answer --text on a parked run with no question, and the run stays parked', async () => {
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    const first = runOf('ACME-1');
    const question = path.join(first.worktreePath, 'q.md');
    writeFileSync(question, 'Which format?\n');
    const blocked = await flow(
      ['report', 'ACME-1', 'blocked', '--question-file', question],
      first.worktreePath
    );
    expect(blocked.code, blocked.stderr).toBe(0);
    expect(drainOf('ACME-1')).toMatchObject({ phase: 'parked' });
    expect(runOf('ACME-1').question).toBeUndefined();
    world.tracker.backlog.members = ['mira', 'agent-1'];
    const before = ((world.tracker.backlog.comments ?? {})['ACME-1'] ?? []).length;

    clock = T0 + 2 * 60_000;
    // A person's shell, as DorkOS runs it: no agent runtime, no session (DOR-3712).
    const answered = await flow(['answer', 'ACME-1', '--text', 'Use CSV.'], project.dir, {
      DORK_HOME: dorkHome,
    });
    expect(answered.code, answered.stderr).toBe(EXIT.precondition);
    expect(answered.stderr).toContain('nothing was posted');
    expect(answered.stderr).toContain(
      "reply on the item from a tracker account other than flow's, or to hand it back with `flow release ACME-1`"
    );
    expect(((world.tracker.backlog.comments ?? {})['ACME-1'] ?? []).length).toBe(before);

    clock = T0 + 3 * 60_000;
    await tick();
    expect(drainOf('ACME-1').phase).toBe('parked');

    // The way out the refusal names, for a shared account (S1): handing it
    // back puts it in the queue, and the next pass starts it over.
    const released = await flow(['release', 'ACME-1'], project.dir);
    expect(released.code, released.stderr).toBe(0);
    clock = T0 + 4 * 60_000;
    await tick();
    expect(runOf('ACME-1').sessionId).not.toBe(first.sessionId);
    expect(drainOf('ACME-1').phase).toBe('working');
  }, 120_000);
});

describe('flow drain: a run the pass skips (DOR-3809)', () => {
  // An item with more labels than the tracker gives in one read throws in the
  // drain's item read. The pass goes on with the others, and `flow status`
  // says which run it skipped and why, until a pass reads it again.
  it('shows the skipped run in flow status until a pass reads it', async () => {
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    expect(drainOf('ACME-1').phase).toBe('working');
    world.tracker.backlog.maxReadableLabels = 1;
    clock = T0 + 60_000;
    const pass = await tick();
    expect(pass.stderr).toContain('ACME-1: this pass skipped it');

    const status = await flow(['status', '--no-health']);
    expect(status.code, status.stderr).toBe(0);
    const drift = status.json.drift as { identifier: string; kind: string; detail: string }[];
    expect(drift).toContainEqual(
      expect.objectContaining({ identifier: 'ACME-1', kind: 'drain-skipped' })
    );
    const line = drift.find((d) => d.kind === 'drain-skipped')?.detail ?? '';
    expect(line).toContain('Remove some in the tracker');

    // S4: a focused status reads the one item, which throws the same way. It
    // still shows the stored skip, and no made-up drift about the item.
    const focused = await flow(['status', 'ACME-1', '--no-health']);
    expect(focused.code, focused.stderr).toBe(0);
    const focusedDrift = focused.json.drift as { identifier: string; kind: string }[];
    expect(focusedDrift.map((d) => d.kind)).toEqual(['drain-skipped']);
    expect(focused.stderr).toContain('ACME-1 has 1 or more labels');

    delete world.tracker.backlog.maxReadableLabels;
    clock = T0 + 2 * 60_000;
    await tick();
    const after = await flow(['status', '--no-health']);
    const driftAfter = after.json.drift as { kind: string }[];
    expect(driftAfter.some((d) => d.kind === 'drain-skipped')).toBe(false);
  }, 120_000);
});

describe('flow drain: questions with a pick (spec flow-multiproject §7.5)', () => {
  /** Write the project's autonomy dial where the Flow extension would. */
  function dial(value: Record<string, unknown>): void {
    const hash = createHash('sha256').update(realpathSync(project.dir)).digest('hex').slice(0, 12);
    const file = path.join(dorkHome, 'flow', 'autonomy', `${hash}.json`);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  }

  /** The worker parks a question with its pick. */
  async function workerAsks(floor?: string) {
    const run = runOf('ACME-1');
    const result = await flow(
      [
        'ask',
        'ACME-1',
        '--question',
        'Keep the old API?',
        '--choice',
        'Keep it',
        '--choice',
        'Drop it',
        '--pick',
        '1',
        '--why',
        'Keeping it is the safer choice.',
        ...(floor ? ['--floor', floor] : []),
      ],
      run.worktreePath
    );
    expect(result.code, result.stderr).toBe(0);
  }

  const acme1 = () => world.tracker.backlog.items.find((i) => i.identifier === 'ACME-1')!;
  const acmeComments = () => (world.tracker.backlog.comments ?? {})['ACME-1'] ?? [];

  // The chat that ran `flow drain` is recorded on every run it starts, so
  // DorkOS can show the run in that chat too (fleet contract 4.1.0).
  it('records the launching chat as dispatchedBy', async () => {
    supervisorEnv = { CLAUDE_CODE_SESSION_ID: 'launching-chat' };
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    expect(runOf('ACME-1').dispatchedBy).toBe('launching-chat');
  });

  // At Tell me after, nobody answers by the deadline: the drain takes the
  // agent's pick, posts who decided, resumes the worker with it, and clears
  // the question so no later park reads it as its own.
  it('takes the pick at the deadline end to end, then clears the question', async () => {
    dial({ dial: 'tell', questionDeadlineMinutes: 60 });
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    await workerAsks();
    expect(runOf('ACME-1').question?.decideBy).toBe(new Date(T0 + 60 * 60_000).toISOString());
    clock = T0 + 30 * 60_000;
    await tick();
    expect(drainOf('ACME-1').phase).toBe('parked');
    clock = T0 + 61 * 60_000;
    await tick();
    expect(acmeComments().at(-1)?.body).toContain("(the agent's pick)");
    expect(drainOf('ACME-1').phase).toBe('working');
    expect(acme1().labels).not.toContain('agent/needs-input');
    expect(runOf('ACME-1').question).toBeUndefined();
    expect(world.log.sends.at(-1)?.text).toContain('your own pick, at the deadline');
  }, 120_000);

  // Purpose (review of Security M1 on #152): on a shared account `flow answer
  // --text` posts the person's words as that account. The recorded answer
  // resumes the run; its comment is flow's record, so the pass must not also
  // warn that the item stays parked. Fails if the record stops counting.
  it('resumes on flow answer in shared mode without telling the person it stays parked', async () => {
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    await workerAsks();
    await tick();
    expect(drainOf('ACME-1').phase).toBe('parked');
    world.tracker.backlog.members = ['agent-1'];
    // A person's shell, as DorkOS runs it: no agent runtime, no session (DOR-3712).
    const answered = await flow(['answer', 'ACME-1', '--text', 'Use CSV.'], project.dir, {
      DORK_HOME: dorkHome,
    });
    expect(answered.code, answered.stderr).toBe(0);
    const pass = await tick();
    expect(drainOf('ACME-1').phase).toBe('working');
    expect(pass.stderr).not.toContain('stays parked');
  }, 120_000);

  // Review finding 1 (blocker): an old, answered question must never release a
  // later park (review rounds, failing checks, a stopped worker).
  it('keeps a later park parked when an old question was answered', async () => {
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
    const run = runOf('ACME-1');
    project.writeRuns({
      [run.issueId]: {
        ...run,
        question: {
          text: 'Keep the old API?',
          choices: [
            { id: 'c1', label: 'Keep it' },
            { id: 'c2', label: 'Drop it' },
          ],
          pick: 'c1',
          why: 'Safer.',
          askedAt: at(1),
          decideBy: null,
          floor: [],
          answeredBy: 'person',
          checkAfter: null,
          answer: { text: 'Keep it', at: at(2), by: 'person' },
        },
        drain: {
          ...(run.drain as DrainState),
          phase: 'parked',
          parkedReason: 'the worker stopped twice without pushing',
          parkedFrom: 'working',
          parkedAt: at(5),
          parkedFor: 'other',
        },
      },
    });
    acme1().labels = [...acme1().labels.filter((l) => l !== 'agent/claimed'), 'agent/needs-input'];
    clock = T0 + 6 * 60_000;
    await tick();
    expect(drainOf('ACME-1').phase).toBe('parked');
    expect(acme1().labels).toContain('agent/needs-input');
  }, 120_000);

  // Review finding 7: a floor question at Tell me after is checked by the
  // reviewer agent once the person's wait is over, in a session of its own,
  // once; its approval (with the token from its brief) resumes the work.
  it('hands a floor question to the reviewer agent after the wait, once', async () => {
    dial({ dial: 'tell', questionDeadlineMinutes: 60 });
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    await workerAsks('outward-facing');
    expect(runOf('ACME-1').question).toMatchObject({ decideBy: null, floor: ['outward-facing'] });
    clock = T0 + 61 * 60_000;
    await tick();
    const checks = () => world.log.starts.filter((s) => s.req.title === 'ACME-1 question check');
    expect(checks()).toHaveLength(1);
    const check = checks()[0];
    expect(check.req.role).toBe('reviewer');
    expect(check.req.sessionId).not.toBe(runOf('ACME-1').sessionId);
    const token = /--token ([0-9a-f]{32})/.exec(readFileSync(check.req.promptFile, 'utf8'))?.[1];
    expect(token).toBeDefined();
    expect(runOf('ACME-1').question?.checkTokenHash).toBe(
      createHash('sha256')
        .update(token as string)
        .digest('hex')
    );
    expect(drainOf('ACME-1').phase).toBe('parked');
    clock = T0 + 62 * 60_000;
    await tick();
    expect(checks()).toHaveLength(1);

    // Re-review N6: its own worktree and session, recorded so the drain can
    // stop it; the token-bearing brief is never in the worker's worktree.
    const worktree = runOf('ACME-1').worktreePath;
    expect(check.req.cwd).not.toBe(worktree);
    expect(check.req.promptFile.startsWith(worktree)).toBe(false);
    expect(runOf('ACME-1').question?.checker).toMatchObject({
      sessionId: check.handle.sessionId,
      cwd: check.req.cwd,
    });

    // Re-review N1: the checker runs the brief's command exactly as written,
    // from its own worktree, on a runtime that puts no session id in its
    // environment (OpenCode): the brief's --session is what names it.
    const brief = readFileSync(check.req.promptFile, 'utf8');
    const command = /flow\.ts (answer .+)$/m.exec(brief)?.[1].trim().split(/\s+/) ?? [];
    expect(command).toContain('--session');
    supervisorEnv = { FLOW_SESSION_ID: '', CLAUDECODE: '' };
    const approve = await flow(command, check.req.cwd);
    expect(approve.code, approve.stderr).toBe(0);
    supervisorEnv = {};
    clock = T0 + 63 * 60_000;
    await tick();
    expect(drainOf('ACME-1').phase).toBe('working');
    expect(runOf('ACME-1').question).toBeUndefined();
    // Settled: the checker is stopped and its worktree removed.
    expect(world.log.stops.map((h) => h.sessionId)).toContain(check.handle.sessionId);
    expect(existsSync(check.req.cwd)).toBe(false);
  }, 120_000);

  // Re-review N6: a check whose reviewer never started must not hold the
  // question forever: the claim is given back and the next pass tries again.
  it('gives a check back when its reviewer does not start, and tries again', async () => {
    dial({ dial: 'tell', questionDeadlineMinutes: 60 });
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    await workerAsks('outward-facing');
    clock = T0 + 61 * 60_000;
    world.script.failNext = new LaunchError('unavailable', 'the host is down');
    await tick();
    expect(runOf('ACME-1').question?.checkTokenHash).toBeUndefined();
    expect(runOf('ACME-1').question?.checker).toBeUndefined();
    const checks = () => world.log.starts.filter((s) => s.req.title === 'ACME-1 question check');
    expect(checks()).toHaveLength(0);
    clock = T0 + 62 * 60_000;
    await tick();
    expect(checks()).toHaveLength(1);
    expect(runOf('ACME-1').question?.checkTokenHash).toBeDefined();
  }, 120_000);

  /** Park a floor question, let its wait pass, and let the drain start its checker. */
  async function checkerStarted() {
    dial({ dial: 'tell', questionDeadlineMinutes: 60 });
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    await workerAsks('outward-facing');
    clock = T0 + 61 * 60_000;
    await tick();
    const check = world.log.starts.find((s) => s.req.title === 'ACME-1 question check');
    if (check === undefined) throw new Error('no checker started');
    expect(existsSync(check.req.cwd)).toBe(true);
    return check;
  }
  const stopped = (sessionId: string) => world.log.stops.some((h) => h.sessionId === sessionId);

  // Third review: a checker that stops without answering declined; the drain
  // stops it and removes its worktree, and the question waits for a person
  // (no second check).
  it('retires a checker that declined, and hands out no second check', async () => {
    const check = await checkerStarted();
    world.script.states.set(check.handle.sessionId, { kind: 'exited', code: 0 });
    clock = T0 + 62 * 60_000;
    await tick();
    expect(stopped(check.handle.sessionId)).toBe(true);
    expect(existsSync(check.req.cwd)).toBe(false);
    expect(runOf('ACME-1').question?.checker).toBeUndefined();
    expect(runOf('ACME-1').question?.checkTokenHash).toBeDefined();
    expect(drainOf('ACME-1').phase).toBe('parked');
    clock = T0 + 63 * 60_000;
    await tick();
    expect(world.log.starts.filter((s) => s.req.title === 'ACME-1 question check')).toHaveLength(1);
  }, 120_000);

  // Third review: releasing the run stops its checker and removes its worktree.
  it('stops the checker when the run is released', async () => {
    const check = await checkerStarted();
    const released = await flow(['release', 'ACME-1', '--to', 'ready']);
    expect(released.code, released.stderr).toBe(0);
    expect(stopped(check.handle.sessionId)).toBe(true);
    expect(existsSync(check.req.cwd)).toBe(false);
  }, 120_000);

  // Third review: closing the item with flow done stops its checker too.
  it('stops the checker when the item is closed with flow done', async () => {
    const check = await checkerStarted();
    const done = await flow(['done', 'ACME-1', '--summary', 'Closed by hand.']);
    expect(done.code, done.stderr).toBe(0);
    expect(stopped(check.handle.sessionId)).toBe(true);
    expect(existsSync(check.req.cwd)).toBe(false);
  }, 120_000);

  // Third review: a new question replaces the old one, and the old one's checker stops.
  it('stops the old checker when a new question replaces it', async () => {
    const check = await checkerStarted();
    await workerAsks();
    expect(stopped(check.handle.sessionId)).toBe(true);
    expect(existsSync(check.req.cwd)).toBe(false);
    expect(runOf('ACME-1').question?.checker).toBeUndefined();
  }, 120_000);

  // Never for secrets or spending: that question waits for a person.
  it('never hands a spend to the reviewer agent', async () => {
    dial({ dial: 'auto' });
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    await workerAsks('secrets-or-spend');
    clock = T0 + 24 * 60 * 60_000;
    await tick();
    expect(world.log.starts.some((s) => s.req.title === 'ACME-1 question check')).toBe(false);
    expect(drainOf('ACME-1').phase).toBe('parked');
  }, 120_000);

  // Purpose (DOR-3712): only a person answers a secrets-or-spend question. The
  // CLI refuses any other answer, so one on the run was written by hand (an
  // agent can write flow-state.json); the drain must not resume on it. Fails if
  // the drain's reply path stops checking personOnly.
  it.each(['agent-default', 'reviewer-agent'] as const)(
    'keeps a secrets-or-spend question parked on a recorded %s answer, and says why',
    async (by) => {
      world.tracker = new FakeTracker({
        team: ACME_TEAM,
        user: { id: 'agent-1' },
        items: [item('ACME-1')],
      });
      await tick();
      await workerAsks('secrets-or-spend');
      await tick();
      expect(drainOf('ACME-1').phase).toBe('parked');
      const run = runOf('ACME-1');
      const at = new Date(clock).toISOString();
      project.writeRuns({
        [run.issueId]: {
          ...run,
          question: { ...run.question!, answer: { text: 'Keep it', at, by } },
        },
      });
      clock += 60_000;
      const pass = await tick();
      expect(drainOf('ACME-1').phase).toBe('parked');
      expect(acme1().labels).toContain('agent/needs-input');
      expect(pass.stderr).toContain('only a person answers it');
      // Security M1: the warning sends the agent to the person, never to a retry.
      expect(pass.stderr).toContain('ask the person to answer it in DorkOS');
      expect(pass.stderr).not.toContain('plain terminal');
      // Said once, not on every pass.
      clock += 60_000;
      expect((await tick()).stderr).not.toContain('only a person answers it');
    },
    120_000
  );

  it("resumes a secrets-or-spend question on a person's answer from DorkOS", async () => {
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    await workerAsks('secrets-or-spend');
    await tick();
    const answered = await flow(['answer', 'ACME-1', '--text', 'Keep it.'], project.dir, {
      DORK_HOME: dorkHome,
    });
    expect(answered.code, answered.stderr).toBe(0);
    await tick();
    expect(drainOf('ACME-1').phase).toBe('working');
  }, 120_000);
});

describe('flow drain: a PR from flow pr is not an early one', () => {
  it('neither parks, disarms nor comments when a pass lands between creating the PR and recording it', async () => {
    // Purpose: flow pr opens the PR, then records it. A pass that gathers in
    // between sees a PR on the branch with none recorded; at the clean reviewed
    // head that is flow pr's own PR and must be left alone.
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    const s1 = await workerPushes('ACME-1', 'one');
    await tick();
    await reviewerSays('ACME-1', s1, 'clean');
    await tick();
    expect(drainOf('ACME-1').phase).toBe('pr-ready');
    const commentsBefore = world.tracker.writes.filter((c) => c.method === 'comment').length;

    world.forge.openPr();
    await tick();
    expect(drainOf('ACME-1')).toMatchObject({ phase: 'pr-ready', pr: null });
    expect(world.forge.calls.some((c) => c.method === 'disarm')).toBe(false);
    expect(world.tracker.writes.filter((c) => c.method === 'comment')).toHaveLength(commentsBefore);

    // flow pr, retried, records the PR it opened; the drain watches it.
    const wt = runOf('ACME-1').worktreePath;
    writeFileSync(path.join(wt, 'pr-body.md'), 'What changes.\n');
    await flow(['pr', 'ACME-1', '--title', 'T', '--body-file', path.join(wt, 'pr-body.md')], wt);
    await tick();
    expect(drainOf('ACME-1')).toMatchObject({ phase: 'watching', pr: { number: 7 } });
  }, 120_000);
});

describe('flow drain: the handoff seam', () => {
  it('runs the handoff reducer before drainStep, which acts on its result', async () => {
    // Purpose: the handoff phase plugs in here; drainStep must see the run the
    // handoff reducer returned (here, told to sleep), not the one gathered.
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    await tick();
    await workerPushes('ACME-1', 'one');
    const seen: string[] = [];
    world.options.handoffStep = (run, facts) => {
      seen.push(`${run.identifier}:${facts.reports.pushedSha === null ? 'none' : 'pushed'}`);
      return {
        run: {
          ...run,
          drain: { ...(run.drain as DrainState), wakeAfter: '2099-01-01T00:00:00.000Z' },
        },
        actions: [],
      };
    };
    await tick();
    expect(seen).toEqual(['ACME-1:pushed']);
    expect(world.log.starts.filter((s) => s.req.role === 'reviewer')).toHaveLength(0);

    world.options.handoffStep = undefined;
    const run = runOf('ACME-1');
    writeFileSync(
      path.join(project.dir, '.dork', 'flow', 'flow-state.json'),
      JSON.stringify({
        [run.issueId]: { ...run, drain: { ...(run.drain as DrainState), wakeAfter: null } },
      })
    );
    await tick();
    expect(world.log.starts.filter((s) => s.req.role === 'reviewer')).toHaveLength(1);
  });
});

describe('flow drain: the default account (S1 rev 6d)', () => {
  it("ranks and launches the operator's own sign-in as main, in its folder, from a supervisor on another account", async () => {
    // Purpose: the operator's shape (defaultAccount null, claude3 registered
    // with no policy, so kept out). `default` is ~/.claude, its own account and
    // main by default, so the drain must pick it, never spend kept-out claude3,
    // and start the session in ~/.claude even though the supervisor itself runs
    // on claude3 (CLAUDE_CONFIG_DIR).
    const osHome = path.join(dorkHome, 'os-home');
    mkdirSync(path.join(osHome, '.claude'), { recursive: true });
    writeFileSync(
      path.join(dorkHome, 'config.json'),
      JSON.stringify({
        runtimes: {
          claudeCode: {
            defaultAccount: null,
            accounts: [{ id: 'claude3', path: path.join(osHome, '.claude3'), label: 'Claude3' }],
          },
        },
      })
    );
    supervisorEnv = { CLAUDE_CONFIG_DIR: path.join(osHome, '.claude3') };
    const pass = await flow(['drain', '--tick', '--parallel', '1', '--host', 'cli']);
    expect(pass.code, pass.stderr).toBe(0);
    const workers = world.log.starts.filter((s) => s.req.role === 'worker');
    expect(workers).toHaveLength(1);
    expect(workers[0].req.account).toMatchObject({
      runtime: 'claude-code',
      id: 'default',
      path: path.join(osHome, '.claude'),
    });
    expect(world.log.starts.map((s) => s.req.account?.id)).not.toContain('claude3');
  });
});

describe('flow drain: usage snapshots', () => {
  it('journals each account at most once per 15 minutes', async () => {
    // Purpose: a drain ticking every minute must not read every ledger and the
    // journal on every pass.
    // Every account the pass ranked is considered; the ambient Claude Code one is enough to watch.
    const state = () => ({
      'claude-code:default': JSON.parse(
        readFileSync(path.join(project.dir, '.dork', 'flow', 'drain-usage.json'), 'utf8')
      )['claude-code:default'],
    });
    await tick();
    expect(state()).toEqual({ 'claude-code:default': new Date(T0).toISOString() });
    clock = T0 + 5 * 60_000;
    await tick();
    expect(state()).toEqual({ 'claude-code:default': new Date(T0).toISOString() });
    clock = T0 + 16 * 60_000;
    await tick();
    expect(state()).toEqual({ 'claude-code:default': new Date(clock).toISOString() });
  });

  it('dueForSnapshot keeps a key for the interval, then lets it through', () => {
    // Purpose: the pure rule the verb relies on, including a clock that went backwards.
    const now = new Date(T0);
    const first = dueForSnapshot({}, ['a', 'a', 'b'], now);
    expect(first.due).toEqual(['a', 'b']);
    expect(dueForSnapshot(first.next, ['a'], new Date(T0 + 60_000)).due).toEqual([]);
    expect(dueForSnapshot(first.next, ['a'], new Date(T0 + 15 * 60_000)).due).toEqual(['a']);
    expect(dueForSnapshot(first.next, ['a'], new Date(T0 - 60_000)).due).toEqual(['a']);
  });
});

describe('the briefs', () => {
  const vars = {
    worker: Object.fromEntries(BRIEF_VARS.worker.map((name) => [name, `<${name}>`])),
    reviewer: Object.fromEntries(BRIEF_VARS.reviewer.map((name) => [name, `<${name}>`])),
  };

  it('render with every placeholder filled and none left over', () => {
    // Purpose: a brief with a hole would send a session off with a literal {{name}}.
    for (const which of ['worker', 'reviewer'] as const) {
      const text = renderBrief(FLOW_ROOT, which, vars[which]);
      expect(text, which).not.toMatch(/\{\{|\}\}/);
      for (const name of BRIEF_VARS[which]) expect(text, `${which} ${name}`).toContain(`<${name}>`);
    }
    const reviewer = renderBrief(FLOW_ROOT, 'reviewer', vars.reviewer);
    expect(reviewer).toMatch(
      /flow report <identifier> verdict --sha <sha> --token <token> --clean/
    );
    const worker = renderBrief(FLOW_ROOT, 'worker', vars.worker);
    for (const verb of ['flow checkpoint', 'flow report', 'flow pr', 'flow stage', 'flow done']) {
      expect(worker, verb).toContain(verb);
    }
    expect(worker).not.toMatch(/gh pr create/);
  });

  it('refuse a missing value, an unused value and a malformed placeholder', () => {
    // Purpose: the renderer must fail loudly rather than ship a hole or drop a fact.
    const { title: _title, ...missing } = vars.worker;
    expect(() => renderBrief(FLOW_ROOT, 'worker', missing)).toThrow(/no value for \{\{title\}\}/);
    expect(() => renderTemplate('a {{x}}', { x: '1', y: '2' })).toThrow(/no placeholder for y/);
    expect(() => renderTemplate('a {{x-y}}', {})).toThrow(/malformed placeholder/);
    expect(renderTemplate('{{x}}', { x: '{{y}}' })).toBe('{{y}}');
  });
});

describe('flow drain: handoff on a limit (§5)', () => {
  /** An ISO time `minutes` from the test clock. */
  const at = (minutes: number) => new Date(clock + minutes * 60_000).toISOString();

  /** Write a Claude Code account's usage ledger (every window read at the test clock). */
  function ledger(
    id: string,
    windows: Record<string, { usedPct: number; status: string; resetsAt: string | null }>
  ): void {
    const file = path.join(dorkHome, 'runtimes', 'claude-code', 'usage', `${id}.json`);
    mkdirSync(path.dirname(file), { recursive: true });
    const observedAt = new Date(clock).toISOString();
    writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        runtime: 'claude-code',
        accountId: id,
        updatedAt: observedAt,
        windows: Object.fromEntries(
          Object.entries(windows).map(([key, w]) => [
            key,
            { ...w, observedAt, source: 'statusline' },
          ])
        ),
      })
    );
  }

  /** Room on both windows. */
  const healthy = (id: string) =>
    ledger(id, {
      five_hour: { usedPct: 10, status: 'allowed', resetsAt: at(200) },
      seven_day: { usedPct: 10, status: 'allowed', resetsAt: at(5000) },
    });

  /** The 5-hour window rejected, resetting in `minutes`. */
  const rejected = (id: string, minutes = 180) =>
    ledger(id, {
      five_hour: { usedPct: 100, status: 'rejected', resetsAt: at(minutes) },
      seven_day: { usedPct: 30, status: 'allowed', resetsAt: at(5000) },
    });

  /** Every file under any account's `projects/` folder, with its size, time and content hash. */
  function projectsTree(): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (dir: string, inProjects: boolean) => {
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of names) {
        const full = path.join(dir, name);
        const stat = statSync(full);
        const under = inProjects || name === 'projects';
        if (stat.isDirectory()) walk(full, under);
        else if (under) {
          const hash = createHash('sha256').update(readFileSync(full)).digest('hex');
          out[full] = `${stat.size}:${stat.mtimeMs}:${hash}`;
        }
      }
    };
    walk(dorkHome, false);
    return out;
  }

  let transcriptsBefore: Record<string, string> = {};

  /**
   * NO TRANSCRIPT: flow may resolve the old transcript's path, but nothing
   * under any account's `projects/` folder may be written, moved or added.
   */
  function assertNoTranscriptWrites(): void {
    expect(projectsTree()).toEqual(transcriptsBefore);
  }

  /**
   * Two rotation accounts with room, a worker started on one of them, and a
   * transcript for its session under that account's `projects/` folder.
   */
  async function started(extra: Record<string, unknown> = {}) {
    fleet({ claude3: { role: 'rotation' }, claude4: { role: 'rotation' } }, extra);
    healthy('claude3');
    healthy('claude4');
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [item('ACME-1')],
    });
    const pass = await tick();
    expect(pass.code, pass.stderr).toBe(0);
    const from = runOf('ACME-1').account as string;
    const to = from === 'claude3' ? 'claude4' : 'claude3';
    const old = runOf('ACME-1').sessionId;
    const transcript = path.join(dorkHome, 'claude', from, 'projects', '-wt', `${old}.jsonl`);
    mkdirSync(path.dirname(transcript), { recursive: true });
    writeFileSync(transcript, '{"type":"user"}\n');
    transcriptsBefore = projectsTree();
    // Between turns: a limit may move it (a busy worker is never moved).
    world.script.states.set(old, { kind: 'idle' });
    return { from, to, old, transcript, wt: runOf('ACME-1').worktreePath };
  }

  /** The worktree checkpoint's header. */
  function header(wt: string): Record<string, unknown> {
    const line = readFileSync(path.join(wt, '.dork', 'flow', 'HANDOFF.md'), 'utf8').split('\n')[0];
    return JSON.parse(line.replace(/^<!-- flow:handoff /, '').replace(/ -->$/, ''));
  }

  /** Worker starts, in order. */
  const workers = () => world.log.starts.filter((s) => s.req.role === 'worker');

  /** The comments the fake tracker got. */
  const comments = () => world.tracker.writes.filter((c) => c.method === 'comment');

  it('auto: a rejected account hands off with no operator call, but only once the worker stopped', async () => {
    // Purpose: DOR-2374's criterion. While the worker is still busy (the ledger
    // says exhausted, the turn runs on) nothing new starts: it is told to wind
    // down. Once it is idle, the next pass writes a synthesized checkpoint,
    // stops the old session, starts a new one on the other account in the same
    // worktree with the resume message, and rewrites the run.
    const { from, to, old, transcript, wt } = await started();
    rejected(from);
    world.script.states.set(old, { kind: 'busy' });
    clock += 60_000;
    const busy = await tick();
    expect(busy.code, busy.stderr).toBe(0);
    expect(workers()).toHaveLength(1);
    expect(world.log.stops.map((h) => h.sessionId)).not.toContain(old);
    expect(runOf('ACME-1').limit).toMatchObject({ state: 'winding-down', level: 'exhausted' });
    expect(world.log.sends.at(-1)?.text).toContain('--trigger limit-warning');
    world.script.states.set(old, { kind: 'idle' });
    clock += 60_000;
    const pass = await tick();
    expect(pass.code, pass.stderr).toBe(0);

    expect(header(wt)).toMatchObject({ trigger: 'synthesized', identifier: 'ACME-1' });
    expect(world.log.stops.map((h) => h.sessionId)).toContain(old);
    const next = workers().at(-1);
    expect(workers()).toHaveLength(2);
    expect(next?.req).toMatchObject({ role: 'worker', cwd: wt, account: { id: to } });
    const resume = readFileSync(next?.req.promptFile as string, 'utf8');
    expect(resume).toContain('You are continuing ACME-1');
    expect(resume).toContain('.dork/flow/HANDOFF.md');
    expect(resume).toContain(transcript);
    const moved = runOf('ACME-1');
    expect(moved).toMatchObject({ account: to, host: 'cli', sessionId: next?.handle.sessionId });
    expect(moved.limit).toBeUndefined();
    expect(moved.drain?.handoffs).toEqual([
      { from, to, at: new Date(clock).toISOString(), reason: 'rejected' },
    ]);
    expect(moved.drain?.phase).toBe('working');
    expect(comments()).toEqual([]);
    expect(pass.stdout).toContain(`moved to Label ${to}`);
    assertNoTranscriptWrites();
  });

  it('ask: one comment naming the candidate and the command, nothing started; then flow handoff moves it', async () => {
    // Purpose: in ask mode the run parks and says why, exactly once; the
    // operator's `flow handoff --to` is the approval.
    const { from, to, old, wt } = await started({ handoff: 'ask' });
    rejected(from);
    clock += 60_000;
    let pass = await tick();
    expect(pass.code, pass.stderr).toBe(0);
    expect(workers()).toHaveLength(1);
    expect(comments()).toHaveLength(1);
    const body = (comments()[0] as { body: string }).body;
    expect(body).toContain(`Label ${from} reached its 5-hour limit`);
    expect(body).toContain(`handoff ACME-1 --to claude-code:${to}`);
    expect(runOf('ACME-1').limit).toMatchObject({ state: 'pending-approval' });
    // No label change: the agent still owns the item.
    expect(world.tracker.writes.filter((c) => c.method === 'applyWorkState')).toHaveLength(1);

    clock += 60_000;
    pass = await tick();
    expect(comments()).toHaveLength(1);
    expect(pass.stdout).toContain(`waiting for approval to move to claude-code:${to}`);
    const status = await flow(['status']);
    expect(status.stdout).toContain(`waiting for approval to move to claude-code:${to}`);

    const moved = await flow(['handoff', 'ACME-1', '--to', to]);
    expect(moved.code, moved.stderr).toBe(0);
    expect(workers()).toHaveLength(2);
    expect(world.log.stops.map((h) => h.sessionId)).toContain(old);
    expect(runOf('ACME-1')).toMatchObject({ account: to });
    expect(runOf('ACME-1').drain?.handoffs.at(-1)).toMatchObject({ from, to, reason: 'manual' });
    expect(runOf('ACME-1').limit).toBeUndefined();
    expect(header(wt).trigger).toBe('synthesized');
    assertNoTranscriptWrites();
  });

  it('ask: a comment that failed to post is posted on the next pass, once', async () => {
    // Purpose: notifiedAt is recorded only after the post, so a failure is retried.
    const { from } = await started({ handoff: 'ask' });
    rejected(from);
    const adapter = world.tracker.adapter;
    const real = adapter.comment.bind(adapter);
    let fail = true;
    adapter.comment = async (...args: Parameters<typeof real>) => {
      if (fail) {
        fail = false;
        throw new Error('the tracker is down');
      }
      return real(...args);
    };
    clock += 60_000;
    await tick();
    expect(comments()).toHaveLength(0);
    expect(runOf('ACME-1').limit).toMatchObject({ state: 'pending-approval', notifiedAt: null });
    clock += 60_000;
    await tick();
    expect(comments()).toHaveLength(1);
    expect(runOf('ACME-1').limit?.notifiedAt).toBe(new Date(clock).toISOString());
    clock += 60_000;
    await tick();
    expect(comments()).toHaveLength(1);
  });

  it('ask: a comment that posted before its call failed is not posted again', async () => {
    // Purpose: the tracker took the notice but the reply was lost, so the next
    // pass retries. It must find its own comment and only record the time.
    const { from } = await started({ handoff: 'ask' });
    rejected(from);
    const adapter = world.tracker.adapter;
    const real = adapter.comment.bind(adapter);
    let calls = 0;
    adapter.comment = async (...args: Parameters<typeof real>) => {
      calls += 1;
      await real(...args);
      if (calls === 1) throw new Error('the reply was lost');
    };
    clock += 60_000;
    await tick();
    expect(comments()).toHaveLength(1);
    expect(runOf('ACME-1').limit).toMatchObject({ state: 'pending-approval', notifiedAt: null });
    clock += 60_000;
    await tick();
    expect(calls).toBe(1);
    expect(comments()).toHaveLength(1);
    expect(runOf('ACME-1').limit?.notifiedAt).toBe(new Date(clock).toISOString());
  });

  it("ask: the account's reset resumes the same session, with no approval", async () => {
    // Purpose: Decision D5; the warm session goes on after its own reset.
    const { from, old } = await started({ handoff: 'ask' });
    rejected(from, 240);
    clock += 60_000;
    await tick();
    expect(runOf('ACME-1').limit?.state).toBe('pending-approval');
    clock += 241 * 60_000;
    const pass = await tick();
    expect(pass.code, pass.stderr).toBe(0);
    expect(workers()).toHaveLength(1);
    const cleared = world.log.sends.at(-1);
    expect(cleared?.handle.sessionId).toBe(old);
    expect(cleared?.text).toContain('has reset');
    expect(runOf('ACME-1').limit).toBeUndefined();
    expect(runOf('ACME-1').drain?.handoffs.at(-1)).toMatchObject({
      from,
      to: from,
      reason: 'reset',
    });
    assertNoTranscriptWrites();
  });

  it('wait-if-soon: a reset within the threshold waits on the same account, then resumes it', async () => {
    // Purpose: §5.2a; a handoff would re-bill the whole context, so a short wait wins.
    const { from, old } = await started();
    rejected(from, 30);
    clock += 60_000;
    await tick();
    expect(workers()).toHaveLength(1);
    expect(runOf('ACME-1').limit?.state).toBe('waiting-reset');
    expect(runOf('ACME-1').drain?.wakeAfter).toBe(at(29));
    clock += 31 * 60_000;
    await tick();
    expect(workers()).toHaveLength(1);
    expect(world.log.sends.at(-1)).toMatchObject({ handle: { sessionId: old } });
    expect(world.log.sends.at(-1)?.text).toContain('has reset');
    expect(runOf('ACME-1').limit).toBeUndefined();
    assertNoTranscriptWrites();
  });

  it("model fallback: only the model's bucket is out, so the same session goes on under the next model", async () => {
    // Purpose: §5.2a; no handoff, the host switches the model for the next turn.
    project.config({
      tracker: 'fake',
      identity: { agent: 'agent-1' },
      autonomy: { wipCap: { global: 10, perProject: 10 } },
      models: { bindings: { workhorse: 'claude-opus-x', fast: 'claude-sonnet-x' } },
      drain: { modelFallback: { 'claude-code': ['workhorse', 'fast'] } },
    });
    const { from, old } = await started();
    ledger(from, {
      five_hour: { usedPct: 20, status: 'allowed', resetsAt: at(200) },
      seven_day: { usedPct: 30, status: 'allowed', resetsAt: at(5000) },
      seven_day_opus: { usedPct: 100, status: 'rejected', resetsAt: at(3000) },
    });
    clock += 60_000;
    const pass = await tick();
    expect(pass.code, pass.stderr).toBe(0);
    expect(workers()).toHaveLength(1);
    expect(world.log.sends.at(-1)).toMatchObject({
      model: 'claude-sonnet-x',
      handle: { sessionId: old },
    });
    expect(runOf('ACME-1').drain?.worker?.model).toBe('claude-sonnet-x');
    expect(runOf('ACME-1').limit).toBeUndefined();
    clock += 60_000;
    await tick();
    expect(workers()).toHaveLength(1);
    expect(runOf('ACME-1').limit).toBeUndefined();
    assertNoTranscriptWrites();
  });

  it('--wait holds a limited run against auto until --to releases it', async () => {
    // Purpose: a person's wait outranks auto handoff (§5.2a).
    const { from, to } = await started();
    rejected(from, 500);
    rejected(to);
    // The machine-wide default (a main, rev 6d) is out too, so nothing may take the run.
    rejected('default');
    clock += 60_000;
    await tick();
    expect(runOf('ACME-1').limit?.state).toBe('waiting-reset');
    const held = await flow(['handoff', 'ACME-1', '--wait', '--until', at(600)]);
    expect(held.code, held.stderr).toBe(0);
    expect(runOf('ACME-1').limit).toMatchObject({ heldBy: 'person', heldUntil: at(600) });

    healthy(to);
    clock += 200 * 60_000;
    await tick();
    expect(workers()).toHaveLength(1);
    expect(runOf('ACME-1').limit?.heldBy).toBe('person');

    const released = await flow(['handoff', 'ACME-1', '--to', to]);
    expect(released.code, released.stderr).toBe(0);
    expect(workers()).toHaveLength(2);
    expect(runOf('ACME-1').account).toBe(to);
    assertNoTranscriptWrites();
  });

  it("--wait drops an earlier hold's resumeOnReset, so it resumes at the reset", async () => {
    // Purpose: a CLI wait is today's wait, whatever a DorkOS wait said before.
    const { from, to } = await started();
    rejected(from, 500);
    rejected(to);
    rejected('default');
    clock += 60_000;
    await tick();
    expect(runOf('ACME-1').limit?.state).toBe('waiting-reset');
    await openFlowStateFile(project.dir).updateRun(runOf('ACME-1').issueId, (run) => ({
      ...run,
      limit: { ...run.limit!, heldBy: 'person', heldUntil: null, resumeOnReset: false },
    }));
    const held = await flow(['handoff', 'ACME-1', '--wait']);
    expect(held.code, held.stderr).toBe(0);
    expect(runOf('ACME-1').limit).toMatchObject({ heldBy: 'person', heldUntil: null });
    expect(runOf('ACME-1').limit).not.toHaveProperty('resumeOnReset');
  });

  it('warning: winds down, the worker checkpoints and stops, then it hands off proactively', async () => {
    // Purpose: DOR-2371's warning path; the worker's own checkpoint is kept, not synthesized.
    const { from, to, old, wt } = await started();
    ledger(from, {
      five_hour: { usedPct: 92, status: 'allowed_warning', resetsAt: at(200) },
      seven_day: { usedPct: 30, status: 'allowed', resetsAt: at(5000) },
    });
    clock += 60_000;
    await tick();
    expect(world.log.sends.at(-1)?.text).toContain('--trigger limit-warning');
    expect(runOf('ACME-1').limit).toMatchObject({ state: 'winding-down', level: 'warning' });
    expect(workers()).toHaveLength(1);

    clock += 60_000;
    const body = path.join(wt, '.dork', 'flow', 'drain', 'checkpoint-body.md');
    mkdirSync(path.dirname(body), { recursive: true });
    writeFileSync(body, BODY);
    const cp = await flow(
      ['checkpoint', 'ACME-1', '--trigger', 'limit-warning', '--body-file', body],
      wt
    );
    expect(cp.code, cp.stderr).toBe(0);
    world.script.states.set(old, { kind: 'idle' });
    clock += 60_000;
    await tick();
    expect(workers()).toHaveLength(2);
    expect(runOf('ACME-1')).toMatchObject({ account: to });
    expect(runOf('ACME-1').drain?.handoffs.at(-1)).toMatchObject({ reason: 'warning' });
    expect(header(wt).trigger).toBe('limit-warning');
    assertNoTranscriptWrites();
  });

  it('cross-runtime: off leaves the run waiting; on moves it to the other runtime', async () => {
    // Purpose: §5.2a; flow never changes runtime unless the operator turned it on.
    for (const setting of ['off', 'on'] as const) {
      fleet({ claude3: { role: 'rotation' } }, { crossRuntimeFallback: setting });
      healthy('claude3');
      world.tracker = new FakeTracker({
        team: ACME_TEAM,
        user: { id: 'agent-1' },
        items: [item('ACME-1')],
      });
      world.log.starts.length = 0;
      await tick();
      expect(runOf('ACME-1').account).toBe('claude3');
      world.script.states.set(runOf('ACME-1').sessionId, { kind: 'idle' });
      transcriptsBefore = projectsTree();
      rejected('claude3');
      // The machine-wide Claude Code default (rev 6d) is out too: no same-runtime candidate.
      rejected('default');
      clock += 60_000;
      await tick();
      if (setting === 'off') {
        expect(workers()).toHaveLength(1);
        expect(runOf('ACME-1').limit?.state).toBe('waiting-reset');
        // Clear the run for the second half.
        await flow(['release', 'ACME-1']);
        rmSync(path.join(project.dir, '.dork', 'flow', 'flow-state.json'), { force: true });
      } else {
        expect(workers()).toHaveLength(2);
        // Codex's machine-wide default (rev 6d launches it in its own folder).
        expect(workers()[1].req).toMatchObject({
          runtime: 'codex',
          account: { runtime: 'codex', id: 'default' },
        });
        expect(runOf('ACME-1').runtime).toBe('codex');
        expect(readFileSync(workers()[1].req.promptFile, 'utf8')).toContain(
          'another tool (claude-code)'
        );
      }
      assertNoTranscriptWrites();
      clock += 60_000;
    }
  });

  it('a failed host probe parks the run with the reason and starts nothing', async () => {
    // Purpose: Decision D19; a handoff never switches hosts.
    const { from, to } = await started({ handoff: 'ask' });
    rejected(from);
    clock += 60_000;
    await tick();
    world.script.probeFail = 'claude is not on PATH';
    const moved = await flow(['handoff', 'ACME-1', '--to', to]);
    expect(moved.code).toBe(EXIT.precondition);
    expect(workers()).toHaveLength(1);
    expect(runOf('ACME-1').drain).toMatchObject({ phase: 'parked' });
    expect(runOf('ACME-1').drain?.parkedReason).toContain('claude is not on PATH');
    expect(runOf('ACME-1').limit?.handoffToken).toBeNull();
    assertNoTranscriptWrites();
  });

  it('flow handoff refuses an ineligible --to, and a non-limited run while a live drain holds the lock', async () => {
    // Purpose: the verb's two refusals (exit 5), each with its reason.
    const { from } = await started();
    const own = await flow(['handoff', 'ACME-1', '--to', from]);
    expect(own.code).toBe(EXIT.precondition);
    expect(own.stderr).toContain('excluded');
    const lock = path.join(project.dir, '.dork', 'flow', 'drain.lock');
    writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 't', startedAt: at(0) }));
    const busy = await flow(['handoff', 'ACME-1']);
    expect(busy.code).toBe(EXIT.precondition);
    expect(busy.stderr).toContain('is not limited');
    expect(workers()).toHaveLength(1);
    rmSync(lock);
  });

  it('the supervisor and flow handoff racing on one limited run start exactly one new session', async () => {
    // Purpose: the handing-off compare-and-set (§4.3): whichever moves first
    // wins, and the loser starts nothing. Both orders are driven.
    const { from, to } = await started();
    rejected(from);
    clock += 60_000;
    let verb: Awaited<ReturnType<typeof flow>> | null = null;
    world.script.onStop = async (handle) => {
      if (verb === null && handle.sessionId === runOf('ACME-1').sessionId) {
        verb = await flow(['handoff', 'ACME-1', '--to', to]);
      }
    };
    await tick();
    expect(verb).not.toBeNull();
    expect((verb as unknown as { code: number }).code).toBe(EXIT.precondition);
    expect((verb as unknown as { stderr: string }).stderr).toContain('in progress');
    expect(workers()).toHaveLength(2);
    expect(runOf('ACME-1').account).toBe(to);
    assertNoTranscriptWrites();
  });

  it('flow handoff first, the supervisor during its move: still exactly one new session', async () => {
    // Purpose: the other order of the race.
    const { from, to } = await started({ handoff: 'ask' });
    rejected(from);
    clock += 60_000;
    await tick();
    expect(runOf('ACME-1').limit?.state).toBe('pending-approval');
    let inner = false;
    world.script.onStop = async () => {
      if (inner) return;
      inner = true;
      // Make the supervisor want to move it too: auto mode and a stale nothing.
      fleet({ claude3: { role: 'rotation' }, claude4: { role: 'rotation' } }, { handoff: 'auto' });
      await tick();
    };
    const moved = await flow(['handoff', 'ACME-1', '--to', to]);
    expect(moved.code, moved.stderr).toBe(0);
    expect(workers()).toHaveLength(2);
    expect(runOf('ACME-1').account).toBe(to);
  });

  describe('the lane supervisor (DOR-3263)', () => {
    const GONE: SessionState = {
      kind: 'unknown',
      reason: 'DorkOS no longer knows this session',
      gone: true,
    };

    /** A Claude Code account whose weekly reading, before its reset, is two days old. */
    function stale(id: string): void {
      const file = path.join(dorkHome, 'runtimes', 'claude-code', 'usage', `${id}.json`);
      const observedAt = new Date(clock - 2 * 24 * 60 * 60_000).toISOString();
      const resetsAt = new Date(clock + 3 * 24 * 60 * 60_000).toISOString();
      const entry = { usedPct: 5, status: 'allowed', resetsAt, observedAt, source: 'statusline' };
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          v: 1,
          runtime: 'claude-code',
          accountId: id,
          updatedAt: observedAt,
          windows: {
            five_hour: { ...entry, resetsAt: at(200), observedAt: at(0) },
            seven_day: entry,
          },
        })
      );
    }

    /** The worker's session goes away; a pass sees it, then one past the stall time. */
    async function goneForAnHour(old: string) {
      world.script.states.set(old, GONE);
      clock += 60_000;
      const seen = await tick();
      expect(seen.code, seen.stderr).toBe(0);
      expect(workers()).toHaveLength(1);
      clock += 61 * 60_000;
      return tick();
    }

    it('a session that went away restarts once from the checkpoint, on an account with room', async () => {
      const { from, old, wt } = await started();
      const pass = await goneForAnHour(old);
      expect(pass.code, pass.stderr).toBe(0);
      expect(workers()).toHaveLength(2);
      const next = workers().at(-1);
      expect(next?.req).toMatchObject({ role: 'worker', cwd: wt });
      expect(readFileSync(next?.req.promptFile as string, 'utf8')).toContain(
        '.dork/flow/HANDOFF.md'
      );
      const restarted = runOf('ACME-1');
      expect(restarted.sessionId).toBe(next?.handle.sessionId);
      expect(restarted.limit).toBeUndefined();
      expect(restarted.drain?.restarts).toBe(1);
      expect(restarted.drain?.handoffs.at(-1)).toMatchObject({ from, reason: 'stalled' });
      expect(restarted.drain?.phase).toBe('working');
      expect(pass.stdout).toContain('restarted on');
    });

    it('the restart never lands on an account whose reading went stale', async () => {
      const { from, to, old } = await started();
      stale(from);
      const pass = await goneForAnHour(old);
      expect(pass.code, pass.stderr).toBe(0);
      expect(workers()).toHaveLength(2);
      expect(workers().at(-1)?.req.account?.id).toBe(to);
      expect(runOf('ACME-1').account).toBe(to);
    });

    it('explains why a Dork worker cannot restart even with room on another runtime', async () => {
      const { old } = await started();
      await openFlowStateFile(project.dir).updateRun(runOf('ACME-1').issueId, (run) => ({
        ...run,
        runtime: 'doe',
      }));
      const pass = await goneForAnHour(old);
      expect(pass.code, pass.stderr).toBe(0);
      expect(workers()).toHaveLength(1);
      expect(runOf('ACME-1').drain).toMatchObject({
        phase: 'parked',
        parkedReason: 'Flow cannot rotate Dork accounts yet. Continue this work in DorkOS.',
      });
    });

    it('with no account left but stale or limited ones, the run parks and says so', async () => {
      const { from, to, old } = await started();
      stale(from);
      stale('default');
      rejected(to);
      const pass = await goneForAnHour(old);
      expect(pass.code, pass.stderr).toBe(0);
      expect(workers().map((w) => w.req.account?.id ?? null)).toEqual([from]);
      const parked = runOf('ACME-1');
      expect(parked.drain?.phase).toBe('parked');
      expect(parked.drain?.parkedReason).toBe(
        "the worker's session went away and no account has room to restart it"
      );
      expect(parked.limit).toBeUndefined();
      expect(comments().length).toBeGreaterThan(0);
    });

    it('a session waiting on a person is listed as waiting, never restarted', async () => {
      const { old } = await started();
      world.script.states.set(old, {
        kind: 'busy',
        waiting: 'person',
        activityAt: new Date(clock).toISOString(),
      });
      clock += 60_000;
      await tick();
      clock += 61 * 60_000;
      const pass = await tick();
      expect(pass.code, pass.stderr).toBe(0);
      expect(workers()).toHaveLength(1);
      expect(runOf('ACME-1').drain?.phase).toBe('working');
      expect(runOf('ACME-1').drain?.waitingSince).toBeTruthy();
      expect(pass.stdout).toContain('waiting on a person');
    });
  });
});

describe('flow drain: the work order views after a claim (DOR-5068)', () => {
  const started = { id: 'p-1', name: 'Widgets', stateCategory: 'started' as const };
  /** A ready Must in a Started project, with a done-when, so the v2 order ranks it. */
  const ranked = (identifier: string, size: number) =>
    item(identifier, {
      priority: 2,
      size,
      project: started,
      description: 'Do it.\n\n## Done when\n\n- Done.',
    });

  /** Both view ids (unless `views` says otherwise), three ranked items; the issue view is out of order. */
  function setUp(views: Record<string, string>, ladder: 'v1' | 'v2' = 'v2') {
    project.config({
      tracker: 'fake',
      identity: { agent: 'agent-1' },
      autonomy: { wipCap: { global: 10, perProject: 10 } },
      models: { bindings: { workhorse: 'model-x' } },
      dispatch: { ladder },
      order: { views },
    });
    world.tracker = new FakeTracker({
      team: ACME_TEAM,
      user: { id: 'agent-1' },
      items: [ranked('ACME-1', 1), ranked('ACME-2', 2), ranked('ACME-3', 3)],
      projectInfo: [
        {
          id: 'p-1',
          name: 'Widgets',
          slugId: 'w',
          statusType: 'started',
          labels: [],
          blockedBy: [],
        },
      ],
      views: {
        'v-issues': { kind: 'issues', members: ['ACME-3', 'ACME-2', 'ACME-1'] },
        'v-projects': { kind: 'projects', members: ['p-1'] },
      },
    });
  }

  it('claims the top item, then writes the views back in step', async () => {
    setUp({ issues: 'v-issues', projects: 'v-projects' });
    const pass = await tick();
    expect(pass.code, pass.stderr).toBe(0);
    expect(runOf('ACME-1').status).toBe('running');
    // ACME-1 left the order; ACME-2 now goes above ACME-3: one write.
    expect(world.tracker.writes.filter((w) => w.method === 'setPosition')).toEqual([
      { method: 'setPosition', kind: 'issues', key: 'ACME-2', position: 500 },
    ]);
  });

  it('rewrites nothing, and warns nothing, under ladder v1 or with one view id', async () => {
    for (const [views, ladder] of [
      [{ issues: 'v-issues', projects: 'v-projects' }, 'v1'],
      [{ issues: 'v-issues' }, 'v2'],
    ] as const) {
      setUp(views, ladder);
      const pass = await tick();
      expect(pass.code, pass.stderr).toBe(0);
      expect(runOf('ACME-1').status).toBe('running');
      expect(world.tracker.writes.filter((w) => w.method === 'setPosition')).toEqual([]);
      expect(pass.stderr).not.toContain('work order views');
      project.writeRuns({});
    }
  });

  it('rewrites once per pass, however many items it claimed', async () => {
    setUp({ issues: 'v-missing', projects: 'v-projects' });
    const pass = await flow(['drain', '--tick', '--parallel', '2', '--host', 'cli']);
    expect(pass.code, pass.stderr).toBe(0);
    expect(world.log.starts.filter((start) => start.req.role === 'worker')).toHaveLength(2);
    expect(pass.stderr.split('the work order views were not rewritten').length - 1).toBe(1);
  });

  it('warns and keeps the claim when the views cannot be written', async () => {
    setUp({ issues: 'v-missing', projects: 'v-projects' });
    const pass = await tick();
    expect(pass.code, pass.stderr).toBe(0);
    expect(runOf('ACME-1').status).toBe('running');
    expect(pass.stderr).toContain('the work order views were not rewritten after the claim');
  });
});

describe('prStatusFact', () => {
  const status: PrStatus = {
    state: 'merged',
    failing: [{ name: 'test', url: null }],
    armed: true,
    queued: true,
    headSha: 'a'.repeat(40),
    base: 'main',
    fromFork: false,
  } as unknown as PrStatus;

  // Purpose: only a PR the forge says is ours moves the run. Fails if a missing
  // answer counts as ours, or if a fork's merge reads as the run's merge.
  it('passes on our own PR and nothing about any other', () => {
    expect(prStatusFact(status)).toMatchObject({ state: 'merged', armed: true, base: 'main' });
    expect(prStatusFact(status).notOurs).toBeUndefined();
    for (const fromFork of [true, undefined]) {
      expect(prStatusFact({ ...status, fromFork })).toEqual({
        state: 'closed',
        failing: [],
        armed: false,
        queued: false,
        headSha: status.headSha,
        notOurs: true,
      });
    }
  });
});
