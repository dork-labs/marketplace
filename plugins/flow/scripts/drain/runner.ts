/**
 * One pass of the parallel drain (spec `flow-handoff-dispatch` §4.2, §4.3): all
 * the drain's I/O lives here, around the two pure reducers.
 *
 * For every drain run that is queued or running, a pass:
 *
 * 1. **Gathers facts**: each session's state from its launcher, new usage lines
 *    from a cli session's stream log, the branch head on origin, the PR (or an
 *    open PR on the branch while none is recorded), and the tracker item.
 * 2. **Decides**: the handoff reducer ({@link PassDeps.handoffStep}, a no-op
 *    until the handoff phase ships) and then `drainStep`.
 * 3. **Records the decision by compare-and-set**: re-read under the run store's
 *    lock, the run's `drain.rev` must still be the one gathered. A report that
 *    landed in between (every writer bumps `rev`) drops the decision, and no
 *    action of it is taken; the next pass decides again from the new facts. A
 *    reviewer about to start is written into its slot in the same write, as a
 *    pending intent with its minted session id and token hash ("intent before
 *    launch").
 * 4. **Acts**, in order: stop sessions, send messages, handoffs, launches,
 *    forge calls, tracker writes. A launch's handle is written by a second
 *    update that does not need an unchanged `rev`: the slot is the
 *    supervisor's, and the intent already claimed it.
 *
 * Then it fills free slots: the machine-load cap, then `flow next`'s logic with
 * account assignment, then for each pick a worktree, the worker brief, a claim
 * written as `queued` with the worker's intent, the launch, and the run marked
 * `running`. A launch that fails releases the claim.
 *
 * **Adopt before releasing.** A worker intent (or a queued claim) older than
 * the start timeout means a pass died between writing it and recording the
 * handle. The minted session is looked for first; found, it is adopted, so a
 * live session never gets a second writer. Not found, the claim is released,
 * except on DorkOS, where `session_start` may have minted another id: that run
 * parks with instructions instead. A stale reviewer intent is adopted the same
 * way, or cleared so a fresh reviewer starts (it has its own worktree).
 *
 * Report-owned fields (`pushedSha`, `verdict`, `reviewedSha`, `reviewRound`,
 * `pr`, `checkpointAt`, `checkpointSha`) are never written here, with one
 * exception: after the supervisor itself arms a PR, it records `pr.armed` so
 * `flow report pushed` knows to disarm it on the next push.
 *
 * Tracker I/O goes only through the injected deps, which the verb wires to the
 * code adapter.
 *
 * @module @dorkos/flow/drain/runner
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { ProcessRunner } from '../cli/context.ts';
import type { RuntimeSlug } from '../fleet/usage-ledger.ts';
import { pendingConfirmation, preparedLaunch } from './prepared-launch.ts';
import { FlowError } from '../errors.ts';
import { armRefusalFor, withArmRefusal, type FlowRun, type RunQuestion } from '../flow-run.ts';
import { holdsPendingLaunch, sameExceptStamp, type FlowStateFile } from '../flow-state-file.ts';
import { judgeEjection } from '../forge/ejection.ts';
import type { Forge, PrStatus } from '../forge/types.ts';
import type { ArmGuard } from '../cli/context.ts';
import { isSecurityCheck, type ArmMerge } from '../land/arm-decision.ts';
import { refusalSticksToCommit } from '../land/arm-guard.ts';
import { launchAccountFor } from '../launchers/common.ts';
import { findTranscript } from '../launchers/prove-account.ts';
import {
  handleRuntime,
  LaunchError,
  type HostName,
  type LaunchAccount,
  type LaunchPermissionMode,
  type Launcher,
  type RuntimeName,
  type SessionHandle,
  type SessionState,
} from '../launchers/types.ts';
import { DORK_ROTATION_UNAVAILABLE, launchBudget, type AccountRef } from './account-rank.ts';
import { proofBriefSection } from '../proof-brief.ts';
import { renderBrief } from './briefs.ts';
import { ensureCheckpointExcludes, WORKER_BRIEF_PATH } from './checkpoint.ts';
import {
  drainStep,
  PARK_REASONS,
  type DrainAction,
  type DrainFacts,
  type DrainStepConfig,
  type PrStatusFact,
  type SendAction,
  mayRestoreArm,
} from './drain-step.ts';
import type { HandoffAction } from './handoff.ts';
import {
  adoptOrRevertHandoff,
  executeHandoff,
  limitLine,
  localTime,
  writeMessage,
  type HandoffExecDeps,
} from './handoff-exec.ts';
import { planWorkerWorktree, removeWorkerWorktree } from './finished-cleanup.ts';
import { render as renderMessage } from './messages.ts';
import type { SkippedRun } from './last-pass.ts';
import type { DrainReviewerHandle, DrainState, DrainWorkerHandle } from './state.ts';
import { dueForSnapshot, readUsageSampleState, writeUsageSampleState } from './usage-sample.ts';
import {
  branchFor,
  provisionReviewWorktree,
  provisionWorktree,
  removeWorktree,
  reviewBase,
  reviewWorktreePath,
  workspacesDir,
} from './worktree.ts';
import { lowerMode } from '../drain-bypass.ts';

/** How far back merge-group failures count when judging an ejection (minutes). */
const EJECTION_WINDOW_MINUTES = 30;

/** Where a reviewer's brief is written, relative to its review worktree. */
export const REVIEWER_BRIEF_PATH = '.dork/flow/drain/briefs/reviewer.md';

/** Where a reviewer writes its findings, relative to its review worktree. */
export const REVIEWER_FINDINGS_PATH = '.dork/flow/drain/findings.md';

export { MESSAGES_DIR } from './handoff-exec.ts';

/** What the handoff reducer returns: the run to hand `drainStep`, and its own actions. */
export interface HandoffStepResult {
  /** The run after the handoff step. */
  run: FlowRun;
  /** Actions the handoff step asks for (applied after sends, before launches). */
  actions: (DrainAction | HandoffAction)[];
}

/**
 * The handoff reducer's seam (spec §5.2). It runs before `drainStep` on every
 * run, every pass. `flow drain` wires the real one (`createHandoffStep` in
 * `cli/handoff-wiring.ts`), which gathers the account's signal, the
 * candidates and the checkpoint, then calls the pure `nextHandoffAction`.
 */
export type HandoffStep = (
  run: FlowRun,
  facts: DrainFacts,
  now: Date
) => HandoffStepResult | Promise<HandoffStepResult>;

/**
 * No handoff machine: the run unchanged, no actions (for passes that must not
 * move anything, and the default when none is wired).
 *
 * @param run - The run.
 * @returns The run, and no actions.
 */
export const noHandoff: HandoffStep = (run) => ({ run, actions: [] });

/** The handoff I/O a pass needs beyond its own deps (see `HandoffExecDeps`). */
export interface HandoffIo {
  /** Write a synthesized checkpoint unless one newer than `since` exists. */
  ensureCheckpoint: HandoffExecDeps['ensureCheckpoint'];
  /** The old session's transcript path (resolved, never opened), or `null`. */
  transcriptFor: HandoffExecDeps['transcriptFor'];
  /** The account a `<runtime>:<id>` names. */
  resolveAccount: HandoffExecDeps['resolveAccount'];
  /** Post the ask-mode comment for `run`, naming `candidate` (§5.5). */
  notify(run: FlowRun, candidate: AccountRef): Promise<void>;
}

/** An account a session may bill, as the runner launches on it. */
export interface PlannedAccount {
  /** A vendor-fleet runtime; Dork has host-managed billing, not fleet accounts. */
  runtime: RuntimeSlug;
  /** The registry id (`default` for the runtime's standalone default account). */
  id: string;
  /**
   * The account's folder: a standalone `default` has its machine-wide one (spec
   * `flow-cli-core` §1.1a rev 6d). `null` only for OpenCode's ambient default.
   */
  path: string | null;
  /** True for the runtime's standalone `default` (its run records no account). */
  implicit: boolean;
  /** The operator's label for it, when set. */
  label: string | null;
}

/** One pick of `flow next`'s logic, as the runner launches it. */
export interface PlannedPick {
  /** The item, e.g. `ACME-12`. */
  identifier: string;
  /** Its title. */
  title: string;
  /** Its account, or `null` when no account may take it. */
  account: PlannedAccount | null;
}

/** What a pass's plan step found. */
export interface PassPlan {
  /** The picks, in order (at most the free slots). */
  picks: PlannedPick[];
  /** The stderr block naming why no account may take work, when a pick has none. */
  noAccount: string | null;
  /** Every account the plan ranked, as `<runtime>:<id>`. */
  considered: string[];
}

