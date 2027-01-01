/**
 * The Linear code adapter (`skills/linear-adapter/adapter.ts`, spec
 * `flow-cli-core` §4, task 2.2), driven by recorded Composio responses through
 * a stubbed transport. No test reaches Linear, and no write is ever sent
 * anywhere but the stub.
 *
 * @see specs/flow-cli-core/02-specification.md §4
 * @see fixtures/linear-adapter/recorded.ts for what was recorded and what was synthesized
 */

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadConfig } from '../scripts/config-load.ts';
import { FlowConfigSchema } from '../scripts/config-schema.ts';
import {
  ConfigError,
  EXIT,
  PreconditionError,
  TooManyLabelsError,
  TrackerError,
} from '../scripts/errors.ts';
import { loadCodeAdapter } from '../scripts/tracker/load.ts';
import type { AdapterContext, TrackerTransport, WorkItem } from '../scripts/tracker/types.ts';
import { validate } from '../scripts/validate-adapter.ts';
import * as linear from '../skills/linear-adapter/adapter.ts';
import {
  CLOSED_PAGE,
  CORE_PAGE_1,
  CORE_PAGE_2,
  failedEnvelope,
  issueNode,
  LABEL,
  okEnvelope,
  PIN_MEMBER,
  PIN_READ,
  PROJECT_INFO_PAGE,
  PROJECTS,
  RELATIONS_PAGE,
  spilledEnvelope,
  TEAM,
  VIEWER,
} from './fixtures/linear-adapter/recorded.ts';

/** One call the adapter made through the transport. */
interface Call {
  cmd: string;
  args: readonly string[];
  slug: string;
  account: string;
  query: string;
  variables: Record<string, unknown>;
  operation: string;
}

/** What the stub answers for one call: an envelope, or a raw process result. */
type Answer = Record<string, unknown> | { raw: { code: number; stdout: string; stderr: string } };

/** A transport that records every call and answers from `route`. */
function stubTransport(route: (call: Call) => Answer): {
  transport: TrackerTransport;
  calls: Call[];
} {
  const calls: Call[] = [];
  const transport: TrackerTransport = {
    kind: 'cli',
    async run(cmd, args) {
      const input = JSON.parse(args[args.indexOf('-d') + 1]) as {
        query_or_mutation: string;
        variables: Record<string, unknown>;
      };
      const call: Call = {
        cmd,
        args,
        slug: args[1],
        account: args[args.indexOf('--account') + 1],
        query: input.query_or_mutation,
        variables: input.variables,
        operation: /^(?:query|mutation) (\w+)/.exec(input.query_or_mutation)?.[1] ?? '?',
      };
      calls.push(call);
      const answer = route(call);
      if ('raw' in answer) return answer.raw as { code: number; stdout: string; stderr: string };
      return { code: 0, stdout: `\n${JSON.stringify(answer, null, 2)}\n`, stderr: '' };
    },
  };
  return { transport, calls };
}

/** The recorded snapshot tracker: two core pages, one relation page, projects, closed titles. */
function snapshotRoute(call: Call): Answer {
  switch (call.operation) {
    case 'FlowSnapshotCore':
      return okEnvelope(call.variables.after === 'cursor-page-1' ? CORE_PAGE_2 : CORE_PAGE_1);
    case 'FlowSnapshotRelations':
      return okEnvelope(RELATIONS_PAGE);
    case 'FlowProjects':
      return okEnvelope(PROJECTS);
    case 'FlowProjectInfo':
      return okEnvelope(PROJECT_INFO_PAGE);
    case 'FlowPin':
      return okEnvelope(PIN_READ);
    case 'FlowSnapshotClosed':
      return okEnvelope(CLOSED_PAGE);
    case 'FlowViewer':
      return okEnvelope(VIEWER);
    default:
      throw new Error(`unexpected operation ${call.operation}`);
  }
}

/** Build the adapter over a stub, with the team configured by key and id unless overridden. */
function build(
  route: (call: Call) => Answer,
  options: { team?: { key: string | null; id: string | null }; account?: string } = {}
) {
  const { transport, calls } = stubTransport(route);
  const warnings: string[] = [];
  const ctx: AdapterContext = {
    config: FlowConfigSchema.parse({ connection: { team: options.team ?? TEAM } }),
    secrets: { trackerAccount: options.account ?? 'flow-bot' },
    transport,
    warn: (message) => warnings.push(message),
  };
  return { adapter: linear.createAdapter(ctx), calls, warnings };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'flow-linear-adapter-')));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** Every GraphQL document the adapter may send: data never becomes query text. */
const DOCUMENTS = new Set(
  Object.entries(linear)
    .filter(([name, value]) => /_(QUERY|MUTATION)$/.test(name) && typeof value === 'string')
    .map(([, value]) => value as string)
);

describe('the module', () => {
  it('declares contract 3.6.0 and every capability', () => {
    // Purpose: the loader requires CONTRACT_VERSION and the capability list;
    // the shipped adapter serves every verb, createItem included.
    expect(linear.CONTRACT_VERSION).toBe('3.6.0');
    const { adapter } = build(snapshotRoute);
    expect([...adapter.capabilities].sort()).toEqual(
      [
        'applyWorkState',
        'comment',
        'createItem',
        'getBacklogSnapshot',
        'getCurrentUser',
        'getInbox',
        'getItem',
        'getViewOrder',
        'setPositions',
      ].sort()
    );
  });

  it('is the adapter the loader finds for a project on the shipped Linear adapter', async () => {
    // Purpose: the real plugin layout; tracker "linear" with no project adapter
    // resolves to skills/linear-adapter/, and its adapter.ts loads and runs.
    const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const project = path.join(base, 'project');
    mkdirSync(path.join(project, '.agents/flow'), { recursive: true });
    writeFileSync(
      path.join(project, '.agents/flow/config.json'),
      JSON.stringify({ tracker: 'linear' })
    );
    writeFileSync(
      path.join(project, '.agents/flow/config.local.json'),
      JSON.stringify({ connection: { team: TEAM }, secrets: { trackerAccount: 'flow-bot' } })
    );
    const roots = { checkout: project, mainCheckout: null, inGit: true, pluginRoot };
    const { transport, calls } = stubTransport(snapshotRoute);
    const adapter = await loadCodeAdapter({
      roots,
      loaded: loadConfig(roots, {}),
      warn: () => {},
      transport,
      runDir: project,
    });
    expect(await adapter.getCurrentUser()).toEqual({ id: 'user-agent', name: 'Flow bot' });
    expect(calls[0].account).toBe('flow-bot');
    // Linear's issues are its workspace's alone, and the loader keeps the
    // declaration, so tracker text signs in full (`docs/provenance.md` §8).
    expect(adapter.visibility).toBe('private');
  });

  it('refuses to build without an account to act as', () => {
    // Purpose: the account pins the acting identity; without it a write could
    // land as whoever else is connected, so it is a config error up front.
    let error: unknown;
    try {
      build(snapshotRoute, { account: '' });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).exitCode).toBe(EXIT.config);
  });
});

