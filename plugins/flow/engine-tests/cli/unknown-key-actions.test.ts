/**
 * An unknown key in a block that holds a setting which fails closed (`gates`,
 * `involvement`, `drain`, `selfImprovement`) only warns at load, so read
 * commands keep working, but the action that block governs refuses, naming
 * the key: the drain does not start and self-improvement does not run. The arm
 * and the open are covered beside the arm guard and `flow pr`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EXIT } from '../../scripts/errors.ts';
import { liveBudget } from '../../scripts/selftest/live/run.ts';
import {
  stopsTheLoad,
  unknownDrainRefusal,
  unknownIntakeRefusal,
  unknownKeysRefusal,
  unknownSelfImprovementRefusal,
  unknownSessionRefusal,
} from '../../scripts/unknown-keys.ts';
import { ACME_TEAM, makeProject, runFlow, type WriteProject } from './write-harness.ts';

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
});

describe('notes', () => {
  it('a // note inside a block refuses nothing', () => {
    const dropped = ['gates.//', 'drain.//', 'selfImprovement.retro.//', 'land.//'];
    expect(unknownKeysRefusal(dropped)).toBeNull();
    expect(unknownDrainRefusal(dropped)).toBeNull();
    expect(unknownSessionRefusal(dropped)).toBeNull();
    expect(unknownSelfImprovementRefusal(dropped)).toBeNull();
    expect(unknownIntakeRefusal(['intake.0.//'])).toBeNull();
    expect(stopsTheLoad('autonomy.//')).toBe(false);
    expect(stopsTheLoad('autonomy.wipcap')).toBe(true);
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
