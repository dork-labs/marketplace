/**
 * `flow status [<identifier>] [--strict]`: one screen of what the flow loop is
 * doing (spec `flow-cli-core` §6).
 *
 * It joins four sources and only reads:
 *
 * - `flow-state.json`, the run records (`flow-state-file.ts`);
 * - `.dork/flow/auto-run.json`, the `/flow auto` drain sentinel. An active
 *   sentinel is an orphan when its pid is not alive or it started more than
 *   24 hours ago (a pid can be recycled), the same rule the Stop hook reaps by;
 * - the pause (`paused.json`);
 * - the backlog: the tracker, or a saved `flow snapshot --json` with `--snapshot`;
 * - Health (DOR-3260): how fresh each of this project's flow schedules is and
 *   when each intake source was last read (`cli/health-read.ts`, which reads
 *   the schedules' run record from the DorkOS on this machine). Whatever it
 *   cannot read shows as unknown with why. `--no-health` skips it.
 *
 * Drift is where these disagree: a running run whose item is not started, a
 * claimed item with no run, a running run whose worker is gone (for a
 * `flow drain` run, its launcher reports the sessions instead, since a drain
 * worker has no long-lived pid), a run whose item closed, and any
 * `STATE-n` breach (`work-state.ts`) on an in-flight item. `--strict` exits 1
 * on any drift.
 *
 * A run that outlived its work (`run-ended.ts`: its item closed, its worker
 * is gone, or the DorkOS chat its drain waits on is gone) is listed under
 * `ended`, not in flight (DOR-2924, DOR-2706, DOR-2490); its
 * record stays until `flow release` clears it. A run whose item the backlog
 * leaves out (a real tracker's snapshot holds only open items) is checked
 * with one `getItem` through the adapter, only when a close would end it; a
 * read that fails or finds nothing is not a close.
 *
 * @module @dorkos/flow/cli/status
 */

import { lastReadLine, savedReadAt } from '../read-age.ts';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { findConfigRoots, pauseState } from '../config-files.ts';
import { loadConfig } from '../config-load.ts';
import { isTeamSource, readIntakeMarks, resolveIntakeSources, sourceKey } from '../intake.ts';
import { formatWhen } from '../question.ts';
import { withSetupNudge } from './setup-nudge.ts';
import { PreconditionError, TooManyLabelsError, TrackerError } from '../errors.ts';
import { currentArmRefusal, type FlowRun } from '../flow-run.ts';
import { openFlowStateFile } from '../flow-state-file.ts';
import { limitLine } from '../drain/handoff-exec.ts';
import {
  readLastPass,
  readLastPassSkips,
  unsupervisedLanes,
  type Unsupervised,
} from '../drain/last-pass.ts';
import { liveDrainPid } from '../drain/lock.ts';
import type { DrainWorkerHandle } from '../drain/state.ts';
import { realLauncher } from '../launchers/real.ts';
import { handleRuntime, HOST_NAMES } from '../launchers/types.ts';
import { runEnded, waitedOnSession, type RunEndReason } from '../run-ended.ts';
import { endsWithSignature } from '../signature-line.ts';
import { requireCapabilities } from '../tracker/load.ts';
import type { CodeAdapter, ItemComment, WorkItem } from '../tracker/types.ts';
import { AGENT_CLAIMED, stateCoherence } from '../work-state.ts';
import { loadProjectConfig, readSnapshotFile } from './backlog.ts';
import { unsignedBody } from './provenance.ts';
import { formatColumns } from './output.ts';
import type { VerbContext, VerbResult } from './context.ts';
import { readHealth, renderHealth, type Health } from './health-read.ts';
import { statusVersions, versionsLine } from './status-versions.ts';
import { readOrderViewsStatus } from '../order-views-status.ts';

/** The parked label. */
const AGENT_NEEDS_INPUT = 'agent/needs-input';

/** How long an active drain sentinel's pid is believed (the Stop hook's rule). */
const SENTINEL_STALE_MS = 24 * 60 * 60 * 1000;

/** The drain sentinel, relative to a checkout. */
const AUTO_RUN_RELATIVE_PATH = path.join('.dork', 'flow', 'auto-run.json');

