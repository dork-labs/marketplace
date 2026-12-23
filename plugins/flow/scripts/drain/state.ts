/**
 * A run's drain state and limit (spec `flow-handoff-dispatch` §4.3, §5.1): the
 * types, and the schemas the `flow-state.json` reader checks them with.
 *
 * Both live on the run record as optional fields (`FlowRun.drain`,
 * `FlowRun.limit`). They are flow's own: every reader passes unknown fields
 * through and DorkOS reads only `identifier`, `sessionId`, `stage` and
 * `status`, so adding them is not a change to the shared contract.
 *
 * **Why the phases are fields, not statuses.** `FlowRunStatus` is an enum inside
 * an all-or-nothing reader: a new status value would make every older reader
 * reject the whole file. For the same reason, every vocabulary in here (phase,
 * host, verdict, limit level and state, handoff reason, parked-for) is checked
 * only as a string, the way `FlowRun.host` is. The TypeScript types pin the values flow
 * writes; the schema refuses only the wrong type, so a record from a newer flow
 * still reads, and code that meets a value it does not know leaves that run
 * alone.
 *
 * Every object is a `z.looseObject`, so unknown nested fields survive a
 * read-modify-write by an older writer.
 *
 * **Who writes which field** (§4.3): the report verbs own `pushedSha`,
 * `verdict`, `reviewedSha`, `reviewRound` and `pr`; the supervisor owns the
 * rest. Every writer bumps {@link DrainState.rev} in the same locked write.
 *
 * @module @dorkos/flow/drain/state
 */

import { z } from 'zod';

import type {
  HostName,
  LaunchPermissionMode,
  RuntimeName,
  SessionHandle,
} from '../launchers/types.ts';

/** Where a drain run is in its loop. */
export type DrainPhase =
  'working' | 'reviewing' | 'fixing' | 'pr-ready' | 'watching' | 'fixing-ci' | 'closing' | 'parked';

/** Every {@link DrainPhase}, in loop order. */
export const DRAIN_PHASES: readonly DrainPhase[] = [
  'working',
  'reviewing',
  'fixing',
  'pr-ready',
  'watching',
  'fixing-ci',
  'closing',
  'parked',
];

/**
 * A worker's session handle. `pending` is the intent written before launch
 * (§4.3): the minted session id is claimed in the slot, then `start` is called.
 */
export interface DrainWorkerHandle extends Omit<SessionHandle, 'runtime'> {
  /** Absent on a handle written before launchers were runtime-aware; read it with {@link handleRuntime}. */
  runtime?: SessionHandle['runtime'];
  /** `true` while the slot holds the intent and the session is not yet confirmed started. */
  pending?: boolean;
  /** When the intent was written (ISO); a pending slot older than the start timeout is resolved (§4.3). */
  pendingSince?: string;
}

/** A reviewer's session handle: the SHA it reviews, where, and its token's hash. */
export interface DrainReviewerHandle extends DrainWorkerHandle {
  /** The commit under review. */
  sha: string;
  /** The detached review worktree (absolute). */
  worktree: string;
  /** Hash of the token the reviewer's `flow report` must present (§4.5). */
  tokenHash: string;
}

/** The pull request a drain run opened. */
export interface DrainPullRequest {
  /** `owner/name`. */
  repo: string;
  /** The PR number. */
  number: number;
  /** The PR's web address. */
  url: string;
  /** Whether auto-merge is armed. */
  armed: boolean;
  /** Whether flow disarmed auto-merge while a review round runs. */
  disarmedForReview: boolean;
  /**
   * The reviewed commit a `land.preArm` check refused to arm (DOR-3262). The
   * drain does not run that check again for the same commit; a new reviewed
   * commit is asked about afresh. Absent or `null`: none.
   */
  armRefusedAt?: string | null;
  /**
   * Who opened it (DOR-5203): `flow` (`gh pr create`) or `land.openCommand`
   * (the repository's own opener). Absent: not known (a PR found, not opened).
   */
  openedBy?: 'flow' | 'land.openCommand';
  /**
   * For a PR the opener opened: whether auto-merge was on when flow read it
   * just after. The drain restores only an arm the opener turned on, or one
   * flow itself took off; it never arms one the opener left off.
   */
  openerArmed?: boolean;
}

