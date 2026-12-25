/**
 * The forge: where a drain run's branch and pull request live (spec
 * `flow-handoff-dispatch` §4.6). GitHub is the only implementation today
 * (`github.ts`); the drain, `flow report`, `flow pr` and `flow watch` see only
 * this interface, so a test hands them a fake.
 *
 * A forge is bound to one repository. The forge is not a tracker: it never
 * reads or writes work items.
 *
 * Dependency-free: types, one error class and one URL parser.
 *
 * @module @dorkos/flow/forge/types
 */

import { ConfigError, EXIT, FlowError } from '../errors.ts';
import type { ArmMerge, MergeSettings } from '../land/arm-decision.ts';
import type { OpenPr } from './open-prs.ts';

/** An open pull request found or created on a branch. */
export interface ForgePr {
  /** The PR number. */
  number: number;
  /** The PR's web address. */
  url: string;
  /** The head commit, when the forge reported it. */
  headSha: string | null;
}

/** One failing check on a pull request. */
export interface FailingCheck {
  /** The check run's name, or a commit status's context. */
  name: string;
  /** Where to read it, when the forge gave a link. */
  url: string | null;
  /** The workflow that ran it, when the forge said. */
  workflow?: string;
  /** A later run of the same check at this head passed, so this run is old news. */
  superseded?: boolean;
}

/** A pull request as the forge sees it now. */
export interface PrStatus {
  /** Open, merged, or closed without merging. */
  state: 'open' | 'merged' | 'closed';
  /** Every failing check on the head commit (empty when none fails). */
  failing: FailingCheck[];
  /**
   * How many checks on the head commit have not finished, when the forge says;
   * absent from a forge that cannot tell (then nothing may treat the checks as
   * passed).
   */
  pendingChecks?: number;
  /**
   * How many checks the head commit has reported at all, finished or not, when
   * the forge says. `0` is a commit no check has reported on yet, which a repo
   * without CI stays at forever (`flow review`'s no-checks rule reads it).
   */
  checksReported?: number;
  /**
   * The names of the checks the head commit reported (a check run's name, a
   * commit status's context), when the forge says; a required check missing
   * from it has not started.
   */
  checkNames?: string[];
  /** Whether auto-merge is armed. */
  armed: boolean;
  /** Whether the PR sits in the merge queue. */
  queued: boolean;
  /** The head commit. */
  headSha: string;
  /** The branch it merges into. */
  base: string;
  /**
   * Whether the PR comes from a fork, when the forge says. Only `false` is this
   * repository's own branch; absent is unknown.
   */
  fromFork?: boolean;
  /**
   * Whether the PR conflicts with its base. A conflicting PR runs no checks and
   * never merges, so nothing else would ever wake its worker (live proof).
   */
  conflicting?: boolean;
}

/**
 * One merge-group attempt on a base branch that had failing checks. `prs` is
 * every PR the group may contain; a group this forge cannot rule out as
 * containing a PR lists it, so it never counts as "someone else's" failure.
 */
export interface GroupFailure {
  /** The PR the attempt was created for (its own queue entry). */
  pr: number;
  /** The PRs the group may contain, {@link pr} included. */
  prs: number[];
  /** The names of its failing checks. */
  failing: string[];
}

/** What {@link Forge.createPr} opens. */
export interface CreatePrInput {
  /** The branch with the work. */
  head: string;
  /** The branch it merges into. */
  base: string;
  /** The PR title. */
  title: string;
  /** The PR body, already carrying its provenance line. */
  body: string;
}

/** What {@link Forge.review} submits on a pull request. */
export interface ReviewInput {
  /** Approve it, or ask for changes. */
  event: 'approve' | 'request-changes';
  /** The review's text. */
  body: string;
}

/**
 * What {@link Forge.review} did:
 *
 * - `reviewed` — the review was submitted.
 * - `commented` — the signed-in account wrote the PR, and the forge refuses a
 *   review of one's own PR, so a request for changes became a plain comment.
 * - `skipped` — the same, for an approval: nothing was posted, and the tracker
 *   comment is the approval of record.
 */
export type ReviewOutcome = 'reviewed' | 'commented' | 'skipped';

