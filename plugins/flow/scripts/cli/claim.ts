/**
 * `flow claim <identifier>` (spec `flow-cli-core` §6): an agent starts working
 * an item.
 *
 * Refuses (exit 5) unless the item is open, carries `agent/ready`, is not
 * `agent/claimed`, and its ownership class is claimable, or while the settings
 * hold a key this flow does not know at the top level or directly in
 * `ownership` (`unknown-keys.ts`); refuses (exit 7) while
 * flow is paused unless `--manual`. Then it writes the `claim` projection
 * (started, `agent/claimed`, no `stage/*` label), confirms it on read-back, and
 * records a `FlowRun`, with the item's title, whose `stage` is the one the removed
 * `stage/*` label named.
 * It posts no comment: the label is the signal.
 *
 * The claim lock (`flow-state.json.claim.lock`) is held from the tracker read
 * that checks the item through the run record, so two claims on one machine run
 * one after the other: the second reads `agent/claimed` and exits 5. The run
 * store's own lock is taken only for the short run write, so other verbs'
 * writes never wait out a claim's tracker calls.
 *
 * The run records the session id and the runtime. A claim with no session id
 * (no `--session`, no `FLOW_SESSION_ID`, and a runtime that gives none) is
 * refused (exit 5): recovery cannot resume a session it cannot name. The
 * runtime is `--runtime`, else the one `./session-id.ts` finds, else left
 * out.
 *
 * @module @dorkos/flow/cli/claim
 */

import { classifyOwnership, type Identity } from '../identity.ts';
import { isClaimable } from '../dispatch-policy.ts';
import { PausedError, PreconditionError, UsageError } from '../errors.ts';
import { unknownClaimRefusal } from '../unknown-keys.ts';
import type { DrainState } from '../drain/state.ts';
import type { FlowRun, FlowRunProvenance } from '../flow-run.ts';
import type { FlowConfig } from '../config-schema.ts';
import { requireCapabilities } from '../tracker/load.ts';
import type { CodeAdapter, WorkItem } from '../tracker/types.ts';
import { AGENT_CLAIMED, AGENT_READY, projectionFor, type WorkStateChange } from '../work-state.ts';
import type { VerbContext, VerbResult } from './context.ts';
import { LAUNCHERS } from './provenance.ts';
import { RUNTIMES } from '../fleet/usage-ledger.ts';
import type { Runtime } from '../runtime-detect.ts';
import { recordEvent } from './auto-journal.ts';
import { runtimeSession } from './session-id.ts';
import {
  applyAndVerify,
  currentStageLabel,
  requireOpen,
  requireStored,
  runFor,
  sessionProvenance,
  setupWrite,
  stageForLabel,
  type WriteSetup,
} from './work-write.ts';
import { noteDroppedAnswer, unusedAnswerBy } from './question-write.ts';

/**
 * The item's ownership class under the configured scopes: the issue's assignee
 * when `issues` is in scope, else its project's lead.
 */
function ownershipClass(item: WorkItem, identity: Identity, config: FlowConfig) {
  const scope = config.ownership.scope.includes('issues') ? 'issues' : 'projects';
  return classifyOwnership(item, identity, scope);
}

/** Resolve `identity.agent: "auto"` to the account the adapter acts as. */
async function resolveIdentity(adapter: CodeAdapter, config: FlowConfig): Promise<Identity> {
  const agent =
    config.identity.agent === 'auto' ? (await adapter.getCurrentUser()).id : config.identity.agent;
  return { agent, reviewer: config.identity.reviewer, marker: config.identity.marker };
}

/**
 * How long a claim waits for another claim on this machine to finish. Longer
 * than the shared writers' 2 s: the holder is waiting on the tracker, and a
 * claim that waits is better than one that gives up.
 */
const CLAIM_LOCK_WAIT_MS = 60_000;