describe('getBacklogSnapshot', () => {
  it('pages core fields at 150 and relations at 40, through the team node, and merges them', async () => {
    // Purpose: the complexity cap forces two pulls; they must be paginated with
    // the cursor, scoped by team(id:), and merged back by identifier.
    const { adapter, calls } = build(snapshotRoute);
    const snapshot = await adapter.getBacklogSnapshot();

    const core = calls.filter((call) => call.operation === 'FlowSnapshotCore');
    expect(core.map((call) => call.variables)).toEqual([
      { teamId: TEAM.id, first: 150, after: null },
      { teamId: TEAM.id, first: 150, after: 'cursor-page-1' },
    ]);
    const relations = calls.filter((call) => call.operation === 'FlowSnapshotRelations');
    expect(relations.map((call) => call.variables)).toEqual([
      { teamId: TEAM.id, first: 40, after: null },
    ]);
    for (const call of [...core, ...relations]) {
      expect(call.query).toMatch(/team\(id: \$teamId\) \{\s*issues\(/);
    }

    const byId = new Map(snapshot.items.map((item) => [item.identifier, item]));
    expect(byId.get('DOR-101')?.relations).toEqual({
      blocks: ['DOR-105'],
      blockedBy: [],
      children: ['DOR-102'],
      relatedTo: [],
    });
    expect(byId.get('DOR-105')?.relations).toEqual({
      blocks: [],
      blockedBy: ['DOR-101'],
      children: [],
      relatedTo: ['OPS-3'],
      duplicateOf: 'DOR-91',
    });
    expect(snapshot).toMatchObject({ v: 1, tracker: 'linear', team: { key: 'DOR', id: TEAM.id } });
  });

  it('sends every call as composio execute with the pinned account and query_or_mutation', async () => {
    // Purpose: the verified Composio gotchas: the input key is query_or_mutation
    // (not query), and --account is on every call.
    const { adapter, calls } = build(snapshotRoute);
    await adapter.getBacklogSnapshot({ includeClosed: true });
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.cmd).toBe('composio');
      expect(call.args.slice(0, 4)).toEqual([
        'execute',
        'LINEAR_RUN_QUERY_OR_MUTATION',
        '--account',
        'flow-bot',
      ]);
      const input = JSON.parse(call.args[call.args.indexOf('-d') + 1]);
      expect(Object.keys(input).sort()).toEqual(['query_or_mutation', 'variables']);
    }
  });

  it('reads a spilled answer from its output file', async () => {
    // Purpose: a large page arrives as storedInFile with no inline data; the
    // adapter must read the file, not report an empty backlog.
    const file = path.join(base, 'LINEAR_RUN_QUERY_OR_MUTATION_OUTPUT.json');
    writeFileSync(file, JSON.stringify(okEnvelope(CORE_PAGE_1)));
    const { adapter } = build((call) => {
      if (call.operation === 'FlowSnapshotCore' && call.variables.after === null) {
        return spilledEnvelope(file);
      }
      return snapshotRoute(call);
    });
    const snapshot = await adapter.getBacklogSnapshot();
    expect(snapshot.items.map((item) => item.identifier)).toEqual([
      'DOR-101',
      'DOR-102',
      'DOR-103',
      'DOR-105',
    ]);
  });

  it('drops an identifier from another team, with a warning', async () => {
    // Purpose: one account reaches every team; another team's item must never
    // reach a write pass, so it is left out and named.
    const { adapter, warnings } = build(snapshotRoute);
    const snapshot = await adapter.getBacklogSnapshot();
    expect(snapshot.items.some((item) => item.identifier === 'FB-7')).toBe(false);
    expect(warnings.join('\n')).toMatch(/outside team DOR \(FB-7\)/);
    // Its project is not in the snapshot either: projects are narrowed to the kept items.
    expect(snapshot.projects.map((project) => project.id).sort()).toEqual(['proj-1', 'proj-2']);
  });

  it('re-namespaces flattened labels and keeps a parentless leaf bare', async () => {
    // Purpose: Linear returns "ready" with a separate "agent" parent; the
    // dispatch gate matches the literal agent/ready. A leaf with no group stays
    // bare so the audit (GRM-12) can flag it.
    const { adapter } = build((call) =>
      call.operation === 'FlowSnapshotCore'
        ? okEnvelope({
            team: {
              issues: {
                nodes: [
                  issueNode('DOR-200', {
                    labels: {
                      nodes: [LABEL.typeTask, LABEL.agentReady, LABEL.stageExecute, LABEL.bareBug],
                    },
                  }),
                ],
                pageInfo: { endCursor: null, hasNextPage: false },
              },
            },
          })
        : call.operation === 'FlowSnapshotRelations'
          ? okEnvelope({ team: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } })
          : snapshotRoute(call)
    );
    const [item] = (await adapter.getBacklogSnapshot()).items;
    expect(item.labels).toEqual(['type/task', 'agent/ready', 'stage/execute', 'Bug']);
    expect(item.agentDisposition).toBe('ready');
    expect(item.type).toBe('task');
  });

  it("reads a pinned project's reason from a pin: line in its description", () => {
    // Purpose: DOR-5129. A project's why said only "pinned"; the reason now
    // comes from the first description line starting "pin:", like an issue's.
    expect(linear.projectPinReason('Plan for Q1.\npin: ships with 0.150\nmore')).toBe(
      'ships with 0.150'
    );
    expect(linear.projectPinReason('PIN:  first in line ')).toBe('first in line');
    expect(linear.projectPinReason('no reason here')).toBeUndefined();
    expect(linear.projectPinReason('pin:   ')).toBeUndefined();
    expect(linear.projectPinReason(null)).toBeUndefined();
  });

  it('maps a duplicate-state issue to canceled: closed, like a canceled one', () => {
    // Purpose: Linear's Duplicate is a closed state recording why an issue was
    // closed. Flow reads it as canceled, never as a state it cannot represent.
    expect(linear.stateCategoryOf('duplicate')).toBe('canceled');
    expect(linear.stateCategoryOf('canceled')).toBe('canceled');
    expect(linear.stateCategoryOf('archived-someday')).toBeNull();
  });

  it('maps triage to backlog and leaves out a duplicate-state item without a warning', async () => {
    // Purpose: Linear's triage type is the un-triaged holding state (backlog);
    // its duplicate type is closed, so the open snapshot drops it silently.
    const { adapter, warnings } = build(snapshotRoute);
    const snapshot = await adapter.getBacklogSnapshot();
    const triaged = snapshot.items.find((item) => item.identifier === 'DOR-103');
    // Contract 3.2.0: the item says it is in triage, so the work order can hold it.
    expect(triaged).toMatchObject({ stateCategory: 'backlog', stateName: 'Triage', triage: true });
    expect(snapshot.items.find((item) => item.identifier === 'DOR-101')?.triage).toBeUndefined();
    expect(snapshot.items.some((item) => item.identifier === 'DOR-104')).toBe(false);
    expect(warnings.join('\n')).not.toMatch(/cannot represent/);
  });

  it('normalizes fields and projects, and passes the conformance invariants INV-1..5', async () => {
    // Purpose: the code must produce exactly what the prose adapter promises,
    // proved by the same harness every adapter must pass.
    const { adapter } = build(snapshotRoute);
    const snapshot = await adapter.getBacklogSnapshot();
    const first = snapshot.items.find((item) => item.identifier === 'DOR-101') as WorkItem;
    expect(first).toMatchObject({
      id: 'uuid-DOR-101',
      type: 'task',
      stateCategory: 'unstarted',
      priority: 2,
      size: 3,
      assignee: 'user-agent',
      agentDisposition: 'ready',
      createdAt: '2026-09-20T10:00:00.000Z',
      project: {
        id: 'proj-1',
        name: 'Example project',
        stateCategory: 'started',
        lead: 'user-lead',
      },
    });
    expect(
      'size' in (snapshot.items.find((item) => item.identifier === 'DOR-102') as WorkItem)
    ).toBe(false);
    expect(snapshot.items.find((item) => item.identifier === 'DOR-102')?.parent).toBe('DOR-101');
    expect(snapshot.projects.find((project) => project.id === 'proj-2')?.stateCategory).toBe(
      'unstarted'
    );

    expect(validate(snapshot.items)).toEqual({ ok: true, failures: [] });
  });

  it('returns closed titles only when asked, through the same team node', async () => {
    // Purpose: the groom's duplicate and shipped passes need closed titles;
    // other callers should not pay for them.
    const plain = build(snapshotRoute);
    expect((await plain.adapter.getBacklogSnapshot()).closed).toEqual([]);
    expect(plain.calls.some((call) => call.operation === 'FlowSnapshotClosed')).toBe(false);

    const withClosed = build(snapshotRoute);
    const snapshot = await withClosed.adapter.getBacklogSnapshot({ includeClosed: true });
    // closedAt is the date of the matching terminal state (contract 2.1.0), so
    // a canceled item never reports its (null) completion date or the reverse.
    expect(snapshot.closed).toEqual([
      {
        identifier: 'DOR-90',
        title: 'An earlier shipped change',
        stateCategory: 'completed',
        closedAt: '2026-09-01T10:00:00.000Z',
      },
      {
        identifier: 'DOR-91',
        title: 'A canceled idea',
        stateCategory: 'canceled',
        closedAt: '2026-09-02T11:00:00.000Z',
      },
    ]);
    expect(linear.SNAPSHOT_CLOSED_QUERY).toMatch(/completedAt canceledAt/);
    const closedCall = withClosed.calls.find((call) => call.operation === 'FlowSnapshotClosed');
    expect(closedCall?.variables).toEqual({ teamId: TEAM.id, first: 250, after: null });
  });

  it('resolves the team id from the key when only the key is set', async () => {
    // Purpose: config.local.json often carries only the key; the id comes from
    // one teams read, and every issue read is still scoped by team(id:).
    const { adapter, calls } = build(
      (call) =>
        call.operation === 'FlowTeamByKey'
          ? okEnvelope({ teams: { nodes: [{ id: TEAM.id, key: 'DOR' }] } })
          : snapshotRoute(call),
      { team: { key: 'DOR', id: null } }
    );
    await adapter.getBacklogSnapshot();
    expect(calls[0]).toMatchObject({ operation: 'FlowTeamByKey', variables: { key: 'DOR' } });
    expect(calls.filter((call) => call.operation === 'FlowTeamByKey')).toHaveLength(1);
    expect(calls.find((call) => call.operation === 'FlowSnapshotCore')?.variables.teamId).toBe(
      TEAM.id
    );
  });

  it('refuses when no team is configured', async () => {
    // Purpose: an unscoped read would be workspace-wide, so no team is a config error.
    const { adapter } = build(snapshotRoute, { team: { key: null, id: null } });
    const error = await rejection(adapter.getBacklogSnapshot());
    expect(error).toBeInstanceOf(ConfigError);
  });
});

describe('failures', () => {
  it('turns a GraphQL failure (exit 0, successful false) into a TrackerError', async () => {
    // Purpose: Composio exits 0 when Linear rejects a query; checking only the
    // exit code would read the failure as an empty answer.
    const { adapter } = build(() => failedEnvelope('Cannot query field "bogus" on type "Issue".'));
    const error = await rejection(adapter.getBacklogSnapshot());
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as Error).message).toMatch(/Cannot query field "bogus"/);
    expect((error as Error).message).not.toMatch(/EXPLANATION/);
  });

  it('turns a non-zero exit into a TrackerError that hides the account', async () => {
    // Purpose: an unknown account exits 1 with a message naming it; the account
    // is a secret and must not reach stderr.
    const { adapter } = build(() => ({
      raw: {
        code: 1,
        stdout: '',
        stderr:
          '\u001b[40m Error \u001b[39m No connected account matched "flow-bot" for toolkit "linear".',
      },
    }));
    const error = await rejection(adapter.getCurrentUser());
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as Error).message).toMatch(/No connected account matched "<trackerAccount>"/);
    expect((error as Error).message).not.toContain('flow-bot');
  });

  it('turns a GraphQL errors array into a TrackerError', async () => {
    // Purpose: a partial answer with errors must not pass as a complete read.
    const { adapter } = build(() => ({
      successful: true,
      data: { data: { viewer: null }, errors: [{ message: 'Authentication required' }] },
      error: null,
    }));
    expect(((await rejection(adapter.getCurrentUser())) as Error).message).toMatch(
      /Authentication required/
    );
  });
});

describe('getInbox (contract 3.0.0, DOR-3669)', () => {
  const member = {
    id: 'u-m',
    active: true,
    guest: false,
    app: false,
    teams: { nodes: [{ id: TEAM.id }] },
  };
  const ownIssue = {
    ...issueNode('DOR-101', { labels: { nodes: [LABEL.typeTask] } }),
    team: TEAM,
  };
  const comment = (
    id: string,
    minute: number,
    user: Record<string, unknown> | null,
    issue: Record<string, unknown> = ownIssue
  ) => ({
    id,
    body: `says ${id}`,
    createdAt: `2026-09-26T11:${String(minute).padStart(2, '0')}:00.000Z`,
    user,
    botActor: null,
    issue,
  });

  it("reads the team's new comments, with trust parsed from Linear's account flags", async () => {
    // Purpose: flow inbox decides who may be heard from this read, so trust must
    // come from Linear's response, parsed here, and only the team's items may
    // reach it. Fails if an unflagged or flagless author reads as trusted, if
    // another team's issue gets through, or if the order is not oldest first.
    const { adapter, calls, warnings } = build(() =>
      okEnvelope({
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            comment('late', 9, member),
            comment('guest', 5, {
              id: 'u-g',
              active: true,
              guest: true,
              app: false,
              teams: { nodes: [{ id: TEAM.id }] },
            }),
            comment('app', 6, {
              id: 'u-a',
              active: true,
              guest: false,
              app: true,
              teams: { nodes: [{ id: TEAM.id }] },
            }),
            comment('none', 7, null),
            comment('flagless', 8, { id: 'u-f' }),
            comment('foreign', 1, member, {
              ...issueNode('FB-7'),
              team: { id: 'other-team', key: 'FB' },
            }),
          ],
        },
      })
    );
    const reads = await adapter.getInbox!({ since: '2026-09-26T11:00:00.000Z' });
    expect(calls[0]).toMatchObject({
      operation: 'FlowInbox',
      variables: { teamId: TEAM.id, since: '2026-09-26T11:00:00.000Z' },
    });
    expect(reads.map((r) => [r.comment.id, r.comment.authorIsTrusted])).toEqual([
      ['guest', false],
      ['app', false],
      ['none', false],
      ['flagless', false],
      ['late', true],
    ]);
    expect(reads[4]).toMatchObject({
      itemId: 'DOR-101',
      occurredAt: '2026-09-26T11:09:00.000Z',
      item: { identifier: 'DOR-101', labels: ['type/task'] },
      comment: { author: 'u-m', mentions: [], body: 'says late' },
    });
    expect(warnings.join('\n')).toMatch(/outside team/);
    expect(linear.INBOX_QUERY).toContain(linear.COMMENT_TRUST_FIELDS);
    expect(linear.INBOX_QUERY).toMatch(/issue: \{ team: \{ id: \{ eq: \$teamId \} \} \}/);
  });

  it('reads every page, so a busy window loses no comment', async () => {
    // Purpose: the watermark moves to the newest comment read, so a comment
    // left on an unread page would never come back. Fails if a page is skipped.
    const { adapter, calls } = build((call) =>
      okEnvelope({
        comments:
          call.variables.after === 'page-2'
            ? { pageInfo: { hasNextPage: false }, nodes: [comment('old', 1, member)] }
            : {
                pageInfo: { hasNextPage: true, endCursor: 'page-2' },
                nodes: [comment('new', 2, member)],
              },
      })
    );
    const reads = await adapter.getInbox!({ since: '2026-09-26T11:00:00.000Z' });
    expect(reads.map((r) => r.comment.id)).toEqual(['old', 'new']);
    expect(calls).toHaveLength(2);
  });

  it('refuses a window larger than it will read, rather than drop comments', async () => {
    // Purpose: a capped read that moved the watermark would lose the rest for good.
    const { adapter } = build((call) =>
      okEnvelope({
        comments: {
          pageInfo: { hasNextPage: true, endCursor: `${String(call.variables.after)}+` },
          nodes: [comment(`c${String(call.variables.after)}`, 1, member)],
        },
      })
    );
    const error = await rejection(adapter.getInbox!({ since: '2026-09-26T11:00:00.000Z' }));
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as Error).message).toMatch(/--skip-to/);
  });

  it('reads a recent window when there is no watermark', async () => {
    // Purpose: a first pass is bounded, not the whole history of the team.
    const { adapter, calls } = build(() =>
      okEnvelope({ comments: { pageInfo: { hasNextPage: false }, nodes: [] } })
    );
    expect(await adapter.getInbox!()).toEqual([]);
    expect(calls[0].variables.since).toBe('-P1D');
  });
});

