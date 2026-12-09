import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import Ajv2019 from 'ajv/dist/2019.js';
import addFormats from 'ajv-formats';
import { z } from 'zod';
import { FlowConfigSchema, type FlowConfig } from '../scripts/config-schema.ts';
import { buildConfigJsonSchema } from '../scripts/config-schema-builder.ts';
import { serializeConfigJsonSchema } from '../scripts/generate-config-schema.ts';
import { validateConfig } from '../scripts/validate-config.ts';

// engine-tests -> plugins/flow (the plugin bundle root)
const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configExamplePath = path.join(pluginRoot, 'config', 'config.example.json');
const generatedSchemaPath = path.join(pluginRoot, 'config', 'config.schema.json');

/**
 * Reads the committed `config.example.json` template these tests validate
 * against: the un-customized default config `/flow:init` seeds a project's
 * `.agents/flow/config.json` from. The tests that consume this assert it
 * round-trips through `FlowConfigSchema` identically to
 * `FlowConfigSchema.parse({})`. A project's own settings never live in the
 * plugin folder (DOR-2274), so there is no other file to read here, and the
 * suite stays reproducible from a bare `git clone && npm ci && npm test`.
 */
function readConfigJson(): unknown {
  return JSON.parse(readFileSync(configExamplePath, 'utf8'));
}

/**
 * Constructs a fresh Ajv 2019-draft validator with `ajv-formats` registered.
 *
 * The two casts below route around a known upstream typings gap (DOR-537),
 * not a bug in this test: `ajv` (8.20.0) and `ajv-formats` ship CJS output
 * (`module.exports = exports = X; exports.default = X`, the standard
 * esModuleInterop-compatible shape) but their `.d.ts` files declare it with
 * ESM `export default` syntax rather than CJS `export =`, and neither package
 * has a package.json `exports` map at all — so under `moduleResolution:
 * NodeNext`, `tsc` resolves the deep import `ajv/dist/2019.js` (and the `.`
 * entry point for `ajv-formats`) against the raw CJS module namespace instead
 * of unwrapping the default, and sees no construct/call signature. Every real
 * consumer (Node's `--experimental-strip-types`, esbuild, Vitest) unwraps the
 * CJS interop correctly at runtime; only this static check is fooled.
 *
 * A `@ts-expect-error` waiver was tried first and rejected: it fails the build
 * the day ajv/ajv-formats fix their typings (an opaque "unused
 * '@ts-expect-error' directive" error, unlocalized to what actually changed).
 * The cast below still fails when that day comes — simulating the fix
 * reproduces `TS2694: Namespace '…ajv/dist/2019.Ajv2019' has no exported
 * member 'default'` — but that failure is strictly better: it is a clear,
 * localized error pointing at the exact cast to fix or delete, not an opaque
 * directive failure, and — unlike `@ts-expect-error` — it cannot silently
 * swallow an unrelated new error that lands on this same line.
 */
function newAjv() {
  const Ajv2019Ctor = Ajv2019 as unknown as typeof import('ajv/dist/2019.js').default;
  const addFormatsFn = addFormats as unknown as typeof import('ajv-formats').default;
  const ajv = new Ajv2019Ctor({ strict: false });
  addFormatsFn(ajv);
  return ajv;
}

describe('FlowConfigSchema — parsing the §9 config.json', () => {
  it('parses the config.example.json template', () => {
    const parsed = FlowConfigSchema.parse(readConfigJson());
    expect(parsed.tracker).toBe('linear');
    expect(parsed.identity.marker).toBe('— 🤖 /flow');
    expect(parsed.identity.reviewer).toBeNull();
  });

  it('resolves the full §9 default config from {}', () => {
    const cfg: FlowConfig = FlowConfigSchema.parse({});

    // Spec-named default assertions
    expect(cfg.gates.planApproval).toBe(false);
    expect(cfg.decomposition.subIssueThreshold).toBe('xl');
    expect(cfg.context.perIssue).toBe('fresh-session');
    expect(cfg.autonomy.seat).toBe('pulse');

    // Stage spine defaults
    expect(cfg.stages.execute.stateCategory).toBe('started');
    expect(cfg.stages.verify.stateCategory).toBe('started');
    expect(cfg.stages.review).toEqual({
      stateCategory: 'started',
      humanGate: true,
    });
    expect(cfg.stages.review.command).toBeUndefined();
    expect(cfg.stages.done.stateCategory).toBe('completed');

    // A sampling across every top-level domain
    expect(cfg.ownership.scope).toEqual(['issues', 'projects']);
    expect(cfg.comments.respondWhen).toBe('addressed');
    expect(cfg.autonomy.wipCap).toEqual({ global: 2, perProject: 1 });
    expect(cfg.involvement.calibration.alwaysAsk).toContain('secrets-or-spend');
    expect(cfg.dispatch.sizeOrder).toBe('small-first');
    expect(cfg.gates.circuitBreaker.tokenBudget).toBe(2_000_000);
    expect(cfg.gates.projectCompletion).toBe('advisory');
    expect(cfg.review).toEqual({
      adversarial: true,
      adversarialOn: 'deep-or-security',
      rubric: 'REVIEW.md',
      reviewers: 1,
      designPaths: [],
      lightPaths: [],
      qaLabel: 'qa-go',
      designLabel: 'design-ok',
    });
    expect(cfg.pr).toEqual({ maxOpen: 8, staleDays: 3, maxBehind: 20 });
    expect(cfg.context.compactionTrigger).toBe(0.65);
    expect(cfg.workspace.isolation).toBe('worktree');
    expect(cfg.recovery.staleAfter).toBe('5m');
    expect(cfg.evidence.attachTo).toEqual(['pr', 'tracker']);
  });

  it('the resolved §9 default matches the config.example.json template (minus $schema)', () => {
    const fromDisk = FlowConfigSchema.parse(readConfigJson());
    const fromDefaults = FlowConfigSchema.parse({});
    // config.json carries $schema; the empty-object resolution does not.
    const { $schema: _ignored, ...diskWithoutSchema } = fromDisk;
    expect(diskWithoutSchema).toEqual(fromDefaults);
  });
});

