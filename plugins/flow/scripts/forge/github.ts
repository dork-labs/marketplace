/**
 * The GitHub {@link Forge} (spec `flow-handoff-dispatch` §4.6): every call is
 * the `gh` CLI run through the injected process runner with an argv array, so
 * no argument can reach a shell and tests replay recorded `gh` output.
 *
 * The failing-check rule: a check run that concluded with anything but
 * `SUCCESS`, `NEUTRAL` or `SKIPPED` (so `STARTUP_FAILURE`, `STALE` and any
 * conclusion GitHub adds later count as failing, never as passed), or a commit
 * status whose state is `FAILURE` or `ERROR`.
 *
 * Merge groups: GitHub names each merge-group branch
 * `gh-readonly-queue/<base>/pr-<n>-<base sha>`, which names the PR the attempt
 * was created for but not the PRs queued ahead of it. So a group may hold any
 * PR whose attempt started from the same base commit, and
 * {@link GroupFailure.prs} lists all of them: a PR's innocence is never proven
 * by a group that might have contained it.
 *
 * Dependency-free: node builtins only.
 *
 * @module @dorkos/flow/forge/github
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ProcessRunner } from '../cli/context.ts';
import type { MergeSettings } from '../land/arm-decision.ts';
import { isBranchName, isFullSha, isNonce, isWorkflowName } from '../land/validate.ts';
import { OPEN_PR_LIST_LIMIT, openPrListArgs, parseOpenPrs } from './open-prs.ts';
import {
  ForgeError,
  IGNORED_CHECKS_MAX,
  type ArmFacts,
  type CheckRunRead,
  type FailingCheck,
  type Forge,
  type ForgePr,
  type ForgeTarget,
  type GroupFailure,
  type IgnoredCheckRun,
  type IgnoredCheckSource,
  type MergeInfo,
  type QueuedPr,
  type PrStatus,
  type WorkflowRun,
} from './types.ts';

/** The check run conclusions that do not count as failing; every other conclusion does. */
const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/** Whether a conclusion (any case; empty while running) counts as failing. */
function concludedFailing(conclusion: unknown): boolean {
  const value = (str(conclusion) ?? '').toUpperCase();
  return value !== '' && !PASSING_CONCLUSIONS.has(value);
}
/** A commit status state that counts as failing. */
const FAILING_STATES = new Set(['FAILURE', 'ERROR']);
/** How many merge-group runs one {@link Forge.recentGroupFailures} call reads. */
const RUN_LIST_LIMIT = 100;
/** How long one `gh` call may take. */
const GH_TIMEOUT_MS = 60_000;

/** What {@link createGithubForge} needs. */
export interface GithubForgeOptions {
  /** The repository. */
  target: ForgeTarget;
  /** Runs `gh` with no shell. */
  runProcess: ProcessRunner;
  /** The clock (for the merge-group window). */
  now(): Date;
}

/** A plain object, or `undefined`. */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A string field, or `undefined`. */
function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * The failing checks in a `statusCheckRollup`: check runs by conclusion,
 * commit statuses by state.
 *
 * @param rollup - The `statusCheckRollup` array from `gh pr view --json`.
 * @returns Every failing check, in rollup order.
 */
export function failingChecks(rollup: unknown): FailingCheck[] {
  if (!Array.isArray(rollup)) return [];
  const failing: FailingCheck[] = [];
  for (const entry of rollup) {
    const check = record(entry);
    if (check === undefined) continue;
    const state = (str(check.state) ?? '').toUpperCase();
    if (!concludedFailing(check.conclusion) && !FAILING_STATES.has(state)) continue;
    const workflow = str(check.workflowName);
    failing.push({
      name: str(check.name) ?? str(check.context) ?? '(unnamed check)',
      url: str(check.detailsUrl) ?? str(check.targetUrl) ?? null,
      ...(workflow ? { workflow } : {}),
      ...(passedLater(check, rollup) ? { superseded: true } : {}),
    });
  }
  return failing;
}

/**
 * Whether a later run of this check run succeeded, with no run of it unfinished:
 * every run at a head stays in the rollup, so each label change leaves its old
 * reds behind. A time that can't be read, or a tie, counts as not later, so the
 * red stands. Missing or blank check/workflow identity cannot prove replacement.
 */
function passedLater(check: Record<string, unknown>, rollup: unknown[]): boolean {
  const name = str(check.name);
  const workflow = str(check.workflowName);
  if (name === undefined || name.trim() === '') return false;
  if (workflow === undefined || workflow.trim() === '') return false;
  const runs = rollup
    .map(record)
    .filter((run) => run !== undefined)
    .filter((run) => str(run.name) === name && str(run.workflowName) === workflow);
  if (runs.some((run) => str(run.status)?.toUpperCase() !== 'COMPLETED')) return false;
  const started = Date.parse(str(check.startedAt) ?? '');
  return runs.some(
    (run) =>
      str(run.conclusion)?.toUpperCase() === 'SUCCESS' &&
      Date.parse(str(run.startedAt) ?? '') > started
  );
}

/**
 * How many checks in `statusCheckRollup` have not finished: a check run whose
 * `status` is not `COMPLETED`, or a commit status still `PENDING` or `EXPECTED`.
 *
 * A PR with no checks at all, or a rollup that cannot be read, counts as one
 * pending check: nothing has passed yet (checks may not have registered), so
 * nothing may treat it as passed.
 *
 * @param rollup - The `statusCheckRollup` array from `gh pr view --json`.
 * @returns The count; at least 1 when there are no checks.
 */
export function pendingChecks(rollup: unknown): number {
  if (!Array.isArray(rollup) || rollup.length === 0) return 1;
  let pending = 0;
  for (const entry of rollup) {
    const check = record(entry);
    if (check === undefined) continue;
    const status = str(check.status)?.toUpperCase();
    const state = str(check.state)?.toUpperCase();
    if (
      status !== undefined ? status !== 'COMPLETED' : state === 'PENDING' || state === 'EXPECTED'
    ) {
      pending += 1;
    }
  }
  return pending;
}

/**
 * How many checks in `statusCheckRollup` the head commit has reported at all,
 * finished or not; `undefined` when the rollup cannot be read, so nothing
 * mistakes an unreadable answer for "no checks".
 *
 * @param rollup - The `statusCheckRollup` array from `gh pr view --json`.
 * @returns The count, or `undefined`.
 */
export function reportedChecks(rollup: unknown): number | undefined {
  return Array.isArray(rollup) ? rollup.length : undefined;
}

/**
 * The names of the checks in `statusCheckRollup`: a check run's `name`, a
 * commit status's `context` (the names branch protection requires);
 * `undefined` when the rollup cannot be read.
 *
 * @param rollup - The `statusCheckRollup` array from `gh pr view --json`.
 * @returns The names, in rollup order, or `undefined`.
 */
export function checkNames(rollup: unknown): string[] | undefined {
  if (!Array.isArray(rollup)) return undefined;
  return rollup.flatMap((entry) => {
    const check = record(entry);
    const name = str(check?.name) ?? str(check?.context);
    return name === undefined ? [] : [name];
  });
}

/**
 * The checks a merge into a branch requires, from two `gh api` answers:
 * `repos/{repo}/rules/branches/{branch}` (rulesets: every
 * `required_status_checks` rule's contexts) and `repos/{repo}/branches/{branch}`
 * (classic protection: its `required_status_checks` contexts and checks, unless
 * `enforcement_level` is `off`). Both shapes are the ones GitHub returned for
 * dork-labs/marketplace and dork-labs/loop on 2026-10-03.
 *
 * A protected branch whose answer carries no `protection` object (GitHub
 * leaves it out for some tokens) is unknown, never "requires none".
 *
 * @param rules - The parsed rules answer: every rule, all pages flattened.
 * @param branch - The parsed branch answer (an object).
 * @returns The required check names, deduplicated and sorted (empty when none
 *   is required), or `null` when either answer is not in a shape it knows.
 */