describe('getItem when the labels are not all there', () => {
  /** A read of DOR-101 whose issue carries `labels`, or no labels field at all. */
  const reading = (labels: unknown) =>
    build(() => {
      const node: Record<string, unknown> = { ...issueNode('DOR-101'), team: TEAM, labels };
      if (labels === undefined) delete node.labels;
      return okEnvelope({ issue: node });
    }).adapter;
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ id: `l${i}`, name: `label-${i}`, parent: null }));

  // Purpose: an item with no agent/needs-input can cost a person's recorded answer,
  // so "not told" must be a failed read, which every caller already waits on.
  it.each<[string, unknown, boolean]>([
    ['no labels field', undefined, false],
    ['null labels', null, false],
    ['null label nodes', { nodes: null }, false],
    ['a full page, which may not be all of them', { nodes: many(100) }, true],
  ])('throws on %s', async (_name, labels, tooMany) => {
    const error = await rejection(reading(labels).getItem('DOR-101'));
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as Error).message).toMatch(/DOR-101/);
    // Only a full page is the label limit (DOR-3809): `flow ask` trusts a
    // write landed on that one alone, never on a dropped connection.
    expect(error instanceof TooManyLabelsError).toBe(tooMany);
  });

  it('still reads an item with no labels, or a page that is not full', async () => {
    expect((await reading({ nodes: [] }).getItem('DOR-101')).labels).toEqual([]);
    expect((await reading({ nodes: many(99) }).getItem('DOR-101')).labels).toHaveLength(99);
  });

  // Purpose: the snapshot drops no answers, and one odd issue must not fail a whole backlog.
  it('leaves normalizeIssue reading missing labels as a list, for the snapshot', () => {
    const { labels: _none, ...node } = issueNode('DOR-101');
    expect(linear.normalizeIssue(node as never, undefined, undefined)?.labels).toEqual([]);
  });
});

describe('getCurrentUser and getItem', () => {
  it('reads the viewer', async () => {
    // Purpose: identity "auto" resolves to this account.
    const { adapter } = build(snapshotRoute);
    expect(await adapter.getCurrentUser()).toEqual({ id: 'user-agent', name: 'Flow bot' });
  });

  it('reads one item with its latest comments, oldest first', async () => {
    // Purpose: flow status shows a parked question from the latest comments;
    // Linear returns them newest first, the contract wants them oldest first.
    const { adapter, calls } = build(() =>
      okEnvelope({
        issue: {
          ...issueNode('DOR-101', { labels: { nodes: [LABEL.typeTask, LABEL.agentClaimed] } }),
          state: { name: 'In Progress', type: 'started' },
          team: TEAM,
          project: {
            id: 'proj-1',
            name: 'Example project',
            state: 'started',
            status: { type: 'started' },
            lead: null,
          },
          relations: { nodes: [{ type: 'blocks', relatedIssue: { identifier: 'DOR-105' } }] },
          inverseRelations: { nodes: [] },
          children: { nodes: [] },
          comments: {
            nodes: [
              {
                id: 'c2',
                body: 'second',
                createdAt: '2026-09-21T10:00:00.000Z',
                user: {
                  id: 'user-a',
                  active: true,
                  guest: false,
                  app: false,
                  teams: { nodes: [{ id: TEAM.id }] },
                },
                botActor: null,
              },
              {
                id: 'c1',
                body: 'first',
                createdAt: '2026-09-20T10:00:00.000Z',
                user: null,
                botActor: null,
              },
            ],
          },
        },
      })
    );
    const item = await adapter.getItem('DOR-101', { comments: 2 });
    expect(calls[0]).toMatchObject({
      operation: 'FlowItemComments',
      variables: { id: 'DOR-101', comments: 2, teamId: TEAM.id },
    });
    expect(item).toMatchObject({
      identifier: 'DOR-101',
      stateCategory: 'started',
      labels: ['type/task', 'agent/claimed'],
      relations: { blocks: ['DOR-105'] },
      project: { id: 'proj-1', stateCategory: 'started' },
    });
    expect(item.comments).toEqual([
      {
        id: 'c1',
        author: '',
        authorIsTrusted: false,
        body: 'first',
        createdAt: '2026-09-20T10:00:00.000Z',
      },
      {
        id: 'c2',
        author: 'user-a',
        authorIsTrusted: true,
        body: 'second',
        createdAt: '2026-09-21T10:00:00.000Z',
      },
    ]);
  });

  it("reads a comment's trust only from Linear's own records (DOR-3669, DOR-3677)", async () => {
    // Purpose: a guest, an app (an integration), a deactivated account, a
    // comment with no user, and a user Linear sent without the flags are each
    // untrusted; only an active, non-guest, non-app user is a member. A member
    // of the workspace but not of the configured team is untrusted (Security's
    // S3), and so is a comment Linear records an app wrote (botActor, S4).
    // Fails if any field flow can't confirm defaults to trusted.
    const member = {
      id: 'u-m',
      active: true,
      guest: false,
      app: false,
      teams: { nodes: [{ id: TEAM.id }] },
    };
    const users: [string, Record<string, unknown> | null, boolean, unknown?][] = [
      ['member', member, true],
      ['guest', { ...member, id: 'u-g', guest: true }, false],
      ['app', { ...member, id: 'u-a', app: true }, false],
      ['deactivated', { ...member, id: 'u-d', active: false }, false],
      ['no flags', { id: 'u-n' }, false],
      ['no user', null, false],
      ['other team', { ...member, id: 'u-o', teams: { nodes: [{ id: 'other-team' }] } }, false],
      ['no teams', { ...member, id: 'u-t', teams: undefined }, false],
      ['via an app', member, false, { type: 'oauthClient' }],
      ['no botActor field', member, false, undefined],
    ];
    const { adapter } = build(() =>
      okEnvelope({
        issue: {
          ...issueNode('DOR-101'),
          team: TEAM,
          relations: { nodes: [] },
          comments: {
            nodes: users.map(([name, user, , botActor], i) => ({
              id: name,
              body: name,
              createdAt: `2026-09-${10 + i}T10:00:00.000Z`,
              user,
              ...(name === 'no botActor field' ? {} : { botActor: botActor ?? null }),
            })),
          },
        },
      })
    );
    const item = await adapter.getItem('DOR-101', { comments: users.length });
    expect(Object.fromEntries((item.comments ?? []).map((c) => [c.id, c.authorIsTrusted]))).toEqual(
      Object.fromEntries(users.map(([name, , trusted]) => [name, trusted]))
    );
    // Membership is asked of the configured team, by id, in both reads.
    for (const query of [linear.ITEM_WITH_COMMENTS_QUERY, linear.INBOX_QUERY]) {
      expect(query).toContain('teams(first: 1, filter: { id: { eq: $teamId } })');
      expect(query).toContain('botActor { type }');
    }
  });

  it("reports a missing item and another team's item as precondition failures", async () => {
    // Purpose: "not found" is exit 5 (the item), not exit 4 (the tracker); and
    // an item from another team is never acted on.
    const missing = build(() => failedEnvelope('Entity not found: Issue'));
    const notFound = await rejection(missing.adapter.getItem('DOR-999'));
    expect(notFound).toBeInstanceOf(PreconditionError);
    expect((notFound as PreconditionError).exitCode).toBe(EXIT.precondition);

    const foreign = build(() =>
      okEnvelope({
        issue: {
          ...issueNode('FB-7'),
          team: { id: 'other-team', key: 'FB' },
          relations: { nodes: [] },
        },
      })
    );
    const elsewhere = await rejection(foreign.adapter.getItem('FB-7'));
    expect(elsewhere).toBeInstanceOf(PreconditionError);
    expect((elsewhere as Error).message).toMatch(/another Linear team/);
  });
});

/**
 * A recorded read: the query it was captured with and the real (anonymized)
 * answer. The stub answers only that exact query, so changing a query without
 * re-recording its answer fails here instead of passing against a mock.
 */
interface Recorded {
  query: string;
  response: Record<string, unknown>;
}
const WRITE_READ = JSON.parse(
  readFileSync(
    new URL('./fixtures/linear-adapter/write-read.recorded.json', import.meta.url),
    'utf8'
  )
) as Recorded;
const COMMENT_TARGET = JSON.parse(
  readFileSync(
    new URL('./fixtures/linear-adapter/comment-target.recorded.json', import.meta.url),
    'utf8'
  )
) as Recorded;

/** The recorded answer for `call`, after checking it asked the recorded query. */
function replay(recorded: Recorded, call: Call): Record<string, unknown> {
  expect(call.query, `${call.operation} changed; re-record its fixture`).toBe(recorded.query);
  return structuredClone(recorded.response);
}

interface RecordedLabel {
  id: string;
  name: string;
  isGroup?: boolean;
  parent: { name: string } | null;
}

/** The recorded team's labels, by namespaced name. */
const TEAM_LABEL_IDS = new Map(
  (
    WRITE_READ.response as { data: { data: { team: { teamLabels: { nodes: RecordedLabel[] } } } } }
  ).data.data.team.teamLabels.nodes
    .filter((label) => !label.isGroup)
    .map((label) => [label.parent ? `${label.parent.name}/${label.name}` : label.name, label])
);

/** The recorded label id for a namespaced name. */
function labelId(name: string): string {
  const label = TEAM_LABEL_IDS.get(name);
  if (label === undefined) throw new Error(`the recorded team has no ${name} label`);
  return label.id;
}

/**
 * The recorded write-read answer with the issue's labels and state set for one
 * case (the team's labels and states stay as recorded).
 */
function writeRead(call: Call, labels: string[], state = { id: 'st-todo', type: 'unstarted' }) {
  const envelope = replay(WRITE_READ, call) as {
    data: { data: { issue: { state: unknown; issueLabels: { nodes: unknown[] } } } };
  };
  const issue = envelope.data.data.issue;
  issue.state = state;
  issue.issueLabels.nodes = labels.map((name) => {
    const { isGroup: _group, ...label } = TEAM_LABEL_IDS.get(name) as RecordedLabel;
    return label;
  });
  return envelope;
}

/** The item as the caller last saw it (older than the tracker). */
const STALE_ITEM: WorkItem = {
  id: 'uuid-DOR-2367',
  identifier: 'DOR-2367',
  title: 'Title of DOR-2367',
  description: '',
  type: 'task',
  stateCategory: 'unstarted',
  stateName: 'Todo',
  parent: null,
  relations: { blocks: [], blockedBy: [], children: [], relatedTo: [] },
  labels: ['type/task', 'agent/ready', 'stage/execute'],
};

