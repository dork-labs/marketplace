/**
 * `flow drain [--parallel N] [--host auto|cli|cmux|dorkos] [--items <id,...>]
 * [--project <dir>] [--permission-mode <mode>] [--tick] [--manual] [--dry-run]`
 * (spec `flow-handoff-dispatch` §4.1): carry several ready items at once, one
 * worker per item on its own account and worktree, each push reviewed by a
 * separate session before any pull request opens.
 *
 * - `--parallel` defaults to `drain.parallel`; 0 with no flag exits 2.
 * - `--tick` runs one pass and exits (what a scheduler runs). Without it the
 *   verb passes every `drain.pollSeconds` until no run is active and nothing is
 *   eligible, or until SIGINT, which leaves every session running for the next
 *   `flow drain` to adopt.
 * - One supervisor per project: `<main checkout>/.dork/flow/drain.lock` (exit 5
 *   while a live drain holds it). `--tick` holds it for its pass only.
 * - Paused exits 7 unless `--manual`. `--dry-run` prints what a pass would do
 *   and writes nothing, not even the lock.
 * - The host is resolved once per runtime and printed with its reason on stderr.
 *
 * The pass itself is `scripts/drain/runner.ts`; this module wires it to the
 * project's config, the code adapter, the forge and the launchers.
 *
 * @module @dorkos/flow/cli/drain
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { chooseAccount, rankAccounts } from '../drain/account-rank.ts';
import { writeLastPass } from '../drain/last-pass.ts';
import {
  answerPointer,
  readAnswer,
  unreadCommentsWarning,
  untrustedReplyWarning,
} from '../drain/answer.ts';
import type { RunQuestion } from '../flow-run.ts';
import {
  belongsToPark,
  checkBrief,
  droppedAnswerWarning,
  parkedAnswer,
  personOnly,
  pickComment,
  recordedAnswerPointer,
  recordedAnswerStands,
} from '../question.ts';
import {
  claimAnswer,
  claimCheck,
  clearQuestion,
  recordChecker,
  releaseAnswer,
  releaseCheck,
} from './question-write.ts';
import { tokenHash } from './report.ts';
import { acquireDrainLock } from '../drain/lock.ts';
import {
  findMintedSession,
  runPass,
  type HandoffStep,
  type PassDeps,
  type PassEvent,
  type PlannedAccount,
} from '../drain/runner.ts';
import { ingestStreamLog } from '../drain/stream-log.ts';
import { ConfigError, FlowError, PausedError, PreconditionError, UsageError } from '../errors.ts';
import { unknownDrainRefusal } from '../unknown-keys.ts';
import { removeWorktree, workspacesDir } from '../drain/worktree.ts';
import {
  loadAccounts,
  loadFleetPolicy,
  parseOriginRepo,
  resolveAccountRef,
  resolveDorkHome,
} from '../fleet/accounts.ts';
import { isRuntimeSlug } from '../fleet/usage-ledger.ts';
import { openFlowStateFile, resolveMainCheckout, sameExceptStamp } from '../flow-state-file.ts';
import { forgeTargetFor } from '../forge/types.ts';
import { dorkosBaseUrl } from '../launchers/dorkos.ts';
import { classifyOwnership } from '../identity.ts';
import { realLauncher } from '../launchers/real.ts';
import { hostPreference, resolveHost } from '../launchers/resolve.ts';
import { DEFAULT_START_TIMEOUT_MS, launchAccountFor, sessionHome } from '../launchers/common.ts';
import {
  HOST_NAMES,
  LaunchError,
  type HostName,
  type LaunchAccount,
  type LaunchPermissionMode,
  type Launcher,
  type ProbeResult,
  type RuntimeName,
} from '../launchers/types.ts';
import { AGENT_CLAIMED, AGENT_NEEDS_INPUT, projectionFor } from '../work-state.ts';
import { loadProjectConfig } from './backlog.ts';
import { rewriteOrderAfterClaim } from './order-views.ts';
import { guardLaunch, launchPermissionMode } from './launch-mode.ts';
import { claimItem } from './claim.ts';
import type { VerbContext, VerbResult } from './context.ts';
import { handoffWiring } from './handoff-wiring.ts';
import {
  checkSquash,
  describeOutcome,
  securityReviewerFor,
  signer,
  squashSettled,
} from './squash-check.ts';
import {
  gatherAssignmentInput,
  liveCounts,
  makeReadyLine,
  noAccountMessage,
  planNext,
  restartRank,
  type NextConfig,
} from './next.ts';
import { alreadyPosted } from './own-comment.ts';
import { signBody, trackerVisibility } from './provenance.ts';
import { renderSweep, sweepOpenPrs, type SweepResult } from './sweep.ts';
import { releaseItem } from './release.ts';
import { journalUsage } from './usage-journal.ts';
import { staleUsageRefresher } from './usage-refresh.ts';
import { stopInForce, type AutonomyRead } from '../autonomy.ts';
import { retireChecker } from './checker.ts';
import { runtimeSession } from './session-id.ts';
import { applyAndVerify, isOpenItem, sessionProvenance, setupWrite } from './work-write.ts';

/** The permission modes a drain session may start in. */
const PERMISSION_MODES: readonly LaunchPermissionMode[] = [
  'default',
  'acceptEdits',
  'bypassPermissions',
];

