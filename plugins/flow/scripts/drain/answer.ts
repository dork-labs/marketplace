/**
 * Finding the answer to a parked drain run (spec `flow-handoff-dispatch` §4.4,
 * "Park"). The inbox pass leaves drain runs to the drain, so the drain itself
 * reads the parked item's recent comments on each pass and looks for a reply.
 *
 * The rules are the comment-response rules every flow inbox uses
 * (`shouldRespondToComment`): the agent's own comments never count, and a
 * reply on an `agent/needs-input` item is the answer, but only from an author
 * the adapter marked a team member (DOR-3669). Only comments
 * newer than the park count; for a record from before parks were timed, only
 * comments after the agent's own latest one. Only the agent's own comment
 * ({@link authoredByAgent}) anchors that search: anyone can type the marker, so
 * a marked comment from anyone else is ignored but cannot hide an answer
 * (DOR-3677).
 *
 * Pure: no I/O. Needs `zod` only through the config type's module, so it is
 * reached from the verb.
 *
 * @module @dorkos/flow/drain/answer
 */

import {
  authoredByAgent,
  shouldRespondToComment,
  type CommentDecision,
  type CommentIdentity,
  type CommentsConfig,
} from '../comment-response.ts';
import type { ItemComment, WorkItem } from '../tracker/types.ts';
import type { OwnershipClass } from '../work-item.ts';

/** What {@link findAnswer} judges a comment with. */
export interface AnswerContext {
  /** The agent's resolved identity (its account id and marker). */
  identity: CommentIdentity;
  /** The item's ownership class. */
  ownership: OwnershipClass;
  /** The `comments` config. */
  comments: CommentsConfig;
  /**
   * Told about each reply passed over only because its author is not a trusted
   * member (a guest, an integration, no author) or is the shared account flow
   * posts as, so the caller can warn.
   */
  onUntrusted?: (comment: ItemComment, decision: CommentDecision) => void;
}

/** How far from `parkedAt` the park comment may be stamped by the tracker's clock. */
const PARK_ANCHOR_WINDOW_MS = 10 * 60_000;

/** Tolerated clock skew between this machine and the tracker when no park comment is found. */
const CLOCK_SKEW_MS = 2 * 60_000;

/**
 * The newest reply that answers a parked item, or `null`.
 *
 * @param item - The item, with its labels (rule 3 reads `agent/needs-input`).
 * @param comments - Its recent comments, oldest first.
 * @param since - When the run parked (ISO), or `null` when unknown.
 * @param ctx - The identity, ownership and comment settings.
 * @returns The answering comment, or `null`.
 */
export function findAnswer(
  item: WorkItem,
  comments: readonly ItemComment[],
  since: string | null,
  ctx: AnswerContext
): ItemComment | null {
  const decide = (comment: ItemComment) =>
    shouldRespondToComment(
      {
        author: comment.author,
        authorIsTrusted: comment.authorIsTrusted,
        mentions: [],
        body: comment.body,
      },
      { item, ownership: ctx.ownership, identity: ctx.identity },
      ctx.comments
    );
  // The agent's own comment by account, not by marker text alone (DOR-3677);
  // on a shared account, the account plus the agent's signature.
  const isOwn = (comment: ItemComment) =>
    authoredByAgent({ ...comment, mentions: [] }, ctx.identity);
  const parkedAt = since === null ? Number.NaN : Date.parse(since);
  let candidates = [...comments];
  if (Number.isFinite(parkedAt)) {
    // parkedAt is this machine's clock; comment times are the tracker's. Anchor
    // on the park comment itself (the agent's own comment nearest parkedAt, so a
    // second park anchors on its own comment, not the first's) when
    // it is there, and otherwise allow a small skew, so a quick reply is never
    // missed because the local clock runs ahead.
    const parkComment = candidates
      .map((comment, index) => ({
        comment,
        index,
        distance: Math.abs(Date.parse(comment.createdAt) - parkedAt),
      }))
      .filter(({ comment, distance }) => isOwn(comment) && distance <= PARK_ANCHOR_WINDOW_MS)
      .sort((x, y) => x.distance - y.distance || y.index - x.index)[0];
    candidates =
      parkComment !== undefined
        ? candidates.filter(
            (comment, index) =>
              index !== parkComment.index &&
              Date.parse(comment.createdAt) >= Date.parse(parkComment.comment.createdAt)
          )
        : candidates.filter((comment) => Date.parse(comment.createdAt) > parkedAt - CLOCK_SKEW_MS);
  } else {
    // No park time: only what came after the agent's own latest comment (its question).
    const lastOwn = candidates.map(isOwn).lastIndexOf(true);
    candidates = candidates.slice(lastOwn + 1);
  }
  for (const comment of candidates.reverse()) {
    const decision = decide(comment);
    if (decision.action !== 'ignore') return comment;
    if (decision.untrusted === true) ctx.onUntrusted?.(comment, decision);
  }
  return null;
}

/**
 * A pointer to the answer, for the worker's `continue` message.
 *
 * @param comment - The answering comment.
 * @param identifier - The item.
 * @returns E.g. `the comment by mira on ACME-12 at 2026-09-26T12:05:00Z`.
 */
export function answerPointer(comment: ItemComment, identifier: string): string {
  const who = comment.author === '' ? 'a person' : comment.author;
  return `the comment by ${who} on ${identifier} at ${comment.createdAt}`;
}

/**
 * The warning for a reply passed over because its author is not a trusted
 * member (DOR-3669). The item stays parked until a member answers.
 *
 * Answering from DorkOS (`flow answer`) needs a question on the run for this
 * park; without one, flow refuses it (DOR-3795), so the warning names only the
 * tracker, from an account other than flow's, and on a shared account (where
 * the person may have no other) `flow release`, which starts the work over.
 *
 * @param comment - The reply left alone.
 * @param identifier - The item.
 * @param decision - The decision that passed it over, when known.
 * @param hasQuestion - Whether the park has a question `flow answer` can record (default `true`).
 * @returns One line a person can act on.
 */
export function untrustedReplyWarning(
  comment: ItemComment,
  identifier: string,
  decision?: CommentDecision,
  hasQuestion = true
): string {
  const who =
    comment.author === '' ? 'a comment with no author' : `the comment by ${comment.author}`;
  if (decision?.sharedAccount === true) {
    return (
      `${identifier} stays parked: ${who} at ${comment.createdAt} is from the account flow posts as. ` +
      "It may be an agent's, so it can't resume the work. " +
      (hasQuestion
        ? 'Answer from DorkOS, or with `flow answer`.'
        : `Reply on the item from a tracker account other than flow's, or start it over with \`flow release ${identifier}\`.`)
    );
  }
  return (
    `${identifier} stays parked: ${who} at ${comment.createdAt} is not a team member's own ` +
    "comment (a guest, an integration, another team, or posted through an app), so it can't " +
    (hasQuestion
      ? 'resume the work. A team member can answer from DorkOS, or in the tracker from an account of their own.'
      : "resume the work. A team member can reply on the item from a tracker account other than flow's.")
  );
}