/** What {@link PassDeps.claim} records. */
export interface DrainClaim {
  /** The item. */
  identifier: string;
  /** The minted session id. */
  sessionId: string;
  /** The worktree. */
  worktreePath: string;
  /** Its branch. */
  branch: string;
  /** The account id, absent for the implicit account. */
  account?: string;
  /** The host. */
  host: HostName;
  /** The runtime. */
  runtime: RuntimeName;
  /** The drain state, holding the worker's intent. */
  drain: DrainState;
}

/** The item facts a pass reads from the tracker. */
export interface ItemFacts {
  /** Completed or canceled. */
  closed: boolean;
  /** Still carries the agent's claim. */
  claimed: boolean;
  /** Carries `agent/needs-input`: a person has not answered yet. */
  needsInput: boolean;
  /** For a parked run: a pointer to the reply that answered it (needs-input already lifted), when found. */
  answer?: string | null;
  /** Its title. */
  title: string;
}

/** The drain settings a pass reads. */
export interface PassSettings {
  /** Workers and reviewers at once. */
  parallel: number;
  /** No new launch while load per CPU is at or above this. */
  maxLoadPerCpu: number;
  /** Review verdicts before a run parks. */
  maxReviewRounds: number;
  /** Whether workers fix failing checks on their own (default `true`); see `DrainStepConfig`. */
  fixFailingChecks?: boolean;
  /** How long a claim or intent may wait before adopt-or-release (ms). */
  startTimeoutMs: number;
  /** How long a lane may show no progress before the lane supervisor acts (ms); absent: off. */
  stallAfterMs?: number;
  /** The permission mode sessions start in. */
  permissionMode: LaunchPermissionMode;
  /** The model a worker runs (`models.bindings[models.tiers.implementation]`), or `null`. */
  workerModel: string | null;
  /** The model a reviewer runs (`models.bindings[models.tiers.review]`), or `null`. */
  reviewerModel: string | null;
  /** The review rubric's path (`review.rubric`). */
  rubric: string;
  /** `land.securityCheck`: Security's check, which no worker is sent to fix. Absent: the label-era checks only. */
  securityCheck?: string;
}

/** Everything one pass touches. The verb wires the real ones; tests inject fakes. */
export interface PassDeps {
  /** Stop outstanding managed launches before they release first input. */
  signal?: AbortSignal;
  /** The run store. */
  store: FlowStateFile;
  /** The project's main checkout. */
  mainCheckout: string;
  /** The resolved DorkOS home. */
  dorkHome: string;
  /** The repository's name, for the worktree folder. */
  repoName: string;
  /** The plugin folder. */
  flowRoot: string;
  /** The full flow command prefix messages and briefs spell verbs with. */
  flow: string;
  /** The drain settings. */
  settings: PassSettings;
  /** `--dry-run`: decide and report, but write, start and send nothing. */
  dryRun: boolean;
  /** The clock. */
  now(): Date;
  /** The 1-minute load average and CPU count. */
  load(): { load1: number; cpus: number };
  /** Runs git (no shell). */
  runProcess: ProcessRunner;
  /** The launcher for a host. */
  launcher(host: HostName): Launcher;
  /** The host a new session on `runtime` starts under. */
  hostFor(runtime: RuntimeName): Promise<HostName>;
  /** The project's forge. */
  forge: Forge;
  /** The arm guard (DOR-3262), asked before every arm. */
  armGuard: ArmGuard;
  /**
   * The post-merge squash check (DOR-3262): checks a merged PR against the
   * head a clean review recorded (`null`: none, itself reported), reports a
   * failure on the PR, and says whether it reached a verdict (`settled`) and
   * one line for the pass report. `final` reports even a check that could not run.
   */
  squashCheck(input: {
    pr: number;
    reviewed: string | null;
    final: boolean;
  }): Promise<{ settled: boolean; line: string }>;
  /** The tracker item's facts (one `getItem`). */
  /**
   * The tracker item's facts (one `getItem`). For a parked run (`parked`), it
   * also looks for a reply newer than `since` and, finding one, lifts
   * needs-input through the adapter and returns the answer's pointer.
   */
  item(
    identifier: string,
    parked?: { since: string | null; question?: RunQuestion }
  ): Promise<ItemFacts>;
  /** `flow next`'s logic with account assignment, for `slots` picks. */
  plan(slots: number): Promise<PassPlan>;
  /**
   * The account a reviewer of a `runtime` run bills (ranked with no affinity),
   * or `null`. `exclude` holds `<runtime>:<id>` keys it may not use (a reviewer
   * restarting off a limited account).
   */
  reviewerAccount(
    runtime: RuntimeName,
    exclude?: readonly string[]
  ): Promise<PlannedAccount | null>;
  /**
   * The account a worker restarted after its session went away bills
   * (DOR-3263): ranked as a new worker's is, with the run's own account as
   * the warm-cache affinity, so it is never one at its limit, at capacity or
   * with a stale reading. `null` when none may take it; absent: the run parks.
   */
  restartAccount?(run: FlowRun): Promise<PlannedAccount | null>;
  /** Claim an item with `status: "queued"`. Throws a `PreconditionError` when it cannot. */
  claim(input: DrainClaim): Promise<FlowRun>;
  /** Release a claim to ready at its resume stage, deleting the run. */
  release(identifier: string, expected: FlowRun): Promise<void>;
  /** The tracker half of a park: the needs-input projection and one signed comment. */
  park(identifier: string, reason: string): Promise<void>;
  /** Look for a session a dead pass may have started; its handle when found. */
  findSession(probe: DrainWorkerHandle): Promise<SessionHandle | null>;
  /** Fold a cli session's new stream-log lines into its ledger; the new offset. */
  ingest(handle: SessionHandle): Promise<number | null>;
  /** Journal a usage snapshot for these `<runtime>:<id>` accounts. */
  journalUsage(keys: readonly string[]): void;
  /** The handoff reducer (default {@link noHandoff}). */
  handoffStep?: HandoffStep;
  /** The handoff I/O; without it the handoff machine's actions are reported, not taken. */
  handoffIo?: HandoffIo;
  /** Mint a session id (default `randomUUID`). */
  mintId?(): string;
  /** Mint a reviewer token (default 128 random bits, hex). */
  mintToken?(): string;
  /** Print a warning. */
  warn(message: string): void;
}

/** One line of a pass's report. */
export interface PassEvent {
  /** The item. */
  identifier: string;
  /** Its drain phase after the pass, or `null` when it has no run any more. */
  phase: string | null;
  /** The account its worker bills, or `null` for the ambient account. */
  account: string | null;
  /** The host its worker runs under. */
  host: string | null;
  /** What happened, in plain words. */
  event: string;
}

/** What one pass did. */
export interface PassReport {
  /** One line per run that changed. */
  events: PassEvent[];
  /** Drain runs still active after the pass. */
  active: number;
  /** Whether the plan ran and found nothing eligible. */
  nothingEligible: boolean;
  /** Why no new session started, when load held them back. */
  held: 'machine-busy' | null;
  /** The accounts a usage snapshot was asked for this pass. */
  usageSampled: string[];
  /** Runs this pass skipped because something threw, with why (DOR-3809). */
  skipped: SkippedRun[];
}

/**
 * What one pass reads from the forge's answer about the run's recorded PR.
 * Only a PR the forge says is from this repo's own branches is ours; for any
 * other, no state, check or arm of it may move the run, so it reads as closed
 * and `notOurs`.
 *
 * @param status - The forge's answer.
 * @returns The fact the reducer judges.
 */
export function prStatusFact(status: PrStatus): PrStatusFact {
  if (status.fromFork !== false) {
    return {
      state: 'closed',
      failing: [],
      armed: false,
      queued: false,
      headSha: status.headSha,
      notOurs: true,
    };
  }
  return {
    state: status.state,
    failing: status.failing.map((check) => ({ name: check.name, url: check.url ?? '' })),
    armed: status.armed,
    queued: status.queued,
    headSha: status.headSha,
    base: status.base,
    ...(status.conflicting === true ? { conflicting: true } : {}),
  };
}

/** The SHA-256 of a reviewer token, hex: the only form the run store keeps. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** A version-1 drain this runner can write. */
type DrainRun = FlowRun & { drain: DrainState };

/** Whether a run carries a drain this version understands. */
function writable(run: FlowRun | undefined): run is DrainRun {
  return run?.drain?.v === 1 && typeof run.drain.rev === 'number';
}

