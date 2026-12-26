/**
 * Whether flow already posted a comment, for the verbs that must not post the
 * same words twice on a retry (`flow ask`, `comment`, `done`, `triage`,
 * `report blocked`, `self-test --file`, and the drain's parks and notices).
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
import { isTrustedAuthor } from '../work-item.ts';
import { unsignedBody } from './provenance.ts';

/**
 * Which comments a repeat is looked for in: `any` of those given, or only the
 * `latest`. For `latest`, comments from outside the team are passed over, so
 * they neither count as a reply nor cause a second post.
 */
export type RepeatScope = 'any' | 'latest';

/**
 * Whether posting `body` would repeat the agent's own comment, signatures aside.
 *
 * The agent's account is looked up only when some comment has the same words,
 * so an ordinary post costs no extra tracker read. An account that cannot be
 * told (`identity.agent` is `"auto"` and the adapter has no `getCurrentUser`)
 * proves nothing, so the answer is `false`: a comment posted twice beats one
 * never posted.
 *
 * @param adapter - The tracker adapter.
 * @param identity - Config `identity`, `agent` as written (`"auto"` or an id).
 * @param comments - The item's recent comments, oldest first.
 * @param body - The comment about to be posted.
 * @param scope - Which of them count.
 * @returns `true` when the agent already posted it.
 */
export async function alreadyPosted(
  adapter: CodeAdapter,
  identity: CommentIdentity,
  comments: readonly ItemComment[] | undefined,
  body: string,
  scope: RepeatScope
): Promise<boolean> {
  const words = unsignedBody(body);
  const same = (comment: ItemComment) => unsignedBody(comment.body) === words;
  const given = comments ?? [];
  if (!given.some(same)) return false;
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
  const own = (comment: ItemComment) =>
    same(comment) && authoredByAgent({ ...comment, mentions: [] }, resolved);
  if (scope === 'any') return given.some(own);
  const latest = [...given]
    .reverse()
    .find(
      (comment) =>
        isTrustedAuthor({ ...comment, mentions: [] }) ||
        (comment.author !== '' && comment.author === agent)
    );
  return latest !== undefined && own(latest);
}
