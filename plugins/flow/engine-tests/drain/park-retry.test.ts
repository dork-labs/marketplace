/**
 * The drain's park comment: a park whose label write failed is retried, and the
 * retry must not post the reason a second time.
 */

import { describe, expect, it } from 'vitest';

import type { VerbContext } from '../../scripts/cli/context.ts';
import { parker } from '../../scripts/cli/drain.ts';
import type { NextConfig } from '../../scripts/cli/next.ts';
import type { WriteSetup } from '../../scripts/cli/work-write.ts';
import { FakeTracker } from '../../scripts/tracker/fake.ts';
import { ACME_TEAM, AGENT_USER, item } from '../cli/write-harness.ts';

const REASON = 'the worker stopped twice without pushing';

/** The drain's park over a fake tracker, and the comments it left. */
function setup() {
  const tracker = new FakeTracker({
    team: ACME_TEAM,
    user: AGENT_USER,
    members: ['someone-else'],
    items: [item('ACME-1')],
  });
  const ctx = {
    env: { FLOW_SESSION_ID: 'session-abc', DORK_HOME: '/nonexistent/dork-home' },
    io: { osHome: '/nonexistent/home' },
  } as unknown as VerbContext;
  const config = {
    identity: { agent: 'auto', reviewer: 'mira', marker: '— 🤖 /flow' },
  } as unknown as NextConfig;
  const stages = { execute: { label: 'stage/execute' } };
  const park = parker(ctx, { adapter: tracker.adapter, stages } as unknown as WriteSetup, config);
  return { tracker, park, comments: () => tracker.backlog.comments?.['ACME-1'] ?? [] };
}

describe('the drain parks an item', () => {
  it('posts the reason once when the label write fails and the park is retried', async () => {
    const { tracker, park, comments } = setup();
    const adapter = tracker.adapter;
    const real = adapter.applyWorkState.bind(adapter);
    let fail = true;
    adapter.applyWorkState = async (...args: Parameters<typeof real>) => {
      if (fail) {
        fail = false;
        throw new Error('the tracker is down');
      }
      return real(...args);
    };
    await expect(park('ACME-1', REASON)).rejects.toThrow('the tracker is down');
    expect(comments()).toHaveLength(1);
    await park('ACME-1', REASON);
    expect(comments()).toHaveLength(1);
    expect(tracker.backlog.items[0].labels).toContain('agent/needs-input');
  });

  it("posts its own reason when the same words are only in someone else's comment", async () => {
    const { park, comments } = setup();
    await park('ACME-1', REASON);
    comments()[0].author = 'someone-else';
    await park('ACME-1', REASON);
    expect(comments()).toHaveLength(2);
  });
});