describe('applyWorkState', () => {
  it('sends ONE issueUpdate whose labelIds come from a fresh read, with the lowest-position state', async () => {
    // Purpose: labelIds replaces the whole set, so it must be the union from a
    // read taken just before the write (keeping a label another session added,
    // repo/marketplace), with only the named families replaced; the state is the
    // team's lowest-position state of the target category (In Progress, not In Review).
    const { adapter, calls } = build((call) =>
      call.operation === 'FlowWriteRead'
        ? writeRead(call, ['type/task', 'agent/ready', 'stage/execute', 'repo/marketplace'])
        : okEnvelope({ issueUpdate: { success: true } })
    );
    await adapter.applyWorkState(STALE_ITEM, {
      stateCategory: 'started',
      agentLabel: 'agent/claimed',
      stageLabel: null,
    });

    expect(calls.map((call) => call.operation)).toEqual(['FlowWriteRead', 'FlowApplyWorkState']);
    expect(calls[0].variables).toEqual({ id: 'uuid-DOR-2367', teamId: TEAM.id });
    expect(calls[1].variables).toEqual({
      id: 'uuid-DOR-2367',
      input: {
        labelIds: [labelId('type/task'), labelId('repo/marketplace'), labelId('agent/claimed')],
        stateId: 'st-in-progress',
      },
    });
  });

  it('reclassifies: replaces type/*, drops a label, and adds an optional one only when the team has it (DOR-5069)', async () => {
    const { adapter, calls } = build((call) =>
      call.operation === 'FlowWriteRead'
        ? writeRead(call, ['type/idea', 'Feature', 'agent/ready', 'stage/execute'])
        : okEnvelope({ issueUpdate: { success: true } })
    );
    await adapter.applyWorkState(STALE_ITEM, {
      typeLabel: 'type/task',
      dropLabels: ['Feature'],
      optionalLabels: ['Improvement', 'NotATeamLabel'],
    });
    expect(calls[1].variables.input).toEqual({
      labelIds: [
        labelId('agent/ready'),
        labelId('stage/execute'),
        labelId('type/task'),
        labelId('Improvement'),
      ],
    });
  });

  it('works on the recorded answer exactly as Linear gave it', async () => {
    // Purpose: no editing of the fixture at all: the real issue (claimed,
    // started) moves to verify, keeping every label it had but its stage.
    const { adapter, calls } = build((call) =>
      call.operation === 'FlowWriteRead'
        ? replay(WRITE_READ, call)
        : okEnvelope({ issueUpdate: { success: true } })
    );
    await adapter.applyWorkState(STALE_ITEM, { stageLabel: 'stage/verify' });
    expect(calls[1].variables.input).toEqual({
      labelIds: [
        labelId('origin/from-agent'),
        labelId('type/task'),
        labelId('repo/marketplace'),
        labelId('agent/claimed'),
        labelId('stage/verify'),
      ],
    });
  });

  it('throws and writes nothing when the answer has no label list', async () => {
    // Purpose: Composio renames a field asked for twice (labels_1, labels_2);
    // a missing label connection read as "no labels" would strip every label
    // on the write, so it must be a failed read.
    const { adapter, calls } = build((call) => {
      const envelope = replay(WRITE_READ, call) as {
        data: { data: { issue: Record<string, unknown>; team: Record<string, unknown> } };
      };
      const { issue, team } = envelope.data.data;
      issue.labels_1 = issue.issueLabels;
      delete issue.issueLabels;
      team.labels_2 = team.teamLabels;
      delete team.teamLabels;
      return envelope;
    });
    const error = await rejection(
      adapter.applyWorkState(STALE_ITEM, { stateCategory: 'unstarted' })
    );
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as Error).message).toMatch(
      /^Linear's answer for DOR-2367 had no label list, so flow wrote nothing\. Run it again\.$/
    );
    expect(calls.map((call) => call.operation)).toEqual(['FlowWriteRead']);
  });

  it('leaves the state alone when the item is already in the target category', async () => {
    // Purpose: moving an In Review item to "started" would drag it back to In
    // Progress; a same-category change sends labels only.
    const { adapter, calls } = build((call) =>
      call.operation === 'FlowWriteRead'
        ? writeRead(call, ['type/task', 'agent/claimed'], { id: 'st-in-review', type: 'started' })
        : okEnvelope({ issueUpdate: { success: true } })
    );
    await adapter.applyWorkState(STALE_ITEM, {
      stateCategory: 'started',
      stageLabel: 'stage/verify',
    });
    expect(calls[1].variables.input).toEqual({
      labelIds: [labelId('type/task'), labelId('agent/claimed'), labelId('stage/verify')],
    });
  });

  it('sends nothing when the tracker already matches the change', async () => {
    // Purpose: a re-run converges without a write.
    const { adapter, calls } = build((call) =>
      writeRead(call, ['type/task', 'agent/claimed'], { id: 'st-in-progress', type: 'started' })
    );
    await adapter.applyWorkState(STALE_ITEM, {
      stateCategory: 'started',
      agentLabel: 'agent/claimed',
    });
    expect(calls.map((call) => call.operation)).toEqual(['FlowWriteRead']);
  });

  it('refuses a label the team does not have, naming it, and writes nothing', async () => {
    // Purpose: flow never creates labels; a missing one is a failed write that
    // says which label to create.
    const { adapter, calls } = build((call) => writeRead(call, ['type/task']));
    const error = await rejection(
      adapter.applyWorkState(STALE_ITEM, { stageLabel: 'stage/nonexistent' })
    );
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as Error).message).toMatch(/no "stage\/nonexistent" label/);
    expect(calls.map((call) => call.operation)).toEqual(['FlowWriteRead']);
  });

  it('fails loudly when Linear does not confirm the update', async () => {
    // Purpose: a write is never reported as success unless Linear says so.
    const { adapter } = build((call) =>
      call.operation === 'FlowWriteRead'
        ? writeRead(call, ['type/task', 'agent/ready'])
        : okEnvelope({ issueUpdate: { success: false } })
    );
    const error = await rejection(
      adapter.applyWorkState(STALE_ITEM, { agentLabel: 'agent/claimed' })
    );
    expect(error).toBeInstanceOf(TrackerError);
  });

  describe('on an item with more labels than one read returns (DOR-5759)', () => {
    /** 130 labels: the item's type and agent label plus 128 of its own. */
    const own = Array.from({ length: 128 }, (_, i) => ({
      id: `lbl-own-${i}`,
      name: `own-${i}`,
      parent: null,
    }));
    const labels = [
      ...own.slice(0, 60),
      { id: labelId('type/task'), name: 'task', parent: { name: 'type' } },
      { id: labelId('agent/ready'), name: 'ready', parent: { name: 'agent' } },
      ...own.slice(60),
    ];

    /** The write-read gives the first page only, as Linear does at `first: 100`. */
    const firstPage = (call: Call) => {
      const envelope = replay(WRITE_READ, call) as {
        data: { data: { issue: { state: unknown; issueLabels: { nodes: unknown[] } } } };
      };
      envelope.data.data.issue.state = { id: 'st-todo', type: 'unstarted' };
      envelope.data.data.issue.issueLabels.nodes = labels.slice(0, 100);
      return envelope;
    };

    /** One page's label connection: the page's labels, the next offset, and the cursor it was asked after. */
    type LabelPage = (nodes: unknown[], next: number, after: unknown) => unknown;

    /** The issue's labels, paged by cursor the way Linear pages a connection. */
    const labelPage = (call: Call, page: LabelPage, issue: Record<string, unknown> = {}) => {
      const start = call.variables.after === null ? 0 : Number(call.variables.after);
      const size = Number(call.variables.first);
      const next = start + size;
      return okEnvelope({
        issue: {
          id: 'uuid-DOR-2367',
          identifier: 'DOR-2367',
          team: TEAM,
          pagedLabels: page(labels.slice(start, next), next, call.variables.after),
          ...issue,
        },
      });
    };

    it('reads every page of labels before writing, so none is lost', async () => {
      // Purpose: labelIds replaces the whole set. Written from the first page
      // alone, it would strip the 30 labels past it.
      const { adapter, calls } = build((call) => {
        if (call.operation === 'FlowWriteRead') return firstPage(call);
        if (call.operation === 'FlowIssueLabels')
          return labelPage(call, (nodes, next) => ({
            pageInfo: { hasNextPage: next < labels.length, endCursor: String(next) },
            nodes,
          }));
        return okEnvelope({ issueUpdate: { success: true } });
      });
      await adapter.applyWorkState(STALE_ITEM, { agentLabel: 'agent/claimed' });

      // The paged read starts from the first label, not where the write-read stopped.
      const pages = calls.filter((call) => call.operation === 'FlowIssueLabels');
      expect(pages.map((call) => call.variables.after)).toEqual([null, '100']);
      const write = calls.find((call) => call.operation === 'FlowApplyWorkState');
      const written = (write?.variables.input as { labelIds: string[] }).labelIds;
      const expected = [
        ...labels.map((label) => label.id).filter((id) => id !== labelId('agent/ready')),
        labelId('agent/claimed'),
      ];
      expect(written).toHaveLength(130);
      expect([...written].sort()).toEqual([...expected].sort());
    });

    /** A page that says there is another, with a fresh cursor every time. */
    const endless: LabelPage = (nodes, next) => ({
      pageInfo: { hasNextPage: true, endCursor: String(next) },
      nodes,
    });

    it.each<
      [
        string,
        LabelPage,
        Record<string, unknown>,
        typeof TrackerError | typeof PreconditionError,
        RegExp,
        number,
      ]
    >([
      [
        'no page info',
        (nodes) => ({ nodes }),
        {},
        TrackerError,
        /^Linear did not give all of DOR-2367's labels, so flow wrote nothing\. Run it again\.$/,
        1,
      ],
      [
        'another page but no cursor',
        (nodes) => ({ pageInfo: { hasNextPage: true }, nodes }),
        {},
        TrackerError,
        /^Linear said DOR-2367 has more labels but gave no next page, so flow wrote nothing\. Run it again\.$/,
        1,
      ],
      [
        'another page with an empty cursor',
        (nodes) => ({ pageInfo: { hasNextPage: true, endCursor: '' }, nodes }),
        {},
        TrackerError,
        /^Linear said DOR-2367 has more labels but gave no next page, so flow wrote nothing\. Run it again\.$/,
        1,
      ],
      [
        'the cursor it was asked after',
        (nodes, _next, after) => ({
          pageInfo: { hasNextPage: true, endCursor: after ?? 'cursor-1' },
          nodes,
        }),
        {},
        TrackerError,
        /^Linear said DOR-2367 has more labels but gave no next page, so flow wrote nothing\. Run it again\.$/,
        2,
      ],
      [
        'no label list',
        () => null,
        {},
        TrackerError,
        /^Linear did not give all of DOR-2367's labels, so flow wrote nothing\. Run it again\.$/,
        1,
      ],
      [
        'another item',
        endless,
        { id: 'uuid-DOR-9999', identifier: 'DOR-9999' },
        TrackerError,
        /^Linear answered for DOR-9999, not DOR-2367, so flow wrote nothing\. Run it again\.$/,
        1,
      ],
      [
        'an item of another team',
        endless,
        { team: { id: 'other-team', key: 'OTH' } },
        PreconditionError,
        /another Linear team/,
        1,
      ],
      [
        'another page, every time',
        endless,
        {},
        TrackerError,
        /^DOR-2367 has more than 1,000 labels, more than flow reads, so it wrote nothing\. Remove some in Linear\.$/,
        linear.LABEL_MAX_PAGES,
      ],
    ])(
      'writes nothing when the label pages carry %s',
      async (_name, page, issue, kind, message, pages) => {
        // Purpose: a label read that may be short, or is not this item's, is a
        // failed read, never the set.
        const { adapter, calls } = build((call) => {
          if (call.operation === 'FlowWriteRead') return firstPage(call);
          if (call.operation === 'FlowIssueLabels') return labelPage(call, page, issue);
          return okEnvelope({ issueUpdate: { success: true } });
        });
        const error = await rejection(
          adapter.applyWorkState(STALE_ITEM, { agentLabel: 'agent/claimed' })
        );
        expect(error).toBeInstanceOf(kind);
        expect((error as Error).message).toMatch(message);
        expect(calls.some((call) => call.operation === 'FlowApplyWorkState')).toBe(false);
        // It stops at the page that gave it away, never later.
        expect(calls.filter((call) => call.operation === 'FlowIssueLabels')).toHaveLength(pages);
      }
    );
  });

  it('reports a missing item as a precondition failure and writes nothing', async () => {
    // Purpose: like getItem, a missing item is exit 5 (the item), not exit 4
    // (the tracker), whichever verb met it first.
    const { adapter, calls } = build(() => failedEnvelope('Entity not found: Issue'));
    const error = await rejection(
      adapter.applyWorkState(STALE_ITEM, { agentLabel: 'agent/claimed' })
    );
    expect(error).toBeInstanceOf(PreconditionError);
    expect((error as PreconditionError).exitCode).toBe(EXIT.precondition);
    expect((error as Error).message).toMatch(/DOR-2367 was not found in Linear/);
    expect(calls.map((call) => call.operation)).toEqual(['FlowWriteRead']);
  });
});

