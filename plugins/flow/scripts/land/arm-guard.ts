/**
 * The arm guard (DOR-3262), run by every flow path that arms auto-merge
 * (`flow pr --arm`, `flow sweep`, `flow review --approve` with
 * `mergeOnApproval`, and the drain's re-arm) just before it calls the forge's
 * `arm`.
 *
 * Every arm, a person's or an agent's, needs Security's check
 * (`land.securityCheck`, default `pr-gates`) green on the PR's current head
 * commit, from the workflow file `land.securityWorkflow` names (default
 * `.github/workflows/pr-gates.yml`). The repository's check decides what a
 * sign-off is; flow reads no label for it.
 *
 * A guard rail, not the gate: flow runs inside the agent, and the gate that
 * holds is on GitHub (the required checks and the ruleset). The guard only
 * refuses. It never sets or re-runs a check, never adds or removes a label, and
 * arms nothing itself. A PR that edits the workflow behind Security's check can
 * change what that check says on its own head; the ruleset and Security's
 * review of workflow changes are what hold there, not this guard.
 *
 * In order, stopping at the first refusal:
 *
 * 1. Read the repository's default branch from the forge (`Forge.defaultBranch`),
 *    then `land` from the committed config on it (`base-config.ts`).
 * 2. Read the PR (`Forge.armFacts`), the checks the default branch requires,
 *    how it merges (`Forge.mergeSettings`), the release freeze (`freeze.ts`),
 *    and Security's check on the PR's head commit (`Forge.checkRunAt`), so a
 *    sign-off on an older head never counts.
 * 3. Decide (`arm-decision.ts`, pinned by `scripts/fixtures/arm-decisions.json`).
 * 4. Run the `land.preArm` entries the PR's files send (`pre-arm.ts`).
 *
 * A pass carries the merge route the decision checked (`queue` or `squash`),
 * which the caller hands to `Forge.arm`, so an arm never assumes a method.
 *
 * When the base config has a `wait: workflow` entry, `.github/workflows/` and
 * `.github/actions/` count as security paths too (for routing and VERIFY):
 * `gh workflow run --ref <pr-branch>` runs the workflow file as the PR's
 * branch has it.
 *
 * Hardening: a check run with Security's check's name that does not count
 * (another workflow, another app, a suite with no known workflow, or not one
 * of the named workflow's jobs) is still ignored, but never silently. Every
 * answer lists them in `ignoredSecurityChecks`, with the head they were read
 * on, and {@link reportIgnoredSecurityChecks} journals them and prints one
 * line each. That trace never changes whether the guard arms or refuses.
 *
 * @module @dorkos/flow/land/arm-guard
 */

import type { ProcessRunner } from '../cli/context.ts';
import type { LandConfig } from '../config-schema.ts';
import type { JournalEvent } from '../journal.ts';
import type { ArmFacts, CheckRunState, Forge, IgnoredCheckRun } from '../forge/types.ts';
import {
  armMergeFor,
  decideArm,
  type ArmMerge,
  type ArmPolicy,
  type MergeSettings,
  type RefusalSlug,
  type SecurityCheckFacts,
} from './arm-decision.ts';
import { readBaseLand } from './base-config.ts';
import { dependencyConflict, touchesDependency } from './dependency-queue.ts';
import { readFreeze } from './freeze.ts';
import { describeEntry, entryTouched, runPreArm, type PreArmOutcome } from './pre-arm.ts';

/** Paths that count as security paths while a `wait: workflow` entry exists. */
export const WORKFLOW_SECURITY_GLOBS: readonly string[] = [
  '.github/workflows/**',
  '.github/actions/**',
];

/** Why the guard refused, beyond the decision's own reasons. */
export type GuardRefusal =
  | RefusalSlug
  | 'config-unreadable'
  | 'forge-unreadable'
  | 'pre-arm-failed'
  | 'pre-arm-deferred'
  | 'dependency-queue-busy'
  | 'dependency-queue-unreadable'
  | 'opener-owns-arm';