/**
 * What the arm guard reads about a pull request (DOR-3262), in the shape of
 * `scripts/fixtures/arm-decisions.json`'s payload so the guard's decision runs
 * on exactly what the fixtures pin.
 */
export interface ArmFacts {
  /** `OPEN`, `MERGED` or `CLOSED`. */
  state: string;
  /** Whether it is a draft. */
  isDraft: boolean;
  /** Its complete labels, or `null` when the forge could not read them. An empty array means none. */
  labels: { name: string }[] | null;
  /** `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED` or empty. */
  reviewDecision: string;
  /** Every check on the head, by `gh pr checks` bucket: pass, fail, pending, skipping or cancel. */
  checks: { name: string; bucket: string }[];
  /** The head commit. */
  headRefOid: string;
  /** The branch with the work. */
  headRefName: string;
  /** The branch it merges into. */
  baseRefName: string;
  /** Whether the head lives in another repository (a fork). */
  isCrossRepository: boolean;
  /**
   * Every path the PR touches (both names of a rename), or `null` when the
   * forge could not give the whole list.
   */
  files: string[] | null;
}

/** What {@link Forge.mergeInfo} reads. */
export interface MergeInfo {
  /** Open, merged, or closed without merging. */
  state: 'open' | 'merged' | 'closed';
  /** The commit the merge put on the base branch, once merged. */
  mergeCommit: string | null;
  /** The PR author's login, when the forge says. */
  author: string | null;
}

/** A PR in the merge queue, or armed to merge, as {@link Forge.dependencyQueue} reads it. */
export interface QueuedPr {
  /** Its number. */
  number: number;
  /** Whether it sits in the merge queue. */
  queued: boolean;
  /** Whether auto-merge is armed on it. */
  armed: boolean;
  /** Every path it touches, or `null` when the forge could not give them all. */
  files: string[] | null;
}

/** One run of a dispatched workflow. */
export interface WorkflowRun {
  /** The run id. */
  id: number;
  /** Its title (a workflow's `run-name`). */
  title: string;
  /** The commit it ran on. */
  headSha: string;
  /** Whether it has finished. */
  completed: boolean;
  /** How it finished (`success`, `failure` …), empty while running. */
  conclusion: string;
  /** Where to read it, when the forge gave a link. */
  url: string | null;
}

/** What {@link Forge.checkRunAt} says about Security's check on one commit. */
export type CheckRunState =
  'success' | 'pending' | 'failure' | 'missing' | 'workflow-missing' | 'ambiguous';

/**
 * Why a check run with the Security check's name did not count: another app
 * made it, a GitHub Actions suite with no known workflow file did, another
 * workflow file did, or it sits in the named workflow's suite but is none of
 * that workflow's jobs.
 */
export type IgnoredCheckSource = 'other-app' | 'unknown-suite' | 'other-workflow' | 'not-a-job';

/** The most ignored runs one read lists; {@link CheckRunRead.ignoredCount} counts them all. */
export const IGNORED_CHECKS_MAX = 20;

/** One same-name check run a read did not count, as GitHub reported it. */
export interface IgnoredCheckRun {
  /** Why it did not count. */
  source: IgnoredCheckSource;
  /** The app that made it (`github-actions` for a workflow), `''` when GitHub named none. */
  app: string;
  /** The workflow file behind its suite, when one is known. */
  workflow?: string;
  /** Its check suite, `null` when GitHub named none. */
  suiteId: number | null;
  /** The check run's own id. */
  checkRunId: number;
  /** How it finished (`success`, `failure`, ...), or its status while it runs. */
  conclusion: string;
}

/** A read of Security's check that also lists what it ignored. */
export interface CheckRunRead {
  /** The answer, as {@link Forge.checkRunAt} defines it. */
  state: CheckRunState;
  /** The same-name runs on that commit that did not count, newest first, at most {@link IGNORED_CHECKS_MAX}. */
  ignored: IgnoredCheckRun[];
  /** How many there were in all. */
  ignoredCount: number;
}

