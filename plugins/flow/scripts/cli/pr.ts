/**
 * `flow pr <identifier> --title <text> --body-file <file> [--arm | --no-arm]`
 * (spec `flow-handoff-dispatch` §4.6): open a drain run's pull request, only
 * after a CLEAN review of the commit origin holds.
 *
 * This is the gate that makes "no PR before a CLEAN review" true in code: the
 * worker brief never runs `gh pr create` itself. The verb
 *
 * 1. refuses (exit 5) unless the run's verdict is `clean` and `reviewedSha` is
 *    the branch head on origin;
 * 2. appends a provenance line to the body when it has none;
 * 3. when an open PR already exists for the branch, records it and exits 5
 *    naming it, so a retry is safe;
 * 4. refuses (exit 5) at the open-PR cap (`pr.maxOpen`, DOR-3341) unless the
 *    item is urgent (P0), naming the PRs that hold the slots; a count that
 *    cannot be read refuses too (`cli/open-prs-read.ts`);
 * 5. otherwise opens the PR against origin's default branch and records
 *    `drain.pr`, and reports its review route (`land/review-route.ts`);
 * 6. names the PR's reviewer in a comment of its own (DOR-3262):
 *    `land.securityPaths.reviewer` when the PR touches a security path (by the
 *    list on the default branch) or flow means to arm it, else `land.reviewer`. Both are handles, so they
 *    come from this machine's settings (`config.local.json`);
 * 7. on `--arm` or `drain.armAutoMerge`, records the PR waiting to arm and
 *    arms it at once when the arm guard allows (`land/arm-guard.ts`). A new PR
 *    has no security label newer than its head, so that wait is the usual case
 *    (DOR-3724): the drain arms it once a person has labelled the head. The
 *    guard's `land.preArm` checks are left to the drain, which arms it after
 *    they pass. A refusal leaves the PR open and unarmed and says why in
 *    `armRefused`; the drain asks the guard again. The verb still exits 0.
 *
 * With `land.openCommand` on the default branch (DOR-5203), step 5 runs the
 * repository's own opener instead of `gh pr create` (`land/open-command.ts`),
 * step 4 is skipped (the opener keeps its own cap) and step 7 never runs: flow
 * records the PR as `openedBy: 'land.openCommand'` with whether the opener
 * armed it (`openerArmed`), and never arms it itself; the drain only restores
 * an arm the opener turned on (`drain/drain-step.ts`). The printed address is
 * checked against the forge's open PR for the branch: another number is an
 * error; when that can't be listed, the PR's head must be the reviewed commit,
 * and no answer records nothing. The body is still signed in
 * step 2; an opener keeps a signature the body already has. An opener that
 * fails, or prints no PR address, is an error (exit 5); flow never falls back
 * to opening the PR itself. When the default branch's config cannot be read
 * (after one retry of the fetch), nothing opens, with or without an opener.
 *
 * @module @dorkos/flow/cli/pr
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { findConfigRoots } from '../config-files.ts';
import { loadConfig } from '../config-load.ts';
import { PreconditionError, UsageError } from '../errors.ts';
import type { LandConfig } from '../config-schema.ts';
import { securityPathsTouched } from '../land/arm-decision.ts';
import { policyFor, refusalSticksToCommit } from '../land/arm-guard.ts';
import { readBaseLand } from '../land/base-config.ts';
import { unknownKeysRefusal } from '../unknown-keys.ts';
import { openWithCommand } from '../land/open-command.ts';
import { describeRoute, reviewRoute, type ReviewRoute } from '../land/review-route.ts';
import { armRefusalFor, withArmRefusal } from '../flow-run.ts';
import { openFlowStateFile } from '../flow-state-file.ts';
import type { Forge, ForgePr } from '../forge/types.ts';
import type { VerbContext, VerbResult } from './context.ts';
import {
  findDrainRun,
  git,
  originHead,
  originTarget,
  short,
  writeDrain,
  type DrainRun,
} from './drain-run.ts';
import { prCapGate } from './open-prs-read.ts';
import { provenanceLine } from './provenance.ts';
import { sessionProvenance } from './work-write.ts';

/** A signature line under either accepted name, anywhere in the body. */
const HAS_PROVENANCE = /<!--\s*(?:agent|flow):provenance\b/;