/** Same-name check runs one read of Security's check did not count. */
export interface IgnoredSecurityRead {
  /** The head commit they were read on. */
  headSha: string;
  /** The check's name (`land.securityCheck`). */
  check: string;
  /** The only workflow file that counts (`land.securityWorkflow`). */
  workflow: string;
  /** The runs, newest first, as many as the forge listed. */
  ignored: IgnoredCheckRun[];
  /** How many there were in all. */
  ignoredCount: number;
}

/** What every answer may carry besides its verdict. */
interface GuardTrace {
  /**
   * Each read of Security's check that ignored a same-name run, in the order
   * read (a guard that ran pre-arm checks reads twice). Absent when none did.
   * A trace only: it never decides anything.
   */
  ignoredSecurityChecks?: IgnoredSecurityRead[];
}

/** The guard's answer. */
export type GuardResult = GuardTrace &
  (
    | {
        ok: true;
        preArm: PreArmOutcome[];
        /** How to arm: with no method flag into a squashing queue, or with `--squash`. */
        merge: ArmMerge;
      }
    | {
        ok: false;
        /** A stable, machine-readable reason. */
        reason: GuardRefusal;
        /** What is wrong and what to do, for a person. */
        detail: string;
        /**
         * Whether a `land.preArm` check refused (`pre-arm-failed`). Only that
         * refusal is expensive to repeat; any other is asked again next time.
         */
        ranPreArm: boolean;
        /** Every entry's outcome so far. */
        preArm: PreArmOutcome[];
      }
  );

/** What the guard is asked about. */
export interface GuardInput {
  /** The forge the PR lives on. */
  forge: Forge;
  /** The PR. */
  pr: number;
  /** The commit the review covered: what flow means to arm. */
  reviewedSha: string | null;
  /** The PR's worktree (base config is read through it; `run` entries check out from its objects). */
  worktree: string;
  /** The project's main checkout (where the freeze marker lives). */
  mainCheckout: string;
  /**
   * `run` (default): run the `land.preArm` checks the PR touches. `defer`:
   * when any applies, refuse with `pre-arm-deferred` instead of running it.
   * A command a person or an agent waits on (`flow pr`, `flow review`) is
   * killed long before a browser suite or a dispatched workflow finishes, so
   * only the drain, which keeps running, runs them.
   */
  preArm?: 'run' | 'defer';
  /**
   * When the default branch sets `land.openCommand`, the repository's opener
   * owns auto-merge (DOR-5203): `refuse` (default, `flow sweep`) refuses with
   * `opener-owns-arm`; `allow` goes on, for an approval (`--by person`) and the
   * drain restoring an arm the opener turned on.
   */
  openerArm?: 'refuse' | 'allow';
}

/** What the guard needs from the world. */
export interface GuardIo {
  /** Runs git and `run` entries with no shell. */
  runProcess: ProcessRunner;
  /** The clock. */
  now(): Date;
  /** Waits (the workflow poll). */
  sleep(ms: number): Promise<void>;
  /** A fresh nonce (tests). */
  nonce?(): string;
}

/**
 * The policy `land` sets: the repository's security-path globs and pattern,
 * plus `.github/workflows/` and `.github/actions/` while a `wait: workflow`
 * entry exists, and Security's check. The guard and `flow pr`'s reviewer route
 * both use it.
 *
 * @param land - The `land` block from the default branch on `origin`.
 * @returns The policy.
 */
export function policyFor(land: LandConfig): ArmPolicy {
  const waitsOnWorkflow = land.preArm.some((entry) => 'workflow' in entry);
  return {
    securityGlobs: [
      ...land.securityPaths.globs,
      ...(waitsOnWorkflow ? WORKFLOW_SECURITY_GLOBS : []),
    ],
    securityPattern: land.securityPaths.pattern,
    securityCheck: land.securityCheck,
    securityWorkflow: land.securityWorkflow,
  };
}

/**
 * Security's check on `sha`, counted only from `workflow`'s runs. A forge
 * without the read, or a read that fails, gives `null`, and the decision refuses.
 * The same-name runs the read did not count go into `seen`; keeping them can
 * never change the answer.
 */
