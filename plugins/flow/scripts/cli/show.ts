/**
 * `flow show <identifier>`: one item as the adapter reads it, description and
 * recent comments included. The stage skills read an item's `## On Completion`
 * and type from here (DONE files follow-ups from them); before this verb the
 * CLI could only list items, and an agent had no way to read one (DOR-3063).
 *
 * A comment's text comes through only when its author is a team member
 * (`isTrustedAuthor`, the rule `flow inbox` keeps): a resumed agent reads its
 * answer here, so a guest's words must not reach it this way either (DOR-3677).
 * Every other comment keeps its id, author and time, marked `withheld`.
 *
 * Read-only: it changes nothing in the tracker.
 *
 * @module @dorkos/flow/cli/show
 */

import { requireCapabilities } from '../tracker/load.ts';
import type { CodeAdapter, ItemComment, ItemWithComments } from '../tracker/types.ts';
import { isTrustedAuthor } from '../work-item.ts';
import type { VerbContext, VerbResult } from './context.ts';

/** How many of the item's latest comments to include. */
const COMMENTS = 10;

/** How far back to look for a team member's comments when others fill the latest ones. */
const READ_BACK = 100;

/** What stands in for the text of a comment not from a team member. */
export const WITHHELD_BODY = '(withheld: not from a team member)';

/** A comment as `flow show` prints it: the text only from a team member. */
function shown(comment: ItemComment): ItemComment & { withheld?: true } {
  return isTrustedAuthor({ ...comment, mentions: [] })
    ? comment
    : { ...comment, body: WITHHELD_BODY, withheld: true };
}

/**
 * The item with its latest {@link COMMENTS} comments. When some of those are
 * not from a team member, it reads further back and adds the latest
 * {@link COMMENTS} that are, so nobody outside the team can push an answer out
 * of view.
 */
async function readItem(adapter: CodeAdapter, identifier: string): Promise<ItemWithComments> {
  const read = await adapter.getItem(identifier, { comments: COMMENTS });
  const trusted = (comment: ItemComment) => isTrustedAuthor({ ...comment, mentions: [] });
  const latest = read.comments ?? [];
  if (latest.length < COMMENTS || latest.every(trusted)) return read;
  const more = await adapter.getItem(identifier, { comments: READ_BACK });
  const all = more.comments ?? [];
  const keep = new Set([...all.slice(-COMMENTS), ...all.filter(trusted).slice(-COMMENTS)]);
  return { ...more, comments: all.filter((comment) => keep.has(comment)) };
}

/**
 * Run `flow show`.
 *
 * @param ctx - The verb's context.
 * @returns The item as JSON, or its title, labels and description as text.
 */
export async function run(ctx: VerbContext): Promise<VerbResult> {
  const [identifier] = ctx.args.positionals;
  const adapter = await ctx.adapter();
  requireCapabilities(adapter, ['getItem']);
  const read = await readItem(adapter, identifier);
  const item = read.comments === undefined ? read : { ...read, comments: read.comments.map(shown) };
  const text = [
    `${item.identifier}: ${item.title}`,
    `${item.type} · ${item.stateName} (${item.stateCategory})`,
    `Labels: ${item.labels.join(', ') || 'none'}`,
    '',
    item.description || '(no description)',
  ].join('\n');
  return { json: { item } as unknown as Record<string, unknown>, text };
}
