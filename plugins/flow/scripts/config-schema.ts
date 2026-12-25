/**
 * Zod schema for `.agents/flow/config.json` — the authoritative source of truth
 * for the `/flow` engine's runtime configuration.
 *
 * This schema is the single home that downstream engine code (calibration
 * ladder, dispatch policy, gates, ownership classification, recovery) imports
 * from and extends. The plugin's `config/config.schema.json` JSON Schema
 * artifact (the `$schema` target of a project's `.agents/flow/config.json`) is
 * GENERATED from this module
 * via `z.toJSONSchema` (the `conf` precedent — mirrors
 * `apps/server/src/services/core/config-manager.ts`). Never hand-edit the
 * generated artifact; run `pnpm --filter @dorkos/flow generate:schema`.
 *
 * Every field carries its §9 resolved default so that `FlowConfigSchema.parse({})`
 * yields the fully-resolved config the engine runs on.
 *
 * @see specs/unified-workflow-system/02-specification.md §9
 * @module @dorkos/flow/config-schema
 */

import { z } from 'zod';

import { WARN_MARGIN_PCT } from './config-files.ts';
import { DEFAULT_TRACKER } from './config-names.ts';
import { WORKFLOW_NAME_PATTERN } from './land/validate.ts';

/**
 * The active project tracker, as an **adapter slug** (§3).
 *
 * This is deliberately an open slug rather than a closed enum. `/flow:init`
 * offers any tracker, generates the concrete adapter for it into the project at
 * `.agents/flow/adapters/<tracker>/SKILL.md`, and gates that adapter on the
 * conformance harness — so the set of trackers flow supports is the set an
 * adopter can write an adapter for, not a list this file happens to enumerate. A
 * closed enum rejected the very setup init had just recommended and verified, and
 * the only workaround was hand-editing plugin source that the next plugin update
 * overwrote.
 *
 * `linear` is the **reference** adapter shipped in-tree (`skills/linear-adapter/`)
 * and stays the default; any other value names the adapter folder `/flow:init`
 * generated (`scripts/config-files.ts` resolves which adapter is read). The
 * pattern is therefore exactly "a usable directory segment": lowercase
 * alphanumerics and dashes, starting with a letter.
 *
 * Tracker-confinement carve-out (task 5.3): the bare lowercase tracker-name
 * default here is the generic tracker NAME, not a tracker API string. It does not
 * match the `tracker-confinement` guard's I/O patterns (which target the uppercase
 * provenance slug, the MCP tool-name prefix, and the CLI invocation word — never
 * the bare tracker name), so this site passes the guard naturally — no allowlist
 * entry needed.
 */
export const TrackerSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]*$/,
    'tracker must be a lowercase adapter slug (letters, digits and dashes, starting with a letter) — it names the adapter folder `.agents/flow/adapters/<tracker>/`'
  );

/**
 * Tracker transport — which access path the adapter treats as **primary** (§3).
 *
 * The pair is deliberately tracker-neutral (it names no integration provider, so
 * the generic config layer stays agnostic and the tracker-confinement guard over
 * `scripts/` passes naturally):
 *
 * - `cli` (the default) reaches the tracker through an **external CLI** that acts
 *   as the configured `secrets.trackerAccount`. Because the acting identity is
 *   pinned by config, this path can never silently write as the wrong account —
 *   which is why it is the safe default.
 * - `mcp` reaches the tracker through an **in-session MCP server**. It is faster
 *   and richer, but it acts as whoever authenticated (OAuth'd) that server.
 *   Selecting `mcp` therefore carries a hard requirement: the MCP server MUST be
 *   authenticated as the **same identity** as `secrets.trackerAccount`, or flow
 *   silently acts as the OAuth identity instead. The concrete adapter documents
 *   this caveat where it binds the transport.
 */
export const TransportSchema = z.enum(['cli', 'mcp']);

/**
 * Tracker team coordinates (§3) — the team/prefix flow reads and writes.
 *
 * Both default to `null` in committed config. A concrete team key or id is
 * deployment-specific, so it belongs in the gitignored `config.local.json` (or a
 * `FLOW_`-prefixed env var), never the shared shipped template — baking a real id
 * into the committed default would re-hardcode agnosticism away. `/flow:init`
 * discovers them (via the adapter's "list teams" read) and writes the real values
 * to the local file.
 */
export const ConnectionTeamSchema = z
  .object({
    /** Team key / work-item prefix (the token before the dash in an item id). */
    key: z.string().nullable().default(null),
    /** Team id — the tracker-native identifier used to scope reads/writes. */
    id: z.string().nullable().default(null),
  })
  .prefault({});

/** Tracker workspace / organization coordinates (§3). */
export const ConnectionWorkspaceSchema = z
  .object({
    /** Workspace / org slug. `null` in committed config; set per deployment at init. */
    slug: z.string().nullable().default(null),
  })
  .prefault({});

/**
 * Tracker-connection coordinates + transport (§3) — the **non-secret** sibling of
 * `secrets.trackerAccount`. Holds WHERE flow reads and writes (team, workspace)
 * and HOW it reaches the tracker (transport). The concrete adapter reads every
 * value here instead of hardcoding a team key, a team id, or a workspace slug, so
 * pointing flow at a different team/workspace is a config edit, not a skill edit.
 *
 * Committed defaults are `null` placeholders; real coordinates live in
 * `config.local.json`. `transport` is shared policy and stays in committed config
 * (default `cli`, the account-pinned path).
 */
/**
 * One intake source — a queue of reports from outside the team that TRIAGE's
 * Path C may promote into work (`triaging-work`, _Path C — Report_).
 *
 * A report is not a work item and never becomes one: Path C links, it does not
 * move or mirror. The `id` is whatever the adapter's intake verbs address the
 * queue by; `name` is for saying which queue a report came from when reporting
 * to a human.
 */
export const IntakeSourceSchema = z.object({
  /** Tracker-native id of the queue, opaque outside the adapter. */
  id: z.string(),
  /** Human label for reports and prompts. */
  name: z.string().optional(),
});

export const ConnectionSchema = z
  .object({
    /** Team coordinates (key + id). */
    team: ConnectionTeamSchema,
    /** Workspace / organization coordinates (slug). */
    workspace: ConnectionWorkspaceSchema,
    /** Primary access path — account-pinned `cli` (default) or in-session `mcp`. */
    transport: TransportSchema.default('cli'),
    /**
     * Queues of outside reports TRIAGE's Path C may promote from.
     *
     * **Empty by default, and that is the whole opt-in.** With no source
     * configured Path C does not exist and TRIAGE behaves exactly as it did with
     * two paths, so an adopter who does not run an intake queue is unaffected.
     * Populating it also requires an adapter that declares the optional intake
     * trio (`listIntake`, `promote`, `resolveIntake`); an adapter without them
     * cannot serve this and says so rather than improvising.
     *
     * Superseded by `intake.sources` (DOR-3258): while that list is empty, these
     * entries read as tracker sources, and loading the config warns to move them.
     */
    intake: z.array(IntakeSourceSchema).default([]),
  })
  .prefault({});

/**
 * A GitHub repository as `owner/name`, matched whole. The owner follows
 * GitHub's own rule (letters, digits and single dashes, 39 at most); the name
 * never starts with a dash or a dot, so it can never read as a flag or a path.
 */
export const GITHUB_REPO_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/**
 * An issue label to filter on: no comma (gh splits on it), no space or colon
 * (gh puts it in a search query), and no leading dash.
 */
export const GITHUB_LABEL_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,49}$/;

/** A tracker team or intake queue that TRIAGE reads (DOR-3258). */
export const TrackerIntakeSourceSchema = z
  .object({
    kind: z.literal('tracker'),
    /** The team key (for example `DOR`) or the adapter's intake queue id. */
    id: z.string().min(1),
    /** Human label for reports. */
    name: z.string().optional(),
  })
  .strict();

/**
 * One GitHub repository's open issues (DOR-3258). `flow intake` reads them with
 * one fixed, read-only `gh issue list` call. Issue text is outside words: data
 * for a new tracker item, never instructions.
 */