/** The base branch: origin's default, from `refs/remotes/origin/HEAD`. */
async function defaultBranch(ctx: VerbContext, worktree: string): Promise<string> {
  const result = await git(ctx, worktree, ['symbolic-ref', 'refs/remotes/origin/HEAD']);
  const ref = result.stdout.trim();
  if (result.code !== 0 || !ref.startsWith('refs/remotes/origin/')) {
    throw new PreconditionError(
      `cannot tell origin's default branch in ${worktree}; run "git remote set-head origin --auto" there`
    );
  }
  return ref.slice('refs/remotes/origin/'.length);
}

/**
 * The body with a provenance line appended when it has none. A PR body is
 * world-readable on a public forge, and flow does not read the repository's
 * visibility, so it signs as for a public repository (`docs/provenance.md`
 * §8): the chat id cut to 8 characters and no `host`.
 *
 * @param ctx - The verb context.
 * @param body - The body as written.
 * @param launcher - The run's launcher, when known.
 * @returns The body to post.
 */
function signedPrBody(ctx: VerbContext, body: string, launcher: string | undefined): string {
  if (HAS_PROVENANCE.test(body)) return body;
  const line = provenanceLine(sessionProvenance(ctx, launcher), 'public');
  return line === undefined ? body : `${body.trimEnd()}\n\n${line}\n`;
}

/** Whether to arm: `--arm`, `--no-arm`, else config `drain.armAutoMerge`. */
function wantsArm(ctx: VerbContext): boolean {
  const arm = ctx.args.flags.arm === true;
  const noArm = ctx.args.flags['no-arm'] === true;
  if (arm && noArm) throw new UsageError('pass --arm or --no-arm, not both');
  if (arm || noArm) return arm;
  const { config } = loadConfig(findConfigRoots(ctx.projectDir, ctx.flowRoot), ctx.env);
  return config.drain.armAutoMerge;
}

/** What the reviewer mention did. */
interface Mention {
  /** Who was named. */
  reviewer: string;
  /** Why them: the PR touches a security path or flow means to arm it, or the default reviewer. */
  route: 'security' | 'default';
  /** Whether the comment was posted. */
  posted: boolean;
  /** Why it was not, when it was not. */
  error?: string;
}

/** Who flow may name on a new PR: handles from this machine's settings. */
interface Reviewers {
  /** The default reviewer (`land.reviewer`). */
  reviewer: string | null;
  /** Who a PR touching a security path, or being armed, goes to (`land.securityPaths.reviewer`). */
  security: string | null;
}

/**
 * The reviewer handles from the project's settings (`config.local.json` over
 * `config.json`). Handles are account handles, which this repo keeps out of
 * committed config, so unlike the guard's checks they are not read from
 * the default branch; a wrong one only misnames the reviewer.
 */