async function securityCheckAt(
  forge: Forge,
  sha: string,
  policy: ArmPolicy,
  seen: IgnoredSecurityRead[]
): Promise<SecurityCheckFacts | null> {
  const name = policy.securityCheck;
  const workflow = policy.securityWorkflow;
  let state: CheckRunState;
  try {
    const read = await forge.checkRunAt?.(sha, name, workflow);
    if (read === undefined) return null;
    if (typeof read === 'string') {
      state = read;
    } else {
      state = read.state;
      noteIgnored(seen, sha, name, workflow, read.ignored, read.ignoredCount);
    }
  } catch {
    return null;
  }
  return { name, headSha: sha, workflow, state };
}

/** Keep one read's ignored runs, if it had any. Never throws. */
function noteIgnored(
  seen: IgnoredSecurityRead[],
  headSha: string,
  check: string,
  workflow: string,
  ignored: unknown,
  ignoredCount: unknown
): void {
  try {
    const runs = Array.isArray(ignored) ? (ignored as IgnoredCheckRun[]) : [];
    const count =
      typeof ignoredCount === 'number' && Number.isInteger(ignoredCount)
        ? Math.max(ignoredCount, runs.length)
        : runs.length;
    if (count > 0) seen.push({ headSha, check, workflow, ignored: [...runs], ignoredCount: count });
  } catch {
    // A trace that cannot be kept is dropped; the decision is unchanged.
  }
}

/** Where {@link reportIgnoredSecurityChecks} leaves its trace. */
export interface IgnoredReportSinks {
  /** Append one journal event (`recordEvent`). */
  journal(event: JournalEvent): void;
  /** Print one line for a person (stderr). */
  print(line: string): void;
}

/**
 * The person's lines for one read: one per ignored run, and one more when the
 * forge listed fewer than there were.
 *
 * @param read - The read.
 * @returns The lines, without newlines.
 */
export function ignoredSecurityLines(read: IgnoredSecurityRead): string[] {
  const lines = read.ignored.map((run) => {
    const from = [
      run.app === '' ? 'no app' : run.app,
      ...(run.workflow === undefined ? [] : [run.workflow]),
      run.suiteId === null ? 'no suite' : `suite ${run.suiteId}`,
    ].join(', ');
    return `flow: did not count "${read.check}" check run ${run.checkRunId} (${run.conclusion || 'no result'}) on ${read.headSha}: ${run.source} (${from}); only ${read.workflow} counts`;
  });
  const more = read.ignoredCount - read.ignored.length;
  if (more > 0) {
    lines.push(
      `flow: did not count ${more} more "${read.check}" check run${more === 1 ? '' : 's'} on ${read.headSha}`
    );
  }
  return lines;
}

/**
 * Leave a trace of every same-name check run the guard did not count: one
 * `security.ignored` journal line per read and one printed line per run. It
 * never throws and changes nothing about the answer; a sink that fails is
 * skipped.
 *
 * @param result - The guard's answer.
 * @param pr - The PR it was about.
 * @param sinks - Where the trace goes.
 */
export function reportIgnoredSecurityChecks(
  result: GuardResult,
  pr: number,
  sinks: IgnoredReportSinks
): void {
  let reads: IgnoredSecurityRead[];
  try {
    reads = result.ignoredSecurityChecks ?? [];
  } catch {
    return;
  }
  for (const read of reads) {
    try {
      sinks.journal({
        kind: 'security.ignored',
        pr,
        sha7: read.headSha.slice(0, 7).toLowerCase(),
        check: read.check,
        workflow: read.workflow,
        total: read.ignoredCount,
        runs: read.ignored.map((run) => ({
          source: run.source,
          app: run.app,
          ...(run.workflow === undefined ? {} : { workflow: run.workflow }),
          suiteId: run.suiteId,
          checkRunId: run.checkRunId,
          conclusion: run.conclusion,
        })),
      });
    } catch {
      // The journal is a by-product; the printed lines still go out.
    }
    try {
      for (const line of ignoredSecurityLines(read)) sinks.print(line);
    } catch {
      // Nothing to do: the answer stands as it is.
    }
  }
}

