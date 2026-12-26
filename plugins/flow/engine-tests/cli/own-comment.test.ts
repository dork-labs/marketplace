/**
 * `alreadyPosted`: a retry posts nothing only when the same words are already
 * there in the agent's own comment, never in a copy someone else wrote.
 */

import { describe, expect, it } from 'vitest';

import { alreadyPosted } from '../../scripts/cli/own-comment.ts';
import type { CodeAdapter, ItemComment } from '../../scripts/tracker/types.ts';

const MARKER = '— 🤖 /flow';
const BODY = `Which one?\n\n${MARKER}`;

const by = (author: string, body = BODY): ItemComment => ({
  id: `c-${author}`,
  author,
  authorIsTrusted: true,
  body,
  createdAt: '2026-12-25T00:00:00.000Z',
});

/** An adapter that only says who it is, counting how often it is asked. */
function adapter(capabilities: string[] = ['getCurrentUser']) {
  const asked = { times: 0 };
  const fake = {
    capabilities,
    async getCurrentUser() {
      asked.times += 1;
      return { id: 'bot' };
    },
  } as unknown as CodeAdapter;
  return { fake, asked };
}

const AUTO = { agent: 'auto', reviewer: 'mira', marker: MARKER };

describe('alreadyPosted', () => {
  it("counts the agent's own comment and never someone else's copy", async () => {
    for (const identity of [AUTO, { ...AUTO, agent: 'bot' }, { ...AUTO, reviewer: null }]) {
      const { fake } = adapter();
      expect(await alreadyPosted(fake, identity, [by('bot')], BODY, 'latest')).toBe(true);
      expect(await alreadyPosted(fake, identity, [by('guest')], BODY, 'latest')).toBe(false);
      expect(await alreadyPosted(fake, identity, [by('')], BODY, 'latest')).toBe(false);
    }
  });

  it('on a shared account, does not count the same words with no signature', async () => {
    const { fake } = adapter();
    const shared = { ...AUTO, reviewer: null };
    expect(await alreadyPosted(fake, shared, [by('bot', 'Which one?')], BODY, 'latest')).toBe(
      false
    );
  });

  it('looks up the account only when the words match', async () => {
    const { fake, asked } = adapter();
    expect(await alreadyPosted(fake, AUTO, undefined, BODY, 'latest')).toBe(false);
    expect(await alreadyPosted(fake, AUTO, [by('bot', 'Other words')], BODY, 'latest')).toBe(false);
    expect(asked.times).toBe(0);
  });

  it('posts again when the adapter cannot say who it is', async () => {
    const { fake, asked } = adapter([]);
    expect(await alreadyPosted(fake, AUTO, [by('bot')], BODY, 'latest')).toBe(false);
    expect(asked.times).toBe(0);
  });

  // Purpose: a stranger's comment after a failed attempt is no reply, so the
  // retry must not post twice; a team member's is, so asking again posts anew.
  it('passes over comments from outside the team when it looks for the latest', async () => {
    const { fake } = adapter();
    const guest = { ...by('guest', 'Hi'), authorIsTrusted: false };
    expect(await alreadyPosted(fake, AUTO, [by('bot'), guest], BODY, 'latest')).toBe(true);
    expect(await alreadyPosted(fake, AUTO, [by('bot'), by('mira', 'B')], BODY, 'latest')).toBe(
      false
    );
    expect(await alreadyPosted(fake, AUTO, [by('bot'), by('mira', 'B')], BODY, 'any')).toBe(true);
    // Flow's own later comment still counts as the latest when it posts as an app.
    const app = { ...by('bot', 'Later'), authorIsTrusted: false };
    expect(await alreadyPosted(fake, AUTO, [by('bot'), app], BODY, 'latest')).toBe(false);
  });
});