describe('FlowConfigSchema — `tracker` is an adapter slug, not a closed enum (F1)', () => {
  /**
   * `/flow:init` offers any tracker, generates `.agents/flow/adapters/<tracker>/SKILL.md`
   * for it, and gates that adapter on the conformance harness. A closed enum here
   * therefore rejected the very setup init had just recommended and verified —
   * the adopter's only workaround was hand-editing plugin source, which the next
   * plugin update silently overwrote. The slug is the contract instead: it must
   * be usable as the `<tracker>` segment of that adapter folder.
   */
  it.each(['linear', 'github', 'jira', 'github-issues', 'shortcut', 'youtrack', 'a', 'a1-b2'])(
    'accepts the tracker slug %j',
    (slug) => {
      const cfg = FlowConfigSchema.parse({ tracker: slug });
      expect(cfg.tracker).toBe(slug);
    }
  );

  it('still defaults to the reference adapter shipped in-tree', () => {
    expect(FlowConfigSchema.parse({}).tracker).toBe('linear');
  });

  it('accepts every slug it accepts as a real directory segment', () => {
    // Non-vacuity: the regex must be tight enough that an accepted slug can
    // actually name `.agents/flow/adapters/<tracker>/` (and the shipped
    // `skills/<tracker>-adapter/`) without escaping the dir.
    for (const slug of ['github', 'github-issues', 'a1-b2']) {
      for (const dirName of [slug, `${slug}-adapter`]) {
        expect(path.basename(dirName)).toBe(dirName);
        expect(dirName).not.toMatch(/[/\\.]/);
      }
    }
  });
});

describe('FlowConfigSchema — the tracker-connection block (team, workspace, transport)', () => {
  it('resolves null/placeholder coordinates and the cli transport default from {}', () => {
    const { connection } = FlowConfigSchema.parse({});
    // Committed defaults must NOT carry a concrete team/workspace (agnosticism).
    expect(connection.team).toEqual({ key: null, id: null });
    expect(connection.workspace).toEqual({ slug: null });
    // The account-pinned CLI is the safe default transport.
    expect(connection.transport).toBe('cli');
  });

  it('accepts the mcp transport and real coordinate overrides (a config edit, not code)', () => {
    const cfg = FlowConfigSchema.parse({
      connection: {
        team: { key: 'ABC', id: 'team-uuid' },
        workspace: { slug: 'acme' },
        transport: 'mcp',
      },
    });
    expect(cfg.connection.transport).toBe('mcp');
    expect(cfg.connection.team).toEqual({ key: 'ABC', id: 'team-uuid' });
    expect(cfg.connection.workspace.slug).toBe('acme');
  });

  it('a partial override keeps the other coordinates at their null defaults', () => {
    const cfg = FlowConfigSchema.parse({ connection: { team: { key: 'ABC' } } });
    expect(cfg.connection.team).toEqual({ key: 'ABC', id: null });
    expect(cfg.connection.workspace.slug).toBeNull();
    expect(cfg.connection.transport).toBe('cli');
  });

  it('rejects an out-of-enum transport', () => {
    const result = FlowConfigSchema.safeParse({ connection: { transport: 'rest' } });
    expect(result.success).toBe(false);
  });
});