/** How the base merges, or `undefined` (the decision refuses) when the forge cannot say. */
async function mergeSettingsOf(forge: Forge, base: string): Promise<MergeSettings | undefined> {
  try {
    return await forge.mergeSettings?.(base);
  } catch {
    return undefined;
  }
}

/** The route a passed decision checked; the decision refused anything else. */
function routeOf(settings: MergeSettings | undefined): ArmMerge {
  const route = armMergeFor(settings);
  if (!route.ok) throw new Error(`the arm guard passed a merge it cannot route: ${route.detail}`);
  return route.merge;
}

/** A refusal before any `land.preArm` entry ran. */
function early(reason: GuardRefusal, detail: string): GuardResult {
  return { ok: false, reason, detail, ranPreArm: false, preArm: [] };
}

/**
 * Decide whether flow may arm this PR, running its pre-arm checks.
 *
 * @param input - The PR, its reviewed commit and its worktree.
 * @param io - The world.
 * @returns `ok`, or a refusal with its reason and detail.
 */
export async function guardArm(input: GuardInput, io: GuardIo): Promise<GuardResult> {
  const seen: IgnoredSecurityRead[] = [];
  const result = await decideAndCheck(input, io, seen);
  return seen.length === 0 ? result : { ...result, ignoredSecurityChecks: seen };
}