/** How many recent comments to read for an item's parked question. */
const QUESTION_COMMENTS = 20;

/** The `/flow auto` drain as status reports it. */
export interface DrainStatus {
  /** Whether the sentinel says a drain is active. */
  active: boolean;
  /** Ready items the drain counted. */
  ready: number | null;
  /** Items behind the readiness gate. */
  shapeable: number | null;
  /** When the drain began. */
  startedAt: string | null;
  /** The drain owner's pid. */
  pid: number | null;
  /** The session the drain belongs to. */
  sessionId: string | null;
  /** Why an active sentinel is an orphan, or `null` when it is not one. */
  orphan: string | null;
  /** The sentinel file. */
  file: string;
}

/** One in-flight item: a run record, a claimed item, or both. */
export interface InFlightEntry {
  identifier: string;
  title: string | null;
  stateCategory: string | null;
  stage: string | null;
  status: string | null;
  worktree: string | null;
  branch: string | null;
  account: string | null;
  host: string | null;
  sessionId: string | null;
  workerPid: number | null;
  /** Whether the tracker item carries `agent/claimed`. */
  claimed: boolean;
  /** Why flow won't arm its PR at the commit that would merge, or `null`. */
  armRefused: { reason: string; detail: string } | null;
  /**
   * For a `flow drain` run: its phase, and what each session's launcher says it
   * is doing (`busy`, `idle`, `exited`, `limited`, `unknown`, `starting`, or
   * `gone` when its host answered that it no longer has it), or
   * `null` for no session. `null` for any other run.
   */
  drain: {
    phase: string;
    worker: string | null;
    reviewer: string | null;
    parkedReason: string | null;
    /** The run's usage-limit line (§5.5), e.g. "limited until Thu 09:00, waiting for approval to move to claude4"; `null` when not limited. */
    limit: string | null;
    /** Since when its session has waited on a person, once past the stall time (DOR-3263); `null` otherwise. */
    waitingSince: string | null;
  } | null;
}

/** A run that outlived its work: not in flight, its record kept until `flow release`. */
export interface EndedEntry extends InFlightEntry {
  /** Its item closed, its worker is gone, or its drain's DorkOS chat is gone. */
  reason: RunEndReason;
  /** For `session-gone`: whose chat is gone, the worker's or the reviewer's. */
  chat?: 'worker' | 'reviewer';
}

/** One parked item. */
export interface ParkedEntry {
  identifier: string;
  title: string;
  /** The last question the agent posted, when the item was read with comments. */
  question: { body: string; askedAt: string } | null;
}

/** The kinds of drift status reports. */
export type DriftKind =
  | 'run-not-started'
  | 'claimed-no-run'
  | 'worker-gone'
  | 'item-closed'
  | 'session-gone'
  | 'unsupervised'
  | 'drain-skipped'
  | 'state-breach';

/** One drift line. */
export interface DriftEntry {
  identifier: string;
  kind: DriftKind;
  /** The `STATE-n` check, for `state-breach`. */
  check?: string;
  /** A plain sentence naming what disagrees. */
  detail: string;
}