/** One repository on a forge. Every method throws {@link ForgeError} when the forge cannot answer. */
export interface Forge {
  /** `owner/name`. */
  readonly repo: string;
  /** The branch's head commit on the forge, or `null` when the branch does not exist. */
  branchHead(branch: string): Promise<string | null>;
  /** The open PR whose head is this repository's own `branch`, or `null`. A fork's PR never counts. */
  prForBranch(branch: string): Promise<ForgePr | null>;
  /** Open a PR. */
  createPr(input: CreatePrInput): Promise<ForgePr>;
  /** Read a PR's state, failing checks, auto-merge and queue position. */
  prStatus(pr: number): Promise<PrStatus>;
  /**
   * Arm auto-merge for the reviewed commit only: the forge refuses when the
   * PR's head is not `headSha` (GitHub: `--match-head-commit`), so a push that
   * lands after the review can never merge through this arm. `headSha` must be
   * a full SHA; anything else throws before the forge is asked. `merge` is the
   * route the arm guard read (DOR-3256): `queue` passes no method flag (the
   * queue sets it), `squash` passes `--squash`.
   */
  arm(pr: number, headSha: string, merge: ArmMerge): Promise<void>;
  /**
   * The repository's default branch, from the forge. Optional: a forge without
   * it reads as unknown, and the arm guard refuses.
   */
  defaultBranch?(): Promise<string>;
  /**
   * How a merge into `base` would go (DOR-3256). Optional: a forge without it
   * reads as unknown, and the arm guard refuses.
   */
  mergeSettings?(base: string): Promise<MergeSettings>;
  /** Disarm auto-merge. */
  disarm(pr: number): Promise<void>;
  /**
   * Review a PR as the signed-in account (spec `flow-multiproject` §7.5). A
   * forge refuses a review of one's own PR, so when the signed-in account wrote
   * it, an approval posts nothing and a request for changes posts a comment.
   */
  review(pr: number, input: ReviewInput): Promise<ReviewOutcome>;
  /**
   * What a merge made (the post-merge squash check): the PR's state, the
   * commit its merge put on the base (`null` until it merged), and who wrote
   * it. Optional: a forge without it cannot be squash-checked.
   */
  mergeInfo?(pr: number): Promise<MergeInfo>;
  /**
   * Every PR in the base's merge queue or armed to merge, with its files, or
   * `null` when the forge could not read them all. Read-only. Optional: a
   * forge without it cannot arm a dependency PR.
   */
  dependencyQueue?(base: string): Promise<QueuedPr[] | null>;
  /** Everything the arm guard reads about a PR. */
  armFacts(pr: number): Promise<ArmFacts>;
  /**
   * Every open PR from the repository's own branches (none from forks), oldest
   * first, from one fixed read-only call (`open-prs.ts`). Optional: a forge without it cannot count open PRs,
   * so the open-PR cap reads as unreadable there and refuses.
   */
  openPrs?(): Promise<OpenPr[]>;
  /** How many commits `sha` is behind `base`. Optional; absent reads as unknown. */
  behindBy?(base: string, sha: string): Promise<number>;
  /**
   * When a person last added `label` to the PR, ISO-8601, or `null` when it is
   * not on the PR by its event history (never added, or removed since) or the
   * newest add was not a person's.
   * Optional; absent reads as never.
   */
  labelledAt?(pr: number, label: string): Promise<string | null>;
  /**
   * Whether `label` was ever added to the PR, by anyone, even if it was removed
   * since (DOR-3768: a `review:deep` an agent took off still counts). Optional;
   * absent reads as unknown, and the guard counts unknown as yes.
   */
  labelEverAdded?(pr: number, label: string): Promise<boolean>;
  /**
   * When `sha` arrived as the head of PR `pr` (head branch `branch`),
   * ISO-8601, from server times a commit's own dates cannot move: the later of
   * the branch's newest push, which must have left `sha` (`github.ts`,
   * `arrivalFromChange`), and, when a push to `branch` made a check suite, what
   * `headArrival` reads from the suites and the PR's force-pushes. `null` when
   * that cannot be told. Optional; absent reads as unknown.
   */
  headPushedAt?(pr: number, sha: string, branch: string): Promise<string | null>;
  /**
   * The newest check run named `name` on commit `sha` (`sha` a full SHA):
   * `success` when it finished green, `pending` while it runs, `failure` when
   * it finished any other way (skipped and neutral included), `missing` when
   * no run of that name reported on that commit. Check runs only, never commit
   * statuses. Optional: a forge without it reads as unknown, and the arm guard
   * refuses.
   *
   * With `workflow` (a workflow file path, `land.securityWorkflow`; the arm
   * guard always passes it), only runs that are jobs of a GitHub Actions run of
   * exactly that file count, and a name reported only from anywhere else is
   * `workflow-missing`. Without it, every source counts, and more than one
   * source (two workflow files, or another app) is `ambiguous`.
   *
   * A forge that ties the check to `workflow` answers a {@link CheckRunRead},
   * which also lists the same-name runs it did not count; a plain state means
   * it ignored none.
   */
  checkRunAt?(sha: string, name: string, workflow?: string): Promise<CheckRunState | CheckRunRead>;
  /** Post a plain comment on a PR as the signed-in account. */
  comment(pr: number, body: string): Promise<void>;
  /**
   * Dispatch `workflow` on `ref` with exactly the inputs `sha` and `nonce`
   * (GitHub: `gh workflow run <workflow> --ref <ref> -f sha=… -f nonce=…`).
   */
  dispatchWorkflow(
    workflow: string,
    ref: string,
    inputs: { sha: string; nonce: string }
  ): Promise<void>;
  /** The recent dispatched runs of `workflow` on `branch`, newest first. */
  workflowRuns(workflow: string, branch: string): Promise<WorkflowRun[]>;
  /**
   * The checks a merge into `base` requires (branch protection and rulesets
   * together), an empty list when it requires none, or `null` when the forge
   * cannot tell. Optional: a forge without it can never show that a repo
   * requires no checks, so a PR with no checks never counts as passed there.
   */
  requiredChecks?(base: string): Promise<string[] | null>;
  /**
   * Merge-group attempts on `base` in the last `sinceMinutes` minutes that had
   * failing checks. `checkNames` narrows `failing` to those names; empty keeps
   * every failing check.
   */
  recentGroupFailures(
    base: string,
    checkNames: readonly string[],
    sinceMinutes: number
  ): Promise<GroupFailure[]>;
}