/**
 * Whether a pass looks at this run: a writable drain, queued or running (a
 * parked one too, to notice an answer), or complete with a session still to
 * stop in `closing`.
 */
function isTracked(run: FlowRun): run is DrainRun {
  if (!writable(run)) return false;
  if (run.drain.phase === 'parked') return run.status === 'queued' || run.status === 'running';
  return isActive(run);
}

/**
 * Whether a run is live: tracked and not parked. A parked run holds no live
 * session, so it takes no slot and does not keep a drain loop going.
 */
function isActive(run: FlowRun): run is DrainRun {
  if (!writable(run) || run.drain.phase === 'parked') return false;
  if (run.status === 'queued' || run.status === 'running') return true;
  return (
    run.status === 'complete' &&
    run.drain.phase === 'closing' &&
    (run.drain.worker !== null || run.drain.reviewer !== null)
  );
}

/** A stored handle as a launcher takes it. */
function launchHandle(handle: DrainWorkerHandle): SessionHandle {
  const { pending: _pending, pendingSince: _since, ...rest } = handle;
  return { ...rest, runtime: handleRuntime(handle) };
}

/**
 * A stored worker's handle for a send that may restart it, its mode capped at
 * the mode resolved now: the run store is project data a steered agent could
 * edit, and a grant may have lapsed since the worker started (DOR-3062).
 */
export function cappedHandle(
  handle: DrainWorkerHandle,
  ceiling: LaunchPermissionMode
): SessionHandle {
  const base = launchHandle(handle);
  return { ...base, permissionMode: lowerMode(base.permissionMode, ceiling) };
}

/** Same JSON, for "did anything change". */
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The first seven characters of a SHA. */
function short(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : 'nothing';
}

/** The order actions are applied in (§4.2 step 3): stop, send, handoffs, launches, forge, tracker. */
function actionRank(action: DrainAction | HandoffAction): number {
  switch (action.kind) {
    case 'stop':
      return 0;
    case 'send':
      return 1;
    case 'start-reviewer':
      return 3;
    case 'arm':
    case 'disarm':
    case 'squash-check':
      return 4;
    case 'park':
      return 5;
    default:
      return 2; // a handoff reducer's own actions
  }
}

/** A plain phrase for one action, for the report line. */
function describe(action: DrainAction, reviewerAccount: string | null): string {
  switch (action.kind) {
    case 'start-reviewer':
      return `reviewer started at ${short(action.sha)} on ${reviewerAccount ?? 'the ambient account'}${action.deltaFrom ? ` (delta from ${short(action.deltaFrom)})` : ''}`;
    case 'stop':
      return `${action.which} stopped`;
    case 'send':
      return `sent ${action.message}`;
    case 'arm':
      return `armed #${action.pr.number}`;
    case 'disarm':
      return `disarmed #${action.pr.number}`;
    case 'squash-check':
      return `squash-checked #${action.pr.number}`;
    case 'park':
      return `parked: ${action.reason}`;
    case 'adopt-or-release':
      return 'checked a start that never confirmed';
    case 'restart-worker':
      return `restart the worker (${action.reason})`;
    default:
      return (action as { kind: string }).kind;
  }
}

/** A plain phrase for one handoff action, for `--dry-run`. */
function describeHandoff(action: DrainAction | HandoffAction): string {
  switch (action.kind) {
    case 'synthesize-checkpoint':
      return 'write a checkpoint for the stopped session';
    case 'handoff':
      return `move to ${action.to.runtime}:${action.to.id}`;
    case 'notify':
      return `ask to move to ${action.candidate.runtime}:${action.candidate.id}`;
    case 'restart-reviewer':
      return 'restart the limited reviewer on another account';
    case 'adopt-or-revert-handoff':
      return 'resolve a handoff that never finished';
    default:
      return describe(action as DrainAction, null);
  }
}

/**
 * Look for a session a dead pass may have started (§4.3 "adopt before
 * releasing"), on this machine's files or DorkOS:
 *
 * - cli and cmux: a `sessions/*.json` under the account's config dir naming the
 *   session (it gives the pid), or its transcript, or (cli) its stream log.
 * - dorkos: `GET /api/sessions/<id>` answers 2xx; the handle takes the `id` it returns.
 *
 * @param probe - The intent: host, runtime, minted session id, account, cwd and config dir.
 * @param io - The DorkOS base URL and `fetch`.
 * @returns The handle to adopt, or `null` when nothing was found.
 */
export async function findMintedSession(
  probe: DrainWorkerHandle,
  io: { dorkosUrl: string; fetch: typeof fetch }
): Promise<SessionHandle | null> {
  const base: SessionHandle = { ...launchHandle(probe) };
  if (probe.host === 'dorkos') {
    try {
      const response = await io.fetch(
        `${io.dorkosUrl}/api/sessions/${encodeURIComponent(probe.sessionId)}`
      );
      if (!response.ok) return null;
      const body = (await response.json()) as { id?: unknown };
      return { ...base, sessionId: typeof body.id === 'string' ? body.id : probe.sessionId };
    } catch {
      return null;
    }
  }
  let pid: number | undefined;
  const configDir = probe.configDir;
  if (configDir !== undefined) {
    const sessions = path.join(configDir, 'sessions');
    let names: string[] = [];
    try {
      names = readdirSync(sessions).filter((name) => name.endsWith('.json'));
    } catch {
      names = [];
    }
    for (const name of names) {
      try {
        const file = JSON.parse(readFileSync(path.join(sessions, name), 'utf8')) as {
          sessionId?: unknown;
          pid?: unknown;
        };
        if (file.sessionId === probe.sessionId) {
          pid = typeof file.pid === 'number' ? file.pid : Number(name.replace(/\.json$/, ''));
          break;
        }
      } catch {
        // an unreadable session file names nothing
      }
    }
  }
  const transcript = configDir === undefined ? null : findTranscript(configDir, probe.sessionId);
  const logFile = path.join(
    probe.cwd,
    '.dork',
    'flow',
    'drain',
    'logs',
    `${probe.sessionId}.jsonl`
  );
  const hasLog = probe.host === 'cli' && existsSync(logFile);
  if (pid === undefined && transcript === null && !hasLog) return null;
  return {
    ...base,
    ...(pid !== undefined && Number.isInteger(pid) ? { pid } : {}),
    ...(probe.host === 'cli' ? { logFile, logOffset: 0 } : {}),
  };
}

/**
 * The launch account for a planned one (`launchAccountFor`): a standalone
 * `default` launches in its machine-wide folder, never in the supervisor's own
 * `CLAUDE_CONFIG_DIR`/`CODEX_HOME` (rev 6d). Only a folder-less account
 * (OpenCode's ambient default) is `null`, the ambient environment.
 */
function launchAccount(account: PlannedAccount, managed: boolean): LaunchAccount | null {
  // A managed host resolves its own default. Never erase a named choice.
  if (managed) return account.implicit ? null : launchAccountFor(account);
  return account.path === null ? null : launchAccountFor(account);
}

/**
 * Run one pass.
 *
 * @param deps - The world the pass touches.
 * @returns What changed, what is still active, and whether anything was eligible.
 */
