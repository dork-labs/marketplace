/**
 * Whether flow already posted a comment, for the verbs that must not post the
 * same words twice on a retry (`flow ask`, `comment`, `done`, `triage`,
 * `report blocked` and the drain's parks and notices).
 *
 * The words alone prove nothing: anyone who can comment can copy them. So a
 * match counts only when the comment is the agent's own by its account
 * (`authoredByAgent`), never by its text or marker.
 *
 * Needs `zod` only through the comment rules' config type, so it is reached
 * from the verbs.
 *
 * @module @dorkos/flow/cli/own-comment
 */

import { authoredByAgent, type CommentIdentity } from '../comment-response.ts';
import type { CodeAdapter, ItemComment } from '../tracker/types.ts';
import { unsignedBody } from './provenance.ts';

/**
 * Whether one of `candidates` is the agent's own comment with the same words
 * as `body`, signatures aside.
 *
 * The agent's account is looked up only when some comment has the same words,
 * so an ordinary post costs no extra tracker read. An account that cannot be
 * told (`identity.agent` is `"auto"` and the adapter has no `getCurrentUser`)
 * proves nothing, so the answer is `false`: a comment posted twice beats one
 * never posted.
 *
 * @param adapter - The tracker adapter.
 * @param identity - Config `identity`, `agent` as written (`"auto"` or an id).
 * @param candidates - The comments that count: only the latest, for most verbs.
 * @param body - The comment about to be posted.
 * @returns `true` when posting it would repeat the agent's own comment.
 */
export async function alreadyPosted(
  adapter: CodeAdapter,
  identity: CommentIdentity,
  candidates: readonly (ItemComment | undefined)[],
  body: string
): Promise<boolean> {
  const words = unsignedBody(body);
  const same = candidates.filter(
    (comment): comment is ItemComment =>
      comment !== undefined && unsignedBody(comment.body) === words
  );
  if (same.length === 0) return false;
  let agent = identity.agent;
  if (agent === 'auto') {
    if (!adapter.capabilities.includes('getCurrentUser')) return false;
    agent = (await adapter.getCurrentUser()).id;
  }
  const resolved: CommentIdentity = {
    agent,
    reviewer: identity.reviewer,
    marker: identity.marker,
  };
  return same.some((comment) => authoredByAgent({ ...comment, mentions: [] }, resolved));
}