export function parseRequiredChecks(rules: unknown, branch: unknown): string[] | null {
  const branchView = record(branch);
  if (!Array.isArray(rules) || branchView === undefined) return null;
  if (branchView.protected === true && record(branchView.protection) === undefined) return null;
  const names = new Set<string>();
  for (const entry of rules) {
    const rule = record(entry);
    if (rule?.type !== 'required_status_checks') continue;
    const checks = record(rule.parameters)?.required_status_checks;
    if (!Array.isArray(checks)) return null;
    for (const check of checks) {
      const context = str(record(check)?.context);
      if (context !== undefined) names.add(context);
    }
  }
  const classic = record(record(branchView.protection)?.required_status_checks);
  if (classic !== undefined && str(classic.enforcement_level) !== 'off') {
    for (const context of Array.isArray(classic.contexts) ? classic.contexts : []) {
      if (typeof context === 'string') names.add(context);
    }
    for (const check of Array.isArray(classic.checks) ? classic.checks : []) {
      const context = str(record(check)?.context);
      if (context !== undefined) names.add(context);
    }
  }
  return [...names].sort();
}

/**
 * How a base branch merges (DOR-3256), from its rules (`GET
 * repos/{repo}/rules/branches/{branch}`, one rule per entry) and the
 * repository (`GET repos/{repo}`):
 *
 * - `queueMethod`: the `merge_queue` rule's `merge_method`, upper-cased; `''`
 *   when a queue rule names none or two queue rules disagree (both refuse);
 *   `null` when there is no queue rule.
 * - `squashAllowed`: the repository's `allow_squash_merge`, `null` when absent
 *   (GitHub omits it for an account without push access).
 * - `allowedMethods`: what every `pull_request` rule's `allowed_merge_methods`
 *   leaves, lower-cased; `null` when no rule limits them.
 *
 * @param rules - The parsed rules answer.
 * @param repo - The parsed repository answer.
 * @returns The settings, or `null` when either answer is not in a shape it knows.
 */
export function parseMergeSettings(rules: unknown, repo: unknown): MergeSettings | null {
  const repoView = record(repo);
  if (!Array.isArray(rules) || repoView === undefined) return null;
  let queueMethod: string | null = null;
  let allowedMethods: string[] | null = null;
  for (const entry of rules) {
    const rule = record(entry);
    if (rule === undefined) return null;
    if (rule.type === 'merge_queue') {
      const method = str(record(rule.parameters)?.merge_method)?.toUpperCase() ?? '';
      queueMethod = queueMethod === null || queueMethod === method ? method : '';
    } else if (rule.type === 'pull_request') {
      const allowed = record(rule.parameters)?.allowed_merge_methods;
      if (allowed === undefined) continue;
      if (!Array.isArray(allowed)) return null;
      const methods = allowed
        .filter((m): m is string => typeof m === 'string')
        .map((m) => m.toLowerCase());
      allowedMethods =
        allowedMethods === null ? methods : allowedMethods.filter((m) => methods.includes(m));
    }
  }
  const squash = repoView.allow_squash_merge;
  return {
    queueMethod,
    squashAllowed: typeof squash === 'boolean' ? squash : null,
    allowedMethods,
  };
}

/**
 * The base's merge queue from GraphQL (`repository.mergeQueue(branch)`), which
 * sees a queue set in rulesets or in classic branch protection: its method
 * upper-cased, `''` for a queue with no readable method, `null` for no queue,
 * or `undefined` when the answer is not in a shape it knows (or has errors).
 *
 * @param raw - The parsed GraphQL answer.
 * @returns The queue's method.
 */
export function parseMergeQueue(raw: unknown): string | null | undefined {
  const answer = record(raw);
  if (answer === undefined || answer.errors !== undefined) return undefined;
  const repository = record(record(answer.data)?.repository);
  if (repository === undefined || !('mergeQueue' in repository)) return undefined;
  if (repository.mergeQueue === null) return null;
  const queue = record(repository.mergeQueue);
  if (queue === undefined) return undefined;
  return str(record(queue.configuration)?.mergeMethod)?.toUpperCase() ?? '';
}

/**
 * One queue method from the two reads: either one seeing a queue means there
 * is one, and two that disagree read as `''` (refused).
 *
 * @param rules - The rules endpoint's answer.
 * @param graphql - GraphQL's answer.
 * @returns The method, `''`, or `null` when neither sees a queue.
 */
export function combineQueueMethods(rules: string | null, graphql: string | null): string | null {
  if (rules === null) return graphql;
  if (graphql === null || graphql === rules) return rules;
  return '';
}

/**
 * Parse `gh pr view --json state,autoMergeRequest,statusCheckRollup,headRefOid,baseRefName,mergeable,mergeStateStatus,isCrossRepository`.
 *
 * @param raw - The parsed JSON.
 * @param queued - Whether the PR is in the merge queue (a separate GraphQL read).
 * @param where - `owner/name#n`, for the error.
 * @returns The status.
 * @throws {ForgeError} When the answer has no recognizable state or head: a
 *   read that cannot be understood is an error, never "merged".
 */
export function parsePrView(raw: unknown, queued: boolean, where: string): PrStatus {
  const view = record(raw);
  const state = str(view?.state)?.toUpperCase();
  const headSha = str(view?.headRefOid);
  if (
    view === undefined ||
    headSha === undefined ||
    !['OPEN', 'MERGED', 'CLOSED'].includes(state ?? '')
  ) {
    throw new ForgeError(`gh returned an unreadable pull request for ${where}`);
  }
  return {
    state: (state as string).toLowerCase() as PrStatus['state'],
    failing: failingChecks(view.statusCheckRollup),
    pendingChecks: pendingChecks(view.statusCheckRollup),
    checksReported: reportedChecks(view.statusCheckRollup),
    checkNames: checkNames(view.statusCheckRollup),
    armed: view.autoMergeRequest !== null && view.autoMergeRequest !== undefined,
    queued,
    headSha,
    base: str(view.baseRefName) ?? '',
    conflicting:
      str(view.mergeable)?.toUpperCase() === 'CONFLICTING' ||
      str(view.mergeStateStatus)?.toUpperCase() === 'DIRTY',
    fromFork: view.isCrossRepository !== false,
  };
}

/**
 * One `statusCheckRollup` entry's `gh pr checks` bucket: a check run by its
 * status and conclusion, a commit status by its state. Anything unfinished is
 * `pending`; a conclusion this file does not count as passing is `fail`.
 *
 * @param entry - One rollup entry.
 * @returns pass, fail, pending, skipping or cancel.
 */
export function checkBucket(entry: Record<string, unknown>): string {
  const status = str(entry.status)?.toUpperCase();
  if (status !== undefined) {
    if (status !== 'COMPLETED') return 'pending';
    const conclusion = (str(entry.conclusion) ?? '').toUpperCase();
    if (conclusion === 'SKIPPED') return 'skipping';
    if (conclusion === 'CANCELLED') return 'cancel';
    return concludedFailing(conclusion) || conclusion === '' ? 'fail' : 'pass';
  }
  const state = (str(entry.state) ?? '').toUpperCase();
  if (state === 'SUCCESS') return 'pass';
  if (state === 'PENDING' || state === 'EXPECTED') return 'pending';
  return 'fail';
}

/**
 * Parse the arm guard's read of a PR: `gh pr view --json
 * state,isDraft,labels,reviewDecision,statusCheckRollup,headRefOid,headRefName,baseRefName,isCrossRepository,changedFiles`
 * plus the PR's file list (`files`, each `{ filename, previous_filename }`).
 *
 * @param raw - The parsed `gh pr view` JSON.
 * @param files - Every file entry from the files endpoint, or `null` when it could not be read.
 * @param where - `owner/name#n`, for the error.
 * @returns The facts; `labels` is `null` unless every name is readable, and
 *   `files` is `null` unless the list is whole (its length equals `changedFiles`).
 * @throws {ForgeError} When the answer has no state or head.
 */
