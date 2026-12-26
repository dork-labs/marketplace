/**
 * The work order (DOR-5063), pinned by `conformance/work-order/work-order.cases.json`:
 * every case's expected order, the same output whatever the input order, and
 * one flip per field showing where it moves an item.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { FlowConfigSchema } from '../scripts/config-schema.ts';
import type { ProjectInfo, WorkItem } from '../scripts/work-item.ts';
import {
  computeWorkOrder,
  explainIssue,
  orderConfigOf,
  rankOfIssue,
  type OrderConfig,
  type WorkOrder,
  type WorkOrderInput,
} from '../scripts/work-order.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const CASES_PATH = path.join(here, '..', 'conformance', 'work-order', 'work-order.cases.json');

/** An item as the case file writes it. */
interface ShortItem {
  id: string;
  p?: number;
  state?: 'backlog' | 'unstarted' | 'started';
  size?: number;
  project?: string | null;
  labels?: string[];
  blockedBy?: string[];
  blocks?: string[];
  due?: string;
  created?: string;
  triage?: boolean;
  pin?: WorkItem['pin'] | null;
  body?: string;
}

/** A project as the case file writes it. */
interface ShortProject {
  id: string;
  name: string;
  status: ProjectInfo['statusType'];
  priority?: number | null;
  target?: string | null;
  slug?: string;
  labels?: string[];
  blockedBy?: string[];
  created?: string;
  pinReason?: string;
}

/** What a case expects of the project lists, by project id. */
interface ExpectedProjects {
  now?: string[];
  next?: string[];
  later?: string[];
  personal?: string[];
  flags?: string[];
  projectFlags?: Record<string, string[]>;
  inherits?: Record<string, string>;
  why?: Record<string, string[]>;
}

interface CaseFile {
  now: string;
  base: { projects: ShortProject[]; items: ShortItem[] };
  cases: {
    name: string;
    orderKeys?: OrderConfig['orderKeys'];
    startedCap?: number;
    patch?: Record<string, Partial<ShortItem>>;
    projectPatch?: Record<string, Partial<ShortProject>>;
    addProjects?: ShortProject[];
    expected: {
      projects?: ExpectedProjects;
      issues: string[];
      held?: Record<string, string>;
      needsTriage?: Record<string, string[]>;
      inFlight?: string[];
      personal?: string[];
      inherits?: Record<string, string>;
      banners?: string[];
      unready?: Record<string, string[]>;
    };
  }[];
  flips: { name: string; item: string; set: Partial<ShortItem>; expected: string }[];
}

const file = JSON.parse(readFileSync(CASES_PATH, 'utf8')) as CaseFile;
/** The fixture's person label: `order.personLabel`, so the case file's `owner/someone` items stand apart. */
const PERSON_LABEL = 'owner/someone';
const CONFIG = orderConfigOf(FlowConfigSchema.parse({ order: { personLabel: PERSON_LABEL } }));

/** Expand one short project. */
function project(short: ShortProject): ProjectInfo {
  return {
    id: short.id,
    name: short.name,
    slugId: short.slug ?? `slug-${short.id}`,
    statusType: short.status,
    labels: short.labels ?? [],
    blockedBy: short.blockedBy ?? [],
    ...(typeof short.priority === 'number' ? { priority: short.priority as 1 } : {}),
    ...(typeof short.target === 'string' ? { targetDate: short.target } : {}),
    ...(short.created === undefined ? {} : { createdAt: short.created }),
    ...(short.pinReason === undefined ? {} : { pinReason: short.pinReason }),
  };
}