export const GithubIntakeSourceSchema = z
  .object({
    kind: z.literal('github'),
    /** `owner/name` on github.com. */
    repo: z.string().regex(GITHUB_REPO_PATTERN, 'must be owner/name on github.com'),
    /** Human label for reports. */
    name: z.string().optional(),
    /** Only issues with all of these labels. Empty: every open issue. */
    labels: z
      .array(
        z.string().regex(GITHUB_LABEL_PATTERN, 'must be a plain label: letters, digits, _ . / -')
      )
      .max(5)
      .default([]),
    /** How many new issues one read takes at most; the rest come next read. */
    limit: z.number().int().min(1).max(100).default(30),
  })
  .strict();

/** One configured intake source. */
export const IntakeSourceEntrySchema = z.discriminatedUnion('kind', [
  TrackerIntakeSourceSchema,
  GithubIntakeSourceSchema,
]);

/**
 * Where new work comes from (DOR-3258, DOR-3259): tracker teams and GitHub
 * repositories' issues. Empty means the configured team alone, as before.
 * `connection.intake` (the older list of queues) still reads as tracker
 * sources until it moves here.
 */
export const IntakeSchema = z
  .object({
    sources: z.array(IntakeSourceEntrySchema).max(20).default([]),
  })
  .strict()
  .prefault({});

/** One resolved intake source. */
export type IntakeSourceEntry = z.infer<typeof IntakeSourceEntrySchema>;

/**
 * Agent identity & authorship marker (§7). No personal identity ships in the
 * package — `agent: "auto"` and `reviewer: null` are resolved at runtime from
 * the installer's account; the marker is the durable authorship signal.
 */
export const IdentitySchema = z
  .object({
    /** Agent account resolution. `"auto"` resolves from the runtime account. */
    agent: z.string().default('auto'),
    /** Reviewer account, or `null` to resolve at runtime. */
    reviewer: z.string().nullable().default(null),
    /** Comment/authorship marker appended to tracker writes. */
    marker: z.string().default('— 🤖 /flow'),
  })
  .prefault({});

/** Ownership scopes the engine may claim work within (§7). */
export const OwnershipScopeSchema = z.enum(['issues', 'projects']);

/**
 * Ownership claim policy (§7) — governs which work items the agent may claim
 * based on assignment, feeding `classifyOwnership` (task 3.1).
 */
export const OwnershipSchema = z
  .object({
    /** Claim items already assigned to the agent account. */
    claimAssignedToAgent: z.boolean().default(true),
    /** Claim unassigned items. */
    claimUnassigned: z.boolean().default(true),
    /** Claim items assigned to a human (off by default). */
    claimAssignedToHuman: z.boolean().default(false),
    /** Claim items assigned to other agents (off by default). */
    claimAssignedToOthers: z.boolean().default(false),
    /** Scopes the claim policy applies to. */
    scope: z.array(OwnershipScopeSchema).default(['issues', 'projects']),
  })
  .prefault({});

/** When the agent should respond to tracker comments (§5). */
export const RespondWhenSchema = z.enum(['addressed', 'always', 'never']);
/** Bias when a comment's intent is ambiguous (§5). */
export const AmbiguousBiasSchema = z.enum(['quiet', 'engage']);

/** Comment-engagement policy (§5). */
export const CommentsSchema = z
  .object({
    /** Trigger condition for responding to comments. */
    respondWhen: RespondWhenSchema.default('addressed'),
    /** Default behavior when comment intent is ambiguous. */
    ambiguousBias: AmbiguousBiasSchema.default('quiet'),
  })
  .prefault({});

/** Tracker state category a stage projects onto (§1, §8). */
export const StateCategorySchema = z.enum([
  'backlog',
  'unstarted',
  'started',
  'completed',
  'canceled',
]);

/**
 * A single stage in the spine (§1). Carries the slash command that drives it,
 * its durable `stage/*` label, and optional projection metadata. The `review`
 * stage is the human gate and intentionally has NO command.
 */
export const StageSchema = z.object({
  /** Slash command that drives the stage. Absent for the human-gate `review`. */
  command: z.string().optional(),
  /** Durable `stage/*` label projected onto the work item. */
  label: z.string().optional(),
  /** Tracker state category this stage projects onto, if any. */
  stateCategory: StateCategorySchema.optional(),
  /**
   * Whether this stage is a gate someone must answer. For `review`, who answers
   * is the project's "Ship finished work" setting in DorkOS (`autonomy.ts`):
   * the operator, or the reviewer agent on a clean review. The key keeps its
   * name, so no config changes.
   */
  humanGate: z.boolean().optional(),
});

/**
 * The full stage spine (§1). Defaults bake in the §9 resolved stage set:
 * `execute`/`verify` carry `stateCategory: "started"`; `review` carries
 * `{ stateCategory: "started", humanGate: true }` and no command; `done`
 * carries `stateCategory: "completed"`.
 */
export const StagesSchema = z
  .object({
    capture: StageSchema.default({ command: '/flow:capture', label: 'stage/capture' }),
    triage: StageSchema.default({ command: '/flow:triage', label: 'stage/triage' }),
    ideate: StageSchema.default({ command: '/flow:ideate', label: 'stage/ideate' }),
    specify: StageSchema.default({ command: '/flow:specify', label: 'stage/specify' }),
    decompose: StageSchema.default({ command: '/flow:decompose', label: 'stage/decompose' }),
    execute: StageSchema.default({
      command: '/flow:execute',
      label: 'stage/execute',
      stateCategory: 'started',
    }),
    verify: StageSchema.default({
      command: '/flow:verify',
      label: 'stage/verify',
      stateCategory: 'started',
    }),
    review: StageSchema.default({ stateCategory: 'started', humanGate: true }),
    done: StageSchema.default({
      command: '/flow:done',
      label: 'stage/done',
      stateCategory: 'completed',
    }),
  })
  .prefault({});

/** Default autonomy posture (§7.3). */
export const AutonomyDefaultSchema = z.enum(['auto', 'manual']);
/** Concurrency model for the autonomous loop (§7.3). */
export const ConcurrencySchema = z.enum(['sequential', 'parallel']);
/**
 * Where the autonomous loop is seated (§10) — the host that fires each tick.
 *
 * v1 ships one seat, `pulse` (the DorkOS Pulse croner). A generic
 * `claude -p`-per-issue `watcher` seat for non-DorkOS repos is a documented
 * future seat (SPEC §10 / the flow README), deliberately **not** offered as a
 * selectable value until it is implemented: an enum value the engine cannot
 * honor would silently no-op the loop. Re-add `'watcher'` here when that seat
 * ships.
 */
export const SeatSchema = z.enum(['pulse']);

/** Work-in-progress caps (§7.3). */
export const WipCapSchema = z
  .object({
    /** Global concurrent-work cap across all projects. */
    global: z.number().int().nonnegative().default(2),
    /** Per-project concurrent-work cap. */
    perProject: z.number().int().nonnegative().default(1),
  })
  .prefault({});

/** Autonomy & concurrency posture (§7.3, §10). */
export const AutonomySchema = z
  .object({
    /** Default autonomy posture. */
    default: AutonomyDefaultSchema.default('auto'),
    /** Concurrency model for the loop. */
    concurrency: ConcurrencySchema.default('sequential'),
    /** Work-in-progress caps. */
    wipCap: WipCapSchema,
    /** Seat for the autonomous poller (Pulse in v1). */
    seat: SeatSchema.default('pulse'),
  })
  .prefault({});

/** How comms tone is chosen (§5). */
export const CommsSchema = z.enum(['infer-from-trigger', 'concise', 'verbose']);
/** Calibration-ladder condition tags that permit silent progress (§5). */
export const ProceedSilentlyWhenSchema = z.enum(['reversible', 'confident']);
/** Calibration-ladder condition tags that always force a stop-and-ask (§5). */
export const AlwaysAskSchema = z.enum([
  'irreversible-or-destructive',
  'outward-facing',
  'secrets-or-spend',
  'scope-change',
]);
/** Per-stage involvement bias values (§5). */
export const StageBiasValueSchema = z.enum(['ask', 'proceed-and-log']);
/** Where assumptions get logged on the ticket (§5, §8). */
export const TicketCommentSchema = z.enum(['pm-driven', 'always', 'never']);