export function parseArmFacts(raw: unknown, files: unknown[] | null, where: string): ArmFacts {
  const view = record(raw);
  const headRefOid = str(view?.headRefOid);
  const state = str(view?.state);
  if (view === undefined || headRefOid === undefined || state === undefined) {
    throw new ForgeError(`gh returned an unreadable pull request for ${where}`);
  }
  const rollup = Array.isArray(view.statusCheckRollup) ? view.statusCheckRollup : [];
  const checks = rollup.flatMap((entry) => {
    const check = record(entry);
    if (check === undefined) return [];
    return [
      {
        name: str(check.name) ?? str(check.context) ?? '(unnamed check)',
        bucket: checkBucket(check),
      },
    ];
  });
  // Never drop an unreadable entry: it could be a hold label. Only a real,
  // wholly readable array (including []) establishes which labels are on.
  let labels: ArmFacts['labels'] = null;
  if (Array.isArray(view.labels)) {
    labels = [];
    for (const label of view.labels) {
      const name = str(record(label)?.name);
      if (name === undefined || name.trim() === '') {
        labels = null;
        break;
      }
      labels.push({ name });
    }
  }
  let paths: string[] | null = null;
  // A count of 0 is what GitHub reports while it is still working out a new
  // PR's diff, so it never stands for "touches nothing".
  if (
    files !== null &&
    typeof view.changedFiles === 'number' &&
    view.changedFiles > 0 &&
    files.length === view.changedFiles
  ) {
    paths = [];
    for (const entry of files) {
      const file = record(entry);
      const name = str(file?.filename);
      if (name === undefined) {
        paths = null;
        break;
      }
      paths.push(name);
      const previous = str(file?.previous_filename);
      if (previous !== undefined && previous !== '') paths.push(previous);
    }
  }
  return {
    state: state.toUpperCase(),
    isDraft: view.isDraft === true,
    labels,
    reviewDecision: str(view.reviewDecision) ?? '',
    checks,
    headRefOid,
    headRefName: str(view.headRefName) ?? '',
    baseRefName: str(view.baseRefName) ?? '',
    // Only an explicit false is "not a fork"; anything else the guard refuses.
    isCrossRepository: view.isCrossRepository === false ? false : true,
    files: paths,
  };
}

/**
 * Parse `gh run list --json databaseId,displayTitle,headSha,status,conclusion,url`.
 *
 * @param raw - The parsed JSON.
 * @returns The runs that parse; others are dropped.
 */
export function parseWorkflowRuns(raw: unknown): WorkflowRun[] {
  if (!Array.isArray(raw)) throw new ForgeError('gh run list returned something other than a list');
  return raw.flatMap((entry) => {
    const run = record(entry);
    if (run === undefined || typeof run.databaseId !== 'number') return [];
    return [
      {
        id: run.databaseId,
        title: str(run.displayTitle) ?? '',
        headSha: (str(run.headSha) ?? '').toLowerCase(),
        completed: (str(run.status) ?? '').toLowerCase() === 'completed',
        conclusion: (str(run.conclusion) ?? '').toLowerCase(),
        url: str(run.url) ?? null,
      },
    ];
  });
}

/**
 * Parse `gh pr view --json state,mergeCommit,author`.
 *
 * @param raw - The parsed JSON.
 * @param where - `owner/name#n`, for the error.
 * @returns The merge info; `mergeCommit` only when it is a full SHA.
 * @throws {ForgeError} When the answer has no recognizable state.
 */
export function parseMergeInfo(raw: unknown, where: string): MergeInfo {
  const view = record(raw);
  const state = str(view?.state)?.toUpperCase();
  if (view === undefined || !['OPEN', 'MERGED', 'CLOSED'].includes(state ?? '')) {
    throw new ForgeError(`gh returned an unreadable pull request for ${where}`);
  }
  const oid = str(record(view.mergeCommit)?.oid)?.toLowerCase();
  return {
    state: (state as string).toLowerCase() as MergeInfo['state'],
    mergeCommit: oid !== undefined && isFullSha(oid) ? oid : null,
    author: str(record(view.author)?.login) ?? null,
  };
}

/**
 * The read-only GraphQL query {@link Forge.dependencyQueue} pages through: the
 * base's merge queue and the open PRs, each with its changed-file count and
 * first 100 files. A fixed string; only the variables change.
 */
export const DEPENDENCY_QUEUE_QUERY =
  'query($owner:String!,$name:String!,$base:String!,$cursor:String){repository(owner:$owner,name:$name){' +
  'mergeQueue(branch:$base){entries(first:100){totalCount nodes{pullRequest{number}}}}' +
  'pullRequests(states:OPEN,baseRefName:$base,first:50,after:$cursor){pageInfo{hasNextPage endCursor}' +
  'nodes{number isInMergeQueue autoMergeRequest{enabledAt} changedFiles files(first:100){nodes{path}}}}}}';

/** How many pages of open PRs one read takes before it calls the queue unreadable. */
const DEPENDENCY_QUEUE_PAGES = 10;

/**
 * One page of {@link DEPENDENCY_QUEUE_QUERY}'s answer.
 *
 * @param raw - The parsed JSON.
 * @returns The queued or armed PRs on the page, whether there is another page
 *   and its cursor, and the queue's PR numbers; `null` when the answer is not
 *   in the shape asked for.
 */
export function parseDependencyPage(raw: unknown): {
  prs: QueuedPr[];
  queued: Set<number>;
  queueComplete: boolean;
  next: string | null;
} | null {
  const repo = record(record(record(raw)?.data)?.repository);
  const pulls = record(repo?.pullRequests);
  const page = record(pulls?.pageInfo);
  if (
    repo === undefined ||
    pulls === undefined ||
    page === undefined ||
    !Array.isArray(pulls.nodes)
  ) {
    return null;
  }
  const queue = record(record(repo.mergeQueue)?.entries);
  const queued = new Set<number>();
  let queueComplete = true;
  if (queue !== undefined) {
    const nodes = Array.isArray(queue.nodes) ? queue.nodes : [];
    for (const node of nodes) {
      const n = record(record(node)?.pullRequest)?.number;
      if (typeof n === 'number') queued.add(n);
    }
    queueComplete = typeof queue.totalCount === 'number' && queue.totalCount === nodes.length;
  }
  const prs: QueuedPr[] = [];
  for (const node of pulls.nodes) {
    const pr = record(node);
    if (pr === undefined || typeof pr.number !== 'number') return null;
    const armed = record(pr.autoMergeRequest) !== undefined;
    const inQueue = pr.isInMergeQueue === true || queued.has(pr.number);
    if (!armed && !inQueue) continue;
    const fileNodes = record(pr.files)?.nodes;
    const paths = Array.isArray(fileNodes)
      ? fileNodes.flatMap((f) => {
          const p = str(record(f)?.path);
          return p === undefined ? [] : [p];
        })
      : null;
    const whole =
      paths !== null && typeof pr.changedFiles === 'number' && paths.length === pr.changedFiles;
    prs.push({ number: pr.number, queued: inQueue, armed, files: whole ? paths : null });
  }
  const more = page.hasNextPage === true;
  const cursor = str(page.endCursor) ?? null;
  if (more && cursor === null) return null;
  return { prs, queued, queueComplete, next: more ? cursor : null };
}

/** One merge-group workflow run from `gh run list --json`. */
export interface GroupRun {
  /** The run id. */
  id: number;
  /** The PR the group was created for. */
  pr: number;
  /** The base commit the group started from. */
  baseSha: string;
  /** The group branch. */
  branch: string;
  /** Whether the run concluded as failing. */
  failed: boolean;
}

/** `gh-readonly-queue/<base>/pr-<n>-<base sha>`. */
const GROUP_BRANCH = /^gh-readonly-queue\/(.+)\/pr-(\d+)-([0-9a-f]+)$/;

/**
 * The merge-group runs on `base` created at or after `since`, from
 * `gh run list --event merge_group --json databaseId,headBranch,conclusion,createdAt`.
 * Runs on other bases, older runs and branches that do not parse are dropped.
 *
 * @param raw - The parsed JSON array.
 * @param base - The base branch.
 * @param since - The window's start.
 * @returns The runs.
 */
export function parseGroupRuns(raw: unknown, base: string, since: Date): GroupRun[] {
  if (!Array.isArray(raw)) throw new ForgeError('gh run list returned something other than a list');
  const runs: GroupRun[] = [];
  for (const entry of raw) {
    const run = record(entry);
    const match = GROUP_BRANCH.exec(str(run?.headBranch) ?? '');
    const created = Date.parse(str(run?.createdAt) ?? '');
    if (run === undefined || match === null || match[1] !== base) continue;
    if (!Number.isFinite(created) || created < since.getTime()) continue;
    if (typeof run.databaseId !== 'number') continue;
    runs.push({
      id: run.databaseId,
      pr: Number(match[2]),
      baseSha: match[3],
      branch: match[0],
      failed: concludedFailing(run.conclusion),
    });
  }
  return runs;
}

/**
 * The failing job names from `gh run view <id> --json jobs`.
 *
 * @param raw - The parsed JSON.
 * @returns The names of jobs whose conclusion counts as failing.
 */