describe('comment', () => {
  it("checks the item is the team's, then posts with the issue id and body as variables", async () => {
    // Purpose: the body goes in a variable, so a `$word` or a provenance line in
    // it can never break or alter the query; and like every write, it acts only
    // on the configured team's items.
    const { adapter, calls } = build((call) =>
      call.operation === 'FlowCommentTarget'
        ? replay(COMMENT_TARGET, call)
        : okEnvelope({ commentCreate: { success: true } })
    );
    const body = 'Released: run `echo $sessionId` first.\n<!-- agent:provenance {"v":1} -->';
    await adapter.comment(STALE_ITEM, body);
    expect(calls.map((call) => call.operation)).toEqual(['FlowCommentTarget', 'FlowComment']);
    expect(calls[1].variables).toEqual({ issueId: 'uuid-DOR-2367', body });
  });

  it("refuses to comment on another team's item", async () => {
    // Purpose: one account reaches every team; a comment is a user-visible
    // write, so it is never posted outside the configured team.
    const { adapter, calls } = build((call) => {
      const envelope = replay(COMMENT_TARGET, call) as {
        data: { data: { issue: { identifier: string; team: { id: string; key: string } } } };
      };
      envelope.data.data.issue.identifier = 'FB-7';
      envelope.data.data.issue.team = { id: 'other-team', key: 'FB' };
      return envelope;
    });
    const error = await rejection(adapter.comment({ ...STALE_ITEM, identifier: 'FB-7' }, 'hi'));
    expect(error).toBeInstanceOf(PreconditionError);
    expect(calls.map((call) => call.operation)).toEqual(['FlowCommentTarget']);
  });

  it('reports a missing item as a precondition failure and posts nothing', async () => {
    // Purpose: a missing item is exit 5 (the item), not exit 4 (the tracker).
    const { adapter, calls } = build(() => failedEnvelope('Entity not found: Issue'));
    const error = await rejection(adapter.comment(STALE_ITEM, 'hi'));
    expect(error).toBeInstanceOf(PreconditionError);
    expect((error as PreconditionError).exitCode).toBe(EXIT.precondition);
    expect((error as Error).message).toMatch(/DOR-2367 was not found in Linear/);
    expect(calls.map((call) => call.operation)).toEqual(['FlowCommentTarget']);
  });
});

/** The recorded create answers (values synthesized, shapes recorded). */
const CREATE = JSON.parse(
  readFileSync(new URL('./fixtures/linear-adapter/create.recorded.json', import.meta.url), 'utf8')
) as Record<
  | 'createRead'
  | 'projectByName'
  | 'projectById'
  | 'projectMissing'
  | 'create'
  | 'createAgain'
  | 'createdRead'
  | 'createdReadMissing'
  | 'createdReadArchived',
  Recorded
> & { twoLabelsOneGroup: { response: Record<string, unknown> } };

/** The recorded create-read team's label ids, by namespaced name. */
function createLabelId(name: string): string {
  const nodes = (
    CREATE.createRead.response as {
      data: { data: { team: { createLabels: { nodes: RecordedLabel[] } } } };
    }
  ).data.data.team.createLabels.nodes;
  const found = nodes.find(
    (label) =>
      !label.isGroup && (label.parent ? `${label.parent.name}/${label.name}` : label.name) === name
  );
  if (found === undefined) throw new Error(`the recorded create-read has no ${name} label`);
  return found.id;
}

describe('createItem', () => {
  /** Answers each create operation with its recording; `create` as given. */
  const routeCreate =
    (create: (call: Call) => Answer = (call) => replay(CREATE.create, call)) =>
    (call: Call): Answer => {
      switch (call.operation) {
        case 'FlowCreateRead':
          return replay(CREATE.createRead, call);
        case 'FlowCreateProject':
          return call.variables.name === 'Example project'
            ? replay(CREATE.projectByName, call)
            : replay(CREATE.projectMissing, call);
        case 'FlowCreateProjectById':
          return replay(CREATE.projectById, call);
        case 'FlowCreateItem':
          return create(call);
        case 'FlowCreatedRead':
          return replay(CREATE.createdRead, call);
        default:
          throw new Error(`unexpected operation ${call.operation}`);
      }
    };

  it('reads labels and the project by name, then sends ONE issueCreate with a client id, and returns what Linear gave', async () => {
    // Purpose: bound to the recorded shapes; labels resolve through the team's
    // own list, the project through a filtered read (no page limit to miss it).
    const { adapter, calls } = build(routeCreate());
    const created = await adapter.createItem?.({
      title: 'A new item',
      description: 'Body.',
      labels: ['origin/from-agent', 'type/task', 'Bug'],
      project: 'Example project',
      priority: 4,
    });
    expect(created).toEqual({
      id: '00000000-0000-4000-8000-000000000999',
      identifier: 'DOR-999',
      url: 'https://linear.app/example/issue/DOR-999/a-new-item',
    });
    expect(calls.map((call) => call.operation)).toEqual([
      'FlowCreateRead',
      'FlowCreateProject',
      'FlowCreateItem',
    ]);
    const input = calls[2].variables.input as Record<string, unknown>;
    expect(input.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    // The same fields the recorded create sent, with this call's values.
    expect(Object.keys(input).sort()).toEqual(
      Object.keys((CREATE.create as unknown as { variables: { input: object } }).variables.input)
        .concat()
        .sort()
    );
    expect(input).toMatchObject({
      teamId: TEAM.id,
      title: 'A new item',
      description: 'Body.',
      labelIds: [
        createLabelId('origin/from-agent'),
        createLabelId('type/task'),
        createLabelId('Bug'),
      ],
      projectId: 'proj-1',
      priority: 4,
    });
  });

  it('adds an optional label only when the team has it, and never refuses one it lacks (DOR-5069)', async () => {
    const { adapter, calls } = build(routeCreate());
    await adapter.createItem?.({
      title: 't',
      description: 'd',
      labels: ['type/task'],
      optionalLabels: ['Bug', 'NotATeamLabel'],
    });
    const create = calls.find((call) => call.operation === 'FlowCreateItem');
    expect((create?.variables.input as Record<string, unknown>).labelIds).toEqual([
      createLabelId('type/task'),
      createLabelId('Bug'),
    ]);
  });

  it('finds a project by id through the id-filtered read', async () => {
    const { adapter, calls } = build(routeCreate());
    await adapter.createItem?.({
      title: 't',
      description: 'd',
      labels: [],
      project: '0f0e0d0c-0b0a-4908-8706-050403020100',
    });
    expect(calls.map((call) => call.operation)).toContain('FlowCreateProjectById');
  });

  it('sends a size as the estimate, and refuses a t-shirt size before any call (contract 3.1.0)', async () => {
    // Purpose: flow create's required size reaches Linear's own estimate field;
    // a shape Linear cannot hold fails loudly instead of filing an unsized item.
    const sized = build(routeCreate());
    await sized.adapter.createItem?.({ title: 't', description: 'd', labels: [], size: 3 });
    const create = sized.calls.find((call) => call.operation === 'FlowCreateItem');
    expect((create?.variables.input as Record<string, unknown>).estimate).toBe(3);

    const shirt = build(routeCreate());
    const error = await rejection(
      shirt.adapter.createItem?.({ title: 't', description: 'd', labels: [], size: 'md' }) ??
        Promise.resolve()
    );
    expect(error).toBeInstanceOf(PreconditionError);
    expect((error as Error).message).toMatch(/whole number of points/);
    expect(shirt.calls).toEqual([]);
  });

  it('derives the issue id from the key: the same key always sends the same id', async () => {
    const one = build(routeCreate());
    const two = build(routeCreate());
    await one.adapter.createItem?.({ title: 't', description: 'd', labels: [], key: 'fp-1' });
    await two.adapter.createItem?.({ title: 't', description: 'd', labels: [], key: 'fp-1' });
    const idOf = (calls: Call[]) =>
      (calls.find((c) => c.operation === 'FlowCreateItem')?.variables.input as { id: string }).id;
    expect(idOf(one.calls)).toBe(idOf(two.calls));
    expect(linear.createIdFor('fp-1', TEAM.id)).toBe(idOf(one.calls));
    expect(linear.createIdFor('fp-2', TEAM.id)).not.toBe(idOf(one.calls));
  });

  it('scopes the id to the team: the same key in another team sends another id', async () => {
    // Purpose: Linear issue ids are global, so a short key like "export-csv"
    // must never name another team's (or another workspace's) issue.
    const other = { key: 'OPS', id: '11111111-2222-4333-8444-555555555555' };
    expect(linear.createIdFor('export-csv', TEAM.id)).not.toBe(
      linear.createIdFor('export-csv', other.id)
    );
    const here = build(routeCreate());
    const there = build(routeCreate(), { team: other });
    await here.adapter.createItem?.({
      title: 't',
      description: 'd',
      labels: [],
      key: 'export-csv',
    });
    await there.adapter.createItem?.({
      title: 't',
      description: 'd',
      labels: [],
      key: 'export-csv',
    });
    const idOf = (calls: Call[]) =>
      (calls.find((c) => c.operation === 'FlowCreateItem')?.variables.input as { id: string }).id;
    expect(idOf(here.calls)).toBe(linear.createIdFor('export-csv', TEAM.id));
    expect(idOf(there.calls)).toBe(linear.createIdFor('export-csv', other.id));
  });

  it('returns the existing item when Linear refuses a second insert with the same id', async () => {
    // Purpose: a retry after a timeout, or a second run at the same time.
    const { adapter, calls } = build(routeCreate(() => CREATE.createAgain.response));
    const created = await adapter.createItem?.({
      title: 't',
      description: 'd',
      labels: [],
      key: 'k',
    });
    expect(created?.identifier).toBe('DOR-999');
    expect(calls.map((call) => call.operation).slice(-2)).toEqual([
      'FlowCreateItem',
      'FlowCreatedRead',
    ]);
  });

  it.each([
    ['completed', { state: { type: 'completed' } }],
    ['archived', { archivedAt: '2026-09-01T00:00:00.000Z', state: { type: 'completed' } }],
  ])(
    'moves past a keyed item that is %s: a second create with a chained id',
    async (_name, patch) => {
      let creates = 0;
      const { adapter, calls } = build((call) => {
        if (call.operation === 'FlowCreateItem') {
          creates += 1;
          return creates === 1 ? CREATE.createAgain.response : replay(CREATE.create, call);
        }
        if (call.operation === 'FlowCreatedRead') {
          const envelope = replay(CREATE.createdRead, call) as {
            data: { data: { issue: Record<string, unknown> } };
          };
          Object.assign(envelope.data.data.issue, patch);
          return envelope;
        }
        return routeCreate()(call);
      });
      const created = await adapter.createItem?.({
        title: 't',
        description: 'd',
        labels: [],
        key: 'k',
      });
      expect(created?.identifier).toBe('DOR-999');
      const ids = calls
        .filter((c) => c.operation === 'FlowCreateItem')
        .map((c) => (c.variables.input as { id: string }).id);
      expect(ids).toEqual([
        linear.createIdFor('k', TEAM.id),
        linear.createIdFor('k:DOR-999', TEAM.id),
      ]);
    }
  );

  it('moves past a keyed item that is archived while still open (recorded)', async () => {
    // Purpose: a person archived or deleted a filed item that was never closed;
    // the returning failure must not get that item back.
    let creates = 0;
    const { adapter, calls } = build((call) => {
      if (call.operation === 'FlowCreateItem') {
        creates += 1;
        return creates === 1 ? CREATE.createAgain.response : replay(CREATE.create, call);
      }
      if (call.operation === 'FlowCreatedRead') return replay(CREATE.createdReadArchived, call);
      return routeCreate()(call);
    });
    await adapter.createItem?.({ title: 't', description: 'd', labels: [], key: 'k' });
    expect(calls.filter((c) => c.operation === 'FlowCreateItem')).toHaveLength(2);
  });

  it('rethrows when the create fails and nothing landed', async () => {
    const { adapter } = build((call) =>
      call.operation === 'FlowCreatedRead'
        ? replay(CREATE.createdReadMissing, call)
        : routeCreate(() => ({ raw: { code: 1, stdout: '', stderr: 'timed out' } }))(call)
    );
    expect(
      await rejection(
        adapter.createItem?.({ title: 't', description: 'd', labels: [] }) ?? Promise.resolve()
      )
    ).toBeInstanceOf(TrackerError);
  });

  it("reports the create's own failure when the check after it fails too", async () => {
    const { adapter } = build((call) =>
      call.operation === 'FlowCreatedRead'
        ? { raw: { code: 1, stdout: '', stderr: 'read went away' } }
        : routeCreate(() => ({ raw: { code: 1, stdout: '', stderr: 'create timed out' } }))(call)
    );
    const error = await rejection(
      adapter.createItem?.({ title: 't', description: 'd', labels: [] }) ?? Promise.resolve()
    );
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as Error).message).toMatch(/create timed out/);
    expect((error as Error).message).toMatch(/checking whether the item landed failed/);
  });

  it('throws and creates nothing when the answer carries no label list (aliasing)', async () => {
    const { adapter, calls } = build((call) => {
      const envelope = replay(CREATE.createRead, call) as {
        data: { data: { team: Record<string, unknown> } };
      };
      const team = envelope.data.data.team;
      team.labels_1 = team.createLabels;
      delete team.createLabels;
      return envelope;
    });
    const error = await rejection(
      adapter.createItem?.({ title: 't', description: 'd', labels: ['type/task'] }) ??
        Promise.resolve()
    );
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as Error).message).toMatch(/no label list; flow created nothing/);
    expect(calls.map((call) => call.operation)).toEqual(['FlowCreateRead']);
  });

  it('refuses, before sending anything, two labels of one group (as Linear does), an unknown label, an agent label and a missing project', async () => {
    // Linear's own answer to two origin/* labels, recorded:
    expect(JSON.stringify(CREATE.twoLabelsOneGroup.response)).toMatch(/not exclusive child labels/);
    const { adapter, calls } = build(routeCreate());
    const refused = async (spec: Parameters<NonNullable<typeof adapter.createItem>>[0]) =>
      rejection(adapter.createItem?.(spec) ?? Promise.resolve());
    const base = { title: 't', description: 'd' };
    const group = await refused({ ...base, labels: ['origin/from-agent', 'origin/human'] });
    expect(group).toBeInstanceOf(TrackerError);
    expect((group as Error).message).toMatch(/one label per group/);
    expect(await refused({ ...base, labels: ['flow/nope'] })).toBeInstanceOf(TrackerError);
    expect(await refused({ ...base, labels: ['agent/ready'] })).toBeInstanceOf(PreconditionError);
    expect(await refused({ ...base, labels: [], project: 'Nope' })).toBeInstanceOf(
      PreconditionError
    );
    expect(calls.map((call) => call.operation)).not.toContain('FlowCreateItem');
  });

  it('refuses a parent from another team, and fails loudly when Linear does not confirm', async () => {
    const foreign = build((call) =>
      call.operation === 'FlowItem'
        ? okEnvelope({
            issue: {
              ...issueNode('FB-7'),
              team: { id: 'other-team', key: 'FB' },
              relations: { nodes: [] },
            },
          })
        : routeCreate()(call)
    );
    expect(
      await rejection(
        foreign.adapter.createItem?.({
          title: 't',
          description: 'd',
          labels: [],
          parent: 'FB-7',
        }) ?? Promise.resolve()
      )
    ).toBeInstanceOf(PreconditionError);
    expect(foreign.calls.map((call) => call.operation)).not.toContain('FlowCreateItem');

    const unconfirmed = build(
      routeCreate(() => okEnvelope({ issueCreate: { success: true, issue: null } }))
    );
    expect(
      await rejection(
        unconfirmed.adapter.createItem?.({ title: 't', description: 'd', labels: [] }) ??
          Promise.resolve()
      )
    ).toBeInstanceOf(TrackerError);
  });
});