/** Expand one short item. */
function item(short: ShortItem, projects: readonly ShortProject[]): WorkItem {
  const state = short.state ?? 'unstarted';
  const proj = projects.find((p) => p.id === short.project);
  const out: WorkItem = {
    id: `id-${short.id}`,
    identifier: short.id,
    title: `Title of ${short.id}`,
    description: short.body ?? 'Do it.\n\n## Done when\n\n- It works.',
    type: 'task',
    stateCategory: state,
    stateName: state === 'started' ? 'In Progress' : state === 'unstarted' ? 'Todo' : 'Backlog',
    parent: null,
    relations: {
      blocks: short.blocks ?? [],
      blockedBy: short.blockedBy ?? [],
      children: [],
      relatedTo: [],
    },
    labels: short.labels ?? [],
  };
  if (short.p !== undefined) out.priority = short.p as WorkItem['priority'];
  if (short.size !== undefined) out.size = short.size;
  if (proj !== undefined) {
    out.project = {
      id: proj.id,
      name: proj.name,
      stateCategory:
        proj.status === 'started' ? 'started' : proj.status === 'planned' ? 'unstarted' : 'backlog',
    };
  }
  if (short.due !== undefined) out.dueDate = short.due;
  if (short.created !== undefined) out.createdAt = short.created;
  if (short.triage === true) out.triage = true;
  if (short.pin) out.pin = short.pin;
  return out;
}

/** Build the input for the base fixture with patches applied. */
function input(
  patch: Record<string, Partial<ShortItem>> = {},
  orderKeys?: OrderConfig['orderKeys'],
  projectPatch: Record<string, Partial<ShortProject>> = {},
  startedCap?: number,
  addProjects: readonly ShortProject[] = []
): WorkOrderInput {
  const shortProjects = [...file.base.projects, ...addProjects].map((short) => ({
    ...short,
    ...(projectPatch[short.id] ?? {}),
  }));
  const shortItems = file.base.items.map((short) => ({ ...short, ...(patch[short.id] ?? {}) }));
  return {
    items: shortItems.map((short) => item(short, shortProjects)),
    projects: shortProjects.map(project),
    config: {
      ...CONFIG,
      ...(orderKeys === undefined ? {} : { orderKeys }),
      ...(startedCap === undefined ? {} : { startedCap }),
    },
    now: file.now,
  };
}