/**
 * The worker pid a DorkOS session records when its shell cannot read the
 * harness process: flow's "no local process" value, as a drain run records
 * while queued. No check ever reads it as a dead worker or passes it to
 * `kill` (`pidExists` refuses a pid of 0 or less; status, run-ended, fleet and
 * the extension read it as unknown), so recovery never reclaims the run. The flip side: flow cannot tell
 * when that chat ends. The run carries the chat's `dorkosSessionId` for a
 * check that asks DorkOS, and a closed item still reports the run as ended.
 */
const NO_LOCAL_PROCESS = -1;

/** The DorkOS chat this shell belongs to (`DORKOS_SESSION_ID`), or `undefined`. */
function dorkosSession(ctx: VerbContext): string | undefined {
  const id = (ctx.env.DORKOS_SESSION_ID ?? '').trim();
  return id === '' ? undefined : id;
}

/**
 * `--pid`, else the parent of the shell that ran flow (the harness), read with
 * `ps`. When `ps` is unavailable (Codex's macOS sandbox refuses it, DOR-4378)
 * and the shell belongs to a DorkOS session (`DORKOS_SESSION_ID`, which DorkOS
 * sets in every shell it starts), the run records {@link NO_LOCAL_PROCESS};
 * anywhere else the claim stops and asks for `--pid`.
 */
async function workerPid(ctx: VerbContext): Promise<number> {
  const flag = ctx.args.flags.pid;
  if (typeof flag === 'string') {
    const pid = Number(flag);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new UsageError(`--pid must be a positive whole number, not "${flag}"`);
    }
    return pid;
  }
  const inDorkos = dorkosSession(ctx) !== undefined;
  const fail = () => {
    if (inDorkos) return NO_LOCAL_PROCESS;
    throw new PreconditionError(
      'could not find the process that runs this session; pass --pid <the harness process id>'
    );
  };
  let result;
  try {
    result = await ctx.runProcess('ps', ['-o', 'ppid=', '-p', String(process.ppid)]);
  } catch {
    return fail();
  }
  const pid = Number(result.stdout.trim());
  if (result.code !== 0 || !Number.isInteger(pid) || pid <= 0) return fail();
  return pid;
}

/** `--worktree` and `--branch`, else the `--project` checkout root and its branch. */
async function checkout(ctx: VerbContext): Promise<{ worktreePath: string; branch: string }> {
  const git = async (args: string[], flag: string): Promise<string> => {
    const given = ctx.args.flags[flag];
    if (typeof given === 'string') return given;
    try {
      const result = await ctx.runProcess('git', args, { cwd: ctx.projectDir });
      const value = result.stdout.trim();
      if (result.code === 0 && value !== '' && value !== 'HEAD') return value;
    } catch {
      // fall through to the refusal below
    }
    throw new PreconditionError(
      `could not read the ${flag} from ${ctx.projectDir}; pass --${flag}`
    );
  };
  return {
    worktreePath: await git(['rev-parse', '--show-toplevel'], 'worktree'),
    branch: await git(['rev-parse', '--abbrev-ref', 'HEAD'], 'branch'),
  };
}

/**
 * The run's `title` field: the item's title when the tracker gave a non-blank
 * one, else nothing, so the run never records `null` or `""` (see `FlowRun.title`).
 */
function titleOf(item: WorkItem): { title?: string } {
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  return title === '' ? {} : { title };
}

/** What {@link claimItem} records on the run. */
export interface ClaimInput {
  /** The item, e.g. `ACME-12`. */
  identifier: string;
  /** The session the run names: the claiming session, or the id the drain minted. */
  sessionId: string;
  /**
   * The worker's pid, or `-1` while no local process is known: a queued drain
   * run, or a DorkOS session whose sandbox blocks `ps`.
   */
  workerPid: number;
  /** The DorkOS chat that claims (`DORKOS_SESSION_ID`), when one does. */
  dorkosSessionId?: string;
  /** The worktree the work happens in. */
  worktreePath: string;
  /** Its branch. */
  branch: string;
  /**
   * `running` for a session that claims for itself; `queued` for a drain claim,
   * written before its worker is started (spec `flow-handoff-dispatch` §2.6).
   */
  status: 'running' | 'queued';
  /** The provenance block (its worktree and branch are filled in here). */
  provenance: FlowRunProvenance;
  /** The account id the session bills. */
  account?: string;
  /** The launcher. */
  host?: string;
  /** The runtime. */
  runtime?: string;
  /** A drain state to record with the claim (the drain's intent before launch). */
  drain?: DrainState;
  /** The session id of the chat that launched the run, when another chat did. */
  dispatchedBy?: string;
}