describe('GraphQL hygiene', () => {
  it('never puts data into query text: every document is a constant and every $variable is declared and passed', async () => {
    // Purpose: Composio rejects a query holding a `$word` with no matching
    // variable, and interpolated text is an injection path. Drive every method,
    // including titles and bodies that contain `$`, and check each call.
    const routes = (call: Call): Answer => {
      switch (call.operation) {
        case 'FlowWriteRead':
          return writeRead(call, ['type/task', 'agent/ready']);
        case 'FlowCommentTarget':
          return replay(COMMENT_TARGET, call);
        case 'FlowApplyWorkState':
          return okEnvelope({ issueUpdate: { success: true } });
        case 'FlowComment':
          return okEnvelope({ commentCreate: { success: true } });
        case 'FlowCreateRead':
          return replay(CREATE.createRead, call);
        case 'FlowCreateItem':
          return replay(CREATE.create, call);
        case 'FlowCreatedRead':
          return replay(CREATE.createdRead, call);
        case 'FlowItem':
          return okEnvelope({
            issue: {
              ...issueNode('DOR-101', { title: 'Costs $5 and ${x}' }),
              team: TEAM,
              relations: { nodes: [] },
            },
          });
        default:
          return snapshotRoute(call);
      }
    };
    const { adapter, calls } = build(routes, { team: { key: 'DOR', id: TEAM.id } });
    await adapter.getCurrentUser();
    await adapter.getBacklogSnapshot({ includeClosed: true });
    await adapter.getItem('DOR-101');
    await adapter.applyWorkState(
      { ...STALE_ITEM, title: '$title' },
      { agentLabel: 'agent/claimed' }
    );
    await adapter.comment(STALE_ITEM, 'body with $sessionId and ${client}');
    await adapter.createItem?.({
      title: 'Costs $5 and ${x}',
      description: 'with $input inside',
      labels: ['type/task'],
    });

    expect(new Set(calls.map((call) => call.operation)).size).toBeGreaterThanOrEqual(11);
    for (const call of calls) {
      expect(
        DOCUMENTS.has(call.query),
        `${call.operation} sent a query that is not a constant`
      ).toBe(true);
      const header = /^(?:query|mutation) \w+(\([^)]*\))?/.exec(call.query)?.[1] ?? '';
      const declared = new Set([...header.matchAll(/\$(\w+)/g)].map((m) => m[1]));
      const used = new Set([...call.query.matchAll(/\$(\w+)/g)].map((m) => m[1]));
      expect([...used].sort(), `${call.operation} uses an undeclared $variable`).toEqual(
        [...declared].sort()
      );
      for (const name of declared) {
        expect(
          Object.hasOwn(call.variables, name),
          `${call.operation} does not pass $${name}`
        ).toBe(true);
      }
    }
  });
});

describe('what a failure means (spec flow-multiproject §7.1)', () => {
  // Purpose: a refused or expired sign-in is the one tracker failure only a
  // person can fix, so it must read as `auth`; everything else (a timeout, a
  // 5xx) is a blip flow retries quietly and reads as `unreachable`.
  it.each([
    ['HTTP 401 Unauthorized', 'auth'],
    ['Authentication failed: token expired', 'auth'],
    ['The connected account for linear is expired; re-authenticate', 'auth'],
    ['AUTHENTICATION_ERROR Authentication required, not authenticated', 'auth'],
    ['No active connected account found for toolkit linear', 'auth'],
    ['socket hang up', 'unreachable'],
    ['502 Bad Gateway', 'unreachable'],
    ['"composio" did not finish within 60 s and was stopped', 'unreachable'],
  ])('reads "%s" as %s', (detail, kind) => {
    expect(linear.trackerErrorKind(detail)).toBe(kind);
  });

  it('carries the kind on the TrackerError the adapter throws', async () => {
    const { adapter } = build(() => ({ successful: false, error: '401 Unauthorized' }));
    const auth = (await rejection(adapter.getBacklogSnapshot())) as TrackerError;
    expect(auth).toBeInstanceOf(TrackerError);
    expect(auth.kind).toBe('auth');
    const { adapter: flaky } = build(() => ({
      raw: { code: 1, stdout: '', stderr: 'ECONNRESET while calling the API' },
    }));
    expect(((await rejection(flaky.getBacklogSnapshot())) as TrackerError).kind).toBe(
      'unreachable'
    );
  });
});

describe('the team page', () => {
  // Purpose: the snapshot names the team's page, so DorkOS can offer "Open in
  // Linear"; it comes from any issue's address, and is null when there is none.
  it('derives the team page from an issue address', () => {
    expect(
      linear.teamUrl(
        [{ url: null }, { url: 'https://linear.app/dorkos/issue/DOR-7/some-title' }],
        'DOR'
      )
    ).toBe('https://linear.app/dorkos/team/DOR');
    expect(linear.teamUrl([], 'DOR')).toBeNull();
  });

  it('puts it on the snapshot', async () => {
    const withUrl = (page: typeof CORE_PAGE_1) =>
      JSON.parse(
        JSON.stringify(page).replace(
          /"identifier":"(DOR-\d+)"/,
          '"identifier":"$1","url":"https://linear.app/dorkos/issue/$1/x"'
        )
      ) as typeof CORE_PAGE_1;
    const { adapter } = build((call) =>
      call.operation === 'FlowSnapshotCore'
        ? okEnvelope(withUrl(call.variables.after === 'cursor-page-1' ? CORE_PAGE_2 : CORE_PAGE_1))
        : snapshotRoute(call)
    );
    const snapshot = await adapter.getBacklogSnapshot();
    expect(snapshot.team.url).toBe('https://linear.app/dorkos/team/DOR');
  });
});

describe('bounded panel reads', () => {
  it('pins reads as queries and writes as mutations', async () => {
    const { adapter, calls } = build(snapshotRoute);
    await adapter.getBacklogSnapshot();
    for (const call of calls) expect(linear.readDocument(call.query)).toBe(call.query);
    expect(() => linear.readDocument(linear.ISSUE_UPDATE_MUTATION)).toThrow(/only shipped queries/);
    expect(() =>
      linear.readDocument(
        'query Synthetic { viewer { id } } mutation Evil { issueDelete(id: "made-up") { success } }'
      )
    ).toThrow();
  });
  it('recognizes throttling before auth and preserves a reset from GraphQL extensions', async () => {
    const reset = '2099-01-01T00:00:00.000Z'; // must be in the future
    const { adapter } = build(() => ({
      successful: true,
      data: {
        errors: [
          {
            message: '429 forbidden by rate limit',
            extensions: { code: 'RATELIMITED', resetAt: reset },
          },
        ],
      },
    }));
    await expect(adapter.getBacklogSnapshot()).rejects.toMatchObject({
      kind: 'rate-limited',
      retryAt: reset,
    });
  });
  it('shares the baseline and incrementally refreshes changed issues without a full pull', async () => {
    const { adapter, calls } = build((call) =>
      call.operation === 'FlowPanelChanges'
        ? okEnvelope({ team: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } })
        : snapshotRoute(call)
    );
    await adapter.getPanelSnapshot!(base);
    const baselineCalls = calls.length;
    await adapter.getPanelSnapshot!(base);
    expect(calls).toHaveLength(baselineCalls);
  });
});