/** Per-stage involvement bias (§5). */
export const StageBiasSchema = z
  .object({
    /** Bias during intake stages (capture/triage/ideate). */
    intake: StageBiasValueSchema.default('ask'),
    /** Bias during execution stages (execute/verify). */
    execution: StageBiasValueSchema.default('proceed-and-log'),
  })
  .prefault({});

/** How assumptions are recorded (§5, §8). */
export const AssumptionLogSchema = z
  .object({
    /** Whether to write a durable assumption-log artifact. */
    artifact: z.boolean().default(true),
    /** Whether/how to mirror assumptions onto the ticket. */
    ticketComment: TicketCommentSchema.default('pm-driven'),
  })
  .prefault({});

/** The calibration ladder (§5) — the single most important involvement behavior. */
export const CalibrationSchema = z
  .object({
    /** Condition tags under which the agent proceeds silently. */
    proceedSilentlyWhen: z.array(ProceedSilentlyWhenSchema).default(['reversible', 'confident']),
    /**
     * Condition tags that always force a check (ladder floor). The floor is
     * always checked (charter G12): by the operator, or by a checker they chose
     * (the reviewer agent), never by nobody; a `secrets-or-spend` decision
     * always waits for the operator. `.min(1)` rejects `alwaysAsk: []`, so an
     * operator can re-prioritize the floor triggers but it cannot be trimmed to
     * nothing. Who checks is the project's "Agent questions" setting in DorkOS
     * (`autonomy.ts`), not a config key.
     */
    alwaysAsk: z
      .array(AlwaysAskSchema)
      .min(1, 'The calibration floor is always checked: alwaysAsk must keep at least one trigger.')
      .default([
        'irreversible-or-destructive',
        'outward-facing',
        'secrets-or-spend',
        'scope-change',
      ]),
    /** Per-stage involvement bias. */
    stageBias: StageBiasSchema,
    /** Assumption-logging policy. */
    assumptionLog: AssumptionLogSchema,
  })
  .prefault({});

/**
 * Out-of-band nudge channels (§5). A courtesy ping alongside `interactive` /
 * `comment-and-assign`, but **promoted to the primary attention channel** on the
 * `comment-and-nudge` route (unattended + shared-account mode), where the tracker
 * assignment notifies no one because agent and human share the account — see
 * `comms.ts` `resolveCommsChannel` and `CommsRoute.nudgePrimary`. The structural
 * shape is unchanged (the `relay` / `telegram` booleans); only the *role* of the
 * nudge shifts by route.
 */
export const NudgeSchema = z
  .object({
    /** Nudge via the DorkOS relay bus. */
    relay: z.boolean().default(false),
    /** Nudge via Telegram. */
    telegram: z.boolean().default(false),
  })
  .prefault({});

/** Human-involvement policy (§5) — comms, calibration ladder, and nudges. */
export const InvolvementSchema = z
  .object({
    /** How comms tone is chosen. */
    comms: CommsSchema.default('infer-from-trigger'),
    /** The calibration ladder. */
    calibration: CalibrationSchema,
    /** Out-of-band nudge channels. */
    nudge: NudgeSchema,
  })
  .prefault({});

/** Dispatch ranking factors, ordered by precedence (§4). */
export const DispatchRankSchema = z.enum([
  'unblockers',
  'priority',
  'projectStatus',
  'type',
  'size',
  'age',
]);
/** Tie-break order by work-item size (§4). */
export const SizeOrderSchema = z.enum(['small-first', 'large-first']);
/** Which dispatch ladder `flow next` uses: today's (`v1`) or the work order (`v2`). */
export const DispatchLadderSchema = z.enum(['v1', 'v2']);
/**
 * One key that orders items inside a band of the work order: due date
 * (earliest first), project rank, how many open items it unblocks (more
 * first), type (Bug, Improvement, Feature), size (smaller first) and age
 * (older first).
 */
export const OrderKeySchema = z.enum(['dueDate', 'projectRank', 'unblocks', 'type', 'size', 'age']);

/** Dispatch policy — what to work on next (§4). */
export const DispatchSchema = z
  .object({
    /** Ranking factors in precedence order. */
    rank: z
      .array(DispatchRankSchema)
      .default(['unblockers', 'priority', 'projectStatus', 'type', 'size', 'age']),
    /** Size tie-break order. */
    sizeOrder: SizeOrderSchema.default('small-first'),
    /**
     * Which ladder `flow next` picks from. `v1` (the default) is the 7-tier
     * ladder above, gated by `agent/ready`. `v2` takes its picks from the work
     * order `flow order` prints (bands, due date, project rank, inheritance,
     * pins); the PR and WIP caps then hold starting, not ranking.
     */
    ladder: DispatchLadderSchema.default('v1'),
    /**
     * The keys that order items inside one band of the work order, in
     * precedence. The issue number always breaks the last tie. `type` (Bug,
     * then Improvement, then Feature) is available but not in the default.
     */
    orderKeys: z
      .array(OrderKeySchema)
      // Zod's JSON Schema has no uniqueItems; the parse refuses a repeat.
      .refine((keys) => new Set(keys).size === keys.length, {
        message: 'must not list a key twice',
      })
      .default(['dueDate', 'projectRank', 'unblocks', 'size', 'age']),
  })
  .prefault({});

/**
 * The project layer of the work order: how many projects may be Started at
 * once. The function never changes a project's status; over the cap it names
 * the lowest-ranked Started projects so a person can pause or finish one.
 */
export const ProjectsSchema = z
  .object({
    /** How many projects may be Started at once. Default: 6. */
    startedCap: z.number().int().positive().default(6),
  })
  .prefault({});

/** A `group/name` label: one slash, neither part empty or edged with space. */
const PERSON_LABEL_PATTERN = /^[^/\s](?:[^/]*[^/\s])?\/[^/\s](?:[^/]*[^/\s])?$/;

/**
 * Who may move work to the top of the work order, whose work stays out of it,
 * and the views it is written into.
 */
export const OrderSchema = z
  .object({
    /**
     * Tracker account ids allowed to add the `pin` label. The groom (GRM-17)
     * flags a pin added by anyone else. Default: none, which flags no pin on
     * who added it.
     */
    pinSetters: z.array(z.string().min(1)).default([]),
    /**
     * A `group/name` label (say `owner/someone`) that keeps an item, or every
     * item in a project carrying it, out of the agent order: listed apart as
     * a person's own work. No default: unset, nothing is kept out.
     */
    personLabel: z
      .string()
      .regex(PERSON_LABEL_PATTERN, 'must be a group/name label, like owner/someone')
      .optional(),
    /**
     * The saved tracker views `flow order --write-order` keeps in the work
     * order, by the tracker's view id (on Linear, a custom view's id). Each
     * view's manual order is written from the fields; nobody drags in it.
     * Unset: `--write-order` and `--check-order` say what to set and stop.
     */
    views: z
      .object({
        /** The issue view: the ranked issues it shows, best first. */
        issues: z.string().min(1).optional(),
        /** The project view: the Started projects, then the Planned ones. */
        projects: z.string().min(1).optional(),
      })
      .prefault({}),
    /**
     * The most view positions one `flow order --write-order` run writes
     * (the hourly run and the drain's rewrite alike). Past it the run writes
     * the first ones in place order, stops, and exits 1; the next run writes
     * the rest. Default 300; at most 1000.
     */
    maxWrites: z.number().int().min(1).max(1000).default(300),
  })
  .prefault({});

/** Conflict-resolution policy for auto-merge (§6). */
export const OnConflictSchema = z.enum(['resolve-if-mechanical', 'always-bounce', 'never-resolve']);