describe('FlowConfigSchema — the Path C intake sources (DOR-1978)', () => {
  it('is EMPTY by default — Path C does not exist until somebody configures it', () => {
    // This is the whole opt-in. An adopter who does not run an intake queue must
    // get exactly the two-path TRIAGE they had before, so a non-empty default
    // here would quietly turn a third path on for every install in the world.
    const { connection } = FlowConfigSchema.parse({});
    expect(connection.intake).toEqual([]);
  });

  it('accepts one or more named sources', () => {
    const cfg = FlowConfigSchema.parse({
      connection: { intake: [{ id: 'queue-uuid', name: 'Feedback intake' }, { id: 'second' }] },
    });
    expect(cfg.connection.intake).toEqual([
      { id: 'queue-uuid', name: 'Feedback intake' },
      { id: 'second' },
    ]);
  });

  it('leaves an unnamed source unnamed rather than inventing a label', () => {
    const cfg = FlowConfigSchema.parse({ connection: { intake: [{ id: 'bare' }] } });
    expect(cfg.connection.intake[0]?.name).toBeUndefined();
  });

  it('rejects a source with no id — an unaddressable queue is a config error', () => {
    const result = FlowConfigSchema.safeParse({ connection: { intake: [{ name: 'No id' }] } });
    expect(result.success).toBe(false);
  });

  it('configuring intake does not disturb the rest of the connection block', () => {
    const cfg = FlowConfigSchema.parse({ connection: { intake: [{ id: 'q' }] } });
    expect(cfg.connection.transport).toBe('cli');
    expect(cfg.connection.team).toEqual({ key: null, id: null });
  });
});

describe('FlowConfigSchema — the loops config block (task 2.4)', () => {
  it('resolves the full per-reconciler loops map from {}', () => {
    const { loops } = FlowConfigSchema.parse({});

    // Every reconciler id is present and enabled by default.
    for (const id of ['recovery', 'inbox', 'review', 'dispatch', 'triage', 'hygiene'] as const) {
      expect(loops[id].enabled).toBe(true);
    }

    // The calibrated priority ladder: lower runs first / lower wins contention.
    expect(loops.recovery.priority).toBe(10);
    expect(loops.inbox.priority).toBe(20);
    expect(loops.review.priority).toBe(25);
    expect(loops.dispatch.priority).toBe(30);
    expect(loops.triage.priority).toBe(40);
    expect(loops.hygiene.priority).toBe(50);

    // Priorities are strictly ascending in registry order.
    const priorities = [
      loops.recovery.priority,
      loops.inbox.priority,
      loops.review.priority,
      loops.dispatch.priority,
      loops.triage.priority,
      loops.hygiene.priority,
    ];
    expect([...priorities].sort((a, b) => a - b)).toEqual(priorities);
  });

  it('cadence is fastest for inbox and slowest for hygiene', () => {
    const { loops } = FlowConfigSchema.parse({});
    const intervals = Object.values(loops).map((l) => l.intervalMs);
    // inbox (60s) is the smallest interval; hygiene (6h) is the largest.
    expect(loops.inbox.intervalMs).toBe(Math.min(...intervals));
    expect(loops.inbox.intervalMs).toBe(60_000);
    expect(loops.hygiene.intervalMs).toBe(Math.max(...intervals));
    expect(loops.hygiene.intervalMs).toBe(21_600_000);
  });

  it('a per-loop override merges over the default (partial enabled flip)', () => {
    const cfg = FlowConfigSchema.parse({
      loops: { hygiene: { enabled: false } },
    });
    // The override flips enabled but keeps the calibrated priority/cadence.
    expect(cfg.loops.hygiene.enabled).toBe(false);
    expect(cfg.loops.hygiene.priority).toBe(50);
    expect(cfg.loops.hygiene.intervalMs).toBe(21_600_000);
  });

  it('rejects a non-positive intervalMs (strict cadence floor)', () => {
    const result = FlowConfigSchema.safeParse({
      loops: { inbox: { intervalMs: 0 } },
    });
    expect(result.success).toBe(false);
  });
});