/** How many recent comments are checked before a park posts its reason. */
const RECENT_COMMENTS = 10;

/** The adapter methods a drain calls. */
const CAPABILITIES = ['getItem', 'applyWorkState', 'comment', 'getBacklogSnapshot'] as const;

/** Options the tests (and only the tests) pass to {@link drain}. */
export interface DrainOptions {
  /** The handoff reducer (default: the real one, `handoffWiring(...).step`). */
  handoffStep?: HandoffStep;
  /** Mint session ids. */
  mintId?: () => string;
  /** Mint reviewer tokens. */
  mintToken?: () => string;
  /** Look for a session a stopped pass started (default: this machine's files, or DorkOS). */
  findSession?: PassDeps['findSession'];
}

/**
 * A detached worktree of `branch` (else `HEAD`) at `target`, for a session that
 * must not work in the worker's tree. Reuses one that exists.
 *
 * @param ctx - The verb's context.
 * @param mainCheckout - The project's main checkout.
 * @param branch - The run's branch.
 * @param target - Where to put it.
 * @throws {PreconditionError} When git cannot add it.
 */
async function addDetachedWorktree(
  ctx: VerbContext,
  mainCheckout: string,
  branch: string,
  target: string
): Promise<void> {
  if (existsSync(target)) return;
  mkdirSync(path.dirname(target), { recursive: true });
  for (const ref of [branch, 'HEAD']) {
    const result = await ctx.runProcess('git', ['worktree', 'add', '-q', '--detach', target, ref], {
      cwd: mainCheckout,
    });
    if (result.code === 0) return;
  }
  throw new PreconditionError(`could not add a worktree at ${target} for the pick check`);
}

/**
 * Whether the project's dial says Ask me first for "Retry and fix problems".
 * With no copy of the dial at all, flow fixes failing checks as it always has.
 *
 * @param read - What reading the dial found (`null`: not read).
 * @returns `true` when the drain must park on red checks instead of fixing them.
 */
export function asksBeforeFixing(read: AutonomyRead | null): boolean {
  return read !== null && stopInForce(read, 'retry') === 'ask';
}

/**
 * The tracker half of a park (shared with `flow handoff`): one signed comment
 * naming the reason, then the needs-input projection.
 *
 * @param ctx - The verb's context.
 * @param setup - The write setup (adapter and stages).
 * @param config - The project config.
 * @returns The park function.
 */
export function parker(
  ctx: VerbContext,
  setup: Awaited<ReturnType<typeof setupWrite>>,
  config: NextConfig
): PassDeps['park'] {
  const { adapter, stages } = setup;
  return async (identifier, reason) => {
    const item = await adapter.getItem(identifier, { comments: RECENT_COMMENTS });
    const body = signBody(
      `flow drain parked this item: ${reason}. Reply to this comment to resume the work.`,
      config.identity.marker,
      sessionProvenance(ctx, undefined),
      trackerVisibility(adapter)
    );
    // Skip only a retry of this same park: the identical comment is still the
    // item's latest. After anyone has replied, a new park posts a new comment,
    // which is what findAnswer anchors the next answer on.
    const posted = await alreadyPosted(adapter, config.identity, item.comments, body, 'latest');
    if (!posted) await adapter.comment(item, body);
    await applyAndVerify(adapter, item, projectionFor({ type: 'needs-input' }, { stages }));
  };
}

/**
 * Look for a session a stopped pass or mover started (shared with `flow
 * handoff`): this machine's files for cli and cmux, `GET /api/sessions/<id>`
 * for DorkOS.
 *
 * @param ctx - The verb's context.
 * @param dorkHome - The resolved DorkOS home.
 * @returns The finder.
 */
export function sessionFinder(ctx: VerbContext, dorkHome: string): PassDeps['findSession'] {
  /** The launch account a session probe names (`null`: `default`), from the shared resolver. */
  const probeLaunchAccount = (runtime: RuntimeName, id: string | null): LaunchAccount | null => {
    if (runtime === 'doe') return null;
    const { accounts } = loadAccounts(dorkHome, { home: ctx.io.osHome });
    const found = resolveAccountRef(accounts, runtime, id ?? 'default');
    return found === null || found.path === null ? null : launchAccountFor(found);
  };
  return (probe) => {
    const configDir =
      probe.configDir ??
      sessionHome(
        probe.runtime ?? 'claude-code',
        // A handle with no account bills `default`, which is machine-wide
        // (rev 6d): its folder, never the supervisor's own environment.
        probeLaunchAccount(probe.runtime ?? 'claude-code', probe.account),
        ctx.env,
        ctx.io.osHome
      ) ??
      undefined;
    return findMintedSession(
      { ...probe, ...(configDir === undefined ? {} : { configDir }) },
      { dorkosUrl: dorkosBaseUrl(ctx.env), fetch: ctx.io.fetch }
    );
  };
}