/** Whether a process with this pid is alive (EPERM means alive, owned by someone else). */
function pidAlive(pid: unknown): boolean | null {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** What a closed item looks like to `runEnded`: asks whether a close would end a run. */
const CLOSED = { stateCategory: 'completed' } as const;

/**
 * Read one item the backlog left out, through the adapter, loaded at most once.
 * Anything that goes wrong (no adapter, no `getItem`, an item the tracker
 * cannot find, a tracker that does not answer) is `undefined`: not a close.
 */
function lazyItemReader(ctx: VerbContext): (identifier: string) => Promise<WorkItem | undefined> {
  let adapter: Promise<CodeAdapter | null> | undefined;
  let reads = 0;
  const cache = ctx.args.flags['panel-cache'];
  return async (identifier) => {
    adapter ??= ctx.adapter().then(
      (loaded) => (loaded.capabilities.includes('getItem') ? loaded : null),
      () => null
    );
    const loaded = await adapter;
    if (loaded === null) return undefined;
    try {
      if (typeof cache === 'string') {
        if (!loaded.getPanelItem || reads++ >= 10) return undefined;
        return await loaded.getPanelItem(path.resolve(ctx.cwd, cache), identifier);
      }
      return await loaded.getItem(identifier);
    } catch (error) {
      if (typeof cache === 'string' && error instanceof TrackerError) throw error;
      return undefined;
    }
  };
}

/** The drift line for a run that ended. */
function endedDetail(run: FlowRun, reason: RunEndReason, item: WorkItem | undefined): string {
  const back = `flow release ${run.identifier} clears the run and returns the item to the ready queue`;
  if (reason === 'item-closed') {
    return `has a run, but its item is ${String(item?.stateCategory)}; flow release ${run.identifier} clears the run`;
  }
  if (reason === 'session-gone') {
    return `has a drain run, but DorkOS answered that it no longer has the chat the drain waits on; if that stays true, ${back}`;
  }
  return `has a running run, but its worker (pid ${run.workerPid}) is gone; ${back}`;
}

/** Read the drain sentinel from the first checkout that has one. */
function readDrain(checkouts: readonly string[], now: Date): DrainStatus | null {
  for (const checkout of checkouts) {
    const file = path.join(checkout, AUTO_RUN_RELATIVE_PATH);
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    let value: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        value = parsed as Record<string, unknown>;
      }
    } catch {
      value = {};
    }
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    const active = value.active === true;
    const pid = num(value.pid);
    const startedAt = str(value.startedAt);
    let orphan: string | null = null;
    if (active) {
      const started = startedAt === null ? Number.NaN : Date.parse(startedAt);
      if (pidAlive(pid) === false) {
        orphan = `stale drain sentinel (pid ${pid} gone); the next Stop in that repo reaps it`;
      } else if (Number.isFinite(started) && now.getTime() - started > SENTINEL_STALE_MS) {
        orphan = `stale drain sentinel (started ${startedAt}, over 24 hours ago); the next Stop in that repo reaps it`;
      }
    }
    return {
      active,
      ready: num(value.ready),
      shapeable: num(value.shapeable),
      startedAt,
      pid,
      sessionId: str(value.sessionId),
      orphan,
      file,
    };
  }
  return null;
}

/**
 * The last comment the agent posted (from its account, ending in a
 * provenance line of either version that parses), or `null`. Anyone can copy
 * the line, so the author is checked too: a guest's signed comment is never
 * shown as the agent's question (DOR-3677).
 */
function lastQuestion(
  comments: readonly ItemComment[] | undefined,
  agentId: string
): ParkedEntry['question'] {
  const signed = (comments ?? []).filter(
    (comment) =>
      comment.author !== '' && comment.author === agentId && endsWithSignature(comment.body)
  );
  const last = signed.at(-1);
  if (last === undefined) return null;
  return { body: unsignedBody(last.body).trim(), askedAt: last.createdAt };
}

/**
 * The agent's tracker account: `identity.agent` when the config names one,
 * else the adapter's signed-in account. `''` (no question shown, rather than a
 * guess) when neither can be read.
 */
async function agentAccount(ctx: VerbContext, adapter: CodeAdapter): Promise<string> {
  try {
    const configured = loadProjectConfig(ctx).loaded.config.identity.agent;
    if (configured !== 'auto') return configured;
  } catch {
    // No readable config: fall back to the signed-in account, as `"auto"` does.
  }
  if (!adapter.capabilities.includes('getCurrentUser') || !adapter.getCurrentUser) return '';
  return (await adapter.getCurrentUser().catch(() => ({ id: '' }))).id;
}

/**
 * Run `flow status`.
 *
 * @param ctx - The invocation and the injected world.
 * @returns The pane; exit 1 with `--strict` when there is drift.
 */