/**
 * Claim an item and record its run, holding the claim lock from the tracker
 * read through the run write (see the module comment). Shared by `flow claim`
 * and `flow drain`, which claims with `status: "queued"` before it starts the
 * worker. Honors `--dry-run` on `ctx`.
 *
 * @param ctx - The verb's context.
 * @param setup - The loaded config, adapter and run store.
 * @param input - What the run records.
 * @returns The change written and the run recorded.
 * @throws {PreconditionError} When the item is not claimable, or the lock stayed busy.
 */
export async function claimItem(
  ctx: VerbContext,
  setup: WriteSetup,
  input: ClaimInput
): Promise<{ change: WorkStateChange; record: FlowRun }> {
  const { stages, adapter, store } = setup;
  const { config } = setup.loaded;
  const { identifier } = input;
  const locked = await store.withClaimLock(
    async () => {
      const item = await adapter.getItem(identifier);
      requireOpen(item, 'claim');
      if (item.labels.includes(AGENT_CLAIMED)) {
        throw new PreconditionError(`${identifier} is already claimed (${AGENT_CLAIMED})`);
      }
      if (!item.labels.includes(AGENT_READY)) {
        throw new PreconditionError(
          `${identifier} does not carry ${AGENT_READY}, so it is not ready to claim`
        );
      }
      const identity = await resolveIdentity(adapter, config);
      const cls = ownershipClass(item, identity, config);
      if (!isClaimable(cls, config.ownership)) {
        throw new PreconditionError(
          `${identifier} is owned by ${cls === 'reviewer' ? 'a person' : 'someone else'} (${cls}), and the ownership settings do not let flow claim it`
        );
      }

      const removedLabel = currentStageLabel(item);
      const change = projectionFor({ type: 'claim' }, { stages, removedStageLabel: removedLabel });
      const previous = runFor(store, item);
      const record: FlowRun = {
        issueId: item.id,
        identifier: item.identifier,
        ...titleOf(item),
        // A non-conformant adapter may hand back no type; record none then.
        ...(typeof item.type === 'string' && item.type.length > 0 ? { type: item.type } : {}),
        sessionId: input.sessionId,
        worktreePath: input.worktreePath,
        branch: input.branch,
        stage: stageForLabel(stages, removedLabel) ?? 'execute',
        status: input.status,
        attemptCount: previous === undefined ? 0 : previous.attemptCount + 1,
        workerPid: input.workerPid,
        startedAt: ctx.now().toISOString(),
        provenance: { ...input.provenance, worktree: input.worktreePath, branch: input.branch },
        ...(input.account === undefined ? {} : { account: input.account }),
        ...(input.host === undefined ? {} : { host: input.host }),
        ...(input.dorkosSessionId === undefined ? {} : { dorkosSessionId: input.dorkosSessionId }),
        ...(input.runtime === undefined ? {} : { runtime: input.runtime }),
        ...(input.drain === undefined ? {} : { drain: input.drain }),
        ...(input.dispatchedBy === undefined ? {} : { dispatchedBy: input.dispatchedBy }),
        updatedAt: ctx.now().toISOString(),
      };

      if (!ctx.dryRun) {
        await applyAndVerify(adapter, item, change);
        const written = await store.upsertRun(record);
        requireStored(
          written.status,
          store.path,
          `run "flow release ${identifier} --to ready" and claim it again`
        );
        // The new record has no question, so an answer nothing used goes with the old one.
        noteDroppedAnswer(ctx, item.identifier, unusedAnswerBy(previous?.question));
      }
      return { change, record };
    },
    { giveUpMs: CLAIM_LOCK_WAIT_MS }
  );
  if (!locked.held) {
    throw new PreconditionError(
      `another claim on this machine held ${store.path}.claim.lock for ${CLAIM_LOCK_WAIT_MS / 1000} s, so ${identifier} was not claimed; try again`
    );
  }
  return locked.value;
}