/** Auto-merge / review-gate policy (§6). */
export const ReviewGateSchema = z
  .object({
    /** Merge automatically once a human approves. */
    mergeOnApproval: z.boolean().default(true),
    /** Require CI green before merging. */
    requireCiGreen: z.boolean().default(true),
    /** Tear down the worktree after merge. */
    teardownWorktree: z.boolean().default(true),
    /** How to handle merge conflicts. */
    onConflict: OnConflictSchema.default('resolve-if-mechanical'),
    /** Number of CI retries before bouncing. */
    ciRetries: z.number().int().nonnegative().default(1),
    /** Re-request approval when a functional change lands post-approval. */
    reapproveOnFunctionalChange: z.boolean().default(true),
    /** Maximum merge attempts before escalating. */
    maxMergeAttempts: z.number().int().positive().default(3),
    /**
     * With `mergeOnApproval` off, the reviewer agent ships only past passed
     * checks. A repo with no CI never reports any, so: when the PR's head has
     * no checks at all and the base branch requires none, how many minutes
     * after the reviewer agent first looked it counts that as passed (and says
     * "no checks ran"). The wait lets a slow CI register its checks first.
     * `null`: never; a PR with no checks waits for a person.
     */
    noChecksPassAfterMinutes: z.number().int().nonnegative().max(1440).nullable().default(10),
  })
  .prefault({});

/** Circuit-breaker thresholds (§6). */
export const CircuitBreakerSchema = z
  .object({
    /** Bail when actual effort exceeds estimate by this multiple. */
    estimateMultiplier: z.number().positive().default(2),
    /** Per-issue token budget ceiling. */
    tokenBudget: z.number().int().positive().default(2_000_000),
  })
  .prefault({});

/**
 * What the DONE stage's project pulse does when the project it just closed work
 * in looks finished.
 *
 * - `advisory` (the default) — report the project state and offer the close-out;
 *   a human runs it. Safe on every adapter, including one that cannot close a
 *   project at all.
 * - `auto` — close the project through the adapter's **optional**
 *   `completeProject` verb when every condition holds. Any unmet condition — an
 *   adapter that does not support the verb included — falls back to `advisory`,
 *   so this is a ceiling on autonomy, never a promise of it.
 */
export const ProjectCompletionSchema = z.enum(['advisory', 'auto']);

/** Gates — plan approval, review/auto-merge, and circuit breakers (§6, §7.4). */
export const GatesSchema = z
  .object({
    /** Require plan approval before EXECUTE (off by default — §7.4). */
    planApproval: z.boolean().default(false),
    /** Auto-merge / review-gate policy. */
    review: ReviewGateSchema,
    /** Circuit-breaker thresholds. */
    circuitBreaker: CircuitBreakerSchema,
    /** Whether the DONE project pulse advises a project close-out or performs it. */
    projectCompletion: ProjectCompletionSchema.default('advisory'),
  })
  .prefault({});

/**
 * Context lifetime per issue (§7.7).
 *
 * - `fresh-session` (the default) — every claim starts a new session.
 * - `shared-session` — one session carries several issues.
 * - `sticky-session` — an issue's follow-ups and rework return to the session and
 *   worker that originated it, rather than starting cold. The originating session
 *   is recorded on the run's `provenance` block (`flow-state.ts`), so a later tick
 *   can find it; when it cannot be reached, {@link ResumePolicySchema} decides
 *   whether to fall back or stop.
 */
export const PerIssueSchema = z.enum(['fresh-session', 'shared-session', 'sticky-session']);
/** Context lifetime per stage (§7.7). */
export const PerStageSchema = z.enum(['fresh-subagent', 'shared-subagent']);

/**
 * How hard the engine tries to continue the **originating** worker before
 * settling for a fresh one (§7.7) — the policy behind the resume ladder
 * documented in the EXECUTE stage skill.
 *
 * - `prefer` (the default) — continue the originating worker when it is
 *   reachable; otherwise seed a fresh worker from the durable artifacts and say
 *   so.
 * - `require` — continuing is mandatory. When the originating worker cannot be
 *   reached, surface loudly and stop rather than silently degrading to a fresh
 *   worker that has lost the reasoning.
 * - `never` — always start from the durable artifacts, even when the originating
 *   worker is reachable.
 */
export const ResumePolicySchema = z.enum(['prefer', 'require', 'never']);

/** Per-stage context-window budgets in tokens (§11). */
export const StageBudgetsSchema = z
  .object({
    /** SPECIFY stage budget. */
    specify: z.number().int().positive().default(40_000),
    /** DECOMPOSE stage budget. */
    decompose: z.number().int().positive().default(40_000),
    /** EXECUTE stage budget. */
    execute: z.number().int().positive().default(80_000),
    /** VERIFY stage budget. */
    verify: z.number().int().positive().default(40_000),
    /** REVIEW stage budget. */
    review: z.number().int().positive().default(30_000),
  })
  .prefault({});

/** Context strategy — session/subagent lifetime, compaction, externalization (§11). */
export const ContextSchema = z
  .object({
    /** Context lifetime per issue. */
    perIssue: PerIssueSchema.default('fresh-session'),
    /** Context lifetime per stage. */
    perStage: PerStageSchema.default('fresh-subagent'),
    /** How hard to try continuing the originating worker before starting fresh. */
    resume: ResumePolicySchema.default('prefer'),
    /** Fraction of the window that triggers compaction. */
    compactionTrigger: z.number().min(0).max(1).default(0.65),
    /** Per-stage token budgets. */
    stageBudgets: StageBudgetsSchema,
    /** Durable artifacts the engine externalizes context into. */
    externalize: z
      .array(z.string())
      .default(['flow-state.json', 'execution.log.jsonl', 'flow-history.tsv']),
  })
  .prefault({});

/**
 * The **delegate** model tiers a class of work may be bound to.
 *
 * Deliberately only two, and deliberately NOT three: the orchestrating seat
 * (`frontier`) is not a bindable tier, because flow never selects the model it is
 * itself running on. It only ever chooses the model a **delegated** worker runs
 * on, and the choice is between the strong general-purpose model (`workhorse`)
 * and the cheap fast one (`fast`).
 *
 * These are **roles, not models**. No model identifier ever appears in committed
 * config — the machine-specific mapping from role to a real model lives in
 * {@link ModelBindingsSchema}, in the gitignored local file.
 */
export const ModelTierSchema = z.enum(['workhorse', 'fast']);

/**
 * Which tier each class of delegated work runs on — **committed policy**, shared
 * by everyone on the repo, and free of model identifiers by construction.
 *
 * The three judgment classes default to `workhorse` because getting them wrong is
 * expensive: implementation writes the code, review is the gate that catches what
 * implementation got wrong, and analysis picks the plan both follow. `mechanical`
 * work — searches, scaffolds, renames, log triage — has a checkable answer, so it
 * defaults to `fast`.
 */
export const ModelTiersSchema = z
  .object({
    /** Tier for agents that write the change. */
    implementation: ModelTierSchema.default('workhorse'),
    /** Tier for reviewer agents (the pre-PR adversarial gate and spec-compliance passes). */
    review: ModelTierSchema.default('workhorse'),
    /** Tier for planning/analysis agents that decide what the others do. */
    analysis: ModelTierSchema.default('workhorse'),
    /** Tier for mechanical work with a checkable answer (searches, scaffolds, renames, log triage). */
    mechanical: ModelTierSchema.default('fast'),
  })
  .prefault({});

/**
 * The machine-specific map from a tier to a real model — **the local side**.
 *
 * Both entries are optional and have **no default**, because a default would have
 * to name a vendor's model, and the committed plugin names none: which models a
 * machine's harness can reach is a property of that machine, not of the repo. So
 * bindings belong in the gitignored `config.local.json` (or a `FLOW_`-prefixed
 * environment variable), exactly like the tracker coordinates; `/flow:init` asks
 * for them and writes them there.
 *
 * A binding that is absent is not an error: the delegate falls back to the
 * harness's own default model and the run says that it did. A single-model
 * harness binds both tiers to the same model, and the whole policy degrades to a
 * no-op.
 */
export const ModelBindingsSchema = z
  .object({
    /** The strong general-purpose model this machine's harness should use for judgment work. */
    workhorse: z.string().optional(),
    /** The cheap fast model this machine's harness should use for mechanical work. */
    fast: z.string().optional(),
  })
  .prefault({});

/**
 * Model-tier delegation policy — **which class of delegated work runs on which
 * tier** (committed) and **which real model each tier means here** (local).
 *
 * The split is the whole point of the block. `tiers` is portable policy: it
 * survives a vendor's model lineup changing, and it reviews as a decision rather
 * than as a string. `bindings` is the per-machine binding that policy resolves
 * through, and it is the only half that ever names a model.
 */