export async function run(ctx: VerbContext): Promise<VerbResult> {
  const [focus] = ctx.args.positionals;
  const strict = ctx.args.flags.strict === true;
  const now = ctx.now();

  const roots = findConfigRoots(ctx.projectDir, ctx.flowRoot);
  const pause = pauseState(roots, now);
  const store = openFlowStateFile(ctx.projectDir);
  const mainCheckout = path.dirname(path.dirname(path.dirname(store.path)));
  const drain = readDrain([...new Set([roots.checkout, mainCheckout])], now);

  let runs: FlowRun[] = Object.values(store.read());
  let items: WorkItem[];
  let display: { approximate: true; lastReadAt: string | null } | undefined;
  let question: ParkedEntry['question'] = null;
  /** Items flow could not read for their labels: no drift is guessed about them. */
  const unreadable = new Set<string>();
  if (ctx.snapshotPath !== undefined) {
    const snapshot = readSnapshotFile(ctx.snapshotPath, true);
    if (snapshot.panelOnly)
      display = { approximate: true, lastReadAt: savedReadAt(snapshot.fetchedAt) };
    items = snapshot.items;
    if (focus !== undefined) items = items.filter((item) => item.identifier === focus);
  } else if (focus !== undefined) {
    const adapter = await ctx.adapter();
    requireCapabilities(adapter, ['getItem']);
    // An item with more labels than flow can read throws here too (DOR-3809).
    // Say so, and still show what the run store knows, the drain's skip among it.
    const item = await adapter
      .getItem(focus, { comments: QUESTION_COMMENTS })
      .catch((error: unknown) => {
        if (!(error instanceof TooManyLabelsError)) throw error;
        ctx.warn(error.message);
        unreadable.add(focus);
        return null;
      });
    if (item === null) {
      items = [];
    } else {
      const agentId = await agentAccount(ctx, adapter);
      question = lastQuestion(item.comments, agentId);
      items = [item];
    }
  } else {
    const adapter = await ctx.adapter();
    requireCapabilities(adapter, ['getBacklogSnapshot']);
    items = (await adapter.getBacklogSnapshot()).items;
  }
  if (focus !== undefined) {
    runs = runs.filter((run) => run.identifier === focus || run.issueId === focus);
    if (items.length === 0 && runs.length === 0 && !unreadable.has(focus)) {
      throw new PreconditionError(`${focus} is not in the backlog and has no run record.`);
    }
  }

  const byIdentifier = new Map(items.map((item) => [item.identifier, item]));
  const runFor = (item: WorkItem) =>
    runs.find((run) => run.identifier === item.identifier || run.issueId === item.id);
  const labels = (item: WorkItem | undefined) => (Array.isArray(item?.labels) ? item.labels : []);

  const inFlight: InFlightEntry[] = [];
  const ended: EndedEntry[] = [];
  const drift: DriftEntry[] = [];
  const seen = new Set<string>();
  const outside = lazyItemReader(ctx);

  for (const run of runs) {
    if (run.status === 'complete') continue;
    const item = byIdentifier.get(run.identifier) ?? items.find((i) => i.id === run.issueId);
    seen.add(item?.identifier ?? run.identifier);
    // Ask the tracker about an item the backlog left out only when its close
    // would end the run.
    const closedState =
      item ??
      (runEnded(run, CLOSED, pidAlive) === null ? undefined : await outside(run.identifier));
    const sessions = await drainSessions(ctx, run);
    const reason = runEnded(run, closedState, pidAlive, sessions ?? undefined);
    const row = entry(run.identifier, item ?? closedState, run, sessions);
    if (reason !== null) {
      const chat = reason === 'session-gone' ? waitedOnSession({ ...run.drain }) : null;
      ended.push({ ...row, reason, ...(chat === null ? {} : { chat }) });
      drift.push({
        identifier: run.identifier,
        kind: reason,
        detail: endedDetail(run, reason, closedState),
      });
      continue;
    }
    inFlight.push(row);
    if (run.status === 'running' && !unreadable.has(run.identifier)) {
      if (item?.stateCategory !== 'started') {
        drift.push({
          identifier: run.identifier,
          kind: 'run-not-started',
          detail:
            item === undefined
              ? 'has a running run, but the item is not open in the backlog'
              : `has a running run, but the item is ${item.stateCategory}, not started`,
        });
      }
    }
  }
  for (const item of items) {
    if (!labels(item).includes(AGENT_CLAIMED) || seen.has(item.identifier)) continue;
    seen.add(item.identifier);
    inFlight.push(entry(item.identifier, item, undefined, null));
    if (runFor(item) === undefined) {
      drift.push({
        identifier: item.identifier,
        kind: 'claimed-no-run',
        detail: `carries ${AGENT_CLAIMED}, but this machine has no run for it`,
      });
    }
  }
  for (const flight of inFlight) {
    const item = byIdentifier.get(flight.identifier);
    if (item === undefined) continue;
    for (const violation of stateCoherence(item)) {
      drift.push({
        identifier: flight.identifier,
        kind: 'state-breach',
        check: violation.check,
        detail: `${violation.check}: ${violation.detail}`,
      });
    }
  }

  // Drain lanes nothing watches (DOR-3263): no live drain, no recent pass.
  // A pause stops the drain's passes on purpose, and the pane says so.
  const unsupervised =
    pause !== null
      ? null
      : unsupervisedLanes({
          runs: Object.fromEntries(
            runs
              .filter((r) => !ended.some((e) => e.identifier === r.identifier))
              .map((r) => [r.issueId, r])
          ),
          livePid: liveDrainPid(mainCheckout, (pid) => pidAlive(pid) !== false),
          lastPassAt: readLastPass(mainCheckout),
          now,
          stallAfterMs: stallAfterMs(ctx, roots),
        });
  for (const identifier of unsupervised?.identifiers ?? []) {
    drift.push({
      identifier,
      kind: 'unsupervised',
      detail: 'is a drain lane, but no flow drain has looked at it lately; flow drain picks it up',
    });
  }

  // A run the last drain pass skipped because something threw (DOR-3809): the
  // pass only warned, so without this nobody sees it skipped every pass.
  const lastPassAt = readLastPass(mainCheckout);
  for (const skip of readLastPassSkips(mainCheckout)) {
    if (focus !== undefined && skip.identifier !== focus) continue;
    if (!inFlight.some((flight) => flight.identifier === skip.identifier)) continue;
    drift.push({
      identifier: skip.identifier,
      kind: 'drain-skipped',
      detail: `was skipped by the last drain pass${lastPassAt === null ? '' : ` (${formatWhen(lastPassAt)})`}, and will be until this is fixed: ${skip.reason}`,
    });
  }

  const parked: ParkedEntry[] = items
    .filter((item) => labels(item).includes(AGENT_NEEDS_INPUT))
    .map((item) => ({
      identifier: item.identifier,
      title: item.title,
      question: focus === item.identifier ? question : null,
    }));

  const paused =
    pause === null ? null : { since: pause.pausedAt, until: pause.until, file: pause.file };
  // Health is about the loop, not one item: a focused status skips it.
  const health =
    ctx.args.flags['no-health'] === true || focus !== undefined
      ? null
      : await healthFor(ctx, roots, now);
  // `ok` matches the exit code: false only when --strict found drift.
  const failed = strict && drift.length > 0;
  const versions = statusVersions(ctx.flowRoot, ctx.env, ctx.io.osHome);
  return withSetupNudge(
    ctx,
    {
      exitCode: failed ? 1 : 0,
      json: {
        ...display,
        ok: !failed,
        paused,
        drain,
        inFlight,
        ended,
        parked,
        drift,
        health,
        unsupervised,
        versions,
      },
      text: [
        display ? lastReadLine(display.lastReadAt, now, 'cli') : null,
        versionsLine(versions),
        render({ paused, drain, inFlight, ended, parked, drift, health, unsupervised }, now),
      ]
        .filter(Boolean)
        .join('\n'),
    },
    roots
  );
}

