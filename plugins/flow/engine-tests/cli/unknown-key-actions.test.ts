/**
 * An unknown key in a block that holds a setting which fails closed (`gates`,
 * `involvement`, `drain`, `selfImprovement`), or one directly in `ownership`
 * or `comments`, only warns at load, so read commands keep working, but the
 * action that block governs refuses, naming the key: the drain does not start,
 * self-improvement does not run, `flow claim` claims nothing and `flow inbox`
 * hands over no comments. The arm and the open are covered beside the arm
 * guard and `flow pr`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { findConfigRoots } from '../../scripts/config-files.ts';
import { loadConfig } from '../../scripts/config-load.ts';
import { EXIT } from '../../scripts/errors.ts';
import { liveBudget } from '../../scripts/selftest/live/run.ts';
import {
  stopsTheLoad,
  unknownClaimRefusal,
  unknownCommentsRefusal,
  unknownDrainRefusal,
  unknownIntakeRefusal,
  unknownKeysRefusal,
  unknownSelfImprovementRefusal,
  unknownSessionRefusal,
} from '../../scripts/unknown-keys.ts';
import { ACME_TEAM, item, makeProject, runFlow, type WriteProject } from './write-harness.ts';

let project: WriteProject;

beforeEach(() => {
  project = makeProject();
});

afterEach(() => {
  project.cleanup();
});

/** Commit the project's settings with `extra` beside the harness's own. */
function settings(extra: Record<string, unknown>): void {
  project.config({ tracker: 'fake', identity: { agent: 'agent-1' }, ...extra });
}

const refusal = (key: string, doing: string) =>
  `this flow does not know ${key}, so it won't ${doing}. Update flow, or fix the name if it's misspelled.`;

const FLOW_ROOT = new URL('../..', import.meta.url).pathname;

describe('read commands', () => {
  it.each([
    ['gates.planAproval', { gates: { planAproval: true } }],
    ['involvement.calibraton', { involvement: { calibraton: {} } }],
    ['drain.permisionMode', { drain: { permisionMode: 'default' } }],
    ['selfImprovement.selftst', { selfImprovement: { selftst: {} } }],
  ])('flow status still works with %s', async (_key, extra) => {
    settings(extra);
    const r = await runFlow(project, { team: ACME_TEAM, items: [] }, ['status', '--json']);
    expect(r.code, r.stderr).toBe(0);
  });
});