/** One move of a run between accounts. */
export interface DrainHandoff {
  /** The account moved from, or `null` for the runtime's standalone `default` account. */
  from: string | null;
  /** The account moved to, or `null` for the runtime's standalone `default` account. */
  to: string | null;
  /** When (ISO). */
  at: string;
  /** Why: a warning, a rejected request, the operator, a window reset, or a session that went away (`stalled`). */
  reason: 'warning' | 'rejected' | 'manual' | 'reset' | 'stalled';
}

/** A drain run's state (§4.3), stored at `FlowRun.drain`. */
export interface DrainState {
  /** Schema version, `1` today. */
  v: number;
  /** Bumped by every write, by every writer; the supervisor's compare-and-set reads it. */
  rev: number;
  /** Where the run is in its loop. */
  phase: DrainPhase;
  /** The worker's session, or `null` between sessions. */
  worker: DrainWorkerHandle | null;
  /** The reviewer's session, or `null` when no review runs. */
  reviewer: DrainReviewerHandle | null;
  /** The last SHA the worker reported pushed. */
  pushedSha: string | null;
  /** The SHA of the latest verdict. */
  reviewedSha: string | null;
  /** The latest verdict. */
  verdict: 'clean' | 'changes' | null;
  /** Verdicts so far. */
  reviewRound: number;
  /** The run's pull request, once open. */
  pr: DrainPullRequest | null;
  /** The head SHA an innocent merge-queue ejection was re-armed for (once per SHA). */
  rearmedFor: string | null;
  /** "You stopped without reporting" messages sent in this phase. */
  nudges: number;
  /** Skip this run until then (ISO). */
  wakeAfter: string | null;
  /** Every move between accounts, oldest first. */
  handoffs: DrainHandoff[];
  /** Why the run parked, when `phase` is `parked`. */
  parkedReason: string | null;
  /** The phase the run parked from, which an answer resumes; absent on older records. */
  parkedFrom?: DrainPhase | null;
  /**
   * The post-merge squash check (DOR-3262): how many times it has been asked
   * for, and whether it reached a verdict. Absent until the PR merged.
   */
  squashCheck?: { attempts: number; settled: boolean };
  /** When the run parked (ISO): only a reply after it answers the park. */
  parkedAt?: string | null;
  /**
   * Who the park waits on: `person` when the worker asked a question a person
   * must answer (`flow report blocked`, which labels the item
   * `agent/needs-input`), `other` for every other park (a stopped session, the
   * review-round limit, a closed PR, a host that cannot start a session).
   * `null` once the run leaves the park; absent on records written before the
   * field existed, which a reader treats as unknown.
   */
  parkedFor?: 'person' | 'other' | null;
  /**
   * The lane supervisor (DOR-3263): when the session the phase waits on (the
   * worker, or the reviewer while `reviewing`) last showed progress (ISO),
   * and what it looked like then (`progressMark`, flow's own fingerprint).
   * Absent until a pass first looked.
   */
  progressAt?: string | null;
  /** See {@link DrainState.progressAt}. */
  progressMark?: string | null;
  /** Workers restarted after their session went away; one restart, then the run parks. */
  restarts?: number;
  /**
   * Since when the session has been waiting on a person (a permission prompt
   * or a question in its chat), once that wait passed the stall time; `null`
   * or absent otherwise. Such a session is never restarted or parked for it.
   */
  waitingSince?: string | null;
  /**
   * The live slot (`<runtime>:<id>`) a parked run still holds: the lane
   * supervisor parked a session that may still be running, on a host whose
   * stop can leave it so. `liveByAccount` counts it until a person's answer
   * clears it. `null` or absent: none.
   */
  heldSlot?: string | null;
  /**
   * The finished run's worker worktree (DOR-2469): set when the pass that
   * stops the worker at `closing` marks it, then removed or kept by a later
   * part of a pass. Absent on runs that finished before it shipped.
   */
  cleanup?: DrainCleanup | null;
}

/** What the drain did with a finished run's worker worktree (DOR-2469). */
export interface DrainCleanup {
  /** `pending` until it is removed, or kept for {@link DrainCleanup.reason}. */
  status: 'pending' | 'removed' | 'kept';
  /** The worker the drain stopped, so its host can be asked whether it still runs; `null`: none was left. */
  worker: DrainWorkerHandle | null;
  /** Why it was kept. */
  reason?: string | null;
  /** When it was removed or kept (ISO). */
  at?: string | null;
}