/** `drain.stallAfterMinutes` in ms; the default when the config cannot be read. */
function stallAfterMs(ctx: VerbContext, roots: ReturnType<typeof findConfigRoots>): number {
  try {
    return loadConfig(roots, ctx.env).config.drain.stallAfterMinutes * 60_000;
  } catch {
    return 60 * 60_000;
  }
}

/**
 * The Health block. The intake sources and tracker come from the project's
 * config; a config that cannot be read leaves the plain tracker intake.
 */
async function healthFor(
  ctx: VerbContext,
  roots: ReturnType<typeof findConfigRoots>,
  now: Date
): Promise<Health> {
  let intake: { id: string; name?: string; lastReadAt?: string; untracked?: boolean }[] = [];
  let tracker = 'tracker';
  try {
    const { config } = loadConfig(roots, ctx.env);
    tracker = config.tracker;
    const marks = readIntakeMarks(roots.mainCheckout ?? roots.checkout);
    intake = resolveIntakeSources(config).map((source) => ({
      id: source.kind === 'tracker' ? source.id : source.repo,
      ...(source.name === undefined ? {} : { name: source.name }),
      lastReadAt: marks.sources[sourceKey(source)]?.lastReadAt,
      ...(source.kind === 'tracker' && !isTeamSource(config, source) ? { untracked: true } : {}),
    }));
  } catch {
    // The rest of status reports a config problem; Health shows the plain intake.
  }
  const health = await readHealth({
    roots: [roots.checkout, ...(roots.mainCheckout === null ? [] : [roots.mainCheckout])],
    env: ctx.env,
    fetchImpl: ctx.io.fetch,
    now,
    intake,
    tracker,
  });
  return { ...health, orderViews: readOrderViewsStatus(roots.mainCheckout ?? roots.checkout) };
}