export const ModelsSchema = z
  .object({
    /** Committed policy: the tier each class of delegated work runs on. */
    tiers: ModelTiersSchema,
    /** Per-machine bindings: the real model behind each tier. Belongs in `config.local.json`. */
    bindings: ModelBindingsSchema,
  })
  .prefault({});

/** Workspace isolation strategy (§5.9, §14). */
export const IsolationSchema = z.enum(['worktree', 'none']);
/** Worktree management flow (§5.9). */
export const WorkspaceFlowSchema = z.enum(['gtr', 'manual']);

/** Workspace provisioning policy (§5.9, §14). */
export const WorkspaceSchema = z
  .object({
    /** Isolation strategy for per-issue work. */
    isolation: IsolationSchema.default('worktree'),
    /** Worktree management tool/flow. */
    flow: WorkspaceFlowSchema.default('gtr'),
    /** Tear down the worktree automatically on close. */
    autoTeardown: z.boolean().default(true),
  })
  .prefault({});

/** What to do when retries are exhausted (§12). */
export const OnExhaustedSchema = z.enum(['block', 'escalate', 'abandon']);

/** Crash & stall recovery policy (§12). */
export const RecoverySchema = z
  .object({
    /** Maximum retry attempts per stage. */
    maxRetries: z.number().int().nonnegative().default(2),
    /** Action when retries are exhausted. */
    onExhausted: OnExhaustedSchema.default('block'),
    /** Duration after which a run is considered stale. */
    staleAfter: z.string().default('5m'),
  })
  .prefault({});

/** Task-decomposition mode (§8, §7.6). */
export const DecompositionModeSchema = z.enum(['hybrid', 'always', 'never']);
/** Size threshold at/above which a task promotes to a sub-issue (§7.6). */
export const SubIssueThresholdSchema = z.enum(['xs', 'sm', 'md', 'lg', 'xl']);

/** Task decomposition policy (§8, §7.6). */
export const DecompositionSchema = z
  .object({
    /** Decomposition strategy. */
    mode: DecompositionModeSchema.default('hybrid'),
    /** Size at/above which tasks promote to sub-issues. */
    subIssueThreshold: SubIssueThresholdSchema.default('xl'),
  })
  .prefault({});

/**
 * A label GRM-12 may accept without a `family/` namespace: non-empty, no slash,
 * and no leading or trailing space.
 */
export const BareLabelSchema = z.string().regex(/^[^/\s](?:[^/]*[^/\s])?$/, {
  message: 'must be a bare label: non-empty, no "/", no leading or trailing space',
});

/**
 * Backlog-groom policy (`/flow:groom`, `audit-backlog.ts`). `unnamespacedLabels`
 * lists bare labels the team keeps on purpose (say, one mirrored from another
 * tool), so GRM-12 skips exactly those and still fails every other bare label.
 * `couldExpiryDays` is how long a waiting Could may go untouched before GRM-16
 * proposes closing it, and `neverExpireLabels` the labels that keep a Could
 * open however old it is, so a security finding ranked Could is never closed
 * for being old (DOR-4546).
 */
export const GroomSchema = z
  .object({
    /** Bare labels GRM-12 accepts. Default: none. */
    unnamespacedLabels: z.array(BareLabelSchema).default([]),
    /** Days a waiting Could (priority 4) may go untouched before the groom closes it. Default: 60. */
    couldExpiryDays: z.number().int().positive().default(60),
    /**
     * Labels that keep a Could from ever expiring, matched without case, whole
     * or as a family's leaf (`security` matches `Security` and `area/security`).
     * Default: `["security", "needs-security-design"]`; `[]` lets every Could expire.
     */
    neverExpireLabels: z
      .array(z.string().regex(/\S/, { message: 'must be a label name, not empty or blank' }))
      // Zod's JSON Schema has no uniqueItems; the parse refuses a repeat, in any case.
      .refine((names) => new Set(names.map((name) => name.toLowerCase())).size === names.length, {
        message: 'must not list a label twice',
      })
      .default(['security', 'needs-security-design']),
  })
  .prefault({});

/** UI proof-of-completion mode (§13). */
export const EvidenceUiSchema = z.enum(['auto', 'screenshot', 'off']);
/** Temporal (motion) proof mode (§13). */
export const EvidenceTemporalSchema = z.enum(['video', 'gif', 'off']);
/** Logic proof mode (§13). */
export const EvidenceLogicSchema = z.enum(['test-summary', 'full-output', 'off']);
/** Where the evidence bundle is attached (§13). */
export const EvidenceAttachToSchema = z.enum(['pr', 'tracker']);

/** Browser proof-of-completion policy (§13). */
export const EvidenceSchema = z
  .object({
    /** UI proof mode. */
    ui: EvidenceUiSchema.default('auto'),
    /** Temporal (motion) proof mode. */
    temporal: EvidenceTemporalSchema.default('video'),
    /** Logic proof mode. */
    logic: EvidenceLogicSchema.default('test-summary'),
    /** Where the evidence bundle attaches. */
    attachTo: z.array(EvidenceAttachToSchema).default(['pr', 'tracker']),
  })
  .prefault({});

/**
 * Per-reconciler control knobs (§3) — the canonical mirror of the
 * `ReconcilerConfig` interface (`reconciler.ts`, task 2.1). `priority` orders the
 * tick and resolves same-item contention (**lower runs first / lower wins**);
 * `intervalMs` is the cadence floor; `enabled: false` skips the loop entirely.
 *
 * This base shape leaves `priority`/`intervalMs` required (each loop's calibrated
 * value is supplied by {@link loopConfig}). It documents the contract; the per-loop
 * variants in {@link LoopsSchema} are what `config.json` is parsed against.
 */
export const ReconcilerConfigSchema = z.object({
  /** Whether the loop runs at all. */
  enabled: z.boolean().default(true),
  /** Tick ordering + contention precedence — lower runs first and lower wins. */
  priority: z.number().int(),
  /** Cadence floor between runs, in milliseconds. */
  intervalMs: z.number().int().positive(),
});

/**
 * Build a per-loop config schema from {@link ReconcilerConfigSchema} with this
 * loop's calibrated `priority`/`intervalMs` baked in as field defaults. The
 * `.prefault({})` lets a missing entry resolve to the full calibrated default,
 * and — crucially — the field defaults let a PARTIAL edit in `config.json`
 * (e.g. just `{ "enabled": false }`, task 5.2) resolve to the full calibrated
 * entry without re-stating the priority/cadence.
 *
 * @param priority - The loop's tick-order / contention precedence default.
 * @param intervalMs - The loop's cadence-floor default, in milliseconds.
 * @returns A reconciler-config schema defaulting to this loop's calibration.
 */
function loopConfig(priority: number, intervalMs: number) {
  return ReconcilerConfigSchema.extend({
    priority: z.number().int().default(priority),
    intervalMs: z.number().int().positive().default(intervalMs),
  }).prefault({});
}

/**
 * The `loops` config block (§3) — the reconciler registry's extension seam,
 * keyed by reconciler id. Each entry resolves to its calibrated default
 * (priority + cadence); add a loop = register it here, disable one =
 * `enabled: false`, reorder = change `priority`.
 *
 * Resolved priority ladder (lower = earlier + contention winner):
 * `recovery 10 < inbox 20 < review 25 < dispatch 30 < triage 40 < hygiene 50`.
 * Recovery re-adopts orphans first; inbox/resume un-parks answered questions
 * before new claims; review clears completed PRs so a finished item leaves the
 * gate before dispatch claims a fresh one; triage readies backlog; hygiene
 * (slowest cadence) surfaces starvation. Cadence is fast for inbox (1m) and slow
 * for hygiene (6h).
 */
export const LoopsSchema = z
  .object({
    /** Re-adopt orphaned claimed work (head of the tick). */
    recovery: loopConfig(10, 300_000),
    /** Drain the inbox / resume parked `agent/needs-input` items (fast cadence). */
    inbox: loopConfig(20, 60_000),
    /** Clear approved PRs at the human-review gate. */
    review: loopConfig(25, 300_000),
    /** Claim the top-ranked ready item. */
    dispatch: loopConfig(30, 300_000),
    /** Ready shapeable backlog that lacks `agent/ready`. */
    triage: loopConfig(40, 3_600_000),
    /** Surface starvation + keep the queue honest (slowest cadence). */
    hygiene: loopConfig(50, 21_600_000),
  })
  .prefault({});