export function failingJobs(raw: unknown): string[] {
  const jobs = record(raw)?.jobs;
  if (!Array.isArray(jobs)) throw new ForgeError('gh run view returned no jobs');
  return jobs
    .map(record)
    .filter((job) => concludedFailing(job?.conclusion))
    .map((job) => str(job?.name) ?? '(unnamed job)');
}

/**
 * Fold failed runs into groups: one per group branch, its failing jobs merged,
 * and `prs` every PR whose group started from the same base commit.
 *
 * @param runs - Every merge-group run in the window (failed or not).
 * @param failingByRun - The failing job names of each failed run, by run id.
 * @param checkNames - Keep only these names; empty keeps all.
 * @returns One entry per group with at least one failing check.
 */
export function foldGroups(
  runs: readonly GroupRun[],
  failingByRun: ReadonlyMap<number, readonly string[]>,
  checkNames: readonly string[]
): GroupFailure[] {
  const prsByBase = new Map<string, Set<number>>();
  for (const run of runs) {
    const set = prsByBase.get(run.baseSha) ?? new Set<number>();
    set.add(run.pr);
    prsByBase.set(run.baseSha, set);
  }
  const keep = checkNames.length === 0 ? undefined : new Set(checkNames);
  const groups = new Map<string, GroupFailure>();
  for (const run of runs) {
    const failing = (failingByRun.get(run.id) ?? []).filter((name) => keep?.has(name) ?? true);
    if (failing.length === 0) continue;
    const group = groups.get(run.branch) ?? {
      pr: run.pr,
      prs: [...(prsByBase.get(run.baseSha) ?? [run.pr])].sort((a, b) => a - b),
      failing: [],
    };
    for (const name of failing) if (!group.failing.includes(name)) group.failing.push(name);
    groups.set(run.branch, group);
  }
  return [...groups.values()];
}

/** What {@link parseCheckRunAt} read: the newest run's state, and who reported the name. */
export interface CheckRunsAt {
  /** The newest run there: finished green, still running, finished otherwise, or none. */
  state: 'success' | 'pending' | 'failure' | 'missing';
  /** Every check suite that reported the name on the commit, with the app that made it. */
  suites: Map<number, string>;
  /** The runs of that name `skip` did not count, in the order read. */
  skipped: SkippedCheckRun[];
}

/** A run of the check's name on the commit that {@link parseCheckRunAt}'s `skip` did not count. */
export interface SkippedCheckRun {
  /** Why. */
  source: IgnoredCheckSource;
  /** The check run's id. */
  id: number;
  /** Its suite as GitHub named it, `null` when it named none. */
  suite: number | null;
  /** The app that made it, `''` when GitHub named none. */
  app: string;
  /** Its conclusion, or its status while it is not finished. */
  conclusion: string;
}

/**
 * Security's check on one commit, from that commit's check runs (one
 * `{id, name, head_sha, status, conclusion, suite, app}` JSON object per line):
 * the newest run (highest id) named exactly `name` on exactly `sha`, as
 * GitHub's own required-check rule reads it. A rerun is a new run, so it wins.
 * It also keeps every check suite that reported the name, so a caller can
 * tell whether more than one source did ({@link checkSources}).
 *
 * @param out - The lines.
 * @param sha - The commit asked about.
 * @param name - The check's name, exact.
 * @param skip - When given, says why a run (by its suite: its id, or minus the
 *   run's id when the run named none; its app; its id) does not count, or
 *   `null` when it does. Only counted runs make the state and the suites; the
 *   rest are listed in `skipped`.
 * @returns The newest run's state (`missing` when none matched), the suites,
 *   and the skipped runs.
 * @throws {ForgeError} On a line that is not such an object.
 */
export function parseCheckRunAt(
  out: string,
  sha: string,
  name: string,
  skip?: (suite: number, app: string, id: number) => IgnoredCheckSource | null
): CheckRunsAt {
  let newest: { id: number; status: string; conclusion: string } | null = null;
  const suites = new Map<number, string>();
  const skipped: SkippedCheckRun[] = [];
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue;
    const run = record(safeJson(line));
    if (run === undefined || typeof run.id !== 'number' || str(run.name) === undefined) {
      throw new ForgeError('gh returned a check run flow cannot read');
    }
    if (run.name !== name || (str(run.head_sha) ?? '').toLowerCase() !== sha.toLowerCase()) {
      continue;
    }
    // A run with no suite id counts as a suite of its own: unknown never merges
    // sources, and a negative id never matches a workflow run's suite.
    const suite = typeof run.suite === 'number' ? run.suite : -run.id;
    const app = str(run.app) ?? '';
    const status = (str(run.status) ?? '').toLowerCase();
    const conclusion = (str(run.conclusion) ?? '').toLowerCase();
    const why = skip?.(suite, app, run.id) ?? null;
    if (why !== null) {
      skipped.push({
        source: why,
        id: run.id,
        suite: typeof run.suite === 'number' ? run.suite : null,
        app,
        conclusion: status === 'completed' ? conclusion : status,
      });
      continue;
    }
    suites.set(suite, app);
    if (newest === null || run.id > newest.id) newest = { id: run.id, status, conclusion };
  }
  const state =
    newest === null
      ? 'missing'
      : newest.status !== 'completed'
        ? 'pending'
        : newest.conclusion === 'success'
          ? 'success'
          : 'failure';
  return { state, suites, skipped };
}

/** The longest app slug or workflow path an ignored run keeps. */
const IGNORED_TEXT_MAX = 200;

/** GitHub's text for a log line: one line, no control or direction marks, clipped. */
function plainText(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, ' ')
    .slice(0, IGNORED_TEXT_MAX);
}

/**
 * The runs a read did not count, newest first and at most
 * {@link IGNORED_CHECKS_MAX}, each with the workflow file behind its suite
 * when that is known.
 *
 * @param skipped - What {@link parseCheckRunAt} skipped.
 * @param paths - Each Actions suite's workflow file ({@link parseWorkflowSuites}).
 * @returns The list and how many there were in all.
 */
export function ignoredRuns(
  skipped: readonly SkippedCheckRun[],
  paths: ReadonlyMap<number, string>
): { ignored: IgnoredCheckRun[]; ignoredCount: number } {
  const ignored = [...skipped]
    .sort((a, b) => b.id - a.id)
    .slice(0, IGNORED_CHECKS_MAX)
    .map((run): IgnoredCheckRun => {
      const workflow = run.suite === null ? undefined : paths.get(run.suite);
      return {
        source: run.source,
        app: plainText(run.app),
        ...(workflow === undefined ? {} : { workflow: plainText(workflow) }),
        suiteId: run.suite,
        checkRunId: run.id,
        conclusion: plainText(run.conclusion),
      };
    });
  return { ignored, ignoredCount: skipped.length };
}

/**
 * The workflow file behind each check suite, from a commit's workflow runs
 * (one `{check_suite_id, path}` JSON object per line).
 *
 * @param out - The lines.
 * @returns Suite id to workflow path.
 * @throws {ForgeError} On a line that is not such an object.
 */
export function parseWorkflowSuites(out: string): Map<number, string> {
  const paths = new Map<number, string>();
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue;
    const run = record(safeJson(line));
    if (run === undefined) throw new ForgeError('gh returned a workflow run flow cannot read');
    const path = str(run.path);
    if (typeof run.check_suite_id === 'number' && path !== undefined && path !== '') {
      // Kept whole: the API path carries no `@ref`, and stripping one would
      // fold `pr-gates.yml@x.yml` into `pr-gates.yml` (Security, Dec 22).
      paths.set(run.check_suite_id, path);
    }
  }
  return paths;
}

/**
 * The ids of a commit's workflow runs made by exactly one workflow file (one
 * `{id, check_suite_id, path}` JSON object per line).
 *
 * @param out - The lines.
 * @param workflow - The workflow file's path, exact.
 * @returns The run ids.
 * @throws {ForgeError} On a line that is not such an object.
 */
export function parseWorkflowRunIds(out: string, workflow: string): number[] {
  const ids: number[] = [];
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue;
    const run = record(safeJson(line));
    if (run === undefined) throw new ForgeError('gh returned a workflow run flow cannot read');
    if (typeof run.id === 'number' && str(run.path) === workflow) ids.push(run.id);
  }
  return ids;
}