describe('the drain', () => {
  it('does not start on an unknown key directly under drain', async () => {
    settings({ drain: { permisionMode: 'default' } });
    const r = await runFlow(project, { team: ACME_TEAM, items: [] }, ['drain', '--json']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(refusal('drain.permisionMode', 'start the drain'));
  });

  // A misspelled block name drops the whole block, so `autonomy.wipCap` would
  // fall back to its looser default.
  it('does not start on a misspelled top-level block name', async () => {
    settings({ autonmy: { wipCap: { global: 1 } } });
    const r = await runFlow(project, { team: ACME_TEAM, items: [] }, ['drain', '--json']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(refusal('autonmy', 'start the drain'));
  });

  // The drain claims work itself, without `flow claim`, so a misspelled
  // `claimUnassigned` would let it claim unassigned items.
  it('does not start on an unknown key directly under ownership', async () => {
    settings({ ownership: { claimUnasigned: false } });
    const r = await runFlow(project, { team: ACME_TEAM, items: [] }, ['drain', '--json']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(refusal('ownership.claimUnasigned', 'start the drain'));
  });
});

describe('notes', () => {
  it('a // note inside a block refuses nothing', () => {
    const dropped = [
      ['gates', '//'],
      ['drain', '//'],
      ['selfImprovement', 'retro', '//'],
      ['land', '//'],
      ['ownership', '//'],
      ['comments', '//'],
    ];
    expect(unknownKeysRefusal(dropped)).toBeNull();
    expect(unknownDrainRefusal(dropped)).toBeNull();
    expect(unknownSessionRefusal(dropped)).toBeNull();
    expect(unknownSelfImprovementRefusal(dropped)).toBeNull();
    expect(unknownClaimRefusal(dropped)).toBeNull();
    expect(unknownCommentsRefusal(dropped)).toBeNull();
    expect(unknownIntakeRefusal([['intake', 0, '//']])).toBeNull();
    expect(stopsTheLoad(['autonomy', '//'])).toBe(false);
    expect(stopsTheLoad(['autonomy', 'wipcap'])).toBe(true);
    expect(stopsTheLoad(['autonomy.wipcap'])).toBe(false);
  });
});

describe('a key with a dot in its name', () => {
  // Keys are classified by their path, not by a dotted string, so a literal
  // dot inside one JSON key is not read as a step into a block.
  const ignored = () => loadConfig(findConfigRoots(project.dir, FLOW_ROOT), {}).ignoredKeys;

  it('a top-level "lnad.preArm" refuses the arm, the open and the drain', async () => {
    settings({ 'lnad.preArm': [] });
    expect(unknownKeysRefusal(ignored())).toBe(refusal('lnad.preArm', 'arm or open a PR'));
    const r = await runFlow(project, { team: ACME_TEAM, items: [] }, ['drain', '--json']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(refusal('lnad.preArm', 'start the drain'));
  });

  it('a "qaLabel.//" inside review is not a note, so it refuses the arm and the open', () => {
    settings({ review: { 'qaLabel.//': 'x' } });
    expect(unknownKeysRefusal(ignored())).toBe(refusal('review.qaLabel.//', 'arm or open a PR'));
  });

  it('a real // note inside gates still refuses nothing', () => {
    settings({ gates: { '//': 'note' } });
    const keys = ignored();
    expect(keys).toHaveLength(1);
    expect(unknownKeysRefusal(keys)).toBeNull();
    expect(unknownDrainRefusal(keys)).toBeNull();
    expect(unknownClaimRefusal(keys)).toBeNull();
    expect(unknownCommentsRefusal(keys)).toBeNull();
  });
});

describe('flow claim', () => {
  // `ownership.claimUnassigned` defaults to true, so a misspelled `false`
  // would let flow claim unassigned work.
  it('does not claim on an unknown key directly under ownership, and writes nothing', async () => {
    settings({ ownership: { claimUnasigned: false } });
    const r = await runFlow(project, { items: [item('FAKE-1')] }, ['claim', 'FAKE-1']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(refusal('ownership.claimUnasigned', 'claim work'));
    expect(r.tracker.writes).toEqual([]);
  });

  it('does not claim on a misspelled top-level block name', async () => {
    settings({ ownrship: { claimUnassigned: false } });
    const r = await runFlow(project, { items: [item('FAKE-1')] }, ['claim', 'FAKE-1']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(refusal('ownrship', 'claim work'));
    expect(r.tracker.writes).toEqual([]);
  });

  it('still claims beside a top-level // note', async () => {
    settings({ '//': 'a note' });
    const r = await runFlow(project, { items: [item('FAKE-1')] }, ['claim', 'FAKE-1']);
    expect(r.code, r.stderr).toBe(EXIT.ok);
  });

  it('flow next still reads with an unknown key under ownership', async () => {
    settings({ ownership: { claimUnasigned: false } });
    const r = await runFlow(project, { items: [item('FAKE-1')] }, ['next', '--json']);
    expect(r.code, r.stderr).toBe(EXIT.ok);
  });
});

describe('flow inbox', () => {
  it('does not hand over comments on an unknown key directly under comments', async () => {
    settings({ comments: { respondWen: 'never' } });
    const r = await runFlow(project, { user: { id: 'agent-1' }, items: [] }, ['inbox', '--json']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(refusal('comments.respondWen', 'hand over comments to answer'));
  });

  it('does not hand over comments on a misspelled top-level block name', async () => {
    settings({ coments: { ambiguousBias: 'quiet' } });
    const r = await runFlow(project, { user: { id: 'agent-1' }, items: [] }, ['inbox', '--json']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(refusal('coments', 'hand over comments to answer'));
  });

  it('still runs beside a // note in comments', async () => {
    settings({ comments: { '//': 'a note', ambiguousBias: 'quiet' } });
    const r = await runFlow(project, { user: { id: 'agent-1' }, items: [] }, ['inbox', '--json']);
    expect(r.code, r.stderr).toBe(0);
  });
});

describe('self-improvement', () => {
  it('flow retro does not run on an unknown key directly under selfImprovement', async () => {
    settings({ selfImprovement: { retr: { maxItemsPerRun: 0 } } });
    const r = await runFlow(project, { team: ACME_TEAM, items: [] }, ['retro', '--json']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(refusal('selfImprovement.retr', 'start a self-improve run'));
  });

  it('flow retro does not run on an unknown key inside selfImprovement.retro', async () => {
    settings({ selfImprovement: { retro: { maxItemPerRun: 0 } } });
    const r = await runFlow(project, { team: ACME_TEAM, items: [] }, ['retro', '--json']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      refusal('selfImprovement.retro.maxItemPerRun', 'start a self-improve run')
    );
  });

  it('flow retro does not run on a misspelled top-level block name', async () => {
    settings({ selfImprovment: { retro: { maxItemsPerRun: 0 } } });
    const r = await runFlow(project, { team: ACME_TEAM, items: [] }, ['retro', '--json']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(refusal('selfImprovment', 'start a self-improve run'));
  });

  it('the live self-test does not fall back to the default budget on a misspelled block', async () => {
    settings({ selfImprovement: { selftst: { liveBudgetUsd: 0.5 } } });
    await expect(liveBudget(project.dir, FLOW_ROOT, {})).rejects.toThrow(
      refusal('selfImprovement.selftst', 'start a self-improve run')
    );
  });

  it('the live self-test does not fall back to the default budget when the load stops', async () => {
    settings({ selfImprovement: { selftest: { liveBudgetUSD: 0.5 } } });
    await expect(liveBudget(project.dir, FLOW_ROOT, {})).rejects.toThrow(
      'selfImprovement.selftest.liveBudgetUSD: flow does not know this setting'
    );
  });

  it('the live self-test still reads its budget when the settings load', async () => {
    const elsewhere = makeProject();
    try {
      elsewhere.config({ tracker: 'fake' });
      await expect(liveBudget(elsewhere.dir, FLOW_ROOT, {})).resolves.toBe(2);
    } finally {
      elsewhere.cleanup();
    }
  });
});