/** A run's account limit episode (§5.1), stored at `FlowRun.limit`. */
export interface RunLimit {
  /** How bad: close to a ceiling, or at it. */
  level: 'warning' | 'exhausted';
  /** The account that hit it, or `null` for the runtime's standalone `default` account. */
  account: string | null;
  /** The rate-limit window. */
  window: string | null;
  /** When the window resets (ISO). */
  resetsAt: string | null;
  /** The real limit, or the account's reserve. */
  cause: 'limit' | 'reserve';
  /** When the episode began (ISO). */
  since: string;
  /** Where the handoff machine (§5.2) is. */
  state: 'winding-down' | 'awaiting-handoff' | 'pending-approval' | 'waiting-reset' | 'handing-off';
  /** Set with `handing-off`, so only one mover wins (§4.3). */
  handoffToken: string | null;
  /** When `handing-off` was set (ISO). */
  handingOffAt: string | null;
  /** The session id minted for the new session, for adoption. */
  handoffSessionId: string | null;
  /** When the ask-mode comment was posted, once per episode (ISO). */
  notifiedAt: string | null;
  /**
   * `person` while someone ran `flow handoff --wait` (§5.2a): no candidate
   * moves the run until {@link RunLimit.heldUntil} passes, the account resets,
   * or `flow handoff --to` releases it. Absent otherwise.
   */
  heldBy?: 'person';
  /** Until when a person's wait holds the run (ISO); `null` means until the account's own reset. */
  heldUntil?: string | null;
  /**
   * With a person's hold: whether flow may resume the run on its own account
   * once that account clears. `false` (a DorkOS "Wait for reset" with
   * "Continue automatically" off) keeps the run held, neither resumed nor
   * moved, until a person acts; `true` or absent resumes it as before.
   */
  resumeOnReset?: boolean;
  /** While `handing-off`: the target (`<runtime>:<id>`), so a stale mark can be adopted (§5.2). */
  handoffTo?: string;
  /** While `handing-off`: why the run is moving, recorded with the move when a stale mark is adopted. */
  handoffReason?: DrainHandoff['reason'];
  /** The candidate the ask-mode comment named (`<runtime>:<id>`), for the waiting line. */
  candidate?: string | null;
  /**
   * `unsupported` once the host refused to switch the session's model this
   * episode, so the model-fallback row (§5.2a) is skipped and the run hands off.
   */
  modelSwitch?: 'unsupported';
}

/**
 * A vocabulary field: typed as the union `T`, checked on disk only as a string
 * (see the module comment for why).
 */
function vocabulary<T extends string>(): z.ZodType<T> {
  return z.custom<T>((value) => typeof value === 'string');
}

const nullableString = z.string().nullable();

/**
 * A handle's runtime. A record written before launchers were runtime-aware has
 * none; every such session was Claude Code. The reader passes the absence
 * through unchanged (a read-modify-write must not add fields to other runs), and
 * code that uses a stored handle reads it through {@link handleRuntime}.
 */
const runtimeField = vocabulary<RuntimeName>().optional();

// `handleRuntime` lives in the dependency-free launcher types so the pure
// reducers can use it without loading zod; re-exported here beside the schema.
export { handleRuntime } from '../launchers/types.ts';
const count = z.number().int().nonnegative();

/** The on-disk check for a {@link SessionHandle}. */
export const SessionHandleSchema = z.looseObject({
  host: vocabulary<HostName>(),
  runtime: runtimeField,
  sessionId: z.string(),
  account: nullableString,
  cwd: z.string(),
  pid: z.number().int().optional(),
  pidStart: z.string().optional(),
  surface: z.string().optional(),
  workspace: z.string().optional(),
  logFile: z.string().optional(),
  logOffset: count.optional(),
  configDir: z.string().optional(),
  permissionMode: vocabulary<LaunchPermissionMode>().optional(),
  model: z.string().optional(),
});