/**
 * The job ids of one workflow run, every attempt (one `{id}` JSON object per
 * line). An Actions job's id is the id of the check run it reports.
 *
 * @param out - The lines.
 * @returns The job ids.
 * @throws {ForgeError} On a line that is not such an object.
 */
export function parseJobIds(out: string): Set<number> {
  const ids = new Set<number>();
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue;
    const job = record(safeJson(line));
    if (job === undefined || typeof job.id !== 'number') {
      throw new ForgeError('gh returned a workflow job flow cannot read');
    }
    ids.add(job.id);
  }
  return ids;
}

/**
 * How many sources reported Security's check on one commit (backstop B,
 * Security Dec 22): one workflow file per GitHub Actions suite, one app for
 * anything else. Each new event makes a new suite of the same workflow, so
 * re-runs count once; a second workflow, or an app, that also reports the
 * name counts again. An Actions suite with no known workflow counts as its
 * own source, so unknown never makes two sources look like one.
 *
 * @param suites - Suite id to app slug ({@link parseCheckRunAt}).
 * @param paths - Suite id to workflow path ({@link parseWorkflowSuites}).
 * @returns The number of distinct sources.
 */
export function checkSources(suites: Map<number, string>, paths: Map<number, string>): number {
  const sources = new Set<string>();
  for (const [suite, app] of suites) {
    if (app === 'github-actions') {
      sources.add(`actions:${paths.get(suite) ?? `unknown suite ${suite}`}`);
    } else {
      sources.add(`app:${app === '' ? `unknown suite ${suite}` : app}`);
    }
  }
  return sources.size;
}

/**
 * When `label` was last added, from the label events of an issue's event list
 * (one `{event, created_at, name, actor}` JSON object per line, oldest first,
 * as GitHub lists them): the latest `labeled` with no `unlabeled` after it, when
 * a person added it. As in the security gate (`security-label-at-head.mjs`), a
 * newest add by anything else, or with no actor, counts as none, so a bot cannot
 * revive a label a person removed.
 *
 * @param out - The lines.
 * @param label - The label, in any case.
 * @returns The time, or `null` when the label is not on by its history or the
 *   newest add was not a person's.
 * @throws {ForgeError} On a line that is not such an object.
 */
export function parseLabelledAt(out: string, label: string): string | null {
  let at: string | null = null;
  let lastNotAPerson: string | null = null;
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue;
    const event = record(safeJson(line));
    const time = str(event?.created_at);
    if (event === undefined || time === undefined || !Number.isFinite(Date.parse(time))) {
      throw new ForgeError('gh returned a label event flow cannot read');
    }
    if ((str(event.name) ?? '').toLowerCase() !== label.toLowerCase()) continue;
    if (event.event !== 'labeled') {
      at = null;
    } else if (str(event.actor) === 'User') {
      at = lastNotAPerson === time ? null : time;
    } else {
      at = null;
      lastNotAPerson = time;
    }
  }
  return at;
}

/**
 * Whether `label` was ever added, from the same label history
 * {@link parseLabelledAt} reads: any `labeled` event for it, by anyone, even one
 * removed since.
 *
 * @param out - The lines.
 * @param label - The label, in any case.
 * @returns `true` when any add is on record.
 * @throws {ForgeError} On a line that is not such an object.
 */
export function parseLabelEverAdded(out: string, label: string): boolean {
  let added = false;
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue;
    const event = record(safeJson(line));
    if (event === undefined || str(event.created_at) === undefined) {
      throw new ForgeError('gh returned a label event flow cannot read');
    }
    if ((str(event.name) ?? '').toLowerCase() !== label.toLowerCase()) continue;
    if (event.event === 'labeled') added = true;
  }
  return added;
}

/**
 * The read-only GraphQL query for a PR's force-pushes: when each happened and
 * the commit it left as the head. A fixed string; only the variables change.
 */