describe('panel delta safety', () => {
  afterEach(() => vi.restoreAllMocks());
  it('removes closed/archived items, replaces reopened items, and never pulls a full graph on a warm read', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { adapter, calls } = build((call) =>
      call.operation === 'FlowPanelChanges'
        ? okEnvelope({
            team: {
              issues: {
                nodes: [
                  issueNode('DOR-101', { state: { type: 'completed' } }),
                  issueNode('DOR-102', { archivedAt: '2026-01-01T00:00:00Z' }),
                  issueNode('DOR-900', { title: 'Synthetic reopened item', project: null }),
                ],
                pageInfo: { hasNextPage: false },
              },
            },
          })
        : snapshotRoute(call)
    );
    await adapter.getPanelSnapshot!(base);
    const first = calls.length;
    now += 300_000;
    const next = await adapter.getPanelSnapshot!(base);
    expect(next.items.some((i) => i.identifier === 'DOR-101' || i.identifier === 'DOR-102')).toBe(
      false
    );
    expect(next.items.find((i) => i.identifier === 'DOR-900')?.title).toBe(
      'Synthetic reopened item'
    );
    expect(calls.slice(first).map((c) => c.operation)).toEqual([
      'FlowPanelChanges',
      'FlowProjects',
    ]);
    expect(calls[first].variables).toMatchObject({ first: 10, since: '2025-12-31T23:59:00.000Z' });
  });
  it('caps a large delta and keeps the complete prior file, never publishing a partial result', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let pages = 0;
    const { adapter } = build((call) =>
      call.operation === 'FlowPanelChanges'
        ? okEnvelope({
            team: {
              issues: {
                nodes: [issueNode('DOR-901')],
                pageInfo: { hasNextPage: true, endCursor: `cursor-${++pages}` },
              },
            },
          })
        : snapshotRoute(call)
    );
    const first = await adapter.getPanelSnapshot!(base);
    now += 300_000;
    await expect(adapter.getPanelSnapshot!(base)).rejects.toMatchObject({ kind: 'read-limit' });
    expect(pages).toBe(10);
    const files = (await import('node:fs'))
      .readdirSync(
        path.join(
          base,
          (await import('node:crypto')).createHash('sha256').update('flow-bot').digest('hex')
        )
      )
      .filter((n) => n !== 'cooldown.json' && n !== 'teams.json');
    const saved = JSON.parse(
      readFileSync(
        path.join(
          base,
          (await import('node:crypto')).createHash('sha256').update('flow-bot').digest('hex'),
          files[0]
        ),
        'utf8'
      )
    );
    expect(saved.snapshot).toEqual(first);
  });
  it('uses the shared cooldown for status fallback item reads too', async () => {
    const { adapter, calls } = build(() => ({
      successful: true,
      data: { errors: [{ message: 'rate limited', extensions: { code: 'RATELIMITED' } }] },
    }));
    await expect(adapter.getPanelSnapshot!(base)).rejects.toMatchObject({ kind: 'rate-limited' });
    await expect(adapter.getPanelItem!(base, 'DOR-901')).rejects.toMatchObject({
      kind: 'rate-limited',
    });
    expect(calls).toHaveLength(1);
  });
});

describe('panel transport limits and reset headers', () => {
  afterEach(() => vi.restoreAllMocks());
  it('keeps a later mixed-case response header reset even when throttling is a later GraphQL error', async () => {
    const reset = Date.parse('2099-01-01T00:00:00.000Z'); // must be in the future
    const { adapter } = build(() => ({
      successful: true,
      headers: { 'X-RateLimit-Complexity-Reset': String(reset) },
      data: {
        errors: [
          { message: 'forbidden', extensions: { code: 'OTHER' } },
          { message: 'rate limited', extensions: { code: 'RATELIMITED' } },
        ],
      },
    }));
    await expect(adapter.getBacklogSnapshot()).rejects.toMatchObject({
      kind: 'rate-limited',
      retryAt: new Date(reset).toISOString(),
    });
  });
  it('stops the baseline at its total time budget and clears that budget for a later manual call', async () => {
    let now = Date.parse('2026-01-01T00:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { adapter, calls } = build((call) => {
      if (call.operation === 'FlowSnapshotCore') {
        now += 151_000;
        return okEnvelope(CORE_PAGE_1);
      }
      return snapshotRoute(call);
    });
    await expect(adapter.getPanelSnapshot!(base)).rejects.toMatchObject({ kind: 'read-limit' });
    expect(calls).toHaveLength(1);
    await expect(adapter.getCurrentUser()).resolves.toMatchObject({ id: VIEWER.viewer.id });
  });
});