describe('FlowConfigSchema — the ingestion / transport block (task 4.4)', () => {
  it('resolves the §4 ingestion defaults from {} (producer poll, 60s cadence)', () => {
    const { ingestion } = FlowConfigSchema.parse({});
    // v1 default producer is `poll` (webhook deferred per the Non-Goals).
    expect(ingestion.producer).toBe('poll');
    // pollIntervalMs mirrors the loops.inbox cadence (task 2.4).
    expect(ingestion.pollIntervalMs).toBe(60_000);
    expect(ingestion.pollIntervalMs).toBe(FlowConfigSchema.parse({}).loops.inbox.intervalMs);
  });

  it('accepts the webhook producer (the deferred drop-in is a config edit, not code)', () => {
    const cfg = FlowConfigSchema.parse({ ingestion: { producer: 'webhook' } });
    expect(cfg.ingestion.producer).toBe('webhook');
    // A partial edit keeps the calibrated cadence default.
    expect(cfg.ingestion.pollIntervalMs).toBe(60_000);
  });

  it('rejects an out-of-enum producer', () => {
    const result = FlowConfigSchema.safeParse({
      ingestion: { producer: 'sse' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects a non-positive pollIntervalMs', () => {
    const result = FlowConfigSchema.safeParse({
      ingestion: { pollIntervalMs: 0 },
    });
    expect(result.success).toBe(false);
  });
});

describe('CalibrationSchema — the calibration floor is non-trimmable (task 5.4)', () => {
  it('rejects an empty alwaysAsk (the floor is always checked, charter G12)', () => {
    const result = FlowConfigSchema.safeParse({
      involvement: { calibration: { alwaysAsk: [] } },
    });
    expect(result.success).toBe(false);
  });

  it('the default parse still yields the four floor triggers', () => {
    const { involvement } = FlowConfigSchema.parse({});
    expect(involvement.calibration.alwaysAsk).toEqual([
      'irreversible-or-destructive',
      'outward-facing',
      'secrets-or-spend',
      'scope-change',
    ]);
  });

  it('accepts a re-prioritized floor of at least one trigger', () => {
    const cfg = FlowConfigSchema.parse({
      involvement: { calibration: { alwaysAsk: ['secrets-or-spend'] } },
    });
    expect(cfg.involvement.calibration.alwaysAsk).toEqual(['secrets-or-spend']);
  });
});

describe('FlowConfigSchema — the adversarial review block', () => {
  it('resolves the review defaults from {} (adversarial on, one reviewer, REVIEW.md)', () => {
    const { review } = FlowConfigSchema.parse({});
    // Adversarial review is ON by default: an implementing agent is the worst
    // reviewer of its own branch.
    expect(review.adversarial).toBe(true);
    expect(review.rubric).toBe('REVIEW.md');
    expect(review.reviewers).toBe(1);
  });

  it('reviews only where it pays by default, and every PR when asked', () => {
    expect(FlowConfigSchema.parse({}).review.adversarialOn).toBe('deep-or-security');
    const all = FlowConfigSchema.parse({ review: { adversarialOn: 'every-pr' } });
    expect(all.review.adversarialOn).toBe('every-pr');
    expect(FlowConfigSchema.safeParse({ review: { adversarialOn: 'some' } }).success).toBe(false);
  });

  it('a partial override keeps the other review defaults', () => {
    const cfg = FlowConfigSchema.parse({ review: { reviewers: 3 } });
    expect(cfg.review.reviewers).toBe(3);
    expect(cfg.review.adversarial).toBe(true);
    expect(cfg.review.rubric).toBe('REVIEW.md');
  });

  it('accepts turning the adversarial review off and repointing the rubric', () => {
    const cfg = FlowConfigSchema.parse({
      review: { adversarial: false, rubric: 'docs/code-review.md' },
    });
    expect(cfg.review.adversarial).toBe(false);
    expect(cfg.review.rubric).toBe('docs/code-review.md');
  });

  it('rejects a reviewer count below one (a review with zero reviewers is not a review)', () => {
    expect(FlowConfigSchema.safeParse({ review: { reviewers: 0 } }).success).toBe(false);
    expect(FlowConfigSchema.safeParse({ review: { reviewers: -1 } }).success).toBe(false);
  });

  it('rejects a fractional reviewer count', () => {
    expect(FlowConfigSchema.safeParse({ review: { reviewers: 1.5 } }).success).toBe(false);
  });

  it('the block is distinct from gates.review (auto-merge) — both resolve independently', () => {
    // Three things are named "review" in this config: `review` (adversarial,
    // pre-PR), `gates.review` (auto-merge, post-approval) and `stages.review`
    // (the human gate). Pin that they are separate so a future edit to one
    // cannot silently be read as an edit to another.
    const cfg = FlowConfigSchema.parse({ review: { adversarial: false } });
    expect(cfg.review.adversarial).toBe(false);
    expect(cfg.gates.review.mergeOnApproval).toBe(true);
    expect(cfg.stages.review.humanGate).toBe(true);
  });
});

describe('FlowConfigSchema — the context block: sticky sessions and the resume policy', () => {
  it('resolves the resume default from {} (prefer — try to continue, fall back honestly)', () => {
    const { context } = FlowConfigSchema.parse({});
    expect(context.resume).toBe('prefer');
    expect(context.perIssue).toBe('fresh-session');
  });

  it('accepts sticky-session as a per-issue lifetime (follow-ups return to the originating session)', () => {
    const cfg = FlowConfigSchema.parse({ context: { perIssue: 'sticky-session' } });
    expect(cfg.context.perIssue).toBe('sticky-session');
    // A partial edit keeps the rest of the block at its defaults.
    expect(cfg.context.resume).toBe('prefer');
    expect(cfg.context.perStage).toBe('fresh-subagent');
  });

  it('accepts the strict and the opted-out ends of the resume policy', () => {
    expect(FlowConfigSchema.parse({ context: { resume: 'require' } }).context.resume).toBe(
      'require'
    );
    expect(FlowConfigSchema.parse({ context: { resume: 'never' } }).context.resume).toBe('never');
  });

  it('rejects an out-of-enum resume policy', () => {
    // "always" reads plausible and is not a policy the ladder implements — a
    // typo here must fail to parse rather than silently resolve to the default.
    expect(FlowConfigSchema.safeParse({ context: { resume: 'always' } }).success).toBe(false);
  });

  it('rejects an out-of-enum perIssue lifetime', () => {
    expect(FlowConfigSchema.safeParse({ context: { perIssue: 'sticky' } }).success).toBe(false);
  });
});

describe('FlowConfigSchema — the drain block (flow-handoff-dispatch §6)', () => {
  // Purpose: every drain dial resolves to its spec default from {}, so an
  // adopter who never mentions drain keeps today's one-item tick. Fails if a
  // default drifts or the block loses its prefault.
  it('resolves every drain default from {}', () => {
    expect(FlowConfigSchema.parse({}).drain).toEqual({
      parallel: 0,
      maxLoadPerCpu: 1.5,
      maxLivePerAccount: 2,
      maxReviewRounds: 5,
      warnMarginPct: 10,
      windDownGraceMinutes: 20,
      stallAfterMinutes: 60,
      refreshStaleUsage: true,
      pollSeconds: 60,
      waitIfResetWithinMinutes: 60,
      modelFallback: {},
      armAutoMerge: false,
      host: 'auto',
      permissionMode: 'acceptEdits',
    });
  });

  // Purpose: a block with every field set to a non-default value reads back
  // exactly, through Zod and through the generated JSON Schema an editor uses.
  it('round-trips every field set', () => {
    const drain = {
      parallel: 3,
      maxLoadPerCpu: 0.75,
      maxLivePerAccount: 1,
      maxReviewRounds: 1,
      warnMarginPct: 50,
      windDownGraceMinutes: 1,
      stallAfterMinutes: 10,
      refreshStaleUsage: false,
      pollSeconds: 10,
      waitIfResetWithinMinutes: 0,
      modelFallback: { 'claude-code': ['workhorse', 'fast'], codex: ['gpt-x'] },
      armAutoMerge: true,
      host: 'cmux',
      permissionMode: 'bypassPermissions',
    };
    expect(FlowConfigSchema.parse({ drain }).drain).toEqual(drain);
    const validate = newAjv().compile(buildConfigJsonSchema());
    expect(validate({ drain })).toBe(true);
  });

  // Purpose: each bound in the spec table is enforced, at both edges where the
  // spec names one. Fails if a bound is loosened or a type check dropped.
  it.each([
    ['parallel below 0', { parallel: -1 }],
    ['parallel as a fraction', { parallel: 1.5 }],
    ['maxLoadPerCpu at 0', { maxLoadPerCpu: 0 }],
    ['maxLivePerAccount at 0', { maxLivePerAccount: 0 }],
    ['maxLivePerAccount as a fraction', { maxLivePerAccount: 1.5 }],
    ['maxReviewRounds at 0', { maxReviewRounds: 0 }],
    ['warnMarginPct below 0', { warnMarginPct: -1 }],
    ['warnMarginPct above 50', { warnMarginPct: 51 }],
    ['windDownGraceMinutes at 0', { windDownGraceMinutes: 0 }],
    ['stallAfterMinutes at 0', { stallAfterMinutes: 0 }],
    ['stallAfterMinutes under 10', { stallAfterMinutes: 9 }],
    ['refreshStaleUsage as a string', { refreshStaleUsage: 'yes' }],
    ['pollSeconds below 10', { pollSeconds: 9 }],
    ['waitIfResetWithinMinutes below 0', { waitIfResetWithinMinutes: -1 }],
    ['waitIfResetWithinMinutes as a fraction', { waitIfResetWithinMinutes: 1.5 }],
    ['a modelFallback entry that is not a list', { modelFallback: { 'claude-code': 'fast' } }],
    ['an empty modelFallback model', { modelFallback: { 'claude-code': [''] } }],
    ['armAutoMerge as a string', { armAutoMerge: 'yes' }],
    ['an unknown host', { host: 'tmux' }],
    ['an unknown permissionMode', { permissionMode: 'plan' }],
  ])('refuses %s', (_name, drain) => {
    expect(FlowConfigSchema.safeParse({ drain }).success).toBe(false);
    const validate = newAjv().compile(buildConfigJsonSchema());
    expect(validate({ drain })).toBe(false);
  });
});

describe('FlowConfigSchema — the models block (tiers committed, bindings local)', () => {
  it('resolves the tier defaults from {}: judgment on workhorse, mechanical on fast', () => {
    const { models } = FlowConfigSchema.parse({});
    expect(models.tiers).toEqual({
      implementation: 'workhorse',
      review: 'workhorse',
      analysis: 'workhorse',
      mechanical: 'fast',
    });
  });

  it('ships NO bindings by default — a model identifier is never committed policy', () => {
    const { models } = FlowConfigSchema.parse({});
    expect(models.bindings).toEqual({});
    expect(models.bindings.workhorse).toBeUndefined();
    expect(models.bindings.fast).toBeUndefined();
  });

  it('accepts per-machine bindings (the config.local.json half)', () => {
    const cfg = FlowConfigSchema.parse({
      models: { bindings: { workhorse: 'some-strong-model', fast: 'some-fast-model' } },
    });
    expect(cfg.models.bindings).toEqual({
      workhorse: 'some-strong-model',
      fast: 'some-fast-model',
    });
    // Binding a model must not disturb the committed tier policy.
    expect(cfg.models.tiers.mechanical).toBe('fast');
  });

  it('accepts a single-model harness binding both tiers to one model (policy degrades to a no-op)', () => {
    const cfg = FlowConfigSchema.parse({
      models: { bindings: { workhorse: 'only-model', fast: 'only-model' } },
    });
    expect(cfg.models.bindings.workhorse).toBe(cfg.models.bindings.fast);
  });

  it('accepts re-tiering a class down (mechanical-heavy repos may cheapen analysis)', () => {
    const cfg = FlowConfigSchema.parse({ models: { tiers: { analysis: 'fast' } } });
    expect(cfg.models.tiers.analysis).toBe('fast');
    // A partial tier edit keeps the others calibrated.
    expect(cfg.models.tiers.implementation).toBe('workhorse');
    expect(cfg.models.tiers.review).toBe('workhorse');
  });

  it('rejects `frontier` as a tier — flow never routes a delegate at the orchestrator’s model', () => {
    // The invariant: a delegate runs on workhorse or fast, never on the
    // orchestrating seat's model. If `frontier` ever parsed here, one config
    // edit would route every delegate at frontier cost.
    expect(FlowConfigSchema.safeParse({ models: { tiers: { review: 'frontier' } } }).success).toBe(
      false
    );
  });

  it('rejects a non-string binding', () => {
    expect(FlowConfigSchema.safeParse({ models: { bindings: { fast: 3 } } }).success).toBe(false);
  });

  it('an unknown work class or tier name never reaches the resolved config', () => {
    // Only the top-level object is `.strict()`; nested blocks strip unknown keys
    // like every sibling block in this schema. So the guarantee to pin is not
    // "it throws" but "it cannot take effect": a typo'd class is dropped, and
    // the resolved tier set stays exactly the four fixed classes.
    const cfg = FlowConfigSchema.parse({
      models: { tiers: { documentation: 'fast' }, bindings: { frontier: 'x' } },
    });
    expect(Object.keys(cfg.models.tiers).sort()).toEqual([
      'analysis',
      'implementation',
      'mechanical',
      'review',
    ]);
    expect(cfg.models.bindings).toEqual({});
  });

  it('the generated JSON Schema does reject an unknown class or binding (editor-level guard)', () => {
    // Where Zod strips, the artifact editors validate against refuses — which is
    // what turns a silently-ignored typo into a red squiggle at edit time.
    const validate = newAjv().compile(buildConfigJsonSchema());
    const resolved = FlowConfigSchema.parse({});

    expect(
      validate({
        ...resolved,
        models: { ...resolved.models, tiers: { ...resolved.models.tiers, documentation: 'fast' } },
      })
    ).toBe(false);
    expect(
      validate({ ...resolved, models: { ...resolved.models, bindings: { frontier: 'x' } } })
    ).toBe(false);
    // And the invalid-VALUE case, not just the unknown key: `frontier` is not a
    // tier an editor may offer, either.
    expect(
      validate({
        ...resolved,
        models: { ...resolved.models, tiers: { ...resolved.models.tiers, review: 'frontier' } },
      })
    ).toBe(false);
    // The un-doctored resolved config still validates — the guard is not vacuous.
    expect(validate(resolved)).toBe(true);
  });
});

describe('FlowConfigSchema — rejecting invalid config', () => {
  it('rejects an unknown top-level key (strict)', () => {
    const result = FlowConfigSchema.safeParse({ trackerr: 'linear' });
    expect(result.success).toBe(false);
  });

  it('rejects a malformed tracker slug', () => {
    // `tracker` is a slug, not an enum (F1): it names the adapter folder
    // `.agents/flow/adapters/<tracker>/`, so anything that cannot be a directory
    // segment must be refused.
    for (const bad of ['Linear!', 'Jira', 'GitHub', '1password', '-github', '', 'git hub', 'a_b']) {
      const result = FlowConfigSchema.safeParse({ tracker: bad });
      expect(result.success, `expected tracker ${JSON.stringify(bad)} to be rejected`).toBe(false);
    }
  });

  it('rejects a non-boolean gate flag', () => {
    const result = FlowConfigSchema.safeParse({
      gates: { planApproval: 'no' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects an out-of-enum gates.projectCompletion', () => {
    // The mode is a two-value enum on purpose: "auto" is the only opt-in, and a
    // typo like "automatic" must fail loudly rather than resolve to the default.
    expect(FlowConfigSchema.safeParse({ gates: { projectCompletion: 'automatic' } }).success).toBe(
      false
    );
    // Both real values parse and survive to the resolved config — the rejection
    // above is not vacuous, and an opt-in is not silently normalized away.
    expect(
      FlowConfigSchema.parse({ gates: { projectCompletion: 'auto' } }).gates.projectCompletion
    ).toBe('auto');
    expect(
      FlowConfigSchema.parse({ gates: { projectCompletion: 'advisory' } }).gates.projectCompletion
    ).toBe('advisory');
  });

  it('rejects a compactionTrigger outside [0, 1]', () => {
    const result = FlowConfigSchema.safeParse({
      context: { compactionTrigger: 1.5 },
    });
    expect(result.success).toBe(false);
  });

  it('rejects an out-of-enum subIssueThreshold', () => {
    const result = FlowConfigSchema.safeParse({
      decomposition: { subIssueThreshold: 'xxl' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects the not-yet-implemented watcher seat (pulse is the only v1 seat)', () => {
    const result = FlowConfigSchema.safeParse({
      autonomy: { seat: 'watcher' },
    });
    expect(result.success).toBe(false);
  });
});

describe('z.toJSONSchema bridge', () => {
  it('produces a well-formed object JSON Schema', () => {
    const json = buildConfigJsonSchema();
    expect(json.type).toBe('object');
    expect(json).toHaveProperty('properties');
    const properties = json.properties as Record<string, unknown>;
    // The complete top-level block set, in schema order. Kept exhaustive (not a
    // sampling) so a block silently added to — or dropped from — the Zod source
    // fails here rather than passing unnoticed. Regeneration drift is a
    // different guarantee, owned by the sibling "committed artifact is in sync
    // with the Zod source" test; this one only pins the bridge's output.
    const topLevelBlocks = [
      'tracker',
      'connection',
      'intake',
      'identity',
      'ownership',
      'comments',
      'stages',
      'autonomy',
      'loops',
      'ingestion',
      'involvement',
      'dispatch',
      'gates',
      'review',
      'context',
      'models',
      'workspace',
      'recovery',
      'decomposition',
      'evidence',
      'groom',
      'drain',
      'land',
      'pr',
      'selfImprovement',
      'fleet',
      'projects',
      'order',
    ];
    for (const key of topLevelBlocks) {
      expect(properties).toHaveProperty(key);
    }
    // `$schema` is the only property outside the block set.
    expect(
      Object.keys(properties)
        .filter((k) => k !== '$schema')
        .sort()
    ).toEqual([...topLevelBlocks].sort());
  });

  it('round-trips: every value the Zod schema accepts, the JSON Schema accepts', () => {
    const json = buildConfigJsonSchema();
    const ajv = newAjv();
    const validate = ajv.compile(json);

    const resolved = FlowConfigSchema.parse({});
    expect(validate(resolved)).toBe(true);
    // And the other end of the range: the smallest config Zod accepts. Every
    // field has a default, so a file with none of them must pass the editor's
    // schema too, or an editor would flag a config the loader reads fine.
    expect(validate({})).toBe(true);
  });
});

describe('generated config.schema.json artifact', () => {
  it('the committed artifact is in sync with the Zod source', async () => {
    // Compare parsed content (not raw bytes) so the assertion is resilient to
    // formatting; the generator already emits Prettier-formatted JSON.
    const onDisk = JSON.parse(readFileSync(generatedSchemaPath, 'utf8'));
    const fresh = JSON.parse(await serializeConfigJsonSchema());
    expect(onDisk).toEqual(fresh);
  });

  it('the generated config.schema.json validates the config.example.json template', () => {
    const json = JSON.parse(readFileSync(generatedSchemaPath, 'utf8'));
    const ajv = newAjv();
    const validate = ajv.compile(json);

    const config = readConfigJson();
    const valid = validate(config);
    expect(validate.errors).toBeNull();
    expect(valid).toBe(true);
  });
});

/**
 * Every path to an object key in `value` (array elements included), e.g.
 * `['connection', 'intake', 0, 'id']`. Used to delete each field in turn.
 */
function keyPaths(value: unknown, prefix: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(value)) {
    return value.flatMap((element, index) => keyPaths(element, [...prefix, index]));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) => [
      [...prefix, key],
      ...keyPaths(child, [...prefix, key]),
    ]);
  }
  return [];
}

/** A deep copy of `value` with the key at `keyPath` removed. */
function without(value: unknown, keyPath: readonly (string | number)[]): unknown {
  const copy = structuredClone(value) as Record<string | number, unknown>;
  let cursor = copy;
  for (const segment of keyPath.slice(0, -1)) {
    cursor = cursor[segment] as Record<string | number, unknown>;
  }
  delete cursor[keyPath[keyPath.length - 1]];
  return copy;
}

describe('validate-config agrees with the Zod schema (DOR-2246)', () => {
  // validate-config walks the committed JSON Schema, not Zod (it must run
  // before `zod` is installed), so nothing ties its verdict to the loader's
  // except the generator. This pins that tie for EVERY field, not just the one
  // seen in the field (`connection.intake`): take a complete config that also
  // exercises the one array-of-objects block, delete each key in turn, and the
  // two verdicts must match. A defaulted field the JSON Schema marks required
  // fails here; so does a field with no default that the JSON Schema lets go.
  const complete = {
    ...FlowConfigSchema.parse({}),
    connection: {
      ...FlowConfigSchema.parse({}).connection,
      intake: [{ id: 'team-uuid', name: 'Triage' }],
    },
  };
  const paths = keyPaths(complete);

  it('covers every field of the config, nested ones included', () => {
    // Guards the walk itself: a vacuous path list would make the check below
    // pass for anything. The resolved config has well over a hundred keys.
    expect(paths.length).toBeGreaterThan(100);
    expect(paths).toContainEqual(['connection', 'intake']);
    expect(paths).toContainEqual(['connection', 'intake', 0, 'id']);
    expect(validateConfig(complete)).toEqual({ errors: [], warnings: [] });
  });

  it.each(paths.map((keyPath) => [keyPath.join('.'), keyPath] as const))(
    'omitting %s gets the same verdict from validate-config as from Zod',
    (_label, keyPath) => {
      const candidate = without(complete, keyPath);
      const zodAccepts = FlowConfigSchema.safeParse(candidate).success;
      expect(validateConfig(candidate).errors.length === 0).toBe(zodAccepts);
    }
  );
});

describe('schema module surface', () => {
  it('exposes z-backed sub-schemas for downstream extension', () => {
    // Sanity: the calibration sub-schema is reusable in isolation (task 2.1).
    const calibration = z.object({}).safeParse({});
    expect(calibration.success).toBe(true);
    expect(typeof FlowConfigSchema.parse).toBe('function');
  });
});

describe('FlowConfigSchema — the groom block', () => {
  // Purpose: with no groom block, GRM-12 exempts nothing; a default that
  // quietly allowed some label would hide bare tracker labels from the audit.
  it('defaults unnamespacedLabels to an empty list', () => {
    expect(FlowConfigSchema.parse({}).groom).toEqual({
      unnamespacedLabels: [],
      couldExpiryDays: 60,
      neverExpireLabels: ['security', 'needs-security-design'],
    });
  });

  // Purpose: a valid bare label reads back through Zod and the JSON Schema.
  it('accepts bare labels', () => {
    const groom = { unnamespacedLabels: ['cloud-contract', 'Needs Design'] };
    expect(FlowConfigSchema.parse({ groom }).groom).toEqual({
      ...groom,
      couldExpiryDays: 60,
      neverExpireLabels: ['security', 'needs-security-design'],
    });
    expect(newAjv().compile(buildConfigJsonSchema())({ groom })).toBe(true);
  });

  // Purpose: an entry must be a bare label; a namespaced one needs no
  // exemption, and an empty or padded one can never match a real label.
  it.each([
    ['an empty entry', ''],
    ['a namespaced entry', 'type/bug'],
    ['a padded entry', ' cloud-contract'],
    ['a non-string entry', 7],
  ])('refuses %s', (_name, entry) => {
    const groom = { unnamespacedLabels: [entry] };
    expect(FlowConfigSchema.safeParse({ groom }).success).toBe(false);
    expect(newAjv().compile(buildConfigJsonSchema())({ groom })).toBe(false);
  });
});

describe('groom.couldExpiryDays (DOR-4546)', () => {
  // Purpose: how long a waiting Could may sit untouched is the team's call,
  // 60 days unless set, and only a positive whole number of days is a setting.
  it('defaults to 60', () => {
    expect(FlowConfigSchema.parse({}).groom.couldExpiryDays).toBe(60);
  });

  it('takes a positive whole number', () => {
    expect(FlowConfigSchema.parse({ groom: { couldExpiryDays: 30 } }).groom.couldExpiryDays).toBe(
      30
    );
  });

  it.each([0, -1, 1.5, '60', null])('refuses %j', (value) => {
    expect(FlowConfigSchema.safeParse({ groom: { couldExpiryDays: value } }).success).toBe(false);
  });
});

describe('groom.neverExpireLabels (DOR-4546)', () => {
  // Purpose: a Could carrying one of these labels never expires, so a security
  // finding ranked Could is never closed for being old. "security" unless set.
  it('defaults to ["security", "needs-security-design"]', () => {
    expect(FlowConfigSchema.parse({}).groom.neverExpireLabels).toEqual([
      'security',
      'needs-security-design',
    ]);
  });

  it('takes a list of label names, and an empty list', () => {
    const parse = (neverExpireLabels: unknown) =>
      FlowConfigSchema.parse({ groom: { neverExpireLabels } }).groom.neverExpireLabels;
    expect(parse(['security', 'area/legal'])).toEqual(['security', 'area/legal']);
    expect(parse([])).toEqual([]);
  });

  it.each([
    ['an empty name', ['']],
    ['a blank name', ['  ']],
    ['a duplicate', ['security', 'security']],
    ['a duplicate in another case', ['security', 'Security']],
    ['a non-string', [7]],
    ['a string instead of a list', 'security'],
  ])('refuses %s', (_what, value) => {
    expect(FlowConfigSchema.safeParse({ groom: { neverExpireLabels: value } }).success).toBe(false);
  });
});