/**
 * Run `flow claim`.
 *
 * @param ctx - The verb's context.
 * @returns The change written and the run recorded.
 */
export async function run(ctx: VerbContext): Promise<VerbResult> {
  const [identifier] = ctx.args.positionals;
  const launcher = ctx.args.flags.host;
  if (typeof launcher === 'string' && !(LAUNCHERS as readonly string[]).includes(launcher)) {
    throw new UsageError(`--host must be one of ${LAUNCHERS.join(', ')}, not "${launcher}"`);
  }
  const runtimeFlag = ctx.args.flags.runtime;
  if (
    typeof runtimeFlag === 'string' &&
    runtimeFlag !== 'doe' &&
    !(RUNTIMES as readonly string[]).includes(runtimeFlag)
  ) {
    throw new UsageError(
      `--runtime must be one of ${RUNTIMES.join(', ')}, doe, not "${runtimeFlag}"`
    );
  }
  const runtime = typeof runtimeFlag === 'string' ? runtimeFlag : runtimeSession(ctx.env).runtime;
  const sessionId = ctx.sessionId;
  if (sessionId === undefined) {
    throw new PreconditionError(
      `no session id, so recovery could not resume this session: pass --session <id> or set FLOW_SESSION_ID (Claude Code sets CLAUDE_CODE_SESSION_ID and Codex sets CODEX_THREAD_ID on their own; OpenCode sets none)`
    );
  }

  const { loaded, stages, adapter, store } = await setupWrite(ctx, ['getItem', 'applyWorkState']);
  if (loaded.paused !== null && !ctx.manual) {
    throw new PausedError(
      `flow is paused on this machine (${loaded.paused.file}); run /flow:resume, or pass --manual if a person is driving`
    );
  }
  // A misspelled `ownership.claimUnassigned: false` would fall back to `true`
  // and let flow claim unassigned work, so refuse before any tracker write.
  // After the pause, as in `flow drain`, so a paused machine still exits 7.
  const unknown = unknownClaimRefusal(loaded.ignoredKeys);
  if (unknown !== null) throw new PreconditionError(unknown);
  const { config } = loaded;
  if (config.identity.agent === 'auto') requireCapabilities(adapter, ['getCurrentUser']);
  const pid = await workerPid(ctx);
  const { worktreePath, branch } = await checkout(ctx);
  const account = ctx.args.flags.account;
  const dispatchedBy = ctx.args.flags['dispatched-by'];
  if (typeof dispatchedBy === 'string' && dispatchedBy.trim() === '') {
    throw new UsageError('--dispatched-by needs the session id of the chat that launched the run');
  }

  const { change, record } = await claimItem(
    ctx,
    { loaded, stages, adapter, store },
    {
      identifier,
      sessionId,
      workerPid: pid,
      worktreePath,
      branch,
      status: 'running',
      provenance: sessionProvenance(ctx, typeof launcher === 'string' ? launcher : undefined),
      ...(typeof account === 'string' ? { account } : {}),
      ...(typeof launcher === 'string' ? { host: launcher } : {}),
      ...(runtime === null ? {} : { runtime }),
      ...(typeof dispatchedBy === 'string' ? { dispatchedBy } : {}),
      ...(dorkosSession(ctx) === undefined ? {} : { dorkosSessionId: dorkosSession(ctx) }),
    }
  );
  const journalRuntime = (runtime ?? undefined) as Runtime | undefined;
  if (!ctx.dryRun) {
    recordEvent(ctx, { kind: 'claim', phase: 'claim', item: identifier }, journalRuntime);
  }
  return {
    runtime: journalRuntime,
    json: { ok: true, dryRun: ctx.dryRun, identifier, change, run: record },
    text: `${ctx.dryRun ? 'Would claim' : 'Claimed'} ${identifier} at stage ${record.stage} (${pid === NO_LOCAL_PROCESS ? 'worker: this DorkOS session' : `worker ${pid}`}, ${branch}).`,
  };
}