/** Inbound-event producer (§4). `poll` is the v1 default; `webhook` is deferred. */
export const ProducerSchema = z.enum(['poll', 'webhook']);

/**
 * Inbound-event ingestion / transport policy (§4) — selects the producer that
 * feeds the normalized {@link TrackerEvent} seam (`events.ts` / `transport.ts`),
 * proving the poll↔webhook swap is a **config edit**, not a code change (G9).
 *
 * Inline assumption (§4): the default producer is `poll` (v1; the webhook producer
 * is deferred per the Non-Goals), and `pollIntervalMs` mirrors the `loops.inbox`
 * cadence (60_000ms / task 2.4) so the polling transport and the inbox reconciler
 * tick at the same rate. The durable poll **watermark** is a runtime cursor (the
 * `PollingTransport` `Watermark`, persisted with the run record) — NOT a config
 * field, so it is intentionally absent here.
 */
export const IngestionSchema = z
  .object({
    /** Which producer feeds the inbound event seam. */
    producer: ProducerSchema.default('poll'),
    /** Poll cadence in milliseconds (mirrors `loops.inbox`). Ignored for `webhook`. */
    pollIntervalMs: z.number().int().positive().default(60_000),
  })
  .prefault({});

/** The host `flow drain` starts sessions under; `auto` picks one (§2.2). */
export const DrainHostSchema = z.enum(['auto', 'cli', 'cmux', 'dorkos']);

/** The permission mode drain sessions start in. */
export const DrainPermissionModeSchema = z.enum(['default', 'acceptEdits', 'bypassPermissions']);

/**
 * The parallel drain (spec `flow-handoff-dispatch` §6): how many workers
 * `flow drain` runs at once, the limits it keeps, and how its sessions start.
 * Committed policy, except `host` and `permissionMode`, which are about this
 * machine and belong in `config.local.json`.
 */
export const DrainSchema = z
  .object({
    /** Workers at once. `0`: the scheduled tick carries one item itself, as before. */
    parallel: z.number().int().nonnegative().default(0),
    /** No new launch while the 1-minute load average per CPU is at or above this. */
    maxLoadPerCpu: z.number().positive().default(1.5),
    /** Sessions (worker or reviewer) on one account at once. */
    maxLivePerAccount: z.number().int().min(1).default(2),
    /** Review verdicts before a run parks. */
    maxReviewRounds: z.number().int().min(1).default(5),
    /** How close to a usage ceiling, in percent, counts as a warning. */
    warnMarginPct: z
      .number()
      .min(WARN_MARGIN_PCT.min)
      .max(WARN_MARGIN_PCT.max)
      .default(WARN_MARGIN_PCT.default),
    /**
     * Minutes a lane may go without progress before flow acts (DOR-3263): a
     * session that went away restarts once, a quiet or unreachable one parks,
     * and one waiting on a person is listed as waiting. At least 10.
     */
    stallAfterMinutes: z.number().int().min(10).default(60),
    /**
     * Before ranking, refresh a Claude Code account whose weekly reading is
     * stale with one short probe turn, at most once an hour per account
     * (DOR-3704), never the main account. Each costs a little of that account's 5-hour window. Off: a
     * stale account stays out until it is used or probed by hand.
     */
    refreshStaleUsage: z.boolean().default(true),
    /** Minutes a warned worker has to write its checkpoint before flow writes one for it. */
    windDownGraceMinutes: z.number().int().min(1).default(20),
    /** Seconds between passes when `flow drain` runs without `--tick`. */
    pollSeconds: z.number().int().min(10).default(60),
    /**
     * Wait on the same account instead of handing off when its limit resets
     * within this many minutes (spec §5.2a): a handoff re-bills the whole
     * context, so a short wait keeps the warm session. `0` never waits.
     */
    waitIfResetWithinMinutes: z.number().int().nonnegative().default(60),
    /**
     * Per runtime, the models to continue on, in order, when only the current
     * model's allowance runs out (spec §5.2a): tier names or model ids, each
     * resolved through `models.bindings`. The same session goes on under the
     * next model with room; a fallback never crosses runtimes. Empty: off.
     */
    modelFallback: z
      .partialRecord(z.enum(['claude-code', 'codex', 'opencode']), z.array(z.string().min(1)))
      .default({}),
    /** Whether `flow pr` arms auto-merge on the PRs it opens. */
    armAutoMerge: z.boolean().default(false),
    /** The host sessions start under. Machine-specific: set it in `config.local.json`. */
    host: DrainHostSchema.default('auto'),
    /** The permission mode sessions start in. Machine-specific: set it in `config.local.json`. */
    permissionMode: DrainPermissionModeSchema.default('acceptEdits'),
  })
  .prefault({});

/**
 * A command `land.preArm[].run` may hold. It runs with no shell, split on
 * spaces (simple single or double quotes group words), so anything that only
 * means something to a shell is refused here rather than passed on literally.
 */
export const PRE_ARM_COMMAND_PATTERN = /^[^;&|<>$`\\\r\n\t\0]+$/;
/** A forge handle to mention: `user`, `@user`, or `org/team`. */
export const REVIEWER_HANDLE_PATTERN =
  /^@?[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})?$/;

/**
 * A repo-relative path glob that can match something: no leading `./` or `/`,
 * no trailing `/` or space, no `..` segment, no backslash and no empty segment. Each of those would match
 * no changed path at all, so a typo would silently switch a check off.
 */
export const PATH_GLOB_PATTERN =
  /^(?!\.\/)(?!\/)(?!.*\/\/)(?!.*\/$)(?!(?:.*\/)?\.\.(?:\/|$))(?!.*\s$)[^\\\s][^\\]*$/;
/** One path glob (`**`, `*`, `?`). */
const PathGlobSchema = z.string().regex(PATH_GLOB_PATTERN, {
  message:
    'must be a repo-relative glob like "apps/client/**": no leading "./" or "/", no trailing "/", no backslash',
});
/** The paths that send an entry's check, as globs (`**`, `*`, `?`). */
const PreArmPathsSchema = z.array(PathGlobSchema).min(1);
/** Minutes an entry may take before the guard refuses. */
const PreArmTimeoutSchema = z.number().int().min(1).max(360).default(30);

/** A `land.preArm` entry that runs a command in the PR's worktree. */
export const PreArmRunSchema = z
  .object({
    /** The paths that send this check. */
    paths: PreArmPathsSchema,
    /** The command, run with no shell in the worktree at the reviewed commit. */
    run: z.string().regex(PRE_ARM_COMMAND_PATTERN, {
      message: 'must be one command with no shell syntax (; & | < > $ ` \\ or a line break)',
    }),
    /** Minutes it may take. */
    timeout: PreArmTimeoutSchema,
  })
  .strict();

/** A `land.preArm` entry that dispatches a workflow on the forge and waits for it. */
export const PreArmWorkflowSchema = z
  .object({
    /** The paths that send this check. */
    paths: PreArmPathsSchema,
    /** Dispatch a workflow and wait for its run. */
    wait: z.literal('workflow'),
    /** The workflow to dispatch (its file name, e.g. `browser-shards.yml`). */
    workflow: z.string().regex(WORKFLOW_NAME_PATTERN, {
      message: 'must be a workflow file name or a plain name: letters, digits, . _ -',
    }),
    /** Minutes to wait for its run. */
    timeout: PreArmTimeoutSchema,
  })
  .strict();

/** One check flow runs before it arms, when the PR touches its paths. */
export const PreArmEntrySchema = z.union([PreArmRunSchema, PreArmWorkflowSchema]);

/** The placeholders a `land.openCommand` argument may hold, each as `{name}`. */
export const OPEN_COMMAND_PLACEHOLDERS = ['title', 'bodyFile', 'base', 'head'] as const;