/** A string flag's value, if given. */
function flag(ctx: VerbContext, name: string): string | undefined {
  const value = ctx.args.flags[name];
  return typeof value === 'string' ? value : undefined;
}

/** `--parallel`, or the configured default; 0 with no flag is a usage error. */
function parallelOf(ctx: VerbContext, configured: number): number {
  const given = flag(ctx, 'parallel');
  if (given === undefined) {
    if (configured < 1) throw new UsageError('set --parallel or drain.parallel');
    return configured;
  }
  if (!/^\d+$/.test(given) || Number(given) < 1) {
    throw new UsageError(`--parallel must be a whole number of at least 1, not "${given}"`);
  }
  return Number(given);
}

/** The human line for one event. */
function line(event: PassEvent): string {
  const where = [event.account, event.host].filter(Boolean).join(', ');
  return `${event.identifier} ${event.event}${where ? ` [${where}]` : ''}`;
}

/**
 * Run `flow drain`, with test seams.
 *
 * @param ctx - The verb's context.
 * @param options - Test-only seams.
 * @returns Every run event of every pass.
 */
export async function drain(ctx: VerbContext, options: DrainOptions = {}): Promise<VerbResult> {
  const project = loadProjectConfig(ctx);
  const { config, paused } = project.loaded;
  if (paused !== null && !ctx.manual) {
    project.flushWarnings();
    throw new PausedError(
      `flow is paused${paused.until ? ` until ${paused.until}` : paused.pausedAt ? ` (since ${paused.pausedAt})` : ''}; /flow:resume lifts it${paused.until ? ' sooner' : ''}, or pass --manual when a person is driving`
    );
  }
  // A key directly in `drain` this flow does not know may misspell a limit
  // (`permisionMode`), which would leave the drain looser than meant.
  const unknown = unknownDrainRefusal(project.loaded.ignoredKeys);
  if (unknown !== null) {
    project.flushWarnings();
    throw new PreconditionError(unknown);
  }
  guardLaunch(ctx, project.loaded.files, project.loaded.ignoredKeys);
  const parallel = parallelOf(ctx, config.drain.parallel);
  const pref = hostPreference(flag(ctx, 'host'), config.drain.host);
  const modeFlag = flag(ctx, 'permission-mode');
  if (modeFlag !== undefined && !(PERMISSION_MODES as readonly string[]).includes(modeFlag)) {
    throw new UsageError(
      `--permission-mode must be one of ${PERMISSION_MODES.join(', ')}, not "${modeFlag}"`
    );
  }
  // The flag may lower the configured mode, never raise it: commands run
  // `flow <verb>` without asking, so a steered agent must not be able to start
  // sessions with more power than the project's settings give them.
  const configured = config.drain.permissionMode as LaunchPermissionMode;
  if (
    modeFlag !== undefined &&
    PERMISSION_MODES.indexOf(modeFlag as LaunchPermissionMode) >
      PERMISSION_MODES.indexOf(configured)
  ) {
    throw new UsageError(
      `--permission-mode ${modeFlag} is above drain.permissionMode (${configured}); a person raises it in the project's flow settings, never by flag`
    );
  }
  const permissionMode = launchPermissionMode(ctx, project.loaded.files, modeFlag ?? configured);
  const items = flag(ctx, 'items')
    ?.split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
  const tick = ctx.args.flags.tick === true;
  /** What slot filling said this pass about landing and the open-PR cap. */
  const planNotes: string[] = [];

  const mainCheckout = resolveMainCheckout(ctx.projectDir);
  /** Whether this pass claimed anything, so the views are rewritten after it. */
  let claimedThisPass = false;
  const dorkHome = resolveDorkHome({ ...ctx.env }, ctx.io.osHome);
  const origin = await ctx.runProcess('git', ['remote', 'get-url', 'origin'], {
    cwd: mainCheckout,
  });
  if (origin.code !== 0 || origin.stdout.trim() === '') {
    throw new ConfigError(`${mainCheckout} has no origin remote; flow drain pushes branches there`);
  }
  const forge = ctx.forge(forgeTargetFor(origin.stdout.trim(), ctx.env));
  const repo = parseOriginRepo(origin.stdout);
  const repoName = repo?.split('/').pop() ?? path.basename(mainCheckout);

  const setup = await setupWrite(ctx, CAPABILITIES);
  const { adapter, store, stages } = setup;
  /** The chat running this drain: every run it starts records it as `dispatchedBy`. */
  const launchedBy = runtimeSession(ctx.env).sessionId;
  let agent: string | undefined;
  /** The agent's account id, resolved once (`identity.agent`, or the tracker's current user for `auto`). */
  const agentId = async (): Promise<string> =>
    (agent ??=
      config.identity.agent === 'auto'
        ? (await adapter.getCurrentUser()).id
        : config.identity.agent);

  const launchers = new Map<HostName, Launcher>();
  const launcher = (host: HostName): Launcher => {
    let made = launchers.get(host);
    if (made === undefined) {
      made = ctx.createLauncher?.(host) ?? realLauncher(host, ctx.env, ctx.io.osHome);
      launchers.set(host, made);
    }
    return made;
  };

  // The host, resolved once per runtime (probing only the hosts that can run
  // it), and printed once with its reason.
  const hosts = new Map<RuntimeName, HostName>();
  const hostFor = async (runtime: RuntimeName): Promise<HostName> => {
    let host = hosts.get(runtime);
    if (host === undefined) {
      const results = {} as Record<HostName, ProbeResult>;
      for (const name of HOST_NAMES) {
        const made = launcher(name);
        const support = made.supports(runtime);
        results[name] = support.ok ? await made.probe(runtime) : support;
      }
      const choice = resolveHost(pref, ctx.env, results, runtime);
      ctx.stderr.write(`flow drain: ${runtime} sessions run on ${choice.host} (${choice.why}).\n`);
      host = choice.host;
      hosts.set(runtime, host);
    }
    return host;
  };
  // Resolve the first runtime now, so a missing host fails before anything is claimed.
  const runtimes = loadFleetPolicy(
    dorkHome,
    loadAccounts(dorkHome, { home: ctx.io.osHome }).accounts
  ).runtimes;
  await hostFor((runtimes[0] ?? 'claude-code') as RuntimeName);

  const model = (tier: 'implementation' | 'review'): string | null =>
    config.models.bindings[config.models.tiers[tier]] ?? null;
  const flowCommand = `node --experimental-strip-types ${path.join(ctx.flowRoot, 'scripts', 'flow.ts')}`;

  const plannedAccount = (
    accounts: Awaited<ReturnType<typeof gatherAssignmentInput>>['accounts'],
    ref: { runtime: string; id: string }
  ): PlannedAccount | null => {
    const found = accounts.find((a) => a.runtime === ref.runtime && a.id === ref.id);
    return found === undefined
      ? null
      : {
          runtime: found.runtime,
          id: found.id,
          path: found.path,
          implicit: found.implicit,
          label: found.label,
        };
  };

  // One refresh for every ranking this run does (DOR-3704); `null` when it is off.
  const refresh = staleUsageRefresher(ctx, config, mainCheckout) ?? undefined;

  const handoff = handoffWiring({
    ctx,
    config,
    dorkHome,
    flow: flowCommand,
    ...(refresh === undefined ? {} : { refresh }),
    visibility: trackerVisibility(adapter),
    async comment(identifier, body) {
      const item = await adapter.getItem(identifier, { comments: RECENT_COMMENTS });
      // A retry of the same notice (the same words are the latest comment) posts nothing.
      if (await alreadyPosted(adapter, config.identity, item.comments, body, 'latest')) return;
      await adapter.comment(item, body);
    },
  });

  /**
   * Hand a floor question's pick to the reviewer agent (spec flow-multiproject
   * §7.5): mint the check's token once, under the lock, then start an
   * independent reviewer session with the brief. A spend never gets here
   * (`parkedAnswer` refuses it); the session is a fresh one, never the worker's.
   */
  const handToReviewer = async (
    issueId: string,
    identifier: string,
    question: RunQuestion
  ): Promise<void> => {
    const run = store.read()[issueId];
    if (run === undefined || personOnly(question)) return;
    const runtime = (run.runtime ?? 'claude-code') as RuntimeName;
    const account = await deps.reviewerAccount(runtime);
    if (account === null) {
      ctx.warn(`no account may check the pick on ${identifier} now; the next pass tries again`);
      return;
    }
    const token = randomBytes(16).toString('hex');
    const hash = tokenHash(token);
    if (!(await claimCheck(store, issueId, question.askedAt, hash))) return;
    // Its own session and its own worktree, like the drain's code reviewer:
    // never the worker's, and the token-bearing brief never in the worker's tree.
    const sessionId = randomUUID();
    const target = path.join(
      workspacesDir(dorkHome, repoName),
      `check-${identifier}-${Date.parse(question.askedAt)}`
    );
    try {
      await addDetachedWorktree(ctx, mainCheckout, run.branch, target);
      const promptFile = path.join(target, '.dork', 'flow', 'drain', 'briefs', 'question-check.md');
      mkdirSync(path.dirname(promptFile), { recursive: true });
      writeFileSync(promptFile, checkBrief(question, identifier, flowCommand, token, sessionId));
      const host = await hostFor(account.runtime);
      const handle = await launcher(host).start({
        role: 'reviewer',
        runtime: account.runtime,
        identifier,
        account: account.path === null ? null : launchAccountFor(account),
        cwd: target,
        promptFile,
        sessionId,
        ...(model('review') ? { model: model('review') as string } : {}),
        permissionMode,
        title: `${identifier} question check`,
      });
      await recordChecker(store, issueId, question.askedAt, {
        host: handle.host,
        runtime: handle.runtime,
        sessionId: handle.sessionId,
        account: handle.account,
        ...(handle.pid === undefined ? {} : { pid: handle.pid }),
        cwd: target,
      });
      ctx.stderr.write(`flow drain: handed the pick on ${identifier} to the reviewer agent.\n`);
    } catch (error) {
      // A check that never started must not hold the question forever: give it
      // back, so the next pass tries again.
      await releaseCheck(store, issueId, question.askedAt, hash);
      await removeWorktree(ctx.runProcess, mainCheckout, target);
      if (!(error instanceof LaunchError) && !(error instanceof FlowError)) throw error;
      ctx.warn(
        `the reviewer agent did not start to check the pick on ${identifier} (${(error as Error).message}); the next pass tries again`
      );
    }
  };

  /**
   * Stop a pick checker that has no more work: its question is gone, answered
   * elsewhere or no longer this park's, the item closed, or the checker
   * stopped without answering (it declined, so the question waits for a
   * person). A checker still working is left alone.
   */
  const reapChecker = async (
    issueId: string,
    facts: { closed: boolean; needsInput: boolean },
    since: string | null | undefined
  ): Promise<void> => {
    const q = store.read()[issueId]?.question;
    const checker = q?.checker;
    if (q === undefined || checker === undefined || ctx.dryRun) return;
    let done =
      q.answer !== undefined ||
      facts.closed ||
      !facts.needsInput ||
      since === undefined ||
      !belongsToPark(q, since);
    if (!done) {
      try {
        const state = await launcher(checker.host as HostName).state({
          host: checker.host as HostName,
          runtime: checker.runtime as RuntimeName,
          sessionId: checker.sessionId,
          account: checker.account ?? null,
          cwd: checker.cwd,
          ...(checker.pid === undefined ? {} : { pid: checker.pid }),
        });
        done = state.kind === 'exited' || state.kind === 'idle';
      } catch {
        done = false;
      }
    }
    if (done) await retireChecker(ctx, store, mainCheckout, issueId);
  };

  const controller = new AbortController();
  const deps: PassDeps = {
    signal: controller.signal,
    store,
    mainCheckout,
    dorkHome,
    repoName,
    flowRoot: ctx.flowRoot,
    flow: flowCommand,
    settings: {
      parallel,
      maxLoadPerCpu: config.drain.maxLoadPerCpu,
      maxReviewRounds: config.drain.maxReviewRounds,
      // "Retry and fix problems" at Ask me first: park on red checks (autonomy.ts).
      fixFailingChecks: !asksBeforeFixing(project.loaded.autonomy),
      startTimeoutMs: DEFAULT_START_TIMEOUT_MS,
      stallAfterMs: config.drain.stallAfterMinutes * 60_000,
      permissionMode,
      workerModel: model('implementation'),
      reviewerModel: model('review'),
      rubric: config.review.rubric,
      securityCheck: config.land.securityCheck,
    },
    dryRun: ctx.dryRun,
    now: () => ctx.now(),
    load: () => ctx.io.load(),
    runProcess: ctx.runProcess,
    launcher,
    hostFor,
    forge,
    armGuard: ctx.armGuard,
    // In the main checkout, which shares the objects and is never removed
    // (the worker's worktree may be gone by the time a merge is seen).
    squashCheck: async ({ pr, reviewed, final }) => {
      const outcome = await checkSquash({
        forge,
        pr,
        reviewed,
        worktree: mainCheckout,
        securityReviewer: securityReviewerFor(ctx),
        dryRun: ctx.dryRun,
        final,
        sign: signer(ctx, undefined),
      });
      return { settled: squashSettled(outcome, ctx.dryRun), line: describeOutcome(pr, outcome) };
    },
    async item(identifier, parked) {
      const item = await adapter.getItem(
        identifier,
        parked === undefined ? undefined : { comments: RECENT_COMMENTS }
      );
      const facts = {
        closed: !isOpenItem(item),
        claimed: item.labels.includes(AGENT_CLAIMED),
        needsInput: item.labels.includes(AGENT_NEEDS_INPUT),
        title: item.title,
        answer: null as string | null,
      };
      await reapChecker(item.id, facts, parked === undefined ? undefined : parked.since);
      if (parked === undefined || !facts.needsInput || facts.closed) return facts;
      // The inbox pass leaves drain runs alone, so the drain notices the reply itself.
      const identity = {
        agent: await agentId(),
        reviewer: config.identity.reviewer,
        marker: config.identity.marker,
      };
      const scope = config.ownership.scope.includes('issues') ? 'issues' : 'projects';
      // Only the question asked for this park counts (a later park, for review
      // rounds or failing checks, is nobody's answer), spec flow-multiproject §7.5.
      const question =
        parked.question !== undefined && belongsToPark(parked.question, parked.since)
          ? parked.question
          : undefined;
      const { reply, complete } = await readAnswer({
        item,
        latest: item.comments ?? [],
        limit: RECENT_COMMENTS,
        read: async (limit) =>
          (await adapter.getItem(identifier, { comments: limit })).comments ?? [],
        since: parked.since,
        ctx: {
          identity,
          ownership: classifyOwnership(item, identity, scope),
          comments: config.comments,
          // With no question for this park, `flow answer` refuses (DOR-3795), so
          // the warning names only the tracker.
          onUntrusted: (comment, decision) =>
            ctx.warn(untrustedReplyWarning(comment, identifier, decision, question !== undefined)),
        },
      });
      if (reply === null && !complete) ctx.warn(unreadCommentsWarning(identifier));
      let answer: string | null = reply === null ? null : answerPointer(reply, identifier);
      const fromQuestion = answer === null ? parkedAnswer(question, ctx.now(), parked.since) : null;
      if (fromQuestion === 'recorded' && question !== undefined) {
        // A secrets-or-spend question resumes only on an answer recorded as a
        // person's (DOR-3712, `recordedAnswerStands`). Anything else was written
        // by hand, so drop it, keep the run parked, and say so once. An answer
        // written by hand as a person's still passes: `by` is a claim in a file
        // any agent can write, and this reads no more than that.
        const recorded = question.answer;
        if (recorded !== undefined && !recordedAnswerStands(question)) {
          if (ctx.dryRun) return facts;
          await releaseAnswer(store, item.id, question.askedAt, recorded);
          ctx.warn(droppedAnswerWarning(identifier, recorded.by));
          return facts;
        }
        // `flow answer` recorded it (from DorkOS, or the pick at a deadline).
        answer = recordedAnswerPointer(question, identifier);
      }
      if (fromQuestion === 'take-pick' && question !== undefined) {
        // Nobody answered by the deadline: the agent's pick stands. Claimed
        // under the lock first, so a person's answer or a DorkOS deadline that
        // got there first wins and this pass posts nothing.
        if (ctx.dryRun) return facts;
        const text = pickComment(question, 'agent-default');
        const recorded = { text, at: ctx.now().toISOString(), by: 'agent-default' };
        if (await claimAnswer(store, item.id, question.askedAt, recorded)) {
          try {
            await adapter.comment(
              item,
              signBody(
                text,
                config.identity.marker,
                sessionProvenance(ctx, undefined),
                trackerVisibility(adapter)
              )
            );
          } catch (error) {
            await releaseAnswer(store, item.id, question.askedAt, recorded);
            throw error;
          }
          answer = recordedAnswerPointer({ ...question, answer: recorded }, identifier);
        } else {
          const latest = store.read()[item.id]?.question;
          if (latest?.answer === undefined || latest.askedAt !== question.askedAt) return facts;
          answer = recordedAnswerPointer(latest, identifier);
        }
      }
      if (fromQuestion === 'check-pick' && question !== undefined) {
        // A floor question's wait is over: hand its pick to the reviewer agent
        // in a session of its own. It stays parked until someone settles it.
        if (!ctx.dryRun) await handToReviewer(item.id, identifier, question);
        return facts;
      }
      if (answer === null || ctx.dryRun) return facts;
      await applyAndVerify(adapter, item, projectionFor({ type: 'claim' }, { stages }));
      // The question is answered and the work resumes on it: clear it, so a
      // later park never mistakes it for its own.
      if (question !== undefined) {
        await retireChecker(ctx, store, mainCheckout, item.id);
        await clearQuestion(store, item.id, question.askedAt);
      }
      return { ...facts, claimed: true, needsInput: false, answer };
    },
    async plan(slots) {
      const plan = await planNext(ctx, project, {
        count: slots,
        items,
        accounts: true,
        ...(refresh === undefined ? {} : { refresh }),
      });
      // Merging before starting (DOR-3341): say which PR to land, and when the
      // open-PR cap holds new work back.
      if (plan.land !== null) {
        planNotes.push(
          `Land first: #${plan.land.number} (${plan.land.identifier}) is your oldest open PR.`
        );
      }
      if (plan.prCap?.atCap) {
        planNotes.push(
          plan.prCap.readable
            ? `The open-PR cap is reached (${plan.prCap.open} of ${plan.prCap.max}: ${plan.prCap.holding.map((n) => `#${n}`).join(', ')}), so only urgent work starts.`
            : `The open PRs could not be counted (${plan.prCap.error}), so only urgent work starts.`
        );
      }
      // An unready top item (dispatch.ladder v2) holds everything below it:
      // the flow-drain skill's tick triages or parks it (DOR-5069).
      if (plan.order?.makeReady) planNotes.push(makeReadyLine(plan.order.makeReady));
      const accounts = plan.assignment?.accounts ?? [];
      const picks = plan.picked.map((item, i) => {
        const pick = plan.accounts?.[i]?.pick ?? null;
        return {
          identifier: item.identifier,
          title: item.title,
          account: pick === null ? null : plannedAccount(accounts, pick),
        };
      });
      const blocked = plan.accounts?.find((account) => account.pick === null);
      return {
        picks,
        noAccount: blocked === undefined ? null : noAccountMessage(plan.repo, blocked),
        considered: accounts.map((a) => `${a.runtime}:${a.id}`),
      };
    },
    async reviewerAccount(runtime, exclude = []) {
      if (runtime === 'doe') return null; // Dork billing is not part of the vendor fleet.
      const input = await gatherAssignmentInput(ctx, config, refresh);
      // An aliased `default` is its registered row, for the count and the exclusion alike.
      const { canonical, live } = liveCounts(input);
      const rank = rankAccounts({
        now: input.now,
        repo: input.repo,
        ...(input.project === undefined ? {} : { project: input.project }),
        accounts: input.accounts,
        runtime,
        runtimes: input.runtimes,
        crossRuntimeFallback: input.crossRuntimeFallback,
        model: model('review'),
        affinity: null,
        exclude: exclude.map(canonical),
        liveByAccount: live,
        opts: input.opts,
      });
      const choice = chooseAccount({ accounts: input.accounts, rank });
      return choice.account === 'none' ? null : plannedAccount(input.accounts, choice.account);
    },
    // A restarted worker is ranked as a new one is, its own account first
    // while that one still has room (DOR-3263).
    async restartAccount(run) {
      const input = await gatherAssignmentInput(ctx, config, refresh);
      const rank = restartRank(input, run, model('implementation'));
      const choice = chooseAccount({ accounts: input.accounts, rank });
      return choice.account === 'none' ? null : plannedAccount(input.accounts, choice.account);
    },
    async claim(input) {
      const { record } = await claimItem(ctx, setup, {
        identifier: input.identifier,
        sessionId: input.sessionId,
        workerPid: -1,
        worktreePath: input.worktreePath,
        branch: input.branch,
        status: 'queued',
        provenance: {
          ...sessionProvenance(ctx, input.host),
          sessionId: input.sessionId,
        },
        ...(input.account === undefined ? {} : { account: input.account }),
        host: input.host,
        runtime: input.runtime,
        drain: input.drain,
        // The chat that ran `flow drain`, so DorkOS lists the run in it too.
        ...(launchedBy === null ? {} : { dispatchedBy: launchedBy }),
      });
      // Refresh the work order once after the pass (DOR-5068).
      claimedThisPass = true;
      return record;
    },
    async release(identifier, expected) {
      // Keep a failed launch from releasing the next claim across the tracker round trip.
      const locked = await store.withClaimLock(async () => {
        const current = store.read()[expected.issueId];
        if (!current || !sameExceptStamp(current, expected))
          throw new PreconditionError('The claim changed before release.');
        await releaseItem(ctx, setup, { identifier, to: 'ready' });
      });
      if (!locked.held)
        throw new PreconditionError('The claim is busy. Check it before releasing.');
    },
    park: parker(ctx, setup, config),
    findSession: options.findSession ?? sessionFinder(ctx, dorkHome),
    async ingest(handle) {
      const result = await ingestStreamLog(handle, { dorkHome, now: () => ctx.now() });
      for (const warning of result.warnings) ctx.warn(warning.message);
      return result.offset;
    },
    journalUsage(keys) {
      journalUsage(
        ctx,
        dorkHome,
        keys.flatMap((key) => {
          const [runtime, ...rest] = key.split(':');
          return isRuntimeSlug(runtime) ? [{ runtime, id: rest.join(':') }] : [];
        })
      );
    },
    handoffStep: options.handoffStep ?? handoff.step,
    handoffIo: handoff.io,
    mintId: options.mintId,
    mintToken: options.mintToken,
    warn: (message) => ctx.warn(message),
  };

  const lock = ctx.dryRun
    ? null
    : acquireDrainLock(mainCheckout, {
        pid: process.pid,
        now: ctx.now(),
        pidAlive: (pid) => ctx.io.pidAlive(pid),
      });
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    controller.abort();
  };
  if (!tick) process.once('SIGINT', onSigint);
  const events: PassEvent[] = [];
  const lines: string[] = [];
  /** The latest sweep result per PR this run. */
  const sweeps: SweepResult[] = [];
  try {
    for (let pass = 0; ; pass += 1) {
      if (pass > 0) {
        // A continuous drain checks again each pass: a revoked or lapsed
        // grant, or settings or adapter code changed since, take effect now.
        guardLaunch(ctx, project.loaded.files, project.loaded.ignoredKeys);
        const now = launchPermissionMode(ctx, project.loaded.files, modeFlag ?? configured, {
          quiet: true,
        });
        if (now !== deps.settings.permissionMode) {
          launchPermissionMode(ctx, project.loaded.files, modeFlag ?? configured);
          deps.settings = { ...deps.settings, permissionMode: now };
        }
      }
      // Merging before starting (DOR-3341): arm what is cleared before the
      // pass advances runs and fills slots with new work.
      const sweepLines = await drainSweep(ctx, config, sweeps);
      claimedThisPass = false;
      const report = await runPass(deps);
      // Claims left the order: put the saved views back in step, once per
      // pass (DOR-5068). Best-effort; a failure warns and never fails a claim.
      if (claimedThisPass) await rewriteOrderAfterClaim(ctx, project);
      // What says a scheduled drain still watches its lanes (DOR-3263).
      if (!ctx.dryRun) writeLastPass(mainCheckout, ctx.now(), report.skipped);
      events.push(...report.events);
      const passLines = [...sweepLines, ...report.events.map(line), ...planNotes.splice(0)];
      if (report.held === 'machine-busy') {
        passLines.push('The machine is busy, so no new session started this pass.');
      }
      lines.push(...passLines);
      if (tick || ctx.dryRun) break;
      if (!ctx.json && passLines.length > 0) ctx.stdout.write(`${passLines.join('\n')}\n`);
      if (interrupted || (report.active === 0 && report.nothingEligible)) break;
      await ctx.io.sleep(config.drain.pollSeconds * 1000);
      if (interrupted) break;
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
    lock?.release();
  }
  const text =
    tick || ctx.dryRun
      ? lines.join('\n') || 'Nothing changed this pass.'
      : interrupted
        ? 'Stopped; every session keeps running, and the next flow drain adopts them.'
        : 'Nothing is active and nothing is eligible; the drain is done.';
  return {
    json: {
      runs: events.map(({ identifier, phase, account, host, event }) => ({
        identifier,
        phase,
        account,
        host,
        event,
      })),
      sweep: sweeps,
    },
    text,
  };
}