/** Which forge and repository a remote points at. */
export interface ForgeTarget {
  /** `github.com`, or the `GH_HOST` it matched. */
  host: string;
  /** `owner/name`. */
  repo: string;
}

/** Builds a {@link Forge} for one repository. The CLI wires the GitHub one; tests pass a fake. */
export type ForgeFactory = (target: ForgeTarget) => Forge;

/**
 * The forge could not be read or refused a write (exit 4, the code for an
 * unreachable remote service, shared with the tracker).
 */
export class ForgeError extends FlowError {
  /** @param message - What failed, naming the repository or PR. */
  constructor(message: string) {
    super(message, EXIT.tracker);
  }
}

/** The owner/name part of a remote path: `owner/name` with an optional `.git`. */
const REPO_PATH = /^\/?([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/;

/**
 * Where a git remote points: its host and `owner/name`. Accepts
 * `https://host/owner/name(.git)`, `ssh://git@host/owner/name(.git)` and
 * `git@host:owner/name(.git)`.
 *
 * @param originUrl - The remote URL (`git remote get-url origin`).
 * @param env - Environment variables; `GH_HOST` names a GitHub Enterprise host.
 * @returns The target.
 * @throws {ConfigError} When the remote is not on github.com or `GH_HOST` (exit 3).
 */
export function forgeTargetFor(
  originUrl: string,
  env: Readonly<Record<string, string | undefined>>
): ForgeTarget {
  const url = originUrl.trim();
  let host: string | undefined;
  let repoPath: string | undefined;
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(url);
  if (scp) {
    host = scp[1];
    repoPath = scp[2];
  } else {
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      repoPath = parsed.pathname;
    } catch {
      host = undefined;
    }
  }
  const allowed = new Set(['github.com', env.GH_HOST].filter((h): h is string => !!h));
  const match = repoPath === undefined ? null : REPO_PATH.exec(repoPath);
  if (host === undefined || !allowed.has(host.toLowerCase()) || match === null) {
    throw new ConfigError(`flow drain supports GitHub only today; origin is ${url || 'not set'}`);
  }
  return { host: host.toLowerCase(), repo: `${match[1]}/${match[2]}` };
}