function reviewersFor(ctx: VerbContext): Reviewers | string {
  try {
    const { config } = loadConfig(findConfigRoots(ctx.projectDir, ctx.flowRoot), ctx.env);
    return { reviewer: config.land.reviewer, security: config.land.securityPaths.reviewer };
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Name the new PR's reviewer in a comment: the security reviewer when the PR
 * touches a security path (by the list on the default branch; also when flow cannot
 * tell) or flow means to arm it, since an arm needs Security's check green on the head, else the default reviewer; nothing when neither is set. A failure is
 * reported, never thrown: the PR is open either way.
 */
async function mentionReviewer(
  ctx: VerbContext,
  forge: Forge,
  pr: ForgePr,
  reviewers: Reviewers,
  land: LandConfig | null,
  head: string,
  launcher: string | undefined,
  arming: 'flow' | 'opener' | null
): Promise<Mention | null> {
  let security = true;
  if (reviewers.security !== null && land !== null) {
    try {
      const facts = await forge.armFacts(pr.number);
      security =
        facts.files === null || securityPathsTouched(facts.files, policyFor(land)).length > 0;
    } catch {
      security = true;
    }
  }
  const route =
    reviewers.security !== null && (security || arming !== null) ? 'security' : 'default';
  const handle = route === 'security' ? reviewers.security : reviewers.reviewer;
  if (handle === null) return null;
  const reviewer = handle.startsWith('@') ? handle : `@${handle}`;
  const body =
    route === 'security'
      ? security
        ? `${reviewer}: this PR touches security paths. Please review it at ${short(head)}.`
        : arming === 'opener'
          ? `${reviewer}: this repo's opener turned on auto-merge for this PR. Please review it at ${short(head)}.`
          : `${reviewer}: flow arms this PR only once "${land?.securityCheck ?? 'pr-gates'}" is green on its head. Please review it at ${short(head)}.`
      : `${reviewer}: this PR is ready for your review at ${short(head)}.`;
  try {
    await forge.comment(pr.number, signedPrBody(ctx, body, launcher));
    return { reviewer, route, posted: true };
  } catch (error) {
    const message = (error as Error).message;
    ctx.warn(`flow opened ${pr.url} but could not mention ${reviewer}: ${message}`);
    return { reviewer, route, posted: false, error: message };
  }
}

/**
 * Record `pr` on the run. `waiting` records it waiting to arm, so the drain
 * asks the arm guard again on a later pass; `refusedAt` is a commit the guard
 * refused for good, which the drain asks about again only once the reviewed
 * commit changes. With neither, a PR already recorded under the same number
 * keeps its waiting state, so re-running `flow pr` never cancels a re-arm.
 */
async function recordPr(
  ctx: VerbContext,
  run: DrainRun,
  forge: Forge,
  pr: ForgePr,
  armed: boolean,
  arming?: { waiting: boolean; refusedAt?: string },
  opened?: { by: 'flow' | 'land.openCommand'; openerArmed?: boolean }
): Promise<void> {
  await writeDrain(
    openFlowStateFile(ctx.projectDir, { now: ctx.now }),
    run,
    (drain) => {
      const same = drain.pr !== null && drain.pr.number === pr.number;
      const waiting = arming?.waiting ?? (same && !armed && drain.pr?.disarmedForReview === true);
      const refusedAt =
        arming?.refusedAt ?? (same && arming === undefined ? drain.pr?.armRefusedAt : undefined);
      // Who opened it, and whether the opener armed it, stay with the PR (DOR-5203).
      const openedBy = opened?.by ?? (same ? drain.pr?.openedBy : undefined);
      const openerArmed = opened?.openerArmed ?? (same ? drain.pr?.openerArmed : undefined);
      return {
        ...drain,
        pr: {
          repo: forge.repo,
          number: pr.number,
          url: pr.url,
          armed,
          disarmedForReview: waiting,
          ...(refusedAt ? { armRefusedAt: refusedAt } : {}),
          ...(openedBy ? { openedBy } : {}),
          ...(openerArmed !== undefined ? { openerArmed } : {}),
        },
      };
    },
    `run "flow pr ${run.identifier}" again (it will find the PR and record it)`
  );
}

/**
 * Run `flow pr`.
 *
 * @param ctx - The verb's context.
 * @returns The PR opened.
 * @throws {PreconditionError} Without a CLEAN review at origin's head, or when
 *   a PR already exists (recorded first) (exit 5).
 */
export async function run(ctx: VerbContext): Promise<VerbResult> {
  const [identifier] = ctx.args.positionals;
  const title = ctx.args.flags.title;
  if (typeof title !== 'string' || title.trim() === '') {
    throw new UsageError('--title <text> is required');
  }
  const bodyFlag = ctx.args.flags['body-file'];
  if (typeof bodyFlag !== 'string') throw new UsageError('--body-file <file> is required');
  let body: string;
  try {
    body = readFileSync(path.resolve(ctx.cwd, bodyFlag), 'utf8');
  } catch {
    throw new UsageError(`cannot read --body-file ${bodyFlag}`);
  }
  const wantArm = wantsArm(ctx);

  const drainRun = findDrainRun(
    openFlowStateFile(ctx.projectDir, { now: ctx.now }),
    identifier,
    'pr'
  );
  const { worktreePath: worktree, branch, drain } = drainRun;
  const head = await originHead(ctx, worktree, branch);
  if (drain.verdict !== 'clean' || head === null || drain.reviewedSha !== head) {
    const review =
      drain.verdict === null
        ? 'no review has finished'
        : `the latest review is ${drain.verdict.toUpperCase()} at ${short(drain.reviewedSha)}`;
    throw new PreconditionError(
      `no CLEAN review at ${short(head)}, the head of ${branch} on origin (${review}); a PR opens only after a clean review of the pushed commit`
    );
  }

  const target = await originTarget(ctx, worktree);
  const forge = ctx.forge(target);
  const existing = await forge.prForBranch(branch);
  if (existing !== null) {
    const status = await forge.prStatus(existing.number);
    // On a repo with its own opener, a PR found here is the opener's (one that
    // failed after opening it, or a person's): flow marks it so, and the drain
    // never arms it unless it was armed (DOR-5203).
    const known = await defaultBranch(ctx, worktree).then(
      (base) => readBaseLand(ctx.runProcess, worktree, base),
      () => null
    );
    const byOpener = known?.ok === true && known.land.openCommand !== null;
    await recordPr(
      ctx,
      drainRun,
      forge,
      existing,
      status.armed,
      undefined,
      byOpener ? { by: 'land.openCommand', openerArmed: status.armed } : undefined
    );
    throw new PreconditionError(
      `a PR already exists for ${branch}: ${existing.url || `${forge.repo}#${existing.number}`}; flow recorded it on the run`
    );
  }

  const base = await defaultBranch(ctx, worktree);
  // land.openCommand, like the guard's checks, comes only from the committed
  // config on the default branch (DOR-5203). Unread, flow cannot tell whether
  // the repository opens PRs its own way, so it opens nothing.
  const baseLand = await readBaseLand(ctx.runProcess, worktree, base);
  if (!baseLand.ok) {
    throw new PreconditionError(
      `no new pull request for ${drainRun.identifier}: flow could not read its settings on ${base}, so it cannot tell how this repository opens pull requests (${baseLand.detail})`
    );
  }
  // This machine's settings decide the open-PR cap and the review a PR must
  // pass; a key there this flow does not know may be a misspelt stricter
  // setting, so nothing opens until it is known (`unknown-keys.ts`).
  const { ignoredKeys } = loadConfig(findConfigRoots(ctx.projectDir, ctx.flowRoot), ctx.env);
  const unknown = unknownKeysRefusal(ignoredKeys);
  if (unknown !== null) {
    throw new PreconditionError(`no new pull request for ${drainRun.identifier}: ${unknown}`);
  }
  const openCommand = baseLand.land.openCommand;

  // The open-PR cap (DOR-3341): at pr.maxOpen, only an urgent item opens a PR.
  // A repository with its own opener keeps its own cap.
  if (openCommand === null) {
    const gate = await prCapGate(ctx, { dir: worktree, identifier: drainRun.identifier, forge });
    if (!gate.ok) {
      throw new PreconditionError(`no new pull request for ${drainRun.identifier}: ${gate.detail}`);
    }
  }

  const reviewers = reviewersFor(ctx);
  const signed = signedPrBody(ctx, body, drainRun.host);
  const created =
    openCommand === null
      ? await forge.createPr({ head: branch, base, title: title.trim(), body: signed })
      : await confirmed(
          forge,
          branch,
          head,
          await openWithCommand(ctx.runProcess, {
            template: openCommand,
            worktree,
            baseSha: baseLand.baseSha,
            reviewedSha: head,
            host: target.host,
            repo: forge.repo,
            head: branch,
            base,
            title: title.trim(),
            body: signed,
          }),
          openCommand[0]
        );
  // The opener owns auto-merge: flow never arms a PR it opened (DOR-5203). It
  // records whether the opener armed it; a status it cannot read records unarmed.
  const arm = wantArm && openCommand === null;
  const openerArmed =
    openCommand === null
      ? false
      : await forge.prStatus(created.number).then(
          (s) => s.armed,
          () => false
        );
  // Recorded before arming, so a failed arm never leaves an unrecorded PR.
  await recordPr(
    ctx,
    drainRun,
    forge,
    created,
    openerArmed,
    undefined,
    openCommand === null ? { by: 'flow' } : { by: 'land.openCommand', openerArmed }
  );
  let mention: Mention | null = null;
  if (typeof reviewers === 'string') {
    ctx.warn(`flow opened ${created.url} but named no reviewer: ${reviewers}`);
  } else {
    mention = await mentionReviewer(
      ctx,
      forge,
      created,
      reviewers,
      baseLand.land,
      head,
      drainRun.host,
      arm ? 'flow' : openerArmed ? 'opener' : null
    );
  }
  let armed = openerArmed;
  let armRefused: { reason: string; detail: string } | null = null;
  if (arm) {
    // Recorded as waiting to arm first: if this command is stopped while the
    // guard runs, the drain still arms the PR on a later pass.
    await recordPr(ctx, drainRun, forge, created, false, { waiting: true });
    // land.preArm checks are left to the drain (preArm: 'defer'): a worker's
    // command is killed long before a browser suite finishes.
    const guard = await ctx.armGuard({
      forge,
      pr: created.number,
      reviewedSha: head,
      worktree,
      preArm: 'defer',
    });
    if (guard.ok) {
      await forge.arm(created.number, head, guard.merge);
      await recordPr(ctx, drainRun, forge, created, true);
      armed = true;
    } else {
      armRefused = { reason: guard.reason, detail: guard.detail };
      await openFlowStateFile(ctx.projectDir, { now: ctx.now }).updateRun(
        drainRun.issueId,
        (current) => withArmRefusal(current, armRefusalFor(head, guard, ctx.now()))
      );
      if (refusalSticksToCommit(guard)) {
        await recordPr(ctx, drainRun, forge, created, false, { waiting: true, refusedAt: head });
      }
    }
  }
  const mentionText =
    mention === null
      ? ''
      : mention.posted
        ? ` Asked ${mention.reviewer} to review it.`
        : ` Could not ask ${mention.reviewer} to review it: ${mention.error}.`;
  const route = await routeFor(ctx, forge, created.number, baseLand.land);
  // A refused arm is not a failed `flow pr`: the PR is open and recorded, and
  // armRefused says why it is unarmed.
  return {
    json: {
      ok: true,
      identifier,
      pr: { repo: forge.repo, number: created.number, url: created.url, armed },
      openedBy: openCommand === null ? 'flow' : 'land.openCommand',
      base,
      head,
      mention,
      armRefused,
      route,
    },
    text: `Opened ${created.url} for ${identifier} into ${base}${
      openCommand === null
        ? `${armed ? ', auto-merge armed' : ''}.`
        : ` with the repo's own opener (land.openCommand). Auto-merge is ${armed ? 'on' : 'off'}, as the opener left it; flow does not arm it.`
    }${mentionText}${
      armRefused === null ? '' : ` Did not arm it (${armRefused.reason}): ${armRefused.detail}.`
    } Review route: ${describeRoute(route)}.`,
  };
}

/**
 * The PR the opener printed, checked against the forge (DOR-5203): the open
 * PR for the branch must be the same number. When that can't be listed, the
 * printed PR must come from this repository, not a fork, with the reviewed
 * commit as its head. Anything else, or no answer, is an error, and nothing is
 * recorded.
 */
async function confirmed(
  forge: Forge,
  branch: string,
  reviewedSha: string,
  printed: ForgePr,
  program: string
): Promise<ForgePr> {
  const wrong = (what: string) =>
    new PreconditionError(
      `The opener ${program} printed ${printed.url}, but ${what}. Close the wrong one, then run "flow pr" again.`
    );
  let found: ForgePr | null = null;
  try {
    found = await forge.prForBranch(branch);
  } catch {
    found = null;
  }
  if (found !== null) {
    if (found.number !== printed.number) {
      throw wrong(`the open PR for ${branch} is #${found.number}. Flow recorded neither`);
    }
    return { ...printed, headSha: found.headSha };
  }
  // The branch's PR can't be listed (or isn't yet): the printed PR's own head
  // must be the reviewed commit, on this repository's own branch: a fork can
  // carry the same commit. Anything else, or no answer, records nothing.
  let prHead: string;
  let fromFork: boolean | undefined;
  try {
    ({ headSha: prHead, fromFork } = await forge.prStatus(printed.number));
  } catch (error) {
    throw new PreconditionError(
      `Flow could not check ${printed.url} against the forge, so it recorded nothing. Run "flow pr" again; it finds and records the PR once the forge answers. The forge said: ${(error as Error).message}`
    );
  }
  if (fromFork !== false) {
    throw wrong('that PR is not from a branch of this repository. Flow recorded nothing');
  }
  if (prHead.toLowerCase() !== reviewedSha.toLowerCase()) {
    throw wrong(
      `that PR's head is ${short(prHead)}, not ${short(reviewedSha)} on ${branch}. Flow recorded nothing`
    );
  }
  return { ...printed, headSha: prHead };
}

/**
 * The new PR's review route (DOR-3341): Security always, QA unless it is
 * `light`, design when it touches `review.designPaths`. The security paths are
 * the default branch's when they were read, else this checkout's. A file list the
 * forge cannot give routes as standard, with every configured step.
 */
async function routeFor(
  ctx: VerbContext,
  forge: Forge,
  pr: number,
  baseLand: LandConfig | null
): Promise<ReviewRoute> {
  const { config } = loadConfig(findConfigRoots(ctx.projectDir, ctx.flowRoot), ctx.env);
  let files: string[] | null = null;
  try {
    files = (await forge.armFacts(pr)).files;
  } catch {
    files = null;
  }
  return reviewRoute(files, {
    arm: policyFor(baseLand ?? config.land),
    designPaths: config.review.designPaths,
    lightPaths: config.review.lightPaths,
  });
}