/** {@link guardArm}'s steps, keeping each read's ignored runs in `seen`. */
async function decideAndCheck(
  input: GuardInput,
  io: GuardIo,
  seen: IgnoredSecurityRead[]
): Promise<GuardResult> {
  // The default branch comes from the forge, never a local origin/HEAD that
  // may be stale; unknown refuses (and is asked again: it may be a blip).
  let defaultBranch: string | undefined;
  try {
    defaultBranch = await input.forge.defaultBranch?.();
  } catch (error) {
    return early(
      'forge-unreadable',
      `could not read the default branch of ${input.forge.repo}: ${(error as Error).message}`
    );
  }
  if (defaultBranch === undefined) {
    return early(
      'forge-unreadable',
      `the forge cannot say which branch of ${input.forge.repo} is the default`
    );
  }
  const base = await readBaseLand(io.runProcess, input.worktree, defaultBranch);
  if (!base.ok) return early('config-unreadable', base.detail);
  const { land } = base;
  if (land.openCommand !== null && input.openerArm !== 'allow') {
    return early(
      'opener-owns-arm',
      `This repo's own opener (land.openCommand on ${defaultBranch}) decides auto-merge on #${input.pr}. Flow leaves it unarmed; arm it the way your repo says.`
    );
  }

  let facts;
  try {
    facts = await input.forge.armFacts(input.pr);
  } catch (error) {
    return early('forge-unreadable', `could not read #${input.pr}: ${(error as Error).message}`);
  }
  let requiredChecks: string[] | null = null;
  try {
    requiredChecks = (await input.forge.requiredChecks?.(defaultBranch)) ?? null;
  } catch {
    requiredChecks = null;
  }
  const reviewedSha = input.reviewedSha?.toLowerCase() ?? null;
  const policy = policyFor(land);
  let mergeSettings = await mergeSettingsOf(input.forge, defaultBranch);
  const decision = decideArm(
    {
      ...facts,
      defaultBranch,
      mergeSettings,
      requiredChecks,
      reviewedSha,
      securityCheck: await securityCheckAt(input.forge, facts.headRefOid, policy, seen),
      freeze: readFreeze(input.mainCheckout),
    },
    policy
  );
  if (decision.verdict === 'REFUSE') return early(decision.reason, decision.detail);

  // One dependency PR at a time: refused, and asked again next pass, while
  // another lockfile or manifest PR is queued or armed (fails closed).
  if (touchesDependency(facts.files)) {
    let queue = null;
    try {
      queue = (await input.forge.dependencyQueue?.(defaultBranch)) ?? null;
    } catch {
      queue = null;
    }
    const dependency = dependencyConflict(input.pr, facts.files, queue);
    if (!dependency.ok) return early(dependency.reason, dependency.detail);
  }

  // decideArm checked reviewedSha is a full SHA equal to the head.
  const touched = land.preArm.filter((entry) => entryTouched(entry, facts.files));
  if (touched.length === 0) {
    return {
      ok: true,
      preArm: land.preArm.map((entry) => ({ entry: describeEntry(entry), result: 'skipped' })),
      merge: routeOf(mergeSettings),
    };
  }
  if (input.preArm === 'defer') {
    return early(
      'pre-arm-deferred',
      `land.preArm checks apply to it (${touched.map(describeEntry).join(', ')}); flow runs them only in the drain`
    );
  }
  const pre = await runPreArm(
    land.preArm,
    {
      worktree: input.worktree,
      branch: facts.headRefName,
      reviewedSha: reviewedSha as string,
      files: facts.files,
    },
    { runProcess: io.runProcess, forge: input.forge, now: io.now, sleep: io.sleep, nonce: io.nonce }
  );
  if (!pre.ok) {
    const refused = pre.outcomes.at(-1);
    return {
      ok: false,
      reason: 'pre-arm-failed',
      detail: `the pre-arm check ${refused?.entry ?? ''} refused: ${refused?.detail ?? 'no detail'}`,
      ranPreArm: true,
      preArm: pre.outcomes,
    };
  }
  // A preArm check can take hours. Read the PR and the freeze again, so a hold,
  // a freeze or a red check that arrived meanwhile still refuses. These
  // refusals are about the PR's state, not the checks, so they are asked again
  // (ranPreArm false): the first decision refuses cheaply until it clears.
  let after;
  try {
    after = await input.forge.armFacts(input.pr);
  } catch (error) {
    return {
      ok: false,
      reason: 'forge-unreadable',
      detail: `could not read #${input.pr} again after its pre-arm checks: ${(error as Error).message}`,
      ranPreArm: false,
      preArm: pre.outcomes,
    };
  }
  // The merge settings too: a queue switched to MERGE meanwhile refuses.
  mergeSettings = await mergeSettingsOf(input.forge, defaultBranch);
  const again = decideArm(
    {
      ...after,
      defaultBranch,
      mergeSettings,
      requiredChecks,
      reviewedSha,
      securityCheck: await securityCheckAt(input.forge, after.headRefOid, policy, seen),
      freeze: readFreeze(input.mainCheckout),
    },
    policy
  );
  if (again.verdict === 'REFUSE') {
    return {
      ok: false,
      reason: again.reason,
      detail: `${again.detail} (after its pre-arm checks passed)`,
      ranPreArm: false,
      preArm: pre.outcomes,
    };
  }
  // Another dependency PR may have armed while the checks ran.
  if (touchesDependency(after.files)) {
    let queue = null;
    try {
      queue = (await input.forge.dependencyQueue?.(defaultBranch)) ?? null;
    } catch {
      queue = null;
    }
    const dependency = dependencyConflict(input.pr, after.files, queue);
    if (!dependency.ok) {
      return {
        ok: false,
        reason: dependency.reason,
        detail: `${dependency.detail} (after its pre-arm checks passed)`,
        ranPreArm: false,
        preArm: pre.outcomes,
      };
    }
  }
  return { ok: true, preArm: pre.outcomes, merge: routeOf(mergeSettings) };
}

/**
 * Whether a refusal holds for the commit it was about, so a caller that
 * retries asks again only for a new reviewed commit: a failed `land.preArm`
 * check (expensive to repeat), or a fork (which never changes while the commit
 * does not). Every other refusal can clear on its own (a freeze lifts,
 * Security's check turns green, a check reruns, a stacked PR is retargeted to the default branch
 * with the same head) and is asked again.
 *
 * @param result - A refusal.
 * @returns `true` when it sticks to the commit.
 */
export function refusalSticksToCommit(result: Extract<GuardResult, { ok: false }>): boolean {
  return result.ranPreArm || result.reason === 'fork';
}