export async function runPass(deps: PassDeps): Promise<PassReport> {
  const events: PassEvent[] = [];
  const considered = new Set<string>();
  const now = deps.now();
  const handoffStep = deps.handoffStep ?? noHandoff;
  const mintId = deps.mintId ?? (() => randomUUID());
  const mintToken = deps.mintToken ?? (() => randomBytes(16).toString('hex'));
  const stepCfg: DrainStepConfig = {
    maxReviewRounds: deps.settings.maxReviewRounds,
    startTimeoutMs: deps.settings.startTimeoutMs,
    flow: deps.flow,
    ...(deps.settings.fixFailingChecks === undefined
      ? {}
      : { fixFailingChecks: deps.settings.fixFailingChecks }),
    ...(deps.settings.stallAfterMs === undefined
      ? {}
      : { stallAfterMs: deps.settings.stallAfterMs }),
  };

  /** Record one line for a run. */
  const note = (run: FlowRun | undefined, identifier: string, event: string): void => {
    events.push({
      identifier,
      phase: run?.drain?.phase ?? null,
      account: run?.account ?? null,
      host: run?.host ?? null,
      event,
    });
  };

  /** A run as it is on disk now. */
  const current = (issueId: string): FlowRun | undefined => deps.store.read()[issueId];

  /**
   * Update a supervisor-owned part of a run without the compare-and-set (the
   * second write of a launch, a new handle after a resume). `update` returns
   * `undefined` to write nothing. Bumps `rev`.
   */
  const supervisorWrite = async (
    issueId: string,
    update: (run: DrainRun) => DrainRun | undefined
  ): Promise<boolean> => {
    let wrote = false;
    const result = await deps.store.updateRun(issueId, (run) => {
      wrote = false;
      if (!writable(run)) return run;
      const next = update(run);
      if (next === undefined) return run;
      wrote = true;
      return { ...next, drain: { ...next.drain, rev: run.drain.rev + 1 } };
    });
    return wrote && result.status === 'written';
  };

  const unattached = (role: 'worker' | 'reviewer', id: string) =>
    `Could not attach ${role} session ${id} to this run. Check that session before retrying.`;

  /** A session's state, never throwing. */
  const stateOf = async (handle: DrainWorkerHandle | null): Promise<SessionState | null> => {
    if (handle === null || handle.pending) return null;
    try {
      return await deps.launcher(handle.host).state(launchHandle(handle));
    } catch (error) {
      return { kind: 'unknown', reason: (error as Error).message };
    }
  };

  /** Resolve a reviewer intent a dead pass left: adopt its session, or clear the slot. */
  const settleReviewerIntent = async (run: DrainRun): Promise<void> => {
    const intent = run.drain.reviewer;
    if (!intent?.pending || pendingConfirmation(run)) return;
    const since = Date.parse(intent.pendingSince ?? '');
    if (Number.isFinite(since) && now.getTime() - since <= deps.settings.startTimeoutMs) return;
    if (deps.dryRun) {
      note(
        run,
        run.identifier,
        `would resolve a reviewer start that never confirmed (${intent.sessionId})`
      );
      return;
    }
    const found = await deps.findSession(intent);
    const matches = (r: DrainRun) => sameExceptStamp(r, run);
    if (found !== null) {
      const adopted = await supervisorWrite(run.issueId, (r) =>
        matches(r)
          ? {
              ...r,
              drain: {
                ...r.drain,
                reviewer: {
                  ...found,
                  sha: intent.sha,
                  worktree: intent.worktree,
                  tokenHash: intent.tokenHash,
                },
              },
            }
          : undefined
      );
      if (!adopted) return;
      note(
        run,
        run.identifier,
        `adopted the reviewer session ${found.sessionId} a stopped pass started`
      );
      return;
    }
    const cleared = await supervisorWrite(run.issueId, (r) =>
      matches(r) ? { ...r, drain: { ...r.drain, reviewer: null } } : undefined
    );
    if (!cleared) return;
    await removeWorktree(deps.runProcess, deps.mainCheckout, intent.worktree);
    note(
      run,
      run.identifier,
      'cleared a reviewer start that never confirmed; a fresh reviewer starts'
    );
  };

  /** Gather one run's facts (§4.2 step 1), and the new log offsets for cli handles. */
  const gather = async (
    run: DrainRun
  ): Promise<{ facts: DrainFacts; offsets: { worker?: number; reviewer?: number } }> => {
    const drain = run.drain;
    const [worker, reviewer] = await Promise.all([stateOf(drain.worker), stateOf(drain.reviewer)]);
    const offsets: { worker?: number; reviewer?: number } = {};
    if (!deps.dryRun) {
      for (const which of ['worker', 'reviewer'] as const) {
        const handle = drain[which];
        if (handle === null || handle.pending || handle.logFile === undefined) continue;
        const offset = await deps.ingest(launchHandle(handle));
        if (offset !== null && offset !== (handle.logOffset ?? 0)) offsets[which] = offset;
      }
    }

    let originHead: string | null = null;
    try {
      const result = await deps.runProcess(
        'git',
        ['ls-remote', 'origin', `refs/heads/${run.branch}`],
        { cwd: deps.mainCheckout, timeoutMs: 30_000 }
      );
      if (result.code === 0) originHead = result.stdout.trim().split(/\s+/)[0] || null;
    } catch {
      originHead = null;
    }

    let pr: PrStatusFact | null = null;
    let ejection: DrainFacts['ejection'] = null;
    let prForBranch: DrainFacts['prForBranch'] = null;
    if (drain.pr !== null) {
      const status = await deps.forge.prStatus(drain.pr.number);
      pr = prStatusFact(status);
      if (pr.state === 'open' && drain.pr.armed && !status.armed && !status.queued) {
        const groups = await deps.forge.recentGroupFailures(
          status.base,
          [],
          EJECTION_WINDOW_MINUTES
        );
        const own = [
          ...new Set(
            groups.filter((group) => group.pr === drain.pr?.number).flatMap((g) => g.failing)
          ),
        ];
        ejection = judgeEjection({
          failing: own.length > 0 ? own : status.failing.map((check) => check.name),
          otherGroups: groups,
          pr: drain.pr.number,
        });
      }
      // Security's checks are not CI being red (DOR-3756): a sign-off, a hold or a
      // rerun clears them, and no commit does, so the worker isn't told.
      // The arm below still waits for them. A PR the queue dropped keeps every
      // red check, for the worker to read.
      if (pr.notOurs !== true && ejection === null) {
        pr.failing = status.failing
          .filter((check) => !isSecurityCheck(check, deps.settings.securityCheck))
          .map((check) => ({ name: check.name, url: check.url ?? '' }));
      }
    } else {
      const open = await deps.forge.prForBranch(run.branch);
      prForBranch =
        open === null
          ? null
          : { repo: deps.forge.repo, number: open.number, url: open.url, headSha: open.headSha };
    }

    const item = await deps.item(
      run.identifier,
      drain.phase === 'parked'
        ? {
            since: drain.parkedAt ?? null,
            ...(run.question === undefined ? {} : { question: run.question }),
          }
        : undefined
    );
    // A cli session's stream log growing is its sign of progress (DOR-3263).
    const logActivity = (which: 'worker' | 'reviewer'): string | null => {
      const handle = drain[which];
      if (handle === null || handle.logFile === undefined) return null;
      return `log:${offsets[which] ?? handle.logOffset ?? 0}`;
    };
    const pendingSince = Date.parse(drain.worker?.pendingSince ?? run.startedAt);
    const unstarted =
      (run.status === 'queued' && drain.worker === null) || drain.worker?.pending === true;
    return {
      facts: {
        prForBranch,
        queuedAgeMs:
          unstarted && Number.isFinite(pendingSince) ? now.getTime() - pendingSince : null,
        worker,
        reviewer,
        reports: {
          pushedSha: drain.pushedSha,
          verdict: drain.verdict,
          reviewedSha: drain.reviewedSha,
          reviewRound: drain.reviewRound,
          pr: drain.pr,
        },
        originHead,
        pr,
        ejection,
        item,
        runComplete: run.status === 'complete',
        activity: { worker: logActivity('worker'), reviewer: logActivity('reviewer') },
      },
      offsets,
    };
  };

  /** A worker start that never confirmed: adopt its session, park (DorkOS), or release (§4.3). */
  const adoptOrRelease = async (run: DrainRun): Promise<void> => {
    const probe: DrainWorkerHandle = run.drain.worker ?? {
      host: (run.host ?? 'cli') as HostName,
      runtime: (run.runtime ?? 'claude-code') as RuntimeName,
      sessionId: run.sessionId,
      account: run.account ?? null,
      cwd: run.worktreePath,
    };
    if (deps.dryRun) {
      note(
        run,
        run.identifier,
        `would look for the session ${probe.sessionId} a stopped pass started`
      );
      return;
    }
    // A queued legacy claim can have no worker slot. In both cases a lookup
    // belongs only to this run, even if a later claim keeps the same chat id.
    const matches = (r: FlowRun | undefined) => r !== undefined && sameExceptStamp(r, run);
    const found = await deps.findSession(probe);
    if (found !== null) {
      const adopted = await supervisorWrite(run.issueId, (r) =>
        matches(r)
          ? {
              ...r,
              status: 'running',
              sessionId: found.sessionId,
              workerPid: found.pid ?? -1,
              drain: { ...r.drain, worker: found },
            }
          : undefined
      );
      if (!adopted) return;
      note(
        current(run.issueId),
        run.identifier,
        `adopted the worker session ${found.sessionId} a stopped pass started`
      );
      return;
    }
    if (probe.host === 'dorkos') {
      const reason = `the supervisor stopped while starting a DorkOS session; check DorkOS for a session in ${run.worktreePath} whose context names flow id ${probe.sessionId}, then flow release or re-run`;
      const parked = await supervisorWrite(run.issueId, (r) =>
        !matches(r)
          ? undefined
          : {
              ...r,
              drain: {
                ...r.drain,
                phase: 'parked',
                parkedReason: reason,
                parkedFrom:
                  r.drain.phase === 'parked' ? (r.drain.parkedFrom ?? null) : r.drain.phase,
                parkedAt: now.toISOString(),
                parkedFor: 'other',
              },
            }
      );
      if (!parked) return;
      await deps.park(run.identifier, reason);
      note(current(run.issueId), run.identifier, `parked: ${reason}`);
      return;
    }
    if (!matches(current(run.issueId))) return;
    await deps.release(run.identifier, run);
    note(undefined, run.identifier, 'released to ready: its worker never started');
  };

  /** Mint a reviewer intent for a start-reviewer action; `null` when no account may take it. */
  const reviewerIntent = async (
    run: DrainRun,
    sha: string,
    exclude: readonly string[] = []
  ): Promise<{ handle: DrainReviewerHandle; token: string; account: PlannedAccount } | null> => {
    const runtime = handleRuntime({ runtime: run.runtime as RuntimeName | undefined });
    const account = await deps.reviewerAccount(runtime, exclude);
    if (account === null) return null;
    considered.add(`${account.runtime}:${account.id}`);
    const token = mintToken();
    const worktree = reviewWorktreePath(deps.dorkHome, deps.repoName, run.identifier, sha);
    return {
      token,
      account,
      handle: {
        host: await deps.hostFor(account.runtime),
        runtime: account.runtime,
        sessionId: mintId(),
        account: account.implicit ? null : account.id,
        cwd: worktree,
        sha,
        worktree,
        tokenHash: hashToken(token),
        pending: true,
        pendingSince: now.toISOString(),
      },
    };
  };

  /** Start the reviewer whose intent is recorded; write its handle, or clear the slot. */
  const startReviewer = async (
    run: DrainRun,
    intent: { handle: DrainReviewerHandle; token: string; account: PlannedAccount },
    deltaFrom: string | null
  ): Promise<string> => {
    const { handle, token, account } = intent;
    const preparation = preparedLaunch(deps.store, run, 'reviewer');
    const matches = (r: DrainRun) =>
      preparation
        ? preparation.matches(r)
        : r.drain.reviewer?.sessionId === handle.sessionId && r.drain.reviewer.pending === true;
    const changed = 'reviewer claim changed; skipped launch';
    if (!holdsPendingLaunch(deps.store, run, 'reviewer')) return changed;
    try {
      await provisionReviewWorktree(deps.runProcess, {
        mainCheckout: deps.mainCheckout,
        branch: run.branch,
        sha: handle.sha,
        target: handle.worktree,
      });
      const base = await reviewBase(deps.runProcess, handle.worktree, handle.sha);
      const brief = renderBrief(deps.flowRoot, 'reviewer', {
        identifier: run.identifier,
        sha: handle.sha,
        base,
        deltaFrom: deltaFrom
          ? `This is a re-review. Also read \`git diff ${deltaFrom} ${handle.sha}\` first: it is what changed since the last review.`
          : 'This is the first review of this branch.',
        proof: proofBriefSection(run, run.worktreePath, handle.sha),
        rubric: deps.settings.rubric,
        flow: deps.flow,
        findingsFile: path.join(handle.worktree, REVIEWER_FINDINGS_PATH),
        token,
      });
      if (!holdsPendingLaunch(deps.store, run, 'reviewer')) return changed;
      const promptFile = path.join(handle.worktree, REVIEWER_BRIEF_PATH);
      mkdirSync(path.dirname(promptFile), { recursive: true });
      writeFileSync(promptFile, brief);
      const started = await deps.launcher(handle.host).start({
        role: 'reviewer',
        runtime: account.runtime,
        identifier: run.identifier,
        account: launchAccount(account, !!preparation),
        ...(preparation ? { onPrepared: preparation.onPrepared, signal: deps.signal } : {}),
        cwd: handle.worktree,
        promptFile,
        sessionId: handle.sessionId,
        ...(deps.settings.reviewerModel ? { model: deps.settings.reviewerModel } : {}),
        permissionMode: deps.settings.permissionMode,
        title: `${run.identifier} reviewer`,
      });
      preparation?.check(started);
      // The final write preserves reports received while the host answered.
      const attached = await supervisorWrite(run.issueId, (r) =>
        matches(r)
          ? {
              ...r,
              drain: {
                ...r.drain,
                reviewer: {
                  ...started,
                  sha: handle.sha,
                  worktree: handle.worktree,
                  tokenHash: handle.tokenHash,
                },
              },
            }
          : undefined
      );
      if (!attached) return unattached('reviewer', started.sessionId);
      return `reviewer started at ${short(handle.sha)} on ${account.label ?? account.id} (${handle.host})`;
    } catch (error) {
      if (!(error instanceof LaunchError) && !(error instanceof FlowError)) {
        throw error;
      }
      if (error instanceof LaunchError && error.code === 'uncertain')
        return 'reviewer launch uncertain; kept the pending chat';
      if (!(preparation?.owns() ?? holdsPendingLaunch(deps.store, run, 'reviewer'))) return changed;
      const cleared = await supervisorWrite(run.issueId, (r) =>
        matches(r) ? { ...r, drain: { ...r.drain, reviewer: null } } : undefined
      );
      if (!cleared) return changed;
      await removeWorktree(deps.runProcess, deps.mainCheckout, handle.worktree);
      return `the reviewer did not start (${(error as Error).message}); the next pass tries again`;
    }
  };

  /** The handoff I/O as `executeHandoff` takes it, or `null` when the verb wired none. */
  const execDeps: HandoffExecDeps | null =
    deps.handoffIo === undefined
      ? null
      : {
          store: deps.store,
          signal: deps.signal,
          launcher: deps.launcher,
          now: deps.now,
          flow: deps.flow,
          startTimeoutMs: deps.settings.startTimeoutMs,
          permissionMode: deps.settings.permissionMode,
          workerModel: deps.settings.workerModel,
          mintId,
          mintToken: () => randomBytes(16).toString('hex'),
          ensureCheckpoint: deps.handoffIo.ensureCheckpoint,
          transcriptFor: deps.handoffIo.transcriptFor,
          park: deps.park,
          findSession: deps.findSession,
          resolveAccount: deps.handoffIo.resolveAccount,
          warn: deps.warn,
        };

  /** Park a run now, outside a decision (the tracker half too); a phrase for the report. */
  const parkNow = async (run: DrainRun, reason: string, clearLimit: boolean): Promise<string> => {
    await supervisorWrite(run.issueId, (r) => {
      const next: DrainRun = {
        ...r,
        drain: {
          ...r.drain,
          phase: 'parked',
          parkedReason: reason,
          parkedFrom: r.drain.phase === 'parked' ? (r.drain.parkedFrom ?? null) : r.drain.phase,
          parkedAt: now.toISOString(),
          parkedFor: 'other',
        },
      };
      if (clearLimit) delete next.limit;
      return next;
    });
    await deps.park(run.identifier, reason);
    return `parked: ${reason}`;
  };

  /**
   * Restart a worker whose session went away (DOR-3263): a fresh session from
   * the checkpoint, through the handoff mover (one writer per worktree), on
   * the account {@link PassDeps.restartAccount} ranks first. No account with
   * room, or a start that fails, parks the run instead of waiting.
   */
  const restartWorker = async (run: DrainRun, reason: string): Promise<string> => {
    const latest = current(run.issueId);
    if (!writable(latest)) return 'not restarted: the run is gone';
    // The mover records a limit for the move; a restart leaves none behind.
    const clearLimit = latest.limit === undefined;
    if (latest.runtime === 'doe') return parkNow(latest, DORK_ROTATION_UNAVAILABLE, clearLimit);
    const account = deps.restartAccount ? await deps.restartAccount(latest) : null;
    if (account !== null) considered.add(`${account.runtime}:${account.id}`);
    if (account === null || execDeps === null) {
      return parkNow(latest, PARK_REASONS.noRoomToRestart, clearLimit);
    }
    const outcome = await executeHandoff(
      execDeps,
      latest,
      { runtime: account.runtime, id: account.id },
      'stalled',
      reason
    );
    if (outcome.status === 'moved' || outcome.status === 'lost') return outcome.line;
    const after = current(run.issueId);
    if (!writable(after)) return outcome.line;
    if (outcome.status === 'parked') {
      if (clearLimit && after.limit !== undefined) {
        await supervisorWrite(run.issueId, (r) => {
          const next: DrainRun = { ...r };
          delete next.limit;
          return next;
        });
      }
      return outcome.line;
    }
    const why = outcome.line
      .replace(/^not moved: /, '')
      .replace(/; the next pass tries again$/, '');
    return parkNow(
      after,
      `${PARK_REASONS.workerGone}, and restarting it failed: ${why}`,
      clearLimit
    );
  };

  /** The handoff machine's own actions (§5.2, §5.3); a phrase for the report. */
  const applyHandoff = async (
    run: DrainRun,
    action: Exclude<HandoffAction, SendAction | { kind: 'restart-reviewer' }>
  ): Promise<string> => {
    if (deps.handoffIo === undefined || execDeps === null) {
      return `${describeHandoff(action)}: not wired in this pass`;
    }
    const latest = current(run.issueId) ?? run;
    switch (action.kind) {
      case 'synthesize-checkpoint': {
        await deps.handoffIo.ensureCheckpoint(
          latest,
          latest.limit?.since ?? now.toISOString(),
          action.reason
        );
        return 'wrote a checkpoint for the stopped session';
      }
      case 'handoff': {
        const outcome = await executeHandoff(execDeps, latest, action.to, action.reason);
        return outcome.line;
      }
      case 'notify': {
        // Recorded only once the comment posted: a failed post is asked again
        // next pass, and a posted one never twice this episode.
        await deps.handoffIo.notify(latest, action.candidate);
        const stamp = now.toISOString();
        await supervisorWrite(run.issueId, (r) =>
          r.limit !== undefined && r.limit.notifiedAt === null
            ? { ...r, limit: { ...r.limit, notifiedAt: stamp } }
            : undefined
        );
        return limitLine(latest.limit, latest.drain?.wakeAfter ?? null) ?? 'asked to move it';
      }
      case 'adopt-or-revert-handoff':
        return adoptOrRevertHandoff(execDeps, latest);
    }
  };

  /**
   * Continue the same session on another model (§5.2a): send `limit-cleared`
   * with the model; once the host took it, record the model on the handle and
   * clear the limit. A host that refuses the switch marks the episode, so the
   * next pass hands off instead.
   */
  const switchModel = async (
    run: DrainRun,
    worker: DrainWorkerHandle,
    file: string,
    model: string
  ): Promise<string> => {
    let sent;
    try {
      sent = await deps
        .launcher(worker.host)
        .send(cappedHandle(worker, deps.settings.permissionMode), file, {
          model,
          signal: deps.signal,
        });
    } catch (error) {
      if (!(error instanceof LaunchError) || error.code !== 'unsupported') throw error;
      await supervisorWrite(run.issueId, (r) =>
        r.limit !== undefined
          ? { ...r, limit: { ...r.limit, modelSwitch: 'unsupported' } }
          : undefined
      );
      return `could not switch to ${model} (${error.message}); it will be handed off instead`;
    }
    await supervisorWrite(run.issueId, (r) => {
      if (r.drain.worker?.sessionId !== worker.sessionId) return undefined;
      const next: DrainRun = {
        ...r,
        sessionId: sent.handle.sessionId,
        workerPid: sent.handle.pid ?? -1,
        drain: { ...r.drain, worker: { ...sent.handle, model }, wakeAfter: null },
      };
      delete next.limit;
      return next;
    });
    return `continues on ${model} (only that model's allowance ran out)`;
  };

  /** Apply one action after the decision was recorded; a phrase for the report. */
  const apply = async (
    run: DrainRun,
    action: DrainAction | HandoffAction,
    intent: { handle: DrainReviewerHandle; token: string; account: PlannedAccount } | null
  ): Promise<string> => {
    switch (action.kind) {
      case 'synthesize-checkpoint':
      case 'handoff':
      case 'notify':
      case 'adopt-or-revert-handoff':
        return applyHandoff(run, action);
      case 'restart-worker':
        return restartWorker(run, action.reason);
      case 'restart-reviewer': {
        await apply(run, { kind: 'stop', which: 'reviewer', handle: action.handle }, null);
        return `the reviewer hit a usage limit; a fresh one starts on another account`;
      }
      case 'stop': {
        try {
          await deps.launcher(action.handle.host).stop(action.handle);
        } catch (error) {
          deps.warn(
            `${run.identifier}: could not stop the ${action.which}: ${(error as Error).message}`
          );
        }
        const old = run.drain.reviewer;
        if (
          action.which === 'reviewer' &&
          old !== null &&
          old.sessionId === action.handle.sessionId
        ) {
          const problem = await removeWorktree(deps.runProcess, deps.mainCheckout, old.worktree);
          if (problem !== null)
            deps.warn(`${run.identifier}: could not remove ${old.worktree}: ${problem}`);
        }
        return describe(action, null);
      }
      case 'send': {
        const worker = current(run.issueId)?.drain?.worker ?? null;
        if (worker === null || worker.pending) {
          return `could not send ${action.message}: no started worker`;
        }
        const text = renderMessage(action.message, (action as SendAction).ctx as never);
        const file = writeMessage(run.worktreePath, action.message, text);
        const model = action.model;
        if (model !== undefined) return switchModel(run, worker, file, model);
        const sent = await deps
          .launcher(worker.host)
          .send(cappedHandle(worker, deps.settings.permissionMode), file, { signal: deps.signal });
        if (!same(sent.handle, launchHandle(worker))) {
          await supervisorWrite(run.issueId, (r) =>
            r.drain.worker?.sessionId === worker.sessionId
              ? {
                  ...r,
                  sessionId: sent.handle.sessionId,
                  workerPid: sent.handle.pid ?? -1,
                  drain: { ...r.drain, worker: sent.handle },
                }
              : undefined
          );
        }
        return `sent ${action.message}${sent.result === 'queued' ? ' (queued until the worker stops)' : ''}`;
      }
      case 'start-reviewer':
        if (intent === null) return 'no account may take the review; the next pass tries again';
        return startReviewer(run, intent, action.deltaFrom);
      case 'arm': {
        // Arm only the reviewed commit, re-checked now: the forge's head, then
        // under the lock the last reported push and the verdict, so a push
        // reported since the decision refuses the arm. The forge refuses it
        // too once the head is any other commit (--match-head-commit).
        const n = action.pr.number;
        const status = await deps.forge.prStatus(n);
        const armable =
          status.fromFork === false && status.state === 'open' && status.headSha === action.sha;
        // The merge route the guard checked (DOR-3256); nothing arms without one.
        let merge: ArmMerge | null = null;
        if (armable) {
          // The arm guard (DOR-3262), with its land.preArm checks: the drain is
          // the one place that runs them (flow pr and flow review leave them
          // here). Any refusal records the PR unarmed and waiting to re-arm, so
          // the next pass asks again (a freeze lifts, a red check reruns), never
          // an ejection's "fix CI". A refusal that sticks to the commit (a
          // failed check, a fork) also records it, so
          // only a new reviewed commit is asked about again.
          // While a Security check's newest run is red nothing arms, so a
          // land.preArm suite isn't worth running yet (defer); the guard still
          // says what it waits on.
          const securityRed = [
            ...new Set(
              status.failing
                .filter(
                  (check) =>
                    isSecurityCheck(check, deps.settings.securityCheck) && check.superseded !== true
                )
                .map((check) => check.name)
            ),
          ];
          // On a repo whose own opener owns auto-merge, the guard lets the
          // drain's arm through only as a restore (DOR-5203), judged on the
          // run as it is on disk now; the guard is the one place that decides.
          const recorded = deps.store.read()[run.issueId]?.drain?.pr;
          const restore = recorded != null && recorded.number === n && mayRestoreArm(recorded);
          const guard = await deps.armGuard({
            forge: deps.forge,
            pr: n,
            reviewedSha: action.sha,
            worktree: run.worktreePath,
            openerArm: restore ? 'allow' : 'refuse',
            ...(securityRed.length > 0 ? { preArm: 'defer' as const } : {}),
          });
          // An opener-owns-arm refusal is not a wait to re-arm: it keeps
          // disarmedForReview as it was, and marks the PR the opener's, so no
          // later pass reads the refusal as flow's own disarm (DOR-5203).
          const openerOwns = !guard.ok && guard.reason === 'opener-owns-arm';
          if (!guard.ok || securityRed.length > 0) {
            await supervisorWrite(run.issueId, (r) =>
              r.drain.pr?.number === n
                ? {
                    ...r,
                    ...(!guard.ok
                      ? { armRefusal: armRefusalFor(action.sha, guard, deps.now()) }
                      : {}),
                    drain: {
                      ...r.drain,
                      pr: {
                        ...r.drain.pr,
                        armed: false,
                        disarmedForReview: openerOwns ? r.drain.pr.disarmedForReview : true,
                        ...(openerOwns
                          ? {
                              openedBy: r.drain.pr.openedBy ?? 'land.openCommand',
                              openerArmed: r.drain.pr.openerArmed ?? false,
                            }
                          : {}),
                        armRefusedAt:
                          !guard.ok && refusalSticksToCommit(guard)
                            ? action.sha
                            : (r.drain.pr.armRefusedAt ?? null),
                      },
                    },
                  }
                : undefined
            );
            // A deferred land.preArm is only why it would wait next; the red check is why now.
            return !guard.ok && (guard.reason !== 'pre-arm-deferred' || securityRed.length === 0)
              ? `did not arm #${n} at ${short(action.sha)} (${guard.reason}): ${guard.detail}`
              : `did not arm #${n} at ${short(action.sha)} (security-check-red): ${securityRed.join(', ')} is still red`;
          }
          merge = guard.merge;
        }
        let reserved = false;
        if (armable) {
          reserved = await supervisorWrite(run.issueId, (r) =>
            r.drain.pr?.number === n &&
            r.drain.verdict === 'clean' &&
            r.drain.reviewedSha === action.sha &&
            r.drain.pushedSha === action.sha
              ? {
                  ...withArmRefusal(r, undefined),
                  drain: {
                    ...r.drain,
                    pr: {
                      ...r.drain.pr,
                      armed: true,
                      disarmedForReview: false,
                      armRefusedAt: null,
                    },
                  },
                }
              : undefined
          );
        }
        if (!reserved || merge === null) {
          return `did not arm #${n}: ${short(action.sha)} is no longer the reviewed head`;
        }
        try {
          await deps.forge.arm(n, action.sha, merge);
        } catch (error) {
          await supervisorWrite(run.issueId, (r) =>
            r.drain.pr?.number === n
              ? {
                  ...r,
                  drain: {
                    ...r.drain,
                    pr: { ...r.drain.pr, armed: false, disarmedForReview: true },
                  },
                }
              : undefined
          );
          return `did not arm #${n} at ${short(action.sha)}: ${(error as Error).message}`;
        }
        return `armed #${n} at ${short(action.sha)}`;
      }
      case 'squash-check': {
        const checked = await deps.squashCheck({
          pr: action.pr.number,
          reviewed: action.reviewed,
          final: action.final,
        });
        if (checked.settled || action.final) {
          await supervisorWrite(run.issueId, (r) =>
            r.drain.pr?.number === action.pr.number
              ? {
                  ...r,
                  drain: {
                    ...r.drain,
                    squashCheck: {
                      attempts: r.drain.squashCheck?.attempts ?? 1,
                      settled: true,
                    },
                  },
                }
              : undefined
          );
        }
        return checked.line;
      }
      case 'disarm': {
        await deps.forge.disarm(action.pr.number);
        // Recorded, so a clean review of what comes next re-arms it.
        await supervisorWrite(run.issueId, (r) =>
          r.drain.pr?.number === action.pr.number
            ? {
                ...r,
                drain: {
                  ...r.drain,
                  pr: { ...r.drain.pr, armed: false, disarmedForReview: true },
                },
              }
            : undefined
        );
        return describe(action, null);
      }
      case 'park':
        if (action.trackerWrite) await deps.park(run.identifier, action.reason);
        return describe(action, null);
      default:
        deps.warn(
          `${run.identifier}: flow does not know the action "${(action as { kind: string }).kind}" yet`
        );
        return (action as { kind: string }).kind;
    }
  };

  /** Remove a finished run's worker worktree, or keep it and say why, once (DOR-2469). */
  const cleanUp = async (run: DrainRun): Promise<void> => {
    const plan = await planWorkerWorktree(deps, run);
    if (plan.action === 'wait') return;
    if (deps.dryRun) {
      note(
        run,
        run.identifier,
        plan.action === 'remove'
          ? `would remove its worktree ${plan.path}`
          : plan.action === 'keep'
            ? `would keep its worktree ${plan.path}: ${plan.reason}`
            : `would record its worktree ${plan.path} as already gone`
      );
      return;
    }
    let status: 'removed' | 'kept' = 'removed';
    let reason: string | null = null;
    if (plan.action === 'remove') {
      const out = await removeWorkerWorktree(deps, plan);
      if (!out.removed) [status, reason] = ['kept', out.reason];
    } else if (plan.action === 'keep') {
      [status, reason] = ['kept', plan.reason];
    } else {
      reason = 'already gone';
    }
    await supervisorWrite(run.issueId, (r) =>
      r.drain.cleanup?.status === 'pending'
        ? {
            ...r,
            drain: {
              ...r.drain,
              cleanup: { ...r.drain.cleanup, status, reason, at: now.toISOString() },
            },
          }
        : undefined
    );
    note(
      current(run.issueId),
      run.identifier,
      plan.action === 'gone'
        ? `its worktree ${plan.path} was already gone`
        : status === 'removed'
          ? `removed its worktree ${plan.path}`
          : `kept its worktree ${plan.path}: ${reason}`
    );
  };

  /** One run's whole pass: settle, gather, decide, record, act. */
  const passRun = async (initial: DrainRun): Promise<void> => {
    await settleReviewerIntent(initial);
    const fresh = current(initial.issueId);
    if (!fresh || !isTracked(fresh)) return;
    const run = fresh;
    considered.add(`${run.runtime ?? 'claude-code'}:${run.account ?? 'default'}`);

    const waiting = pendingConfirmation(run);
    if (waiting) return note(run, run.identifier, waiting);
    const { facts, offsets } = await gather(run);
    const handed = await handoffStep(run, facts, now);
    // A pass that clears a limit leaves the worker to the handoff's own message
    // (limit-cleared): drainStep decides as if the limit still held, so it sends
    // no second message (a "continue" nudge) in the same pass.
    const cleared = run.limit !== undefined && handed.run.limit === undefined;
    const stepped = drainStep(
      cleared ? { ...handed.run, limit: run.limit } : handed.run,
      facts,
      stepCfg,
      now
    );
    const step = { ...stepped, run: { ...stepped.run } };
    if (handed.run.limit === undefined) delete step.run.limit;
    else step.run.limit = handed.run.limit;
    const actions: (DrainAction | HandoffAction)[] = [...handed.actions, ...step.actions].sort(
      (a, b) => actionRank(a) - actionRank(b)
    );

    if (actions.some((action) => action.kind === 'adopt-or-release')) {
      await adoptOrRelease(run);
      return;
    }
    const decided = step.run.drain as DrainState;
    const offsetsChanged = offsets.worker !== undefined || offsets.reviewer !== undefined;
    if (
      actions.length === 0 &&
      !offsetsChanged &&
      same(decided, run.drain) &&
      same(step.run.limit, run.limit)
    ) {
      // A run waiting for approval says so every pass it stays so (§5.5).
      if (run.limit?.state === 'pending-approval') {
        note(run, run.identifier, limitLine(run.limit, run.drain.wakeAfter) as string);
      }
      return;
    }
    if (deps.dryRun) {
      note(
        { ...run, drain: decided },
        run.identifier,
        `would: ${actions.map((a) => describeHandoff(a)).join('; ') || 'record the new state'}`
      );
      return;
    }

    const start = actions.find(
      (action): action is Extract<DrainAction, { kind: 'start-reviewer' }> =>
        action.kind === 'start-reviewer'
    );
    const restart = actions.find(
      (action): action is Extract<HandoffAction, { kind: 'restart-reviewer' }> =>
        action.kind === 'restart-reviewer'
    );
    const intent =
      start === undefined
        ? null
        : await reviewerIntent(run, start.sha, restart === undefined ? [] : [restart.exclude]);

    // The compare-and-set: the decision stands only if no report landed since the gather.
    let committed = run;
    let outcome = 'gone' as 'written' | 'dropped' | 'gone';
    // Gathering a verified answer clears this park's question under the lock.
    // Permit exactly that removal. A new question or any other change still
    // invalidates the decision, even when the drain revision did not move.
    const expected = { ...run };
    if (
      run.drain.phase === 'parked' &&
      facts.item.answer &&
      facts.item.claimed &&
      !facts.item.needsInput
    ) {
      delete expected.question;
    }
    const result = await deps.store.updateRun(run.issueId, (latest) => {
      if (!writable(latest)) {
        outcome = 'gone';
        return latest;
      }
      if (!sameExceptStamp(latest, expected)) {
        outcome = 'dropped';
        return latest;
      }
      outcome = 'written';
      const drain: DrainState = {
        ...decided,
        // Report-owned fields come from disk (equal, since rev did not move).
        pushedSha: latest.drain.pushedSha,
        verdict: latest.drain.verdict,
        reviewedSha: latest.drain.reviewedSha,
        reviewRound: latest.drain.reviewRound,
        pr: latest.drain.pr,
        worker:
          decided.worker !== null && offsets.worker !== undefined
            ? { ...decided.worker, logOffset: offsets.worker }
            : decided.worker,
        reviewer:
          intent !== null
            ? intent.handle
            : decided.reviewer !== null && offsets.reviewer !== undefined
              ? { ...decided.reviewer, logOffset: offsets.reviewer }
              : decided.reviewer,
        rev: latest.drain.rev + 1,
        // A new park is timed, so only a reply after it answers it.
        ...(decided.phase === 'parked' && latest.drain.phase !== 'parked'
          ? { parkedAt: now.toISOString() }
          : {}),
      };
      committed = { ...latest, drain };
      if (step.run.limit === undefined) delete committed.limit;
      else committed.limit = step.run.limit;
      return committed;
    });
    if (result.status !== 'written' && outcome === 'written') outcome = 'dropped';
    if (outcome !== 'written') {
      if (outcome === 'dropped') {
        note(run, run.identifier, 'a report landed during the pass; deciding again next pass');
      }
      return;
    }

    const phrases: string[] = [];
    if (decided.waitingSince && !run.drain.waitingSince) {
      phrases.push(`waiting on a person in its session since ${localTime(decided.waitingSince)}`);
    }
    for (const action of actions) {
      try {
        const expected = action.kind === 'start-reviewer' ? committed : run;
        phrases.push(await apply(expected, action, intent));
      } catch (error) {
        phrases.push(`${action.kind} failed: ${(error as Error).message}`);
      }
    }
    if (phrases.length > 0) note(current(run.issueId), run.identifier, phrases.join('; '));
  };

  // 1-3: every active drain run. One that throws is skipped, and the pass goes
  // on with the others; the skip is kept for `flow status` (DOR-3809).
  const skipped: SkippedRun[] = [];
  for (const run of Object.values(deps.store.read())) {
    if (!isTracked(run)) continue;
    try {
      await passRun(run);
    } catch (error) {
      const reason = (error as Error).message;
      skipped.push({ identifier: run.identifier, reason });
      deps.warn(`${run.identifier}: this pass skipped it: ${reason}`);
    }
  }

  // A finished run's worker worktree (DOR-2469), once nothing may run in it.
  for (const run of Object.values(deps.store.read())) {
    if (!writable(run) || run.status !== 'complete' || run.drain.cleanup?.status !== 'pending') {
      continue;
    }
    try {
      await cleanUp(run);
    } catch (error) {
      deps.warn(`${run.identifier}: its worktree was not cleaned up: ${(error as Error).message}`);
    }
  }

  // 4: fill slots.
  const runs = Object.values(deps.store.read());
  const liveRuns = runs.filter(isActive);
  let live = 0;
  for (const run of liveRuns) {
    for (const handle of [run.drain.worker, run.drain.reviewer]) {
      if (handle === null) continue;
      const state = handle.pending ? null : await stateOf(handle);
      if (state?.kind !== 'exited') live += 1;
    }
  }
  const budget = launchBudget({
    ...deps.load(),
    live,
    parallel: deps.settings.parallel,
    maxLoadPerCpu: deps.settings.maxLoadPerCpu,
  });
  let nothingEligible = false;
  if (budget.slots > 0) {
    const plan = await deps.plan(budget.slots);
    for (const key of plan.considered) considered.add(key);
    nothingEligible = plan.picks.length === 0;
    if (plan.noAccount !== null) deps.warn(plan.noAccount);
    for (const pick of plan.picks) {
      if (pick.account === null) {
        note(undefined, pick.identifier, 'skipped: no account may take work');
        continue;
      }
      if (deps.dryRun) {
        note(
          undefined,
          pick.identifier,
          `would claim on ${pick.account.label ?? pick.account.id} (${await deps.hostFor(pick.account.runtime)})`
        );
        continue;
      }
      try {
        await launchWorker(pick, pick.account);
      } catch (error) {
        note(undefined, pick.identifier, `not started: ${(error as Error).message}`);
      }
    }
  }

  // Usage snapshots, at most once per interval per account.
  let usageSampled: string[] = [];
  if (!deps.dryRun && considered.size > 0) {
    const { due, next } = dueForSnapshot(
      readUsageSampleState(deps.mainCheckout),
      [...considered],
      now
    );
    if (due.length > 0) {
      deps.journalUsage(due);
      writeUsageSampleState(deps.mainCheckout, next);
    }
    usageSampled = due;
  }

  const after = Object.values(deps.store.read()).filter(isActive).length;
  return {
    events,
    active: after,
    nothingEligible,
    held: budget.reason === 'machine-busy' ? 'machine-busy' : null,
    usageSampled,
    skipped,
  };

  /** Provision, brief, claim queued, start, record running (§4.2 step 4). */
  async function launchWorker(pick: PlannedPick, account: PlannedAccount): Promise<void> {
    const host = await deps.hostFor(account.runtime);
    const sessionId = mintId();
    const branch = branchFor(pick.identifier, pick.title);
    const { path: worktree } = await provisionWorktree(deps.runProcess, {
      mainCheckout: deps.mainCheckout,
      target: path.join(workspacesDir(deps.dorkHome, deps.repoName), branch),
      branch,
    });
    ensureCheckpointExcludes(worktree);
    const promptFile = path.join(worktree, WORKER_BRIEF_PATH);
    mkdirSync(path.dirname(promptFile), { recursive: true });
    writeFileSync(
      promptFile,
      renderBrief(deps.flowRoot, 'worker', {
        identifier: pick.identifier,
        title: pick.title,
        worktree,
        branch,
        flow: deps.flow,
        accountLabel: account.label ?? (account.path === null ? 'the ambient account' : account.id),
        rubric: deps.settings.rubric,
      })
    );
    const intent: DrainWorkerHandle = {
      host,
      runtime: account.runtime,
      sessionId,
      account: account.implicit ? null : account.id,
      cwd: worktree,
      pending: true,
      pendingSince: now.toISOString(),
    };
    const claimed = await deps.claim({
      identifier: pick.identifier,
      sessionId,
      worktreePath: worktree,
      branch,
      ...(account.implicit ? {} : { account: account.id }),
      host,
      runtime: account.runtime,
      drain: {
        v: 1,
        rev: 0,
        phase: 'working',
        worker: intent,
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
        parkedFor: null,
      },
    });
    const preparation = preparedLaunch(deps.store, claimed, 'worker');
    const ownsClaim = () =>
      preparation?.owns() ?? holdsPendingLaunch(deps.store, claimed, 'worker');
    if (!ownsClaim())
      return note(undefined, pick.identifier, 'worker claim changed; skipped launch');
    let handle: SessionHandle;
    try {
      handle = await deps.launcher(host).start({
        role: 'worker',
        runtime: account.runtime,
        identifier: pick.identifier,
        account: launchAccount(account, !!preparation),
        ...(preparation ? { onPrepared: preparation.onPrepared, signal: deps.signal } : {}),
        cwd: worktree,
        promptFile,
        sessionId,
        ...(deps.settings.workerModel ? { model: deps.settings.workerModel } : {}),
        permissionMode: deps.settings.permissionMode,
        title: `${pick.identifier} worker`,
      });
      preparation?.check(handle);
    } catch (error) {
      if (!(error instanceof LaunchError)) throw error;
      if (error.code === 'uncertain')
        return note(
          current(claimed.issueId),
          pick.identifier,
          'worker launch uncertain; kept the pending chat'
        );
      if (!ownsClaim())
        return note(undefined, pick.identifier, 'worker claim changed; skipped release');
      await deps.release(pick.identifier, preparation?.expected() ?? claimed);
      const reason = `${error.code}: ${error.message}`;
      note(undefined, pick.identifier, `did not start (${reason}); released to ready`);
      return;
    }
    const attached = await supervisorWrite(claimed.issueId, (r) =>
      (preparation ? preparation.matches(r) : r.drain.worker?.sessionId === sessionId)
        ? {
            ...r,
            status: preparation && r.status !== 'queued' ? r.status : 'running',
            sessionId: handle.sessionId,
            workerPid: handle.pid ?? -1,
            host,
            runtime: account.runtime,
            ...(account.implicit ? {} : { account: account.id }),
            drain: { ...r.drain, worker: handle },
          }
        : undefined
    );
    if (!attached) return note(undefined, pick.identifier, unattached('worker', handle.sessionId));
    const label = account.label ?? account.id;
    note(current(claimed.issueId), pick.identifier, `claimed on ${label} (${host})`);
  }
}