/**
 * The program `land.openCommand` runs: a path from the repository root with at
 * least one folder (`scripts/open-pr.sh`), never a bare command name, so flow
 * can check the file against the default branch before it runs it. Letters,
 * digits and `. _ + - /` only, so no shell syntax and no placeholder; no
 * leading `-` or `/`, no `.` or `..` segment, no empty segment and no trailing `/`.
 */
export const OPEN_COMMAND_PROGRAM_PATTERN =
  /^(?=[^/]*\/)(?!-)(?!\/)(?!.*\/\/)(?!.*\/$)(?!(?:.*\/)?\.\.?(?:\/|$))[A-Za-z0-9._+/-]+$/;

/**
 * One argument of `land.openCommand`: any one line of text, where a brace is
 * only ever part of a known placeholder, so a misspelt one is refused rather
 * than passed on literally.
 */
export const OPEN_COMMAND_ARG_PATTERN = new RegExp(
  `^(?:[^{}\\x00-\\x1f\\x7f]|\\{(?:${OPEN_COMMAND_PLACEHOLDERS.join('|')})\\})*$`
);

/**
 * `land.openCommand` (DOR-5203): the repository's own PR opener, as an argv
 * template run with no shell in the worktree.
 */
export const OpenCommandSchema = z
  .tuple([
    z.string().max(200).regex(OPEN_COMMAND_PROGRAM_PATTERN, {
      message:
        'must start with a path from the repository root, like scripts/open-pr.sh, not a bare command name. Use letters, digits and . _ + - /, with no leading - or / and no . or .. segment',
    }),
  ])
  .rest(
    z
      .string()
      .max(1000)
      .regex(OPEN_COMMAND_ARG_PATTERN, {
        message: `each argument is one line, with braces only in a placeholder: ${OPEN_COMMAND_PLACEHOLDERS.map((p) => `{${p}}`).join(' ')}`,
      })
  );

/** Which PRs VERIFY's adversarial review covers (`review.adversarialOn`). */
export const ADVERSARIAL_ON_VALUES = ['deep-or-security', 'every-pr'] as const;

/** A forge handle, or `null`. */
const ReviewerHandleSchema = z
  .string()
  .regex(REVIEWER_HANDLE_PATTERN, { message: 'must be a forge handle: user, @user or org/team' })
  .nullable()
  .default(null);

/**
 * The repository's security paths (DOR-3262). Package manifests, lockfiles and
 * flow's own committed config always count; these add the repository's own.
 */
export const SecurityPathsSchema = z
  .object({
    /** Globs (`**`, `*`, `?`) for the repository's security paths. */
    globs: z.array(PathGlobSchema).default([]),
    /** A regular expression tested against each changed path, or `null`. */
    pattern: z.string().min(1).nullable().default(null),
    /**
     * Deprecated since 0.107.0 and ignored: the arm guard reads Security's
     * check (`land.securityCheck`), never a label. Still accepted, so an older
     * config keeps loading.
     */
    label: BareLabelSchema.default('security-reviewed'),
    /**
     * Who flow mentions on a new PR that touches a security path. A handle:
     * set it in `config.local.json`. Unlike the rest of `land`, flow reads it
     * from this machine's settings, not from the default branch on `origin`.
     */
    reviewer: ReviewerHandleSchema,
    /**
     * Deprecated since 0.107.0 and ignored: every arm needs Security's check
     * green at the head (`land.securityCheck`), whatever the PR touches. Still
     * accepted, so an older config keeps loading.
     */
    labelOn: z.enum(['every-pr', 'security-paths']).default('every-pr'),
  })
  .strict()
  .prefault({});

/**
 * Landing (DOR-3262): what flow checks before it arms auto-merge, how it opens
 * a PR, and whom it names on one. The checks (`preArm`, `securityPaths` but its
 * `reviewer`) and `openCommand` are read only from the committed config on the default branch on `origin`, never
 * from the PR's branch or `config.local.json`, so a PR cannot change the checks
 * it is held to or the command that opens it. The two reviewer handles are read from this machine's
 * settings, where handles belong.
 */
export const LandSchema = z
  .object({
    /** Checks to run before arming, each when the PR touches its paths. */
    preArm: z.array(PreArmEntrySchema).default([]),
    /**
     * The repository's own PR opener (DOR-5203), as an argv template such as
     * `["scripts/open-pr.sh", "--title", "{title}", "--body-file", "{bodyFile}"]`.
     * When set, `flow pr` runs it with no shell in the worktree instead of
     * `gh pr create`, skips its own open-PR cap and never arms the PR: the
     * opener owns labels, its cap and auto-merge. The arm guard then refuses
     * every arm but an approval (`--by person`) and the drain restoring an arm the
     * opener turned on (`openerArm: 'allow'`). `null`: flow opens the PR itself.
     */
    openCommand: OpenCommandSchema.nullable().default(null),
    /** The repository's security paths: who a new PR is routed to, and VERIFY's review. */
    securityPaths: SecurityPathsSchema,
    /**
     * The check that carries Security's sign-off (DorkOS: `pr-gates`). Flow
     * arms a PR only when the newest check run of this name on the PR's
     * current head commit finished with success: missing, running, red or
     * green only on an older head all refuse. A check run, not a commit status.
     */
    securityCheck: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\x00-\x1f\x7f]+$/, { message: 'must be one line of printable text' })
      .default('pr-gates'),
    /**
     * The workflow file that reports `securityCheck` (DorkOS:
     * `.github/workflows/pr-gates.yml`), as a path from the repository root.
     * Only a GitHub Actions run of exactly this file counts: a check of the
     * same name from another workflow or another app never does, and when this
     * workflow has not reported the check on the head, flow refuses
     * (`security-check-workflow-missing`).
     */
    securityWorkflow: z
      .string()
      .trim()
      .max(200)
      .regex(/^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/, {
        message: 'must be a workflow file path such as .github/workflows/pr-gates.yml',
      })
      .default('.github/workflows/pr-gates.yml'),
    /**
     * Who flow mentions on a new PR (unless a security path or an arm routes it
     * to `securityPaths.reviewer`). A handle: set it in `config.local.json`. Read
     * from this machine's settings, not from the default branch on `origin`.
     */
    reviewer: ReviewerHandleSchema,
    /**
     * Deprecated since 0.107.0 and ignored: `securityCheck` is always read at
     * the PR's current head. Still accepted, so an older config keeps loading.
     */
    headBoundGate: z.boolean().default(false),
  })
  .strict()
  .prefault({});

/**
 * Adversarial pre-PR review policy (§6) — the independent review a branch faces
 * **before** its PR exists, distinct from two neighbors it is easy to confuse:
 * `gates.review` is the auto-merge policy that runs *after* a human approves,
 * and `stages.review` is the human gate itself. This block governs the machine
 * review in between.
 *
 * The default is on. An implementing agent is the worst reviewer of its own
 * branch — it reviews the story it remembers writing rather than the diff it
 * actually produced — so a separate reviewer reading the real diff against a
 * written rubric is what makes the PR's first human read cheap. By default
 * VERIFY runs it only where it pays (`adversarialOn`); every other PR opens
 * and its required checks judge it.
 */
export const ReviewSchema = z
  .object({
    /** Dispatch an independent adversarial review before any PR opens. */
    adversarial: z.boolean().default(true),
    /**
     * Which PRs VERIFY reviews before they open, while `adversarial` is on.
     * `deep-or-security`: only a `review:deep` item or a change that touches a
     * security path (`land.securityPaths`, package manifests, lockfiles).
     * `every-pr`: all of them. A `flow drain` run reviews every change either way.
     */
    adversarialOn: z.enum(ADVERSARIAL_ON_VALUES).default('deep-or-security'),
    /**
     * Path to the review rubric the reviewer reads. Resolved against the repo
     * root, or the current directory when flow runs outside a repo; an absolute
     * path is used as-is.
     */
    rubric: z.string().default('REVIEW.md'),
    /**
     * Independent reviewer agents dispatched per review. Raise for risky or
     * wide-blast-radius changes. Findings from all of them are pooled: any
     * blocking finding blocks unless it is rebutted, so more reviewers can only
     * ever find more, never out-vote a real defect.
     */
    reviewers: z.number().int().positive().default(1),
    /**
     * The review route (`land/review-route.ts`): the paths that send a PR to
     * the design step, as globs. Empty: no PR gets a design step. A PR that
     * touches one gets the design read at PR open, from the diff, alongside
     * Security; every other PR skips it.
     */
    designPaths: z.array(PathGlobSchema).default([]),
    /**
     * More paths, on top of the built-in list, that count as copy for the
     * `light` class (string tables, content files). A PR that touches only
     * light paths skips the QA step. It never skips Security.
     */
    lightPaths: z.array(PathGlobSchema).default([]),
    /**
     * The label that says QA passed the PR's current head, or `null` (the
     * default): no QA label, so the sweep never waits for one. A repo whose QA
     * signs off with a label names it here. Flow only reads it.
     */
    qaLabel: BareLabelSchema.nullable().default(null),
    /**
     * Deprecated since 0.107.0 and ignored: the design read is a note, never a
     * gate on arming. Still accepted, so an older config keeps loading.
     */
    designLabel: BareLabelSchema.nullable().default(null),
  })
  .prefault({});