/** One in-flight entry from a run record and/or a tracker item. */
function entry(
  identifier: string,
  item: WorkItem | undefined,
  run: FlowRun | undefined,
  drain: InFlightEntry['drain']
): InFlightEntry {
  const refused = run === undefined ? null : currentArmRefusal(run);
  return {
    identifier,
    title: item?.title ?? null,
    stateCategory: item?.stateCategory ?? null,
    stage: run?.stage ?? null,
    status: run?.status ?? null,
    worktree: run?.worktreePath ?? null,
    branch: run?.branch ?? null,
    account: run?.account ?? null,
    host: run?.host ?? null,
    sessionId: run?.sessionId ?? null,
    workerPid: run?.workerPid ?? null,
    claimed: Array.isArray(item?.labels) && item.labels.includes(AGENT_CLAIMED),
    armRefused: refused === null ? null : { reason: refused.reason, detail: refused.detail },
    drain,
  };
}

/** What one stored drain handle's launcher says it is doing. */
async function sessionState(
  ctx: VerbContext,
  handle: DrainWorkerHandle | null
): Promise<string | null> {
  if (handle === null) return null;
  if (handle.pending) return 'starting';
  if (!(HOST_NAMES as readonly string[]).includes(handle.host)) return 'unknown';
  try {
    const launcher =
      ctx.createLauncher?.(handle.host) ?? realLauncher(handle.host, ctx.env, ctx.io.osHome);
    const { pending: _pending, pendingSince: _since, ...rest } = handle;
    const state = await launcher.state({ ...rest, runtime: handleRuntime(handle) });
    // DorkOS answered that it has no such chat: said apart from not answering.
    return state.kind === 'unknown' && state.gone === true ? 'gone' : state.kind;
  } catch {
    return 'unknown';
  }
}

/** A drain run's phase and its sessions' states; `null` for a run without a drain. */
async function drainSessions(ctx: VerbContext, run: FlowRun): Promise<InFlightEntry['drain']> {
  const drain = run.drain;
  if (drain === undefined || drain.v !== 1) return null;
  return {
    phase: drain.phase,
    worker: await sessionState(ctx, drain.worker ?? null),
    reviewer: await sessionState(ctx, drain.reviewer ?? null),
    parkedReason: drain.parkedReason ?? null,
    limit: limitLine(run.limit, drain.wakeAfter ?? null),
    waitingSince: drain.waitingSince ?? null,
  };
}

/** How long ago an ISO time was, in plain words. */
function ago(iso: string, now: Date): string {
  const ms = now.getTime() - Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}