/** A small seeded shuffle, so a failure reproduces. */
function shuffled<T>(list: readonly T[], seed: number): T[] {
  const out = [...list];
  let state = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

describe('work order cases (conformance/work-order/work-order.cases.json)', () => {
  for (const testCase of file.cases) {
    describe(testCase.name, () => {
      const given = input(
        testCase.patch,
        testCase.orderKeys,
        testCase.projectPatch,
        testCase.startedCap,
        testCase.addProjects
      );
      const order = computeWorkOrder(given);
      const { expected } = testCase;

      it('ranks the expected order', () => {
        expect(order.issues.map((issue) => issue.identifier)).toEqual(expected.issues);
        expect(order.issues.map((issue) => issue.place)).toEqual(
          expected.issues.map((_, i) => i + 1)
        );
      });

      it('lists what does not rank, with reasons', () => {
        if (expected.held) {
          expect(Object.fromEntries(order.held.map((h) => [h.identifier, h.reason]))).toEqual(
            expected.held
          );
        }
        if (expected.needsTriage) {
          expect(
            Object.fromEntries(order.needsTriage.map((n) => [n.identifier, n.missing]))
          ).toEqual(expected.needsTriage);
        }
        if (expected.inFlight) {
          expect(order.inFlight.map((f) => f.identifier)).toEqual(expected.inFlight);
        }
        if (expected.personal) {
          expect(order.personal.map((d) => d.identifier)).toEqual(expected.personal);
        }
        if (expected.banners) expect(order.banners).toEqual(expected.banners);
      });

      it('ranks and flags the projects', () => {
        const want = expected.projects;
        if (want === undefined) return;
        const ids = (list: { id: string }[]): string[] => list.map((p) => p.id);
        const all = [...order.projects.now, ...order.projects.next, ...order.projects.later];
        if (want.now) expect(ids(order.projects.now)).toEqual(want.now);
        if (want.next) expect(ids(order.projects.next)).toEqual(want.next);
        if (want.later) expect(ids(order.projects.later)).toEqual(want.later);
        if (want.personal) expect(ids(order.projects.personal)).toEqual(want.personal);
        if (want.flags) expect(order.projects.flags).toEqual(want.flags);
        for (const [id, flags] of Object.entries(want.projectFlags ?? {})) {
          expect(all.find((p) => p.id === id)?.flags).toEqual(flags);
        }
        for (const [heir, from] of Object.entries(want.inherits ?? {})) {
          expect(all.find((p) => p.id === heir)?.inheritsFrom).toBe(from);
        }
        for (const [id, why] of Object.entries(want.why ?? {})) {
          expect(all.find((p) => p.id === id)?.why.map((r) => r.text)).toEqual(why);
        }
      });

      it('says which ranked items are not ready, and why, without moving them', () => {
        // No `unready` means every ranked item is ready.
        const unready = order.issues.filter((issue) => !issue.readiness.ready);
        expect(Object.fromEntries(unready.map((i) => [i.identifier, i.readiness.reasons]))).toEqual(
          expected.unready ?? {}
        );
      });

      it('names inherited places', () => {
        for (const [heir, from] of Object.entries(expected.inherits ?? {})) {
          const issue = order.issues.find((i) => i.identifier === heir);
          expect(issue?.inheritsFrom).toBe(from);
          expect(issue?.why[0]).toEqual({ key: 'inherits', text: `inherits ${from}'s place` });
        }
      });

      it('gives the same output whatever the input order', () => {
        for (const seed of [1, 7, 42, 1234, 99991]) {
          const again = computeWorkOrder({
            ...given,
            items: shuffled(given.items, seed),
            projects: shuffled(given.projects, seed + 1),
          });
          expect(again).toEqual(order);
        }
      });
    });
  }
});

describe('one flip per field moves the item where the case file says', () => {
  const base = computeWorkOrder(input());
  for (const flip of file.flips) {
    it(flip.name, () => {
      const before = rankOfIssue(base, flip.item, PERSON_LABEL);
      const after = rankOfIssue(
        computeWorkOrder(input({ [flip.item]: flip.set })),
        flip.item,
        PERSON_LABEL
      );
      expect(after).toBe(flip.expected);
      expect(after).not.toBe(before);
    });
  }
});

describe('the base order, in words', () => {
  const order: WorkOrder = computeWorkOrder(input());

  it('shows who pinned and why, beside the reason', () => {
    expect(order.issues[0].why[0]).toEqual({
      key: 'pin',
      text: 'pinned: ships with 0.142 (by Ana Fictional, Nov 22)',
    });
  });

  it('does not count a pin added from outside the team', () => {
    const top = order.issues[0].identifier;
    const pin = { reason: 'me first', actor: 'guest', actorIsTrusted: false };
    const after = computeWorkOrder(input({ [top]: { pin } })).issues.find(
      (i) => i.identifier === top
    );
    expect(after?.why.map((r) => r.key)).not.toContain('pin');
  });

  it('writes each key in plain words', () => {
    const six = order.issues.find((i) => i.identifier === 'ABC-6');
    expect(six?.why.map((r) => r.text)).toEqual([
      'Must (High, Todo)',
      'due Nov 30',
      'project #2 Search',
      'size 2',
      'filed Nov 10',
    ]);
    const nine = order.issues.find((i) => i.identifier === 'ABC-9');
    expect(nine?.why.map((r) => r.text)).toContain('unblocks ABC-8');
    expect(nine?.band).toBe('must');
  });

  it('Urgent skips the project key', () => {
    const three = order.issues.find((i) => i.identifier === 'ABC-3');
    expect(three?.why.some((r) => r.key === 'projectRank')).toBe(false);
  });

  it('carries readiness on every ranked item without moving it', () => {
    expect(order.issues.every((i) => typeof i.readiness.ready === 'boolean')).toBe(true);
    // ABC-9 is ranked and unblocked: ready. A pinned item with no size still ranks, unready.
    expect(order.issues.find((i) => i.identifier === 'ABC-9')?.readiness).toEqual({
      ready: true,
      reasons: [],
    });
    const unsizedPin = computeWorkOrder(input({ 'ABC-16': { size: undefined } }));
    expect(unsizedPin.issues[0]).toMatchObject({
      identifier: 'ABC-16',
      readiness: { ready: false, reasons: ['needs a size', 'needs a done-when'] },
    });
  });

  it('ranks an item with no estimate, last on size in its band, and marks it unready', () => {
    // The lead's call on DOR-5069: a missing estimate is a readiness gap, not a
    // triage gap, so the item keeps its place in the order.
    const ids = order.issues.map((i) => i.identifier);
    expect(ids.indexOf('ABC-12')).toBe(ids.indexOf('ABC-7') + 1);
    expect(order.needsTriage.some((n) => n.identifier === 'ABC-12')).toBe(false);
    expect(order.issues.find((i) => i.identifier === 'ABC-12')?.readiness.reasons).toEqual([
      'needs a size',
    ]);
  });

  it('stamps the time it was given, never the clock', () => {
    expect(order.generatedAt).toBe(file.now);
  });

  it('compares issue numbers as numbers: ABC-99 before ABC-100', () => {
    const ids = order.issues.map((i) => i.identifier);
    expect(ids.indexOf('ABC-99')).toBeLessThan(ids.indexOf('ABC-100'));
  });

  it('explains a place and what would move it up', () => {
    const lines = explainIssue(input(), 'ABC-1');
    expect(lines[0]).toBe('ABC-1 is #7: Title of ABC-1');
    expect(lines.at(-1)).toContain('Above it: ABC-9.');
    expect(explainIssue(input(), 'ABC-8')).toEqual(['unranked: held by ABC-9']);
  });

  it('prints the place, or unranked with the reason', () => {
    expect(rankOfIssue(order, 'ABC-16')).toBe('1');
    expect(rankOfIssue(order, 'ABC-13')).toBe('unranked: waits for project Mobile');
    expect(rankOfIssue(order, 'ABC-404')).toBe('unranked: not an open item of the team');
  });
});

describe('order.personLabel: the one label that keeps work out of the agent order', () => {
  it('lists an item with the label, or in a project with it, apart', () => {
    const order = computeWorkOrder(input({ 'ABC-2': { labels: [PERSON_LABEL] } }));
    expect(order.personal.map((entry) => entry.identifier)).toContain('ABC-2');
    expect(order.issues.map((issue) => issue.identifier)).not.toContain('ABC-2');
    expect(rankOfIssue(order, 'ABC-2', PERSON_LABEL)).toBe(
      `unranked: out of the agent order (label ${PERSON_LABEL})`
    );
  });

  it('with no personLabel set, nothing is kept out: the same items rank', () => {
    const unset = orderConfigOf(FlowConfigSchema.parse({}));
    expect(unset.personLabel).toBeUndefined();
    const order = computeWorkOrder({
      ...input({ 'ABC-2': { labels: [PERSON_LABEL] } }),
      config: unset,
    });
    expect(order.personal).toEqual([]);
    expect(order.issues.map((issue) => issue.identifier)).toContain('ABC-2');
  });

  it('hard-codes no person: no other label keeps work out', () => {
    const order = computeWorkOrder(input({ 'ABC-2': { labels: ['owner/someone-else'] } }));
    expect(order.personal.map((entry) => entry.identifier)).not.toContain('ABC-2');
  });

  it('accepts only a group/name label', () => {
    for (const bad of ['someone', '/someone', 'owner/', 'a/b/c', ' owner/someone']) {
      expect(FlowConfigSchema.safeParse({ order: { personLabel: bad } }).success).toBe(false);
    }
    expect(FlowConfigSchema.safeParse({ order: { personLabel: 'owner/someone' } }).success).toBe(
      true
    );
  });
});

describe('projects rank without dates (Nov 24: no steering by dates)', () => {
  const twin = (id: string, created: string, target?: string): ProjectInfo => ({
    id,
    name: id,
    slugId: id,
    statusType: 'started',
    priority: 2,
    labels: [],
    blockedBy: [],
    createdAt: created,
    ...(target === undefined ? {} : { targetDate: target }),
  });

  it('a target date neither moves a project nor shows in its reasons', () => {
    const order = computeWorkOrder({
      items: [],
      projects: [
        twin('p-late', '2026-01-02T00:00:00Z', '2026-12-01'),
        twin('p-early', '2026-01-01T00:00:00Z'),
      ],
      config: CONFIG,
      now: file.now,
    });
    expect(order.projects.now.map((p) => p.id)).toEqual(['p-early', 'p-late']);
    const why = order.projects.now.flatMap((p) => p.why);
    expect(why.some((r) => r.key === 'targetDate' || /target/.test(r.text))).toBe(false);
    expect(order.projects.now.flatMap((p) => p.flags)).toEqual([]);
  });

  it('the advice for the project key never suggests a target date', () => {
    const ids = computeWorkOrder(input()).issues.map((i) => i.identifier);
    const text = ids.map((id) => explainIssue(input(), id).join('\n')).join('\n');
    expect(text).toMatch(/project ranks higher/);
    expect(text).not.toMatch(/target date/);
  });
});

describe('a very deep chain of projects', () => {
  it('ranks without running out of stack, the last one in the way first', () => {
    // Paused projects lift nothing, so only the blockers-first pass walks the chain.
    const depth = 20_000;
    const chain: ProjectInfo[] = Array.from({ length: depth }, (_, i) => ({
      id: `p-${String(i).padStart(5, '0')}`,
      name: `P${i}`,
      slugId: `s-${String(i).padStart(5, '0')}`,
      statusType: 'paused',
      priority: 3,
      targetDate: '2026-12-31',
      labels: [],
      blockedBy: i + 1 < depth ? [`p-${String(i + 1).padStart(5, '0')}`] : [],
    }));
    const order = computeWorkOrder({ items: [], projects: chain, config: CONFIG, now: file.now });
    expect(order.projects.later).toHaveLength(depth);
    expect(order.projects.later[0].id).toBe(`p-${String(depth - 1).padStart(5, '0')}`);
    expect(order.projects.later[depth - 1].id).toBe('p-00000');
  });
});

describe('degrades on bad adapter data instead of throwing', () => {
  // Every field the fixture's first item has, plus the optional ones it lacks.
  const fields = [
    ...new Set([...Object.keys(input().items[0]), 'dueDate', 'pin', 'triage', 'createdAt']),
  ] as (keyof WorkItem)[];
  for (const field of fields) {
    for (const bad of [undefined, null, 42, 'x', {}]) {
      it(`${String(field)} = ${JSON.stringify(bad)}`, () => {
        const given = input();
        const broken = given.items.map((it, i) =>
          i % 2 === 0 ? ({ ...it, [field]: bad } as unknown as WorkItem) : it
        );
        expect(() => computeWorkOrder({ ...given, items: broken })).not.toThrow();
      });
    }
  }

  it('never prints an object as text: a non-string pin field reads as missing', () => {
    const order = computeWorkOrder(
      input({ 'ABC-16': { pin: { reason: {}, actor: 42, at: [] } as unknown as WorkItem['pin'] } })
    );
    const text = order.issues[0].why[0].text;
    expect(text).toBe('pinned: no pin: comment');
    expect(JSON.stringify(order)).not.toContain('[object Object]');
  });

  it('a duplicate project id resolves the same way whatever the input order', () => {
    const given = input();
    const twin = { ...given.projects[0], name: 'Billing (copy)', priority: 4 as const };
    const one = computeWorkOrder({ ...given, projects: [...given.projects, twin] });
    const two = computeWorkOrder({ ...given, projects: [twin, ...given.projects] });
    expect(two).toEqual(one);
  });

  it('survives a missing project list and junk entries', () => {
    const given = input();
    expect(() =>
      computeWorkOrder({
        ...given,
        items: [...given.items, null as unknown as WorkItem],
        projects: null as unknown as ProjectInfo[],
      })
    ).not.toThrow();
  });
});

describe('readiness names blockers in issue-number order', () => {
  it('ABC-99 before ABC-100', async () => {
    const { readinessOf } = await import('../scripts/readiness.ts');
    const given = input();
    const open = new Map(given.items.map((it) => [it.identifier, it]));
    const item = {
      ...given.items[0],
      relations: { ...given.items[0].relations, blockedBy: ['ABC-100', 'ABC-99'] },
    };
    expect(readinessOf(item, { open }).reasons).toEqual([
      'blocked by ABC-99',
      'blocked by ABC-100',
    ]);
  });
});

describe('module layout', () => {
  it('readiness.ts reads identifiers from a leaf module, never a value from work-order.ts', () => {
    const source = readFileSync(path.join(here, '..', 'scripts', 'readiness.ts'), 'utf8');
    expect(source).not.toMatch(/^import \{[^}]*\} from '\.\/work-order\.ts';/m);
    expect(source).toContain("from './identifiers.ts'");
  });
});