/**
 * The cleared-but-unarmed sweep, once per pass (`cli/sweep.ts`). It arms only
 * when `drain.armAutoMerge` is on and this is not a dry run; otherwise it says
 * what it would arm. A PR's line is printed when its outcome changes, so a
 * continuous drain does not repeat the same reason every pass. A sweep that
 * cannot read the open PRs says so and the pass goes on.
 *
 * @param ctx - The verb's context.
 * @param config - The project config.
 * @param seen - Every result so far this run (appended to).
 * @returns The lines to print.
 */
async function drainSweep(
  ctx: VerbContext,
  config: NextConfig,
  seen: SweepResult[]
): Promise<string[]> {
  // A continuous drain reads the pause again each pass: a /flow:pause made
  // after it started stops it arming, as it stops everything else flow does.
  let paused = false;
  try {
    paused = !ctx.manual && loadProjectConfig(ctx).loaded.paused !== null;
  } catch {
    paused = true;
  }
  let swept;
  try {
    swept = await sweepOpenPrs(ctx, config, {
      dryRun: ctx.dryRun || paused || !config.drain.armAutoMerge,
    });
  } catch (error) {
    return [`Sweep: ${(error as Error).message}.`];
  }
  if (swept.repo === null) return [];
  const lines: string[] = [];
  for (const result of swept.results) {
    const at = seen.findIndex((r) => r.number === result.number);
    const before = at === -1 ? undefined : seen[at];
    // One entry per PR, its latest: a continuous drain never grows this.
    if (at === -1) seen.push(result);
    else seen[at] = result;
    if (
      before?.outcome === result.outcome &&
      before.reason === result.reason &&
      before.head === result.head
    ) {
      continue;
    }
    lines.push(renderSweep(swept.repo, [result]).split('\n')[1].trim());
  }
  return lines.map((l) => `Sweep: ${l}`);
}

/**
 * Run `flow drain`.
 *
 * @param ctx - The verb's context.
 * @returns Every run event of the pass (or passes).
 */
export async function run(ctx: VerbContext): Promise<VerbResult> {
  return drain(ctx);
}