export const FORCE_PUSHES_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){' +
  'timelineItems(last:100,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){filteredCount nodes{... on HeadRefForcePushedEvent{createdAt afterCommit{oid}}}}}}}';

/** One check suite on a commit: when it was made, and for which branch. */
export interface SuiteSeen {
  /** When GitHub made it. */
  createdAt: string;
  /** The branch the push that made it went to, or `null`. */
  headBranch: string | null;
}

/** One force-push of a PR's head. */
export interface ForcePush {
  /** When it happened. */
  createdAt: string;
  /** The head it left, or `null` when GitHub no longer has it. */
  after: string | null;
}

/**
 * Parse `.check_suites[] | {created_at, head_branch}`, one object per line.
 *
 * @param out - The lines.
 * @returns The suites.
 * @throws {ForgeError} On a line it cannot read.
 */
export function parseSuites(out: string): SuiteSeen[] {
  const suites: SuiteSeen[] = [];
  for (const line of out.split('\n')) {
    if (line.trim() === '') continue;
    const suite = record(safeJson(line));
    const createdAt = str(suite?.created_at);
    if (suite === undefined || createdAt === undefined || !Number.isFinite(Date.parse(createdAt))) {
      throw new ForgeError('gh returned a check suite flow cannot read');
    }
    suites.push({ createdAt, headBranch: str(suite.head_branch) ?? null });
  }
  return suites;
}

/**
 * Parse {@link FORCE_PUSHES_QUERY}'s answer.
 *
 * @param raw - The parsed JSON.
 * @returns Every force-push, or `null` when the answer is not whole (more than
 *   the page holds, or not in the shape asked for): unknown, never "none".
 */
export function parseForcePushes(raw: unknown): ForcePush[] | null {
  const items = record(
    record(record(record(record(raw)?.data)?.repository)?.pullRequest)?.timelineItems
  );
  if (items === undefined || !Array.isArray(items.nodes)) return null;
  // filteredCount, not totalCount: totalCount counts the PR's whole timeline
  // whatever `itemTypes` asks for, so it never matches on a PR with a label.
  if (typeof items.filteredCount !== 'number' || items.filteredCount !== items.nodes.length) {
    return null;
  }
  const pushes: ForcePush[] = [];
  for (const node of items.nodes) {
    const createdAt = str(record(node)?.createdAt);
    if (createdAt === undefined || !Number.isFinite(Date.parse(createdAt))) return null;
    pushes.push({
      createdAt,
      after: str(record(record(node)?.afterCommit)?.oid)?.toLowerCase() ?? null,
    });
  }
  return pushes;
}

/**
 * When `sha` arrived as the head of the PR whose branch is `branch`, from the
 * events that move a head, never from every suite (a workflow that runs on
 * `labeled` makes a new suite each time a label is added):
 *
 * - the PR's last force-push left `sha` as the head: that push's time;
 * - else the earliest suite made for `sha` by a push to `branch` (a commit
 *   pushed to another branch first does not count), when it came after the
 *   last force-push: that suite's time;
 * - else unknown (`null`): the head may have come back by a fast-forward after
 *   a force-push away, or the force-pushes could not be read in full.
 *
 * @param suites - The commit's check suites.
 * @param forcePushes - The PR's force-pushes, or `null` when unknown.
 * @param sha - The head.
 * @param branch - The PR's head branch.
 * @returns The arrival time, or `null`.
 */
export function headArrival(
  suites: readonly SuiteSeen[],
  forcePushes: readonly ForcePush[] | null,
  sha: string,
  branch: string
): string | null {
  if (forcePushes === null) return null;
  const last = [...forcePushes]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .at(-1);
  if (last !== undefined && last.after === sha.toLowerCase()) return last.createdAt;
  const first = suites
    .filter((suite) => suite.headBranch === branch)
    .map((suite) => suite.createdAt)
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  if (first === undefined) return null;
  if (last !== undefined && Date.parse(first) <= Date.parse(last.createdAt)) return null;
  return first;
}

/** The newest change to a branch, from GitHub's repository activity feed. */
export interface BranchChange {
  /** What happened: `push`, `force_push`, `branch_creation` and others. */
  type: string;
  /** The ref it happened to. */
  ref: string;
  /** The commit it left, or `null`. */
  after: string | null;
  /** When GitHub recorded it. */
  at: string;
}

/** The feed's changes that leave a commit as the head by a push to the branch. */
const PUSH_CHANGES: ReadonlySet<string> = new Set(['push', 'force_push', 'branch_creation']);

/**
 * Parse `repos/{repo}/activity?ref=…&direction=desc&per_page=1`'s answer.
 *
 * @param raw - The parsed JSON.
 * @returns The newest change, or `null` when there is none or it is not in the
 *   shape asked for: unknown, never "no change".
 */
export function parseBranchChange(raw: unknown): BranchChange | null {
  if (!Array.isArray(raw)) return null;
  const entry = record(raw[0]);
  const type = str(entry?.activity_type);
  const ref = str(entry?.ref);
  const at = str(entry?.timestamp);
  if (type === undefined || ref === undefined || at === undefined) return null;
  if (!Number.isFinite(Date.parse(at))) return null;
  return { type, ref, after: str(entry?.after)?.toLowerCase() ?? null, at };
}

/**
 * When `sha` last arrived as the head of `branch`, from the branch's activity
 * feed. GitHub stamps the feed when it takes the push, so a commit's own dates
 * cannot move it. Only the branch's newest change counts: it must be a push to
 * this branch that left `sha`, after any force-push that left another commit. A
 * feed behind a new push shows another commit, which is unknown. A later
 * force-push that left `sha` moves the arrival to its own time, so a feed that
 * missed it cannot make the head look older.
 *
 * @param change - The branch's newest change, or `null` when unknown.
 * @param forcePushes - The PR's force-pushes, read in full.
 * @param sha - The head.
 * @param branch - The PR's head branch.
 * @returns The arrival time, or `null`.
 */
export function arrivalFromChange(
  change: BranchChange | null,
  forcePushes: readonly ForcePush[],
  sha: string,
  branch: string
): string | null {
  if (change === null || !PUSH_CHANGES.has(change.type)) return null;
  if (change.ref !== `refs/heads/${branch}` || change.after !== sha.toLowerCase()) return null;
  const arrived = Date.parse(change.at);
  const moved = forcePushes.filter((push) => push.after !== sha.toLowerCase());
  if (moved.some((push) => Date.parse(push.createdAt) >= arrived)) return null;
  let latest = change.at;
  for (const push of forcePushes) {
    if (push.after === sha.toLowerCase() && Date.parse(push.createdAt) > Date.parse(latest)) {
      latest = push.createdAt;
    }
  }
  return latest;
}

/**
 * Build the GitHub forge for one repository.
 *
 * @param options - The repository, the process runner and the clock.
 * @returns The forge.
 */
export function createGithubForge(options: GithubForgeOptions): Forge {
  const { target, runProcess } = options;
  const [owner, name] = target.repo.split('/');
  const repoArg = target.host === 'github.com' ? target.repo : `${target.host}/${target.repo}`;
  const hostArgs = target.host === 'github.com' ? [] : ['--hostname', target.host];

  /** Run gh; a failure to start or a non-zero exit is a ForgeError naming `what`. */
  async function gh(args: readonly string[], what: string): Promise<string> {
    let result;
    try {
      result = await runProcess('gh', args, { timeoutMs: GH_TIMEOUT_MS });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ForgeError(
        `${what}: could not run gh (${message}); install the GitHub CLI and sign in with "gh auth login"`
      );
    }
    if (result.code !== 0) {
      throw new ForgeError(`${what}: ${result.stderr.trim() || `gh exited ${result.code}`}`);
    }
    return result.stdout;
  }

  /** Run gh and parse its stdout as JSON. */
  async function ghJson(args: readonly string[], what: string): Promise<unknown> {
    const text = await gh(args, what);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ForgeError(`${what}: gh printed something other than JSON`);
    }
  }

  async function inMergeQueue(pr: number): Promise<boolean> {
    const query =
      'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){isInMergeQueue}}}';
    const raw = await ghJson(
      [
        'api',
        'graphql',
        ...hostArgs,
        '-f',
        `query=${query}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `name=${name}`,
        '-F',
        `number=${pr}`,
      ],
      `reading whether ${target.repo}#${pr} is queued`
    );
    const pull = record(record(record(record(raw)?.data)?.repository)?.pullRequest);
    return pull?.isInMergeQueue === true;
  }

  /**
   * Every rule on `base`, from every ruleset. 30 to a page by default: one page
   * could miss a rule and read as "none". --paginate with --jq '.[]' prints
   * each rule of every page on a line of its own.
   */
  async function branchRules(base: string, what: string): Promise<unknown[]> {
    const ref = base.split('/').map(encodeURIComponent).join('/');
    const lines = (
      await gh(
        [
          'api',
          ...hostArgs,
          '--paginate',
          '--jq',
          '.[]',
          `repos/${target.repo}/rules/branches/${ref}?per_page=100`,
        ],
        what
      )
    )
      .split('\n')
      .filter((line) => line.trim() !== '');
    const rules: unknown[] = [];
    for (const line of lines) {
      const rule = safeJson(line);
      if (record(rule) === undefined) {
        throw new ForgeError(`${what}: gh printed something other than one rule per line`);
      }
      rules.push(rule);
    }
    return rules;
  }

  return {
    repo: target.repo,

    async branchHead(branch) {
      const ref = branch.split('/').map(encodeURIComponent).join('/');
      let result;
      try {
        result = await runProcess(
          'gh',
          ['api', ...hostArgs, `repos/${target.repo}/git/ref/heads/${ref}`],
          { timeoutMs: GH_TIMEOUT_MS }
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new ForgeError(`reading ${target.repo} ${branch}: could not run gh (${message})`);
      }
      if (result.code !== 0) {
        if (/HTTP 404/.test(result.stderr)) return null;
        throw new ForgeError(`reading ${target.repo} ${branch}: ${result.stderr.trim()}`);
      }
      const sha = str(record(record(safeJson(result.stdout))?.object)?.sha);
      if (sha === undefined)
        throw new ForgeError(`reading ${target.repo} ${branch}: no commit in the answer`);
      return sha;
    },

    async prForBranch(branch) {
      const raw = await ghJson(
        [
          'pr',
          'list',
          '-R',
          repoArg,
          '--head',
          branch,
          '--state',
          'open',
          '--limit',
          String(OPEN_PR_LIST_LIMIT),
          '--json',
          'number,url,headRefOid,isCrossRepository',
        ],
        `listing open PRs for ${target.repo} ${branch}`
      );
      if (!Array.isArray(raw))
        throw new ForgeError(`gh pr list returned something other than a list`);
      // `--head` matches the branch name in every fork too. Only a PR GitHub
      // says is from this repository is the branch's own.
      const own = raw.map(record).find((pr) => pr?.isCrossRepository === false);
      if (own === undefined && raw.length >= OPEN_PR_LIST_LIMIT) {
        throw new ForgeError(
          `gh pr list returned ${raw.length} open pull requests for ${branch}, and there may be more`
        );
      }
      if (own === undefined || typeof own.number !== 'number') return null;
      return {
        number: own.number,
        url: str(own.url) ?? '',
        headSha: str(own.headRefOid) ?? null,
      };
    },

    async createPr(input) {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'flow-pr-'));
      const bodyFile = path.join(dir, 'body.md');
      try {
        writeFileSync(bodyFile, input.body);
        const out = await gh(
          [
            'pr',
            'create',
            '-R',
            repoArg,
            '--head',
            input.head,
            '--base',
            input.base,
            '--title',
            input.title,
            '--body-file',
            bodyFile,
          ],
          `opening a PR on ${target.repo} from ${input.head}`
        );
        const url = out.trim().split('\n').pop() ?? '';
        const number = /\/pull\/(\d+)/.exec(url);
        if (number === null)
          throw new ForgeError(`gh pr create printed no PR address: ${out.trim()}`);
        return { number: Number(number[1]), url, headSha: null } satisfies ForgePr;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },

    async prStatus(pr) {
      const where = `${target.repo}#${pr}`;
      const raw = await ghJson(
        [
          'pr',
          'view',
          String(pr),
          '-R',
          repoArg,
          '--json',
          'state,autoMergeRequest,statusCheckRollup,headRefOid,baseRefName,mergeable,mergeStateStatus,isCrossRepository',
        ],
        `reading ${where}`
      );
      const status = parsePrView(raw, false, where);
      return status.state === 'open' ? { ...status, queued: await inMergeQueue(pr) } : status;
    },

    async arm(pr, headSha, merge) {
      // Fails closed before gh runs: only a whole commit pins the arm, and
      // only a merge the guard read the settings for (DOR-3256).
      if (!/^[0-9a-f]{40}$/i.test(headSha)) {
        throw new ForgeError(
          `arming ${target.repo}#${pr}: "${headSha}" is not a full commit SHA, so nothing was armed`
        );
      }
      if (merge !== 'queue' && merge !== 'squash') {
        throw new ForgeError(
          `arming ${target.repo}#${pr}: no squash route given, so nothing was armed`
        );
      }
      // A merge queue sets the method itself, so flow passes none; without
      // one, gh needs --squash to arm at all.
      await gh(
        [
          'pr',
          'merge',
          String(pr),
          '-R',
          repoArg,
          '--auto',
          ...(merge === 'squash' ? ['--squash'] : []),
          '--match-head-commit',
          headSha,
        ],
        `arming ${target.repo}#${pr} at ${headSha.slice(0, 7)}`
      );
    },

    async defaultBranch() {
      const what = `reading the default branch of ${target.repo}`;
      const branch = str(
        record(await ghJson(['api', ...hostArgs, `repos/${target.repo}`], what))?.default_branch
      );
      if (!isBranchName(branch)) {
        throw new ForgeError(`${what}: GitHub gave no usable branch name`);
      }
      return branch;
    },

    async mergeSettings(base) {
      const what = `reading how ${target.repo} ${base} merges`;
      const settings = parseMergeSettings(
        await branchRules(base, what),
        await ghJson(['api', ...hostArgs, `repos/${target.repo}`], what)
      );
      // The rules endpoint sees only rulesets; a queue set in classic branch
      // protection shows up only here, so both are read (fails closed).
      const query =
        'query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){mergeQueue(branch:$branch){configuration{mergeMethod}}}}';
      const queue = parseMergeQueue(
        await ghJson(
          [
            'api',
            'graphql',
            ...hostArgs,
            '-f',
            `query=${query}`,
            '-f',
            `owner=${owner}`,
            '-f',
            `name=${name}`,
            '-f',
            `branch=${base}`,
          ],
          what
        )
      );
      if (settings === null || queue === undefined) {
        throw new ForgeError(`${what}: GitHub's answer was not in a shape flow knows`);
      }
      return { ...settings, queueMethod: combineQueueMethods(settings.queueMethod, queue) };
    },

    async disarm(pr) {
      await gh(
        ['pr', 'merge', String(pr), '-R', repoArg, '--disable-auto'],
        `disarming ${target.repo}#${pr}`
      );
    },

    async review(pr, input) {
      const where = `${target.repo}#${pr}`;
      const view = record(
        await ghJson(
          ['pr', 'view', String(pr), '-R', repoArg, '--json', 'author'],
          `reading who wrote ${where}`
        )
      );
      const author = str(record(view?.author)?.login);
      const viewer = (
        await gh(['api', ...hostArgs, 'user', '--jq', '.login'], 'reading the signed-in account')
      ).trim();
      const own = author !== undefined && viewer !== '' && author === viewer;
      if (own && input.event === 'approve') return 'skipped';
      const dir = mkdtempSync(path.join(os.tmpdir(), 'flow-review-'));
      const bodyFile = path.join(dir, 'body.md');
      try {
        writeFileSync(bodyFile, input.body);
        if (own) {
          await gh(
            ['pr', 'comment', String(pr), '-R', repoArg, '--body-file', bodyFile],
            `commenting on ${where}`
          );
          return 'commented';
        }
        const flag = input.event === 'approve' ? '--approve' : '--request-changes';
        await gh(
          ['pr', 'review', String(pr), '-R', repoArg, flag, '--body-file', bodyFile],
          `reviewing ${where}`
        );
        return 'reviewed';
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },

    async armFacts(pr) {
      const where = `${target.repo}#${pr}`;
      const raw = await ghJson(
        [
          'pr',
          'view',
          String(pr),
          '-R',
          repoArg,
          '--json',
          'state,isDraft,labels,reviewDecision,statusCheckRollup,headRefOid,headRefName,baseRefName,isCrossRepository,changedFiles',
        ],
        `reading ${where} for the arm guard`
      );
      // The files endpoint pages 100 at a time and stops at 3,000; a list that
      // comes back short is never read as the whole list (parseArmFacts).
      let files: unknown[] | null = null;
      try {
        const out = await gh(
          [
            'api',
            ...hostArgs,
            '--paginate',
            '--jq',
            '.[] | {filename, previous_filename}',
            `repos/${target.repo}/pulls/${pr}/files?per_page=100`,
          ],
          `listing the files of ${where}`
        );
        files = [];
        for (const line of out.split('\n')) {
          if (line.trim() === '') continue;
          const file = safeJson(line);
          if (record(file) === undefined) {
            files = null;
            break;
          }
          files.push(file);
        }
      } catch {
        files = null;
      }
      const facts = parseArmFacts(raw, files, where);
      // The file list is the head's only if the head did not move while it was read.
      if (facts.files !== null) {
        const again = record(
          await ghJson(
            ['pr', 'view', String(pr), '-R', repoArg, '--json', 'headRefOid'],
            `reading ${where} again for the arm guard`
          )
        );
        if (str(again?.headRefOid) !== facts.headRefOid) return { ...facts, files: null };
      }
      return facts;
    },

    async openPrs() {
      return parseOpenPrs(
        await ghJson(openPrListArgs(repoArg), `listing the open pull requests of ${target.repo}`)
      );
    },

    async behindBy(base, sha) {
      if (!isBranchName(base) || !isFullSha(sha)) {
        throw new ForgeError(`not a branch and a full commit: ${base}, ${sha}`);
      }
      const out = await gh(
        ['api', ...hostArgs, `repos/${target.repo}/compare/${base}...${sha}`, '--jq', '.behind_by'],
        `reading how far ${sha.slice(0, 7)} is behind ${base} on ${target.repo}`
      );
      const count = Number(out.trim());
      if (out.trim() === '' || !Number.isInteger(count) || count < 0) {
        throw new ForgeError(
          `gh returned no behind count for ${sha.slice(0, 7)} on ${target.repo}`
        );
      }
      return count;
    },

    async labelledAt(pr, label) {
      const out = await gh(
        [
          'api',
          ...hostArgs,
          '--paginate',
          '--jq',
          '.[] | select(.event == "labeled" or .event == "unlabeled") | {event, created_at, name: .label.name, actor: .actor.type}',
          `repos/${target.repo}/issues/${pr}/events?per_page=100`,
        ],
        `reading the label history of ${target.repo}#${pr}`
      );
      return parseLabelledAt(out, label);
    },

    async labelEverAdded(pr, label) {
      const out = await gh(
        [
          'api',
          ...hostArgs,
          '--paginate',
          '--jq',
          '.[] | select(.event == "labeled" or .event == "unlabeled") | {event, created_at, name: .label.name, actor: .actor.type}',
          `repos/${target.repo}/issues/${pr}/events?per_page=100`,
        ],
        `reading the label history of ${target.repo}#${pr}`
      );
      return parseLabelEverAdded(out, label);
    },

    async headPushedAt(pr, sha, branch) {
      if (!isFullSha(sha)) throw new ForgeError(`not a full commit: ${sha}`);
      const suitesOut = await gh(
        [
          'api',
          ...hostArgs,
          '--paginate',
          '--jq',
          '.check_suites[] | {created_at, head_branch}',
          `repos/${target.repo}/commits/${sha}/check-suites?per_page=100`,
        ],
        `reading the check suites of ${target.repo} ${sha.slice(0, 7)}`
      );
      const raw = await ghJson(
        [
          'api',
          'graphql',
          ...hostArgs,
          '-f',
          `query=${FORCE_PUSHES_QUERY}`,
          '-f',
          `owner=${owner}`,
          '-f',
          `name=${name}`,
          '-F',
          `number=${pr}`,
        ],
        `reading the force-pushes of ${target.repo}#${pr}`
      );
      const suites = parseSuites(suitesOut);
      const forcePushes = parseForcePushes(raw);
      if (forcePushes === null) return null;
      const ref = encodeURIComponent(`refs/heads/${branch}`);
      const change = parseBranchChange(
        await ghJson(
          [
            'api',
            ...hostArgs,
            `repos/${target.repo}/activity?ref=${ref}&direction=desc&per_page=1`,
          ],
          `reading the pushes to ${target.repo} ${branch}`
        )
      );
      const pushed = arrivalFromChange(change, forcePushes, sha, branch);
      if (pushed === null || !suites.some((suite) => suite.headBranch === branch)) return pushed;
      // A suite says when a commit first came, the feed when it last did, so a
      // commit force-pushed away before the PR opened can't come back behind an
      // old suite. Whichever is later: the label has to come after both.
      const seen = headArrival(suites, forcePushes, sha, branch);
      if (seen === null) return null;
      return Date.parse(seen) > Date.parse(pushed) ? seen : pushed;
    },

    async checkRunAt(sha, checkName, workflow) {
      if (!isFullSha(sha)) throw new ForgeError(`not a full commit: ${sha}`);
      const out = await gh(
        [
          'api',
          ...hostArgs,
          '--paginate',
          '--jq',
          '.check_runs[] | {id, name, head_sha, status, conclusion, suite: .check_suite.id, app: .app.slug}',
          `repos/${target.repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(checkName)}&filter=all&per_page=100`,
        ],
        `reading "${checkName}" on ${target.repo} ${sha.slice(0, 7)}`
      );
      const read = parseCheckRunAt(out, sha, checkName);
      if (read.state === 'missing') {
        return workflow === undefined
          ? 'missing'
          : { state: 'missing', ignored: [], ignoredCount: 0 };
      }
      if (workflow === undefined && read.suites.size <= 1) return read.state;
      // Which workflow file made each suite: re-runs of one workflow, or a second source.
      const runs = await gh(
        [
          'api',
          ...hostArgs,
          '--paginate',
          '--jq',
          '.workflow_runs[] | {id, check_suite_id, path}',
          `repos/${target.repo}/actions/runs?head_sha=${sha}&per_page=100`,
        ],
        `reading the workflow runs of ${target.repo} ${sha.slice(0, 7)}`
      );
      const paths = parseWorkflowSuites(runs);
      if (workflow !== undefined) {
        // Hardening: only a job of a run of exactly the configured workflow
        // file counts. Another workflow, another app, a suite with no known
        // workflow, or a check run in that suite that is none of its jobs never
        // does, so a second source cannot make the read green, and it no longer
        // needs to refuse as ambiguous either.
        const jobs = new Set<number>();
        for (const id of parseWorkflowRunIds(runs, workflow)) {
          const listed = await gh(
            [
              'api',
              ...hostArgs,
              '--paginate',
              '--jq',
              '.jobs[] | {id}',
              `repos/${target.repo}/actions/runs/${id}/jobs?filter=all&per_page=100`,
            ],
            `reading the jobs of workflow run ${id} on ${target.repo}`
          );
          for (const job of parseJobIds(listed)) jobs.add(job);
        }
        // Each run that does not count is kept with why, so the guard can
        // leave a trace of it; it never changes the answer.
        const mine = parseCheckRunAt(out, sha, checkName, (suite, app, id) => {
          if (app !== 'github-actions') return 'other-app';
          const file = paths.get(suite);
          if (file === undefined) return 'unknown-suite';
          if (file !== workflow) return 'other-workflow';
          return jobs.has(id) ? null : 'not-a-job';
        });
        const answer: CheckRunRead = {
          state: mine.state === 'missing' ? 'workflow-missing' : mine.state,
          ...ignoredRuns(mine.skipped, paths),
        };
        return answer;
      }
      return checkSources(read.suites, paths) > 1 ? 'ambiguous' : read.state;
    },

    async mergeInfo(pr) {
      const where = `${target.repo}#${pr}`;
      const raw = await ghJson(
        ['pr', 'view', String(pr), '-R', repoArg, '--json', 'state,mergeCommit,author'],
        `reading how ${where} merged`
      );
      return parseMergeInfo(raw, where);
    },

    async dependencyQueue(base) {
      const prs: QueuedPr[] = [];
      const seen = new Set<number>();
      let queued = new Set<number>();
      let cursor: string | null = null;
      for (let page = 0; page < DEPENDENCY_QUEUE_PAGES; page++) {
        let raw: unknown;
        try {
          raw = await ghJson(
            [
              'api',
              'graphql',
              ...hostArgs,
              '-f',
              `query=${DEPENDENCY_QUEUE_QUERY}`,
              '-f',
              `owner=${owner}`,
              '-f',
              `name=${name}`,
              '-f',
              `base=${base}`,
              ...(cursor === null ? [] : ['-f', `cursor=${cursor}`]),
            ],
            `reading the merge queue of ${target.repo}`
          );
        } catch {
          return null;
        }
        const parsed = parseDependencyPage(raw);
        if (parsed === null || !parsed.queueComplete) return null;
        if (page === 0) queued = parsed.queued;
        for (const pr of parsed.prs) {
          if (!seen.has(pr.number)) {
            seen.add(pr.number);
            prs.push(pr);
          }
        }
        if (parsed.next === null) {
          // A queue entry not among the open PRs read is unknown: fail closed.
          for (const n of queued) {
            if (!seen.has(n)) prs.push({ number: n, queued: true, armed: false, files: null });
          }
          return prs;
        }
        cursor = parsed.next;
      }
      return null;
    },

    async comment(pr, body) {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'flow-comment-'));
      const bodyFile = path.join(dir, 'body.md');
      try {
        writeFileSync(bodyFile, body);
        await gh(
          ['pr', 'comment', String(pr), '-R', repoArg, '--body-file', bodyFile],
          `commenting on ${target.repo}#${pr}`
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },

    async dispatchWorkflow(workflow, ref, inputs) {
      // Checked again here, whoever calls: nothing reaches gh that is not
      // exactly a workflow name, a branch name, a full SHA and a nonce.
      if (
        !isWorkflowName(workflow) ||
        !isBranchName(ref) ||
        !isFullSha(inputs.sha) ||
        !isNonce(inputs.nonce)
      ) {
        throw new ForgeError(
          `refusing to dispatch ${JSON.stringify(workflow)} on ${JSON.stringify(ref)}: an argument is not what it should be`
        );
      }
      await gh(
        [
          'workflow',
          'run',
          workflow,
          '--ref',
          ref,
          '-f',
          `sha=${inputs.sha}`,
          '-f',
          `nonce=${inputs.nonce}`,
          '-R',
          repoArg,
        ],
        `dispatching ${workflow} on ${target.repo} ${ref}`
      );
    },

    async workflowRuns(workflow, branch) {
      if (!isWorkflowName(workflow) || !isBranchName(branch)) {
        throw new ForgeError(
          `refusing to list runs of ${JSON.stringify(workflow)} on ${JSON.stringify(branch)}`
        );
      }
      const raw = await ghJson(
        [
          'run',
          'list',
          '-R',
          repoArg,
          '--workflow',
          workflow,
          '--branch',
          branch,
          '--event',
          'workflow_dispatch',
          '--limit',
          '50',
          '--json',
          'databaseId,displayTitle,headSha,status,conclusion,url',
        ],
        `listing runs of ${workflow} on ${target.repo} ${branch}`
      );
      return parseWorkflowRuns(raw);
    },

    async requiredChecks(base) {
      const ref = base.split('/').map(encodeURIComponent).join('/');
      const rules = await branchRules(base, `reading the rules for ${target.repo} ${base}`);
      const branch = await ghJson(
        ['api', ...hostArgs, `repos/${target.repo}/branches/${ref}`],
        `reading the protection of ${target.repo} ${base}`
      );
      return parseRequiredChecks(rules, branch);
    },

    async recentGroupFailures(base, checkNames, sinceMinutes) {
      const since = new Date(options.now().getTime() - sinceMinutes * 60_000);
      const raw = await ghJson(
        [
          'run',
          'list',
          '-R',
          repoArg,
          '--event',
          'merge_group',
          '--limit',
          String(RUN_LIST_LIMIT),
          '--json',
          'databaseId,headBranch,conclusion,createdAt',
        ],
        `listing merge-group runs on ${target.repo}`
      );
      const runs = parseGroupRuns(raw, base, since);
      const failingByRun = new Map<number, string[]>();
      for (const run of runs.filter((r) => r.failed)) {
        const jobs = await ghJson(
          ['run', 'view', String(run.id), '-R', repoArg, '--json', 'jobs'],
          `reading merge-group run ${run.id} on ${target.repo}`
        );
        failingByRun.set(run.id, failingJobs(jobs));
      }
      return foldGroups(runs, failingByRun, checkNames);
    },
  };
}

/** JSON.parse that returns `undefined` instead of throwing. */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