const workerHandleShape = {
  host: vocabulary<HostName>(),
  runtime: runtimeField,
  sessionId: z.string(),
  account: nullableString,
  cwd: z.string(),
  pid: z.number().int().optional(),
  pidStart: z.string().optional(),
  surface: z.string().optional(),
  workspace: z.string().optional(),
  logFile: z.string().optional(),
  logOffset: count.optional(),
  configDir: z.string().optional(),
  permissionMode: vocabulary<LaunchPermissionMode>().optional(),
  model: z.string().optional(),
  pending: z.boolean().optional(),
  pendingSince: z.string().optional(),
};

/** The on-disk check for a {@link DrainWorkerHandle}. */
export const DrainWorkerHandleSchema: z.ZodType<DrainWorkerHandle> =
  z.looseObject(workerHandleShape);

/** The on-disk check for a {@link DrainReviewerHandle}. */
export const DrainReviewerHandleSchema: z.ZodType<DrainReviewerHandle> = z.looseObject({
  ...workerHandleShape,
  sha: z.string(),
  worktree: z.string(),
  tokenHash: z.string(),
});

/** The full check for a version-1 {@link DrainState}. */
const DrainStateV1Schema = z.looseObject({
  v: z.literal(1),
  rev: count,
  phase: vocabulary<DrainPhase>(),
  worker: DrainWorkerHandleSchema.nullable(),
  reviewer: DrainReviewerHandleSchema.nullable(),
  pushedSha: nullableString,
  reviewedSha: nullableString,
  verdict: vocabulary<'clean' | 'changes'>().nullable(),
  reviewRound: count,
  pr: z
    .looseObject({
      repo: z.string(),
      number: z.number().int().positive(),
      url: z.string(),
      armed: z.boolean(),
      disarmedForReview: z.boolean(),
      openedBy: vocabulary<'flow' | 'land.openCommand'>().optional(),
      openerArmed: z.boolean().optional(),
    })
    .nullable(),
  rearmedFor: nullableString,
  nudges: count,
  wakeAfter: nullableString,
  handoffs: z.array(
    z.looseObject({
      from: nullableString,
      to: nullableString,
      at: z.string(),
      reason: vocabulary<DrainHandoff['reason']>(),
    })
  ),
  parkedReason: nullableString,
  parkedFrom: vocabulary<DrainPhase>().nullable().optional(),
  parkedAt: nullableString.optional(),
  parkedFor: vocabulary<'person' | 'other'>().nullable().optional(),
  progressAt: nullableString.optional(),
  progressMark: nullableString.optional(),
  restarts: count.optional(),
  waitingSince: nullableString.optional(),
  heldSlot: nullableString.optional(),
  cleanup: z
    .looseObject({
      status: vocabulary<DrainCleanup['status']>(),
      worker: DrainWorkerHandleSchema.nullable(),
      reason: nullableString.optional(),
      at: nullableString.optional(),
    })
    .nullable()
    .optional(),
});

/**
 * The on-disk check for a {@link DrainState}. Only `v: 1` is checked field by
 * field. A drain written by a newer flow (`v` above 1) passes through as a loose
 * object: the run-state reader is all-or-nothing, so failing it would make this
 * version drop every run in the file. The runner leaves such a run alone.
 */
export const DrainStateSchema: z.ZodType<DrainState> = z.union([
  DrainStateV1Schema,
  z.looseObject({ v: z.number().int().gt(1) }),
]) as unknown as z.ZodType<DrainState>;

/** The on-disk check for a {@link RunLimit}. */
export const RunLimitSchema: z.ZodType<RunLimit> = z.looseObject({
  level: vocabulary<RunLimit['level']>(),
  account: nullableString,
  window: nullableString,
  resetsAt: nullableString,
  cause: vocabulary<RunLimit['cause']>(),
  since: z.string(),
  state: vocabulary<RunLimit['state']>(),
  handoffToken: nullableString,
  handingOffAt: nullableString,
  handoffSessionId: nullableString,
  notifiedAt: nullableString,
  heldBy: vocabulary<'person'>().optional(),
  heldUntil: nullableString.optional(),
  resumeOnReset: z.boolean().optional(),
  handoffTo: z.string().optional(),
  handoffReason: vocabulary<DrainHandoff['reason']>().optional(),
  candidate: nullableString.optional(),
  modelSwitch: vocabulary<'unsupported'>().optional(),
});