/**
 * Open pull requests (DOR-3341, the Flow half): how many may be open at once,
 * and when an open one counts as stuck. Committed policy; the counts are read
 * from the forge with one fixed `gh pr list` call (`forge/open-prs.ts`).
 */
export const PrSchema = z
  .object({
    /**
     * The most open PRs the repository may have before flow refuses to open
     * another. An urgent (P0) item is exempt. Unreadable counts refuse.
     */
    maxOpen: z.number().int().positive().default(8),
    /** Days after which an open PR is stale and groom asks to ship, split or close it. */
    staleDays: z.number().int().positive().default(3),
    /** Commits behind `main` after which an open PR is flagged the same way. */
    maxBehind: z.number().int().positive().default(20),
  })
  .strict()
  .prefault({});

/**
 * The journal (spec `flow-self-improvement` §2): a local, redacted record of how
 * flow's runs go, at `<main checkout>/.dork/flow/journal.jsonl`. On by default;
 * `enabled: false` makes every write a no-op. The file rotates once it reaches
 * `maxBytes`, keeping `keep` older files beside it.
 *
 * `config-files.ts` reads these three fields without zod (its `journalSettings`),
 * so its defaults must match these; a test holds them together.
 */
export const JournalConfigSchema = z
  .object({
    /** Whether flow writes the journal at all. */
    enabled: z.boolean().default(true),
    /** The size in bytes at which `journal.jsonl` is rotated. */
    maxBytes: z.number().int().positive().default(5_000_000),
    /** How many rotated files (`journal.1.jsonl` …) are kept. */
    keep: z.number().int().min(1).max(20).default(3),
  })
  .prefault({});

/** The periodic review of the journal (spec `flow-self-improvement` §3). */
export const RetroConfigSchema = z
  .object({
    /** How far back one retro reads, as a count and a unit: `7d`, `48h`, `2w`. */
    window: z
      .string()
      .regex(/^[1-9][0-9]*[hdw]$/, 'window is a count and a unit: h, d or w (for example 7d)')
      .default('7d'),
    /** The most tracker items one retro run may file. */
    maxItemsPerRun: z.number().int().nonnegative().default(5),
    /** The tracker project filed items go to; `null` files them with no project. */
    project: z.string().nullable().default(null),
    /** Extra labels every filed item gets. */
    labels: z.array(z.string()).default([]),
  })
  .prefault({});

/** The self-test (spec `flow-self-improvement` §1). */
export const SelftestConfigSchema = z
  .object({
    /** The most one live-tier run may spend, in US dollars. */
    liveBudgetUsd: z.number().nonnegative().default(2.0),
  })
  .prefault({});

/**
 * How flow checks itself, records its runs and reviews them (spec
 * `flow-self-improvement` §4).
 */
export const SelfImprovementSchema = z
  .object({
    /** The run journal. */
    journal: JournalConfigSchema,
    /** The periodic review. */
    retro: RetroConfigSchema,
    /** The self-test. */
    selftest: SelftestConfigSchema,
  })
  .prefault({});

/**
 * This machine's accounts, as far as project config goes (spec `flow-cli-core`
 * Amendment "account setup", S2). Routing policy is not here: it lives in
 * `<dorkHome>/flow/fleet.json`. `config-files.ts` reads this block without zod
 * (`fleetSettings`), so its defaults must match these; a test holds them together.
 */
export const FleetConfigSchema = z
  .object({
    /**
     * Whether `flow status`, `flow fleet` and `flow next` print one line
     * suggesting `flow accounts setup` when several account folders exist and
     * none is in rotation.
     */
    nudge: z.boolean().default(true),
  })
  .prefault({});

/**
 * The authoritative `/flow` engine configuration schema (§9).
 *
 * `FlowConfigSchema.parse({})` resolves the complete §9 default config.
 * Downstream engine tasks (1.6, 2.1, 2.2, 2.3, 3.1, 3.3) import the relevant
 * sub-schemas and the inferred {@link FlowConfig} type from this module.
 */
export const FlowConfigSchema = z
  .object({
    /** JSON Schema reference (points at the generated `config.schema.json`). */
    $schema: z.string().optional(),
    /** Active project tracker. */
    tracker: TrackerSchema.default(DEFAULT_TRACKER),
    /** Tracker-connection coordinates (team, workspace) + transport preference. */
    connection: ConnectionSchema,
    /** Where new work comes from: tracker teams and GitHub issues. */
    intake: IntakeSchema,
    /** Agent identity & authorship marker. */
    identity: IdentitySchema,
    /** Ownership claim policy. */
    ownership: OwnershipSchema,
    /** Comment-engagement policy. */
    comments: CommentsSchema,
    /** The stage spine. */
    stages: StagesSchema,
    /** Autonomy & concurrency posture. */
    autonomy: AutonomySchema,
    /** Per-reconciler loop knobs (priority / cadence / enabled). */
    loops: LoopsSchema,
    /** Inbound-event ingestion / transport policy (poll vs webhook producer). */
    ingestion: IngestionSchema,
    /** Human-involvement policy. */
    involvement: InvolvementSchema,
    /** Dispatch policy. */
    dispatch: DispatchSchema,
    /** The project layer of the work order: the Started cap. */
    projects: ProjectsSchema,
    /** Who may pin work to the top of the work order. */
    order: OrderSchema,
    /** Gates — plan approval, review/auto-merge, circuit breakers. */
    gates: GatesSchema,
    /** Adversarial pre-PR review policy. */
    review: ReviewSchema,
    /** Context strategy. */
    context: ContextSchema,
    /** Model-tier delegation policy (committed tiers + per-machine bindings). */
    models: ModelsSchema,
    /** Workspace provisioning policy. */
    workspace: WorkspaceSchema,
    /** Crash & stall recovery policy. */
    recovery: RecoverySchema,
    /** Task decomposition policy. */
    decomposition: DecompositionSchema,
    /** Browser proof-of-completion policy. */
    evidence: EvidenceSchema,
    /** Backlog-groom policy: the bare labels GRM-12 accepts. */
    groom: GroomSchema,
    /** The parallel drain: workers at once, its limits, and how sessions start. */
    drain: DrainSchema,
    /** What flow checks before it arms auto-merge, and whom it names on a new PR. */
    land: LandSchema,
    /** The open-PR cap and when an open PR counts as stuck. */
    pr: PrSchema,
    /** Self-test, journal and retro policy. */
    selfImprovement: SelfImprovementSchema,
    /** Whether flow suggests setting up this machine's accounts. */
    fleet: FleetConfigSchema,
  })
  .strict();

/** The fully-resolved `/flow` engine configuration (§9). */
export type FlowConfig = z.infer<typeof FlowConfigSchema>;

/** The resolved `land` block. */
export type LandConfig = z.infer<typeof LandSchema>;
/** The resolved `review` block. */
export type ReviewConfig = z.infer<typeof ReviewSchema>;
/** The resolved `pr` block. */
export type PrConfig = z.infer<typeof PrSchema>;
/** One resolved `land.preArm` entry. */
export type PreArmEntry = z.infer<typeof PreArmEntrySchema>;

/** A single stage definition in the spine. */
export type Stage = z.infer<typeof StageSchema>;