describe('the work order reads (contract 3.2.0)', () => {
  it('reads every open project of the team, 25 a page, with priority, target date, labels and blockers', async () => {
    const { adapter, calls } = build(snapshotRoute);
    const snapshot = await adapter.getBacklogSnapshot();
    const pages = calls.filter((call) => call.operation === 'FlowProjectInfo');
    expect(pages.map((call) => call.variables)).toEqual([
      { teamId: TEAM.id, first: 25, after: null },
    ]);
    expect(pages[0].query).toMatch(/team\(id: \$teamId\) \{\s*projects\(/);
    expect(snapshot.projectInfo).toEqual([
      {
        id: 'proj-1',
        name: 'Example project',
        slugId: 'aaa111',
        statusType: 'started',
        priority: 2,
        targetDate: '2026-12-15',
        createdAt: '2026-09-01T00:00:00.000Z',
        sortOrder: -10.5,
        labels: ['pin'],
        blockedBy: [],
      },
      {
        id: 'proj-2',
        name: 'Another project',
        slugId: 'bbb222',
        statusType: 'planned',
        createdAt: '2026-09-02T00:00:00.000Z',
        sortOrder: 3,
        labels: ['owner/someone'],
        blockedBy: ['proj-1'],
      },
    ]);
  });

  it('warns once when a project has more relations or labels than one read returns', async () => {
    const full = structuredClone(PROJECT_INFO_PAGE);
    const [first, second] = full.team.projects.nodes as {
      relations: { nodes: unknown[]; pageInfo?: { hasNextPage: boolean } };
      inverseRelations: { nodes: unknown[] };
      labels: { nodes: unknown[]; pageInfo?: { hasNextPage: boolean } };
    }[];
    first.relations.nodes = Array.from({ length: 10 }, (_, i) => ({
      type: 'related',
      anchorType: 'end',
      relatedAnchorType: 'start',
      project: { id: 'proj-1' },
      relatedProject: { id: `proj-x${i}` },
    }));
    first.relations.pageInfo = { hasNextPage: true };
    second.labels.nodes = Array.from({ length: 20 }, (_, i) => ({ name: `l${i}`, parent: null }));
    second.labels.pageInfo = { hasNextPage: true };
    const { adapter, warnings } = build((call) =>
      call.operation === 'FlowProjectInfo' ? okEnvelope(full) : snapshotRoute(call)
    );
    await adapter.getBacklogSnapshot();
    const lines = warnings.filter((w) => /than flow reads/.test(w));
    expect(lines).toEqual([
      'Linear has more relations or labels for Another project, Example project than flow reads (10 relations each way, 20 labels), so a project dependency or label may be missing',
    ]);
  });

  it('does not warn when nothing was cut off, even on a page that is exactly full', async () => {
    const full = structuredClone(PROJECT_INFO_PAGE);
    const [first] = full.team.projects.nodes as {
      relations: { nodes: unknown[]; pageInfo?: { hasNextPage: boolean } };
    }[];
    first.relations.nodes = Array.from({ length: 10 }, (_, i) => ({
      type: 'related',
      anchorType: 'end',
      relatedAnchorType: 'start',
      project: { id: 'proj-1' },
      relatedProject: { id: `proj-x${i}` },
    }));
    first.relations.pageInfo = { hasNextPage: false };
    for (const route of [
      snapshotRoute,
      (call: Call) =>
        call.operation === 'FlowProjectInfo' ? okEnvelope(full) : snapshotRoute(call),
    ]) {
      const { adapter, calls, warnings } = build(route);
      await adapter.getBacklogSnapshot();
      expect(warnings.filter((w) => /than flow reads/.test(w))).toEqual([]);
      const query = calls.find((call) => call.operation === 'FlowProjectInfo')?.query ?? '';
      expect(query).toMatch(/relations\(first: 10\) \{ pageInfo \{ hasNextPage \}/);
    }
  });

  it('reads who pinned an item only for items with the pin label', async () => {
    const pinnedCore = structuredClone(CORE_PAGE_1) as typeof CORE_PAGE_1;
    (pinnedCore.team.issues.nodes[0].labels as { nodes: unknown[] }).nodes.push({
      id: 'lbl-pin',
      name: 'pin',
      parent: null,
    });
    const { adapter, calls } = build((call) =>
      call.operation === 'FlowSnapshotCore' && call.variables.after === null
        ? okEnvelope(pinnedCore)
        : snapshotRoute(call)
    );
    const snapshot = await adapter.getBacklogSnapshot();
    const pinReads = calls.filter((call) => call.operation === 'FlowPin');
    expect(pinReads.map((call) => call.variables)).toEqual([
      { id: 'uuid-DOR-101', teamId: TEAM.id },
    ]);
    expect(snapshot.items.find((item) => item.identifier === 'DOR-101')?.pin).toEqual({
      actor: 'user-lead',
      actorName: 'Lee Example',
      at: '2026-11-22T15:00:00.000Z',
      reason: 'ships with the next release',
      actorIsTrusted: true,
    });
    expect(snapshot.items.filter((item) => item.pin !== undefined)).toHaveLength(1);
  });

  it('a failed project or pin read leaves those fields out with a warning, never failing the snapshot', async () => {
    const pinnedCore = structuredClone(CORE_PAGE_1) as typeof CORE_PAGE_1;
    (pinnedCore.team.issues.nodes[0].labels as { nodes: unknown[] }).nodes.push({
      id: 'lbl-pin',
      name: 'pin',
      parent: null,
    });
    for (const broken of [
      (call: Call) =>
        call.operation === 'FlowProjectInfo' ? failedEnvelope('Query too complex') : null,
      (call: Call) =>
        call.operation === 'FlowProjectInfo'
          ? okEnvelope({ team: { projects: null } })
          : call.operation === 'FlowPin'
            ? okEnvelope({
                errors: [{ message: 'RATELIMITED', extensions: { code: 'RATELIMITED' } }],
              })
            : null,
    ]) {
      const { adapter, warnings } = build(
        (call) =>
          broken(call) ??
          (call.operation === 'FlowSnapshotCore' && call.variables.after === null
            ? okEnvelope(pinnedCore)
            : snapshotRoute(call))
      );
      const snapshot = await adapter.getBacklogSnapshot();
      expect(snapshot.items.length).toBeGreaterThan(0);
      expect(snapshot.projectInfo).toBeUndefined();
      expect(warnings.join('\n')).toMatch(/project fields could not be read/);
    }
    const { adapter, warnings } = build((call) =>
      call.operation === 'FlowPin'
        ? failedEnvelope('Entity not found')
        : call.operation === 'FlowSnapshotCore' && call.variables.after === null
          ? okEnvelope(pinnedCore)
          : snapshotRoute(call)
    );
    const snapshot = await adapter.getBacklogSnapshot();
    expect(snapshot.projectInfo).toHaveLength(2);
    expect(snapshot.items.find((i) => i.identifier === 'DOR-101')?.pin).toBeUndefined();
    expect(warnings.join('\n')).toMatch(/who pinned DOR-101 could not be read/);
  });

  it('reads a due date as given, and leaves a malformed one out', () => {
    const due = linear.normalizeIssue(
      issueNode('DOR-7', { dueDate: '2026-11-27' }) as never,
      undefined,
      undefined
    );
    expect(due?.dueDate).toBe('2026-11-27');
    const bad = linear.normalizeIssue(
      issueNode('DOR-8', { dueDate: 'soon' }) as never,
      undefined,
      undefined
    );
    expect(bad?.dueDate).toBeUndefined();
  });

  it('a pin with no pin: comment and no history event has no reason and no actor', () => {
    expect(linear.pinInfoOf({ history: { nodes: [] }, comments: { nodes: [] } }, TEAM.id)).toEqual(
      {}
    );
    expect(linear.pinInfoOf(null, TEAM.id)).toEqual({});
  });

  it('trusts a pin set at creation by its creator, and none when the history was cut off', () => {
    const member = { ...PIN_MEMBER, id: 'user-lead', name: 'Lee Example' };
    const read = (over: Partial<linear.RawPinRead>): linear.RawPinRead => ({
      createdAt: '2026-11-20T00:00:00.000Z',
      creator: member,
      botActor: null,
      history: { pageInfo: { hasNextPage: false }, nodes: [] },
      ...over,
    });
    expect(linear.pinInfoOf(read({}), TEAM.id)).toEqual({
      actor: 'user-lead',
      actorName: 'Lee Example',
      at: '2026-11-20T00:00:00.000Z',
      actorIsTrusted: true,
    });
    for (const over of [
      { creator: null },
      { creator: { ...member, guest: true } },
      { botActor: { type: 'integration' } },
      { history: { pageInfo: { hasNextPage: true }, nodes: [] } },
    ]) {
      expect(linear.pinInfoOf(read(over), TEAM.id).actorIsTrusted).toBe(false);
    }
  });

  it('reads history back to the event that added the label, up to a limit', async () => {
    const pinnedCore = structuredClone(CORE_PAGE_1) as typeof CORE_PAGE_1;
    (pinnedCore.team.issues.nodes[0].labels as { nodes: unknown[] }).nodes.push({
      id: 'lbl-pin',
      name: 'pin',
      parent: null,
    });
    const page = (nodes: unknown[], more: boolean) => ({
      pageInfo: { hasNextPage: more, endCursor: more ? 'next' : null },
      nodes,
    });
    for (const found of [true, false]) {
      const { adapter, calls } = build((call) => {
        if (call.operation === 'FlowPin') {
          return okEnvelope({ issue: { ...PIN_READ.issue, history: page([], true) } });
        }
        if (call.operation === 'FlowPinHistory') {
          const nodes = found ? PIN_READ.issue.history.nodes : [];
          return okEnvelope({ issue: { history: page(nodes, true) } });
        }
        return call.operation === 'FlowSnapshotCore' && call.variables.after === null
          ? okEnvelope(pinnedCore)
          : snapshotRoute(call);
      });
      const snapshot = await adapter.getBacklogSnapshot();
      const pin = snapshot.items.find((item) => item.identifier === 'DOR-101')?.pin;
      expect(pin?.actorIsTrusted).toBe(found);
      const reads = calls.filter((call) => call.operation === 'FlowPinHistory');
      expect(reads).toHaveLength(found ? 1 : linear.PIN_HISTORY_MAX_PAGES - 1);
      expect(reads[0].variables).toEqual({
        id: 'uuid-DOR-101',
        teamId: TEAM.id,
        after: 'next',
      });
    }
  });

  it("trusts a pin and its reason only when added from a team member's account, with no app recorded as adding it (contract 3.6.0)", () => {
    const outsiders = [
      { user: { ...PIN_MEMBER, id: 'u', guest: true }, botActor: null },
      { user: { ...PIN_MEMBER, id: 'u', app: true }, botActor: null },
      { user: { ...PIN_MEMBER, id: 'u', active: false }, botActor: null },
      { user: { ...PIN_MEMBER, id: 'u', teams: { nodes: [] } }, botActor: null },
      { user: { ...PIN_MEMBER, id: 'u' }, botActor: { type: 'integration' } },
      { user: { ...PIN_MEMBER, id: 'u' } },
      { user: null, botActor: null },
    ];
    for (const { user, botActor } of outsiders) {
      const read = structuredClone(PIN_READ.issue) as linear.RawPinRead;
      Object.assign(read.history!.nodes![1], { actor: user, botActor });
      read.comments!.nodes!.push({
        id: 'c-later',
        body: 'pin: do this one first',
        createdAt: '2026-11-23T00:00:00.000Z',
        user,
        botActor,
      });
      const pin = linear.pinInfoOf(read, TEAM.id);
      expect(pin.actorIsTrusted).toBe(false);
      expect(pin.reason).toBe('ships with the next release');
    }
  });

  it('reads blockers from either side, and ignores relations that do not say who waits', () => {
    const edge = (anchorType: string, relatedAnchorType: string, type = 'dependency') => ({
      type,
      anchorType,
      relatedAnchorType,
      project: { id: 'a' },
      relatedProject: { id: 'b' },
    });
    expect(
      linear.projectBlockers({ id: 'b', inverseRelations: { nodes: [edge('end', 'start')] } })
    ).toEqual(['a']);
    expect(
      linear.projectBlockers({ id: 'a', relations: { nodes: [edge('start', 'end')] } })
    ).toEqual(['b']);
    expect(
      linear.projectBlockers({ id: 'a', relations: { nodes: [edge('end', 'start')] } })
    ).toEqual([]);
    expect(
      linear.projectBlockers({ id: 'b', inverseRelations: { nodes: [edge('start', 'start')] } })
    ).toEqual([]);
    expect(
      linear.projectBlockers({
        id: 'b',
        inverseRelations: { nodes: [edge('end', 'start', 'related')] },
      })
    ).toEqual([]);
  });

  it('a panel read is display-only and skips the work order reads', async () => {
    const { adapter, calls } = build(snapshotRoute);
    const panel = await adapter.getPanelSnapshot!(base);
    expect(calls.some((call) => call.operation === 'FlowSnapshotCore')).toBe(true);
    expect(calls.some((call) => ['FlowProjectInfo', 'FlowPin'].includes(call.operation))).toBe(
      false
    );
    expect(panel.projectInfo).toBeUndefined();
  });
});

describe('the view order (contract 3.4.0)', () => {
  const VIEW = 'view-0000';
  /** A view page: issues or projects, in the order Linear returns them. */
  function viewPage(
    model: 'Issue' | 'Project',
    nodes: Record<string, unknown>[],
    next: string | null = null
  ) {
    const connection = { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes };
    return okEnvelope({
      customView: {
        modelName: model,
        ...(model === 'Issue' ? { issues: connection } : { projects: connection }),
      },
    });
  }

  it("reads an issue view in manual order across pages, dropping another team's issue", async () => {
    const { adapter, calls, warnings } = build((call) => {
      expect(call.operation).toBe('FlowViewIssues');
      expect(call.query).toContain('sort: [{ manual: { order: Ascending } }]');
      return call.variables.after === null
        ? viewPage(
            'Issue',
            [
              { id: 'i1', identifier: 'DOR-2', title: 'Two', sortOrder: -50.5 },
              { id: 'i9', identifier: 'OPS-9', title: 'Other', sortOrder: -40 },
            ],
            'c1'
          )
        : viewPage('Issue', [{ id: 'i2', identifier: 'DOR-1', title: 'One', sortOrder: 10 }]);
    });
    expect(await adapter.getViewOrder!('issues', VIEW)).toEqual([
      { id: 'i1', key: 'DOR-2', name: 'Two', position: -50.5 },
      { id: 'i2', key: 'DOR-1', name: 'One', position: 10 },
    ]);
    expect(calls.map((c) => [c.variables.id, c.variables.first])).toEqual([
      [VIEW, linear.VIEW_PAGE_SIZE],
      [VIEW, linear.VIEW_PAGE_SIZE],
    ]);
    expect(warnings.join('\n')).toContain('OPS-9');
  });

  /** The team's projects, one page: what a project write and a project view are checked against. */
  function teamProjects(ids: readonly string[]) {
    return okEnvelope({
      team: {
        projects: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: ids.map((id) => ({ id })),
        },
      },
    });
  }

  it("reads a project view by project id, dropping a project that is not the team's", async () => {
    const { adapter, calls, warnings } = build((call) =>
      call.operation === 'FlowTeamProjects'
        ? teamProjects(['p1'])
        : viewPage('Project', [
            { id: 'p9', name: 'Their roadmap', sortOrder: 1 },
            { id: 'p1', name: 'Billing', sortOrder: 3 },
          ])
    );
    expect(await adapter.getViewOrder!('projects', VIEW)).toEqual([
      { id: 'p1', key: 'p1', name: 'Billing', position: 3 },
    ]);
    // Every status: a completed project of the team is still the team's.
    const read = calls.find((call) => call.operation === 'FlowTeamProjects');
    expect(read?.variables.teamId).toBe(TEAM.id);
    expect(read?.query).not.toContain('filter');
    expect(warnings.join('\n')).toMatch(/p9.*not one of team DOR's projects/);
  });

  it('refuses a missing view or one of the other kind as a config error', async () => {
    const missing = build(() => okEnvelope({ customView: null }));
    expect(await rejection(missing.adapter.getViewOrder!('issues', VIEW))).toBeInstanceOf(
      ConfigError
    );
    const wrong = build(() => viewPage('Project', []));
    const error = await rejection(wrong.adapter.getViewOrder!('issues', VIEW));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain('order.views.issues');
  });

  it('writes each position with its own mutation, sortOrder only', async () => {
    const { adapter, calls } = build((call) =>
      call.operation === 'FlowTeamProjects'
        ? teamProjects(['p1'])
        : okEnvelope(
            call.operation === 'FlowIssuePosition'
              ? { issueUpdate: { success: true } }
              : { projectUpdate: { success: true } }
          )
    );
    await adapter.setPositions!([
      { kind: 'issues', id: 'i1', key: 'DOR-1', position: 1.5 },
      { kind: 'projects', id: 'p1', key: 'p1', position: -2 },
    ]);
    const writes = calls.filter((c) => c.operation !== 'FlowTeamProjects');
    expect(writes.map((c) => [c.operation, c.variables])).toEqual([
      // The issue is written by its key, the value the team check read.
      ['FlowIssuePosition', { id: 'DOR-1', sortOrder: 1.5 }],
      ['FlowProjectPosition', { id: 'p1', sortOrder: -2 }],
    ]);
    expect(writes[0].query).toContain('input: { sortOrder: $sortOrder }');
  });

  it("refuses a project that is not the team's before any write", async () => {
    // Project.sortOrder is shared by the whole workspace: writing another
    // team's project would renumber it in that team's lists.
    const { adapter, calls } = build((call) =>
      call.operation === 'FlowTeamProjects'
        ? teamProjects(['p1'])
        : okEnvelope({ issueUpdate: { success: true }, projectUpdate: { success: true } })
    );
    const error = await rejection(
      adapter.setPositions!([
        { kind: 'issues', id: 'i1', key: 'DOR-1', position: 1 },
        { kind: 'projects', id: 'p1', key: 'p1', position: 2 },
        { kind: 'projects', id: 'p9', key: 'p9', position: 3 },
      ])
    );
    expect(error).toBeInstanceOf(PreconditionError);
    expect((error as Error).message).toContain('p9');
    expect(calls.map((c) => c.operation)).toEqual(['FlowTeamProjects']);
  });

  it("refuses another team's issue and a position of 0 before any write", async () => {
    const { adapter, calls } = build(() => okEnvelope({ issueUpdate: { success: true } }));
    expect(
      await rejection(
        adapter.setPositions!([
          { kind: 'issues', id: 'i1', key: 'DOR-1', position: 1 },
          { kind: 'issues', id: 'i9', key: 'OPS-9', position: 2 },
        ])
      )
    ).toBeInstanceOf(PreconditionError);
    expect(
      await rejection(
        adapter.setPositions!([{ kind: 'issues', id: 'i', key: 'DOR-1', position: 0 }])
      )
    ).toBeInstanceOf(PreconditionError);
    expect(calls).toEqual([]);
  });

  it('throws when Linear does not confirm a write', async () => {
    const { adapter } = build(() => okEnvelope({ issueUpdate: { success: false } }));
    expect(
      await rejection(
        adapter.setPositions!([{ kind: 'issues', id: 'i1', key: 'DOR-1', position: 1 }])
      )
    ).toBeInstanceOf(TrackerError);
  });
});