/** The human pane. */
function render(
  pane: {
    paused: { since: string | null; until: string | null } | null;
    drain: DrainStatus | null;
    inFlight: InFlightEntry[];
    ended: EndedEntry[];
    parked: ParkedEntry[];
    drift: DriftEntry[];
    health: Health | null;
    unsupervised: Unsupervised | null;
  },
  now: Date
): string {
  const sections: string[] = [];
  if (pane.paused !== null) {
    const { since, until } = pane.paused;
    sections.push(
      until !== null
        ? `Paused until ${formatWhen(until)}: scheduled ticks, /flow continue and /flow auto stop at their first step until then, and start again on their own after; /flow:resume lifts it sooner.`
        : `Paused since ${since ?? 'an unknown time'}: scheduled ticks, /flow continue and /flow auto stop at their first step; /flow:resume lifts it.`
    );
  }
  const drain = pane.drain;
  if (drain !== null && drain.active) {
    sections.push(
      drain.orphan !== null
        ? `Drain: ${drain.orphan}.`
        : `Drain: live, ${drain.ready ?? '?'} ready, ${drain.shapeable ?? '?'} behind the readiness gate (pid ${drain.pid ?? '?'}, started ${drain.startedAt ?? '?'}).`
    );
  }
  if (pane.inFlight.length > 0) {
    const rows = pane.inFlight.map((f) => [
      `  ${f.identifier}`,
      f.title ?? '(not in the backlog)',
      f.stage ?? '-',
      `${
        f.drain !== null
          ? `drain ${f.drain.phase}${f.drain.worker ? `, worker ${f.drain.worker}` : ''}${f.drain.reviewer ? `, reviewer ${f.drain.reviewer}` : ''}${f.drain.limit ? `; ${f.drain.limit}` : ''}${f.drain.waitingSince ? `; waiting on a person since ${ago(f.drain.waitingSince, now)}` : ''}`
          : (f.status ?? (f.claimed ? 'claimed, no run' : '-'))
      }${f.armRefused !== null ? `; not armed: ${f.armRefused.detail}` : ''}`,
      f.account ?? '-',
      f.host ?? '-',
      [f.worktree, f.branch].filter(Boolean).join(' @ ') || '-',
    ]);
    sections.push(
      `In flight:\n${formatColumns([['  ITEM', 'TITLE', 'STAGE', 'STATUS', 'ACCOUNT', 'HOST', 'WORKTREE @ BRANCH'], ...rows])}`
    );
  }
  if (pane.unsupervised !== null) {
    const { identifiers, lastPassAt } = pane.unsupervised;
    const last =
      lastPassAt === null
        ? 'no flow drain pass is on record'
        : `the last flow drain pass ran ${ago(lastPassAt, now)}`;
    sections.push(
      `No supervisor: ${identifiers.join(', ')} ${identifiers.length === 1 ? 'is a drain lane' : 'are drain lanes'} with no flow drain watching, and ${last}. Nothing notices if ${identifiers.length === 1 ? 'it goes' : 'they go'} quiet; run flow drain (or check its schedule) to pick ${identifiers.length === 1 ? 'it' : 'them'} up.`
    );
  }
  if (pane.ended.length > 0) {
    const lines = pane.ended.map((e) => {
      const why =
        e.reason === 'item-closed'
          ? `its item is ${e.stateCategory ?? 'closed'}`
          : e.reason === 'session-gone'
            ? 'DorkOS answered that the chat its drain waits on is gone'
            : `its worker (pid ${e.workerPid ?? '?'}) is gone`;
      const release =
        e.reason === 'item-closed'
          ? 'clears it'
          : 'clears it and returns the item to the ready queue';
      const when = e.reason === 'session-gone' ? 'if that stays true, ' : '';
      return `  ${e.identifier} - ${e.title ?? '(not in the backlog)'}: ${why}; ${when}flow release ${e.identifier} ${release}.`;
    });
    sections.push(`Ended, not cleared:\n${lines.join('\n')}`);
  }
  if (pane.parked.length > 0) {
    const lines = pane.parked.map((p) => {
      const head = `  ${p.identifier} - ${p.title}`;
      return p.question === null
        ? head
        : `${head}\n    asked ${ago(p.question.askedAt, now)}: ${p.question.body}`;
    });
    sections.push(`Parked:\n${lines.join('\n')}`);
  }
  if (pane.drift.length > 0) {
    sections.push(`Drift:\n${pane.drift.map((d) => `  ${d.identifier} ${d.detail}`).join('\n')}`);
  }
  if (pane.inFlight.length === 0 && pane.parked.length === 0 && !(drain?.active ?? false)) {
    sections.push('Nothing is in flight and no drain is live.');
  }
  if (pane.health !== null) sections.push(renderHealth(pane.health));
  return sections.join('\n\n');
}
