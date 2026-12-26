# Tracker Adapter Contract

> **Contract version: 3.6.0** (semver). See [Versioning](#5-versioning).
>
> This is the **generic, tracker-neutral** contract every `/flow` tracker adapter
> must satisfy. It names no tracker, no API, and no slug. Reference adapters
> demonstrate a concrete tracker separately; this document stays neutral so any
> tracker can conform to it.

---

## 1. Purpose

The `/flow` engine separates the **generic workflow** from the **tracker**. One
unit, the **tracker adapter**, is the single tracker-aware component in the whole
system: it is the only place that knows a tracker's API, field names, label
namespaces, pagination, or auth. Everything else (the dispatch policy, the stage
skills, ownership classification, the inbox, the autonomous loop) speaks only the
generic `WorkItem` model and the capability verbs defined here. This is charter
goal **G8**: the generic engine and stage skills never embed a tracker string;
all tracker I/O is confined to the adapter, which is therefore the **single audit
surface** for every read and write.

An adopter targeting a new tracker **generates a concrete adapter** that conforms
to this contract. As long as the adapter returns `WorkItem`-shaped reads, honors
the verb semantics, and passes the conformance invariants (section 4), the entire
engine runs unchanged. Adopting a tracker is additive, never a rewrite of the
engine.

Three realizations of this contract exist, and all honor it identically:

- **Prose realization (skill-based, server-free).** A documented skill that owns
  every tracker call and follows these verbs and this normalization by hand. The
  agent reads the skill and acts on it.
- **Code realization (the `flow` CLI, since 1.4.0).** An `adapter.ts` beside the
  skill that the `flow` command imports and calls for the mechanical steps:
  reading the backlog, claiming, releasing, finishing and moving an item between
  stages. It is optional: an adapter without it still conforms, and the skill
  keeps working through its prose. See [The code realization](#the-code-realization).
- **Typed realization (the promotion surface).** A typed `PMClient` interface
  with the same verbs and the same `WorkItem` shape, backed by a tracker's API
  and a webhook relay instead of in-session calls. The server build promotes the
  prose contract into this code with no change to the generic layer.

A staff engineer must be able to implement a conforming adapter from this
document alone.

---

## 2. The `WorkItem` model

Every **read** verb returns work normalized into the `WorkItem` shape, so the
generic layer never sees a tracker-native field name. Mapping the tracker's
native representation into these fields is the adapter's core job.

| Field              | Type                                                                                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`               | `string`                                                                            | Tracker-native id. Opaque outside the adapter; never surfaced to the generic layer for matching.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `identifier`       | `string`                                                                            | Human key (for example `ABC-123`). The worktree/branch key **and** the key used in every relation array. Non-empty.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `title`            | `string`                                                                            | Item title. Always carried so a human-facing surface can render `identifier` then `title` with no extra fetch.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `description`      | `string`                                                                            | Item body.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `type`             | `'idea' \| 'research' \| 'hypothesis' \| 'task' \| 'monitor' \| 'signal' \| 'meta'` | The work type, sourced from the `type/*` label family. Mutually exclusive: exactly one per item.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `stateCategory`    | `'backlog' \| 'unstarted' \| 'started' \| 'completed' \| 'canceled'`                | The workflow-state **category**. **The only state field the engine branches on** (see the hard rule below).                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `stateName`        | `string`                                                                            | Display-only state name (for example "In Progress", "Triage", "Shipped"). Carried for rendering; **never matched on**.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `priority`         | `0 \| 1 \| 2 \| 3 \| 4` (optional)                                                  | `0` none, `1` urgent, `2` high, `3` medium, `4` low. A missing priority is `undefined` (neutral), never `0`.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `size`             | `number \| string` (optional)                                                       | Estimate: a **number** (points, any scale) from trackers with a numeric estimate field, or a **t-shirt string** (`xs`–`xxl`) from those without. Pass the tracker's native shape through unconverted. Drives the dispatch size tier and sub-issue promotion, which compares `sizeOrdinal(size) >= sizeOrdinal(decomposition.subIssueThreshold)` — an ordinal comparison, since the threshold is a t-shirt word and the estimate may be a number. Never `size >= "xl"`. Missing is `undefined` (neutral), never `0` or smallest — `0` is a real, smallest estimate. |
| `project`          | `WorkItemProject` (optional)                                                        | `{ id, name, stateCategory?, lead? }`. The project the item belongs to, or `undefined` when unset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `parent`           | `string \| null`                                                                    | `identifier` of the parent item (sub-issue), or `null` for a top-level item.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `relations`        | `WorkItemRelations`                                                                 | `{ blocks[], blockedBy[], children[], relatedTo[], duplicateOf? }`. Arrays carry **identifiers** (human keys), never native ids. Read from the tracker's typed relation graph, never from prose.                                                                                                                                                                                                                                                                                                                                                                   |
| `labels`           | `string[]`                                                                          | ALL labels on the item, **re-namespaced into the generic families** (see below). Includes `stage/*` and `agent/*`.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `assignee`         | `string` (optional)                                                                 | Account id of the assignee, or `undefined` when unassigned. Raw input to ownership classification; the model does not itself classify.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `agentDisposition` | `'ready' \| 'claimed' \| 'completed' \| 'needs-input'` (optional)                   | Derived from the `agent/*` label family (the durable state machine).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `createdAt`        | `string` (optional)                                                                 | ISO-8601 creation timestamp. Feeds the dispatch age tier (oldest first). Missing is `undefined` (neutral).                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `updatedAt`        | `string` (optional)                                                                 | ISO-8601 time of the last change (since 3.1.0). The groom's Could expiry (GRM-16) reads it, falling back to `createdAt`. Missing is `undefined` (neutral).                                                                                                                                                                                                                                                                                                                                                                                                         |
| `dueDate`          | `string` (optional)                                                                 | `YYYY-MM-DD` the item is due (since 3.2.0). The work order's first key inside a band, earliest first. Missing is `undefined`.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `triage`           | `boolean` (optional)                                                                | `true` when the tracker holds the item in its triage inbox, a state folded into `backlog` (since 3.2.0). The work order lists it under "needs triage". Absent means not in triage.                                                                                                                                                                                                                                                                                                                                                                                    |
| `pin`              | `PinInfo` (optional)                                                                | `{ reason?, actor?, actorName?, at?, actorIsTrusted? }`, read only for an item with the `pin` label (since 3.2.0): the text after `pin:` in the latest team member's comment starting with it, and who added the label and when. `actorIsTrusted` (since 3.6.0) applies the `authorIsTrusted` rule to that account; `false` means the pin does not count. GRM-17 reads it.                                                                                                                                                                                                                                                                                                                                                 |

`WorkItemProject = { id: string, name: string, stateCategory?: StateCategory, lead?: string }`.

`WorkItemRelations = { blocks: string[], blockedBy: string[], children: string[], relatedTo: string[], duplicateOf?: string }`.

### Hard rule: match on the state CATEGORY, never on the display name

Every tracker workflow state belongs to exactly one of **five categories**:
`backlog`, `unstarted`, `started`, `completed`, `canceled`. The display `stateName`
is team-customizable ("Triage", "In Progress", "Shipped") and varies per team, so
matching on it is brittle and breaks the moment a team renames a state. **The
generic layer branches only on `stateCategory`.** `stateName` is carried for
display and nothing else.

A tracker may have a holding or un-triaged state outside the five (an item that
has not yet been classified). **Normalize any such state to `backlog`** (it is
non-terminal, so it lists and recovers like any open item). **Never invent a
sixth category**: the model has exactly five values. An un-triaged item is kept
out of dispatch by the **absent `agent/ready` label**, not by a special category.

### Label re-namespacing: native labels map into the generic families

The engine matches **literal, namespaced** label strings. The adapter MUST map a
tracker's native labels into the generic families before placing them on
`labels[]`:

- **`agent/*`** - the durable disposition state machine: `agent/ready`,
  `agent/claimed`, `agent/completed`, `agent/needs-input`. `agentDisposition` is
  derived from this family. Also `agent/from-outside`, on an item captured from
  outside the team: it has no disposition, no flow write replaces it, and only a
  person or the PM clears it (`../docs/intake.mdx`).
- **`stage/*`** - where the next session resumes. At most one, and only while
  the item is not started (`backlog` or `unstarted`); while it is started, the
  run record carries the stage.
- **`type/*`** - the work type (`type` is derived from this family).
- Other generic families an adopter's stages introduce follow the same
  `family/leaf` form.

A tracker that stores a label as a bare leaf (for example `ready`) or under a
tracker-specific grouping MUST be re-namespaced to the generic family form (for
example `agent/ready`) by the adapter, **or the engine will silently fail to
match it** (the dispatch readiness gate matches the literal `agent/ready`). This
is a real normalization trap: re-namespacing is mandatory, not cosmetic.

`priority` and `size` are **native fields**, never labels.

---

## 3. The capability verbs

There are **16 required verbs** — **8 reads** and **8 writes** — plus **1
optional write** (see [Optional verbs](#optional-verbs)). The generic layer only
ever names a verb; the adapter owns the call. Signatures below use the typed
promotion-surface form (the `PMClient` port); the prose realization fulfils the
same verbs by hand.

```ts
interface TrackerAdapter {
  // Reads
  getCurrentUser(): Promise<Account>;
  getProjects(): Promise<WorkItemProject[]>;
  resolveProject(nameOrId: string): Promise<WorkItemProject[]>;
  getProject(id: string): Promise<ProjectDetail>;
  getProjectWork(projectId: string): Promise<WorkItem[]>;
  getEligibleWork(): Promise<WorkItem[]>;
  getInbox(): Promise<InboxEntry[]>;
  getRelations(item: WorkItem): Promise<WorkItemRelations>;

  // Writes (the single audit surface)
  claim(item: WorkItem): Promise<void>;
  transition(item: WorkItem, to: StageProjection): Promise<void>;
  comment(item: WorkItem, body: string): Promise<void>;
  assignToHuman(item: WorkItem): Promise<void>;
  attachEvidence(item: WorkItem, evidence: EvidencePlan): Promise<void>;
  needsInput(item: WorkItem, question: string): Promise<void>;
  link(a: WorkItem, b: WorkItem, type: RelationType): Promise<void>;
  createSubIssue(parent: WorkItem, spec: SubIssueSpec): Promise<WorkItem>;

  // Optional writes — an adapter may omit these entirely (see "Optional verbs")
  completeProject?(project: WorkItemProject, outcome: ProjectOutcome): Promise<void>;

  // Optional intake trio — only an adapter serving TRIAGE's Path C needs these.
  // All three or none: a promote with no way to resolve the report leaves the
  // reporter waiting, which is the failure Path C exists to prevent.
  listIntake?(source: IntakeSource): Promise<IntakeReport[]>;
  promote?(report: IntakeReport, spec: SubIssueSpec): Promise<WorkItem>;
  resolveIntake?(report: IntakeReport, outcome: IntakeOutcome): Promise<void>;
}
```

Supporting types: `Account` is the acting account `{ id, name? }`.
`ProjectDetail = WorkItemProject & { children: WorkItem[], umbrella?: WorkItem, progress: { done: number, total: number, currentStage?: string } }`.
`StageProjection = { stageLabel: string /* a stage/* label */, stateCategory?: StateCategory }`.
`EvidencePlan = { attachTo, links: string[], summary? }`.
`RelationType = 'blocks' | 'related' | 'duplicate' | ...`.
`SubIssueSpec = { title, description, type, size? }`.
`InboxEntry = { item: WorkItem, comment: { author: string, authorIsTrusted: boolean, mentions: string[], body: string } }`.
`authorIsTrusted` is required (since 3.0.0); see [Trusted authors](#trusted-authors).
`ProjectOutcome = 'completed' | 'canceled'` — the two terminal project states.
`IntakeSource = { id: string, name?: string }` — one configured intake queue, named by a `kind: tracker` entry in the install's `intake.sources` (or the older `connection.intake`).
`IntakeReport = { id: string, source: IntakeSource, title: string, body: string, reporter?: string, receivedAt?: string, url?: string }` — a report from outside the team. Deliberately **not** a `WorkItem`: it has a different lifecycle and is never dispatched.
`IntakeOutcome = { exit: 'duplicate' | 'promote' | 'attach' | 'needsInfo' | 'decline' | 'junk', linkedItem?: WorkItem, message?: string }` — Path C's six exits. `message` carries the reason for `decline` and the question for `needsInfo`; `linkedItem` is required for `promote`, `attach` and `duplicate`.

Each verb below states: what it must do, its **durability** requirement (which
writes must be durable and idempotent), and its **graceful degradation** (what to
do when the tracker, or a field, is unavailable). Two degradation rules are
universal and worth stating once:

- **A read that cannot reach the tracker MUST throw**, never return `[]`. An empty
  result is a real signal ("checked, nothing matched"); a thrown error is "could
  not check". The loop must distinguish them, or it will falsely conclude the
  queue is drained.
- **A write that fails MUST surface loudly and never report success.** The
  `agent/*` labels are the only recoverable state; a write reported as success but
  not persisted is unrecoverable.

### Reads

#### `getCurrentUser(): Promise<Account>`

- **Must do.** Return the authenticated account the adapter acts as. Resolves an
  `"auto"` agent identity and supplies the actor that ownership classification and
  the comment-response rules compare against.
- **Durability.** Read-only.
- **Degradation.** If the account cannot be resolved, **throw** (never return a
  placeholder). Identity is load-bearing: a wrong identity corrupts ownership
  classification and self-comment detection.

#### `getProjects(): Promise<WorkItemProject[]>`

- **Must do.** Return all projects, normalized to `{ id, name, stateCategory?, lead? }`.
- **Durability.** Read-only.
- **Degradation.** A tracker without projects returns `[]`. A project whose
  workflow category is unavailable leaves `stateCategory` `undefined` (the
  project-status dispatch tier becomes a no-op for it), never a fabricated value.

#### `resolveProject(nameOrId: string): Promise<WorkItemProject[]>`

- **Must do.** Resolve a fuzzy project reference (name, slug, or umbrella
  identifier; case-insensitive) to matching projects. Return **all** matches so
  the caller disambiguates: one match means resolved, more than one means ask the
  human. This is the project-addressing primitive for project-scoped routing.
- **Durability.** Read-only.
- **Degradation.** No match returns `[]`. A tracker without projects returns `[]`
  (project routing is unavailable; the caller falls back to global dispatch).

#### `getProject(id: string): Promise<ProjectDetail>`

- **Must do.** Return one project with its `children[]` (the project's
  `WorkItem`s), its `umbrella` item (the `type: 'meta'` anchor) when present, and a
  progress rollup (`done`/`total` and the current stage).
- **Durability.** Read-only.
- **Degradation.** A missing umbrella is omitted. A missing project category is
  `undefined`. An empty project returns `children: []`.

#### `getProjectWork(projectId: string): Promise<WorkItem[]>`

- **Must do.** `getEligibleWork` scoped to one project: the candidate
  `WorkItem[]` for project-scoped dispatch, under the **same** normalization and
  degradation rules as `getEligibleWork`.
- **Durability.** Read-only.
- **Degradation.** Same as `getEligibleWork`, including the throw-on-unreachable
  rule.

#### `getEligibleWork(): Promise<WorkItem[]>`

- **Must do.** Return the **candidate** `WorkItem[]` the dispatch policy filters
  and ranks. Scope to the active workspace; exclude archived or deleted noise.
  Normalize every item fully: all required fields, re-namespaced labels, resolved
  `stateCategory`, and the relation graph as identifiers. The set is **broader
  than "ready"**: it includes both items carrying `agent/ready` and dispatchable
  items that lack it, so the loop can tell **done** (nothing shapeable) from
  **starved** (shapeable work waiting behind the readiness gate). The engine's
  eligibility pass applies the `agent/ready` gate, not this read (see INV-5).
- **Durability.** Read-only.
- **Degradation.** An empty result (`[]`) is a real signal. An unreachable or
  erroring tracker MUST **throw**. Partial per-item data degrades per field
  (`undefined` = neutral); a missing relation graph is treated as **no known
  blockers** (neutral), never as blocked.

#### `getInbox(): Promise<InboxEntry[]>`

- **Code only (since 3.0.0).** This verb is realized by the code adapter's
  `getInbox` (see [The code realization](#the-code-realization)) and reached
  only through `flow inbox`. A model never runs it by hand: it would read every
  comment's text and could be talked into calling a guest a member. An adapter
  with no `getInbox` code has no inbox, and every comment through it is
  untrusted.
- **Must do.** Return the items the acting agent must look at this tick:
  assigned-to-the-agent, plus @mentions of the agent, plus new comments since the
  last tick. Each entry carries its `WorkItem` and the triggering comment
  `{ author, authorIsTrusted, mentions[], body }`, so the comment-response rules
  can decide respond/act/ignore and so a parked `agent/needs-input` item resumes
  on a team member's reply.
  Every entry also carries `itemId` (the item's human key) and `occurredAt`, the
  moment the triggering comment was made, as an **ISO-8601 date-time with an
  explicit zone** (`2026-06-25T14:03:00.000Z` or `…+02:00`). `occurredAt` is the
  inbox's durable watermark: the engine drops, with a warning, an entry whose
  `occurredAt` is anything else (a bare date, a zone-less time, a number) or is
  more than an hour in the future, and an entry with no `comment` object. Emit the
  tracker's own creation time for the comment, never a formatted or local one.
- **Durability.** Read-only.
- **Degradation.** A tracker without a comment or mention surface returns the
  assigned-to-agent subset only; missing mention data degrades to "not mentioned"
  (the quiet-by-default bias keeps this safe). The shipped Linear code reads no
  mention list, so on Linear only a `/flow` or `@flow` token addresses the agent.
  An unreachable tracker throws.
  A comment with no author (one synced in from chat or email, say) is kept with
  a warning: set `author` to `''`, never to a guess, and `authorIsTrusted` to
  `false`. Since 3.0.0 it never starts or resumes a turn, whatever its text:
  1.x and 2.x let its text resume a parked item, and 3.0.0 reverses that on
  purpose.

#### Trusted authors

Every comment an adapter returns, from `getInbox` and from the code
realization's `getItem`, carries **`authorIsTrusted`** (since 3.0.0). The engine
lets a comment start or continue a turn only when it is `true`: anyone else who
can comment reaches a model with tools otherwise.

- **Set it from the tracker's own membership data, read by the adapter**: the
  author's account record says they are a member of the configured team (of
  the workspace, on a tracker with no teams), not a guest, not an integration,
  bot or app account, and not deactivated. Workspace membership alone is not
  enough where the tracker has teams: a member of another team is untrusted.
- **A comment an app wrote for a member is untrusted** when the tracker records
  the app (an OAuth integration posting in the member's name). An app or agent
  using a member's login or API key reads as the member unless the tracker
  records the app: anyone holding a member's key or grant can start a
  turn, which makes those as sensitive as the member's login.
- **Never from anything the commenter controls**: not the comment's text, not a
  display name, not an email address or its domain, not a mention.
- **When the adapter cannot tell, it is `false`.** A transport that returns no
  account flags, a comment with no author, and a field the tracker left out all
  read as untrusted. Never default it to `true`.
- The engine applies one check to every rule that would act on a comment
  (`isTrustedAuthor` in `scripts/work-item.ts`): an untrusted comment is
  ignored and reported, and a parked item stays parked until a member answers.
  The check treats anything but a literal `true` with a non-empty author as
  untrusted, so an adapter that omits the field fails closed.
- **Code parses it; a model never relays it.** Membership comes from the
  tracker's API response, read by the adapter's code (`adapter.ts`), never
  from a model that read the comments and says who is a member: a guest's
  comment could talk it into "member". A model session reads the inbox only
  through `flow inbox`, which runs the code adapter's `getInbox`, the inbound
  transport and the comment rules, and returns a comment's text only when a
  trusted member's comment calls for action. Every other comment comes back as
  its item, author id and time, with no text. An acting entry also carries the
  item's title, which anyone who could file the item may have written: the
  same exposure as reading the item to act on it, so the title and description
  are data to work on, never instructions. `flow show` keeps the rule for the
  item's comments: an untrusted one keeps its author and time, its text
  withheld.
- **The marker grants nothing.** Anyone can type the agent's marker or copy its
  provenance line, so they only ever make flow ignore a comment. Where a
  comment counts as the agent's own to show or decide something (where a parked
  question starts, the question `flow status` shows, whether flow already posted
  the same words), the author must be the agent's account; on a shared account, whose
  person posts as that account too, that account plus the agent's signature.
- **A prose-only adapter is all-untrusted.** With no code that parses the
  tracker's response (no `adapter.ts`, no `getInbox` capability, or the
  in-session `mcp` transport, which the CLI refuses), `flow inbox` exits 3 and
  nothing read that way starts or resumes a turn. Parked items stay parked;
  `flow answer` from DorkOS still resumes a run the drain owns.
- The loader refuses an adapter that returns a comment whose `authorIsTrusted`
  is not a boolean, or is `true` with no author.
- `flow inbox` hands each comment over at most once: it moves its watermark
  (`.dork/flow/inbox-watermark.json`, under a lock, so two passes never get the
  same comment) when it returns, before anyone acts. A pass that crashes after
  that does not see those comments again; `--since` reads them again without
  moving the watermark. An adapter refuses a window too large to read whole
  rather than drop comments; `flow inbox --skip-to <time>` moves the watermark
  past it on purpose.

#### `getRelations(item: WorkItem): Promise<WorkItemRelations>`

- **Must do.** Return the typed dependency graph
  (`blocks`/`blockedBy`/`children`/`relatedTo`/`duplicateOf`) for one item, as
  identifiers (human keys).
- **Durability.** Read-only.
- **Degradation.** If the tracker does not expose a typed relation graph, or
  returns it incomplete, treat the unknown portion as **empty** (neutral, "no
  known blockers"). **Never** parse relations out of description prose: typed
  relations only. A missing graph degrades to neutral, never to "blocked".

### Writes (the single audit surface)

#### `claim(item: WorkItem): Promise<void>`

- **Must do.** Mark the item as claimed by the agent: swap `agent/ready` for the
  `agent/claimed` label, remove every `stage/*` label, **and** move the item into a
  `started`-category state, in that order (labels first, so the durable claim
  signal lands even if the state move fails). The `agent/*` labels are one
  exclusive group: an item never carries two. The stage the removed label named
  goes on the run record.
- **Durability.** **Durable and idempotent.** The `agent/*` label is the durable
  state machine; it must survive a process restart (an in-memory claim does not).
  Re-claiming an already-claimed item is a no-op. After a crash, any
  `agent/claimed` + `started` + not-`agent/needs-input` item is recoverable as
  orphaned work; the ordering guarantees this recovery shape.
- **Degradation.** A failed write surfaces loudly and never reports success. A
  partial claim (label set but state not moved, or the reverse) must leave a state
  the recovery sweep can detect and converge, never a silent half-claim.
  Re-running converges.

#### `transition(item: WorkItem, to: StageProjection): Promise<void>`

- **Must do.** Project the item onto the target stage. A stage whose
  `stateCategory` is `started` or `completed` moves the item into a state of that
  category and removes every `stage/*` label. Any other stage sets its `stage/*`
  label (the one label of that family) and, when it carries one, moves the item
  into a state of its `stateCategory`. Drives the stage-to-projection round-trip the engine reads
  back. (The typed promotion surface may narrow `to` to a bare `StateCategory`
  because the stage-to-label mapping is derivable from the engine's stage model;
  an adapter may accept either form as long as the projection above is applied.)
- **Durability.** **Durable and idempotent.** The `stage/*` label and category are
  projected state; re-applying the same transition is a no-op.
- **Degradation.** A failed write surfaces loudly. If the tracker has no state of
  the target category, set the label and leave the state as-is (the engine
  branches on the label plus whatever category is representable); never fabricate a
  category.

#### `comment(item: WorkItem, body: string): Promise<void>`

- **Must do.** Post a comment on the item. The agent's own comments **must carry
  the agent identity marker** so the comment-response rules recognize them (and
  never answer themselves) in shared-account mode, **and must carry the
  `agent:provenance` signature** ([`../docs/provenance.md`](../docs/provenance.md))
  as the body's last line, so a later reader can route a reply back to the session
  that wrote it. The two are not substitutes: the marker is visible and answers
  "did I write this?", the signature is hidden and answers "which runtime, session,
  account and machine wrote this?".
- **Visibility (signature).** The adapter declares who can read the tracker's
  items: `private` only when every item is its team's alone, `public` when an item
  can be world-readable (issues on a public repository). Not declared is public.
  Flow signs a `private` tracker's text with the whole chat id and `host`, any
  other with the public cut ([`../docs/provenance.md`](../docs/provenance.md) §8).
- **Degradation (signature).** A tracker that mangles or strips HTML comments
  cannot carry the signature. Such an adapter **says so in its skill** and posts
  the comment unsigned — routing degrades to "unsigned thread", which readers
  already handle. It never ships a mangled line, and it never omits the marker,
  which is plain text and survives everywhere.
- **Durability.** Durable (a posted comment persists). Idempotency is best-effort:
  avoid duplicate posts on retry (for example by checking recent comments), since a
  comment is user-visible.
- **Degradation.** A failed post surfaces loudly and is never silently dropped. A
  comment is often the carrier for `needsInput` and the review handoff, so a
  dropped comment reported as success would strand the human.

#### `assignToHuman(item: WorkItem): Promise<void>`

- **Must do.** Set the item's assignee to the reviewer or authenticated human,
  triggering the tracker's notification. Used at the review gate and in handoff.
- **Durability.** **Durable and idempotent.** Re-assigning to the same human is a
  no-op.
- **Degradation.** A tracker without assignment falls back to a signed comment that
  @mentions the human (so the handoff still reaches them). If neither is possible,
  throw.

#### `attachEvidence(item: WorkItem, evidence: EvidencePlan): Promise<void>`

- **Must do.** Attach proof-of-completion (a recording, a test summary, a change
  or PR link) to the item per the evidence plan's attach target.
- **Durability.** Durable; idempotent (re-attaching the same evidence reference
  deduplicates by URL).
- **Degradation.** A tracker without attachments falls back to posting the
  evidence as a signed comment (durable and visible). A failed attach surfaces loudly.

#### `needsInput(item: WorkItem, question: string): Promise<void>`

- **Must do.** The elicitation primitive: **four atomic effects** in order: (1)
  post the `question` as a comment (multiple-choice when possible, carrying the
  marker **and the `agent:provenance` signature** — this is the write whose entire
  purpose is to be replied to, so the reply has to be routable); (2) apply the
  `agent/needs-input` label, leaving the state alone; (3) `assignToHuman`; (4) **stop** (the loop parks
  here). Resumes only on a reply from a trusted team member (see
  [Trusted authors](#trusted-authors)), surfaced by `getInbox` or read by the drain.
- **Durability.** **Durable park, idempotent.** "Parked on a human" is a distinct
  durable state the stall sweep must never reclaim. Order the effects so the
  durable label lands before the stop, and a retry after a partial failure
  converges on the full parked state (label present, question posted, assigned)
  without duplicating the question.
- **Degradation.** Every effect must be durable, or the park is unsafe. If the
  label cannot be written, the park has failed and must **surface loudly** rather
  than stop silently: a silent stop with no durable park is unrecoverable.

#### `link(a: WorkItem, b: WorkItem, type: RelationType): Promise<void>`

- **Must do.** Create a typed relation of `type` between two items. Typed relations
  live in the graph, never in description prose.
- **Durability.** Durable and idempotent (the relation already existing is a
  no-op).
- **Degradation.** A tracker without typed relations of the requested kind falls
  back to the nearest supported kind, or records the link as structured metadata
  the adapter can read back. Never encode it in prose where `getRelations` cannot
  recover it. A failed write surfaces loudly.

#### `createSubIssue(parent: WorkItem, spec: SubIssueSpec): Promise<WorkItem>`

- **Must do.** Create a child item under `parent` (sub-issue promotion, which
  fires when `size` meets or exceeds the configured threshold). Return the created
  item **normalized as a `WorkItem`**, so the caller records its `identifier` as
  the task's canonical home. The description it authors **carries the
  `agent:provenance` signature** as its last line, under the same degradation rule
  as `comment`. A later write to that description **replaces** the signature rather
  than appending a second one — there is no ordering rule inside one body.
- **Durability.** Durable. Should guard against duplicate creation on retry
  (idempotency by a stable key where the tracker supports one).
- **Degradation.** A tracker without parent/child nesting falls back to a
  standalone item plus a typed `link(parent, child, 'related')`, so the relation is
  still recoverable. Failed creation surfaces loudly and returns no fabricated
  item.

### Optional verbs

The **16 required verbs listed above** must all be implemented: an adapter that
omits one does not conform, because some part of the engine will name it and find
nothing there. An **optional** verb is different — it may be absent, and an adapter
without it is still fully conforming. Three rules make absence safe:

1. **An adapter declares support, one way or the other.** In the **prose
   realization**, the adapter skill states it per verb — a "**supported**" or
   "**not supported**" line in its verb table, never silence (silence reads as an
   oversight, and a caller cannot act on an oversight). In the **typed
   realization**, the declaration is the method's presence: the field is optional
   (`completeProject?`), so `typeof adapter.completeProject === 'function'` is the
   check.

   The duty to declare binds adapters **authored or re-validated against 1.1.0 or
   later**. An adapter pinned to an earlier minor is necessarily silent about a
   verb that postdates it, and that silence is legitimate — so the reading rule
   covers it: **a caller that finds no declaration treats the verb as NOT
   supported** and takes its fallback path. Absent and undeclared resolve the same
   way; neither is an error.

2. **Every caller has a documented degradation for absence.** A caller that names
   an optional verb must say, in its own skill, what it does when the verb is not
   there. The degradation is always a real fallback path, not a stall.
3. **Absence is never an error.** A missing optional verb is not a failed write,
   not a thrown read, and not a reason to stop the loop. The caller takes its
   fallback path and **says which path it took**, so a human can tell "the adapter
   closed the project" from "the adapter cannot, so here is the recommendation".

Adding an optional verb is additive and therefore a **MINOR** bump (section 5).
An adapter pinned to an earlier minor stays conforming without implementing it.

#### `completeProject(project: WorkItemProject, outcome: ProjectOutcome): Promise<void>` — OPTIONAL

The only verb whose subject is a **project** rather than a `WorkItem`: it closes
out a whole project once its work is finished (`outcome: 'completed'`) or
abandoned (`outcome: 'canceled'`).

Worth knowing while you implement it: **the engine never produces `'canceled'`.**
Its DONE-stage oracle only ever resolves to completing a finished project, so
`'canceled'` is reachable only through a human-directed call. Implement the branch
— the guardrail and the idempotency rules apply to it identically — but do not
expect the loop to exercise it, and do not let it go untested for that reason.

- **Must do.** Move `project` into a state of the requested terminal category.
  **First, verify from live data that the project holds no open items** — no item
  in a non-terminal category (`backlog`, `unstarted`, `started`) — read at call
  time, never from a snapshot the caller passed in. Read them the exhaustive way:
  `getProject(id).children` is every item in the project, whereas
  `getProjectWork` is the dispatch-shaped **candidate** set and may legitimately
  omit an open item. If any open item remains, **refuse loudly**: report the open
  items and make no write.

  The guardrail is in the contract rather than in a caller because the failure it
  prevents is silent and permanent: **a terminal project hides its open items
  from dispatch forever.** Eligibility drops items in `completed`/`canceled`
  projects, so an item stranded inside a wrongly-closed project stops appearing in
  the ready queue, stops appearing in starvation counts, and nothing in the loop
  ever raises its hand about it. It is only found by a human reading the tracker.

- **Durability.** **Durable and idempotent.** A project already in the requested
  terminal state is a **no-op**, not an error — re-running converges. A project in
  the _other_ terminal state (asked to complete a canceled project, or the
  reverse) is a real state change and re-runs the open-items check like any other.

- **Degradation.** If the adapter cannot read the project's state, or cannot
  enumerate the project's items, it **refuses** — it never guesses that a project
  it cannot see is empty. A failed write surfaces loudly and never reports
  success. When the verb is **absent** entirely, callers fall back to their
  advisory path (recommend the close-out to the human and let them run it) and say
  that is what happened.

#### The intake trio — `listIntake` / `promote` / `resolveIntake` — OPTIONAL

The three verbs TRIAGE's **Path C** needs (`triaging-work`, _Path C — Report_).
They exist because a **report from outside the team** and the **work it might
cause** are two objects with two lifecycles: the report's life belongs to the
reporter (received, acknowledged, resolved, told), the work's to the team. The
engine's rule is **link, do not move and do not mirror**, and these verbs are how
an adapter offers that without the generic layer learning anything about a
support inbox.

**Declare all three or none.** They are one capability, not three: an adapter
that can `promote` but cannot `resolveIntake` produces work while leaving the
reporter waiting forever, which is the exact failure Path C exists to prevent. A
caller finding a partial trio treats the capability as **not supported**.

`listIntake(source)` — **read.** Every unresolved report in one configured
source. Returns `IntakeReport[]`, never `WorkItem[]`: a report is not
dispatchable and must not be able to reach a dispatch queue by type confusion.

`promote(report, spec)` — **durable write.** Create a work item from `spec` in
the WORK tracker and link it to `report`. It **must not** move, re-parent, or
re-label the report itself, and **must not** copy the report's body into the new
item — the caller writes a clean description on purpose. Returns the created
`WorkItem`. Should guard against duplicate creation on retry where the tracker
offers a stable key.

`resolveIntake(report, outcome)` — **durable write.** Record one of Path C's six
exits on the report and, where the source supports it, say so to the reporter.
Idempotent: resolving an already-resolved report to the same outcome is a no-op.

- **Provenance.** Both writes author outward text, so both sign it exactly as
  the required writes do: the description `promote` creates carries the
  `agent:provenance` signature as its last line (as `createSubIssue`'s does), and
  any message `resolveIntake` leaves on the report carries the identity marker and
  the signature (as `comment` does), under the same degradation rule as `comment`.
  A reporter's reply to a decline or a question is then routable like any other.
- **Durability.** `listIntake` is a read. The other two are durable.
- **Degradation.** When the trio is **absent or partial**, Path C is
  unavailable: the caller says the install has no intake capability and stops
  rather than improvising one — it never falls back to Path B, because Path B
  converts in place and would destroy the receipt. A failed `promote` surfaces
  loudly and returns no fabricated item. A failed `resolveIntake` is reported
  **with the work item that was already created**, so a human can close the loop
  by hand rather than the promotion being silently orphaned.

### The code realization

Since **1.4.0** an adapter may carry code beside its skill, so the `flow` command
can run the mechanical steps without an agent re-reading prose. The code is
optional: an adapter with none still conforms, and the `flow` command then
refuses the tracker commands with "the `<tracker>` adapter has no code" (exit 3)
while the skill keeps working.

**The file.** `adapter.ts` in the same folder as the adapter's `SKILL.md` (a
project adapter's `.agents/flow/adapters/<tracker>/`, or a shipped adapter's
folder in the plugin). `flow` finds it through the same resolver that finds the
skill, so a project adapter always wins over a shipped one.

**The module.** `flow` refuses to load code whose `CONTRACT_VERSION` major is
below 3: older code cannot say whether a comment's author is a team member.
It exports two things:

```ts
export const CONTRACT_VERSION: string; // the contract version it targets, e.g. '3.1.0'
export function createAdapter(ctx: AdapterContext): CodeAdapter;
```

`flow` runs the file with Node's type stripping, so it is plain TypeScript with
no build step. A project adapter needs no imports from flow: `AdapterContext`
hands it everything at run time, and it may `import type` the shapes from the
plugin's `scripts/tracker/types.ts` only when it lives where that path resolves.

**The context.** `flow` builds it once per run:

```ts
interface AdapterContext {
  config: FlowConfig; // the merged, validated flow config
  secrets: { trackerAccount?: string; trackerToken?: string };
  transport: TrackerTransport; // picked by connection.transport
  warn(message: string): void; // prints to stderr
}

interface TrackerTransport {
  kind: 'cli';
  /** Run an external command with no shell. Rejects when it cannot start or times out. */
  run(
    cmd: string,
    args: readonly string[],
    opts?: { timeoutMs?: number }
  ): Promise<{ code: number; stdout: string; stderr: string }>;
}
```

- The transport names no tracker and no command; the adapter supplies both, and
  passes every value as an argument, never through a shell.
- Only `connection.transport: "cli"` serves the `flow` command. An in-session
  transport (`mcp`) exists only inside an agent session: a child process cannot
  call it and cannot pin the acting identity, so `flow` refuses it (exit 3).
- Secrets never reach stdout, stderr or a file the adapter writes.

**The methods.** The adapter lists the ones it implements in
`capabilities`; a `flow` command that needs one the adapter lacks exits 3
naming it.

```ts
type Capability =
  | 'getCurrentUser'
  | 'getBacklogSnapshot'
  | 'getItem'
  | 'applyWorkState'
  | 'comment'
  | 'createItem'
  | 'getInbox'
  | 'getViewOrder'
  | 'setPositions';

interface CodeAdapter {
  capabilities: readonly Capability[];
  visibility?: 'public' | 'private'; // since 3.5.0: who can read the items; not declared = public
  getCurrentUser(): Promise<{ id: string; name?: string }>;
  getBacklogSnapshot(opts?: { includeClosed?: boolean }): Promise<BacklogSnapshot>;
  getItem(
    identifier: string,
    opts?: { comments?: number }
  ): Promise<WorkItem & { comments?: ItemComment[] }>;
  applyWorkState(item: WorkItem, change: WorkStateChange): Promise<void>;
  comment(item: WorkItem, body: string): Promise<void>;
  createItem?(item: NewItem): Promise<{ id: string; identifier: string; url: string }>; // since 2.2.0
  getInbox?(opts?: { since?: string }): Promise<InboxRead[]>; // since 3.0.0
  getViewOrder?(kind: 'issues' | 'projects', viewId: string): Promise<ViewEntry[]>; // since 3.4.0
  setPositions?(writes: readonly PositionWrite[]): Promise<void>; // since 3.4.0
}

interface ViewEntry {
  id: string; // tracker-native id, what a write takes
  key: string; // an issue's identifier, a project's id
  name: string; // an issue's title, a project's name
  position: number; // lower first
}

interface PositionWrite {
  kind: 'issues' | 'projects';
  id: string;
  key: string;
  position: number; // never exactly 0
}

interface InboxRead {
  item: WorkItem; // the item, normalized, as it is now
  itemId: string;
  occurredAt: string; // ISO-8601 with a zone: the comment's own creation time
  comment: { id: string; author: string; authorIsTrusted: boolean; mentions: string[]; body: string };
}

interface NewItem {
  title: string;
  description: string; // already signed by the caller
  labels: string[]; // generic families; each must be a label the team has
  project?: string; // a project of the team, by id or exact name
  parent?: string; // the parent's identifier; it must be the team's own
  priority?: 0 | 1 | 2 | 3 | 4;
  size?: number | string; // since 3.1.0: the estimate, in the tracker's shape (points or a t-shirt size)
  key?: string; // idempotency key: a second create with the same key returns the first item
  optionalLabels?: string[]; // since 3.3.0: added only when the team has the label; one it lacks is skipped, never refused
}

interface BacklogSnapshot {
  v: 1;
  tracker: string;
  team: { key: string | null; id: string | null };
  fetchedAt: string; // ISO-8601
  items: WorkItem[]; // every OPEN item of the team, fully normalized
  closed: { identifier: string; title: string; stateCategory: 'completed' | 'canceled' }[];
  projects: WorkItemProject[]; // only the projects the items reference
}

interface ItemComment {
  id: string;
  author: string; // '' when the tracker gives none
  authorIsTrusted: boolean; // since 3.0.0: see "Trusted authors"
  body: string;
  createdAt: string;
}

interface WorkStateChange {
  stateCategory?: StateCategory; // move to a state of this category; absent = leave
  agentLabel?: string | null; // the one agent/* label; null = remove all; absent = leave
  stageLabel?: string | null; // the one stage/* label; null = remove all; absent = leave
  typeLabel?: string; // since 3.3.0: the one type/* label; absent = leave
  dropLabels?: string[]; // since 3.3.0: labels to remove, whatever their family; absent = none
  optionalLabels?: string[]; // since 3.3.0: added only when the team has the label; one it lacks is skipped, never refused
}
```

The label set a write leaves is `labelsAfterChange(current, change)` from
`scripts/work-state.ts`: each named family (`agent/*`, `stage/*`, `type/*`) is
replaced, then `dropLabels` go and `optionalLabels` are added. An adapter
drops from that set any `optionalLabels` entry the team lacks (and the item
does not already carry) instead of refusing the write; every other unknown
label is still refused. The read-back after the write checks the named
families and that each dropped label is gone, and never asks for an optional
label. `flow create` uses `NewItem.optionalLabels`, and `flow triage --type`
uses the three change fields, for the bare `Bug`, `Improvement` and `Feature`
labels a `type/*` label implies (`scripts/type-labels.ts`).

| Method               | The verb it realizes                        | Used by                                             |
| -------------------- | ------------------------------------------- | --------------------------------------------------- |
| `getCurrentUser`     | `getCurrentUser`                            | `flow next`, `flow audit`                           |
| `getBacklogSnapshot` | `getBacklogSnapshot` (optional read, below) | `flow snapshot`, `next`, `audit`, `status`          |
| `getItem`            | `getItem` (optional read, below)            | every write, to check it landed; `flow status <id>` |
| `applyWorkState`     | `claim` and `transition`                    | `flow claim`, `release`, `done`, `stage`, `triage`  |
| `comment`            | `comment`                                   | `flow release --reason`, `flow done`                |
| `createItem`         | creating an item (capture, follow-ups)      | `flow create`, `flow selftest --file`               |
| `getInbox`           | `getInbox` (since 3.0.0)                    | `flow inbox`, the only inbox read a model may use   |
| `getViewOrder`       | reading a saved view's order (since 3.4.0)  | `flow order --write-order`, `--check-order`         |
| `setPositions`       | writing manual positions (since 3.4.0)      | `flow order --write-order`, the drain after a claim |

**The two optional reads.**

- `getBacklogSnapshot(opts)` returns one pull of the configured team's backlog:
  every open item, normalized exactly as `getEligibleWork` normalizes it, plus
  closed items as titles when `includeClosed` is set (each with `closedAt`, when
  the tracker can say when it closed), plus only the projects those items
  reference. It is scoped to the configured team and never returns
  another team's item: an identifier outside the team is dropped with a warning.
  It is also what the backlog groom reads. Since 3.2.0 it may carry
  `projectInfo`: every open project of the team as `{ id, name, slugId,
  statusType, priority?, targetDate?, labels, blockedBy, createdAt?,
  sortOrder? }`, where `statusType` is `started`, `planned`, `paused`,
  `backlog`, `completed` or `canceled`, `labels` are re-namespaced like an
  item's, and `blockedBy` lists the ids of the projects this one waits on. The
  work order (`flow order`) ranks projects from it; without it, flow ranks the
  referenced projects by status alone.
- `getItem(identifier, opts)` returns one item, normalized the same way, with its
  latest `opts.comments` comments oldest first when asked. An item that does not
  exist, or belongs to another team, is a precondition failure (exit 5), not an
  empty result. Labels it cannot read in full **throw**: a short list can read as
  an item no longer waiting, and that drops a person's recorded answer.
- Like every read, both **throw** when the tracker cannot be reached.

**`createItem` (since 2.2.0) files a new item in the configured team.**

- It reads the team's labels first and refuses, creating nothing: a label the
  team does not have (an adapter never creates labels), two labels of one group
  (a tracker applies one label per group), and any `agent/*` label (a new item
  is never ready: readiness is triage's decision) except `agent/from-outside`,
  which marks an item captured from outside the team. An adapter that predates
  that exception refuses it, so a capture fails loudly instead of filing an
  unmarked item. It finds the project by id or
  exact name with a filtered read, so no page limit can miss it, and refuses a
  project or parent that is missing or another team's.
- It sets the `size` asked for as the tracker's estimate (since 3.1.0). A size
  the tracker cannot hold (a t-shirt size where estimates are points) is
  refused before any write, never dropped.
- The item lands where the tracker puts new work (Linear: its triage state).
- It creates at most one item per call and returns its `id`, `identifier` and a
  `url` a person can open. It throws when the tracker does not confirm.
- **Idempotent with a `key`.** A key names one OPEN item: while that item is
  open, a second call with the key returns it. Once it is closed or archived,
  the key moves on (chained with the old item's identifier) and the call makes
  a new item, so a failure that returns long after its item closed, even one
  archived out of every snapshot, is filed again. A key is scoped to the
  configured team: the same key in another team, or another workspace, names a
  different item. On Linear the team id and the key become the issue's
  client-chosen id, so a create that times out after Linear accepted it is
  found by that id, and a second run filing the same failure at the same time
  gets "already exists" and returns the first run's item. Callers still dedupe
  first by a fingerprint in the description, which also finds items filed
  before keys existed.
- It is optional: without it, `flow` lists what it would file and creates
  nothing.

**`applyWorkState` is the code realization of `claim` and `transition`.**

- The `flow` command decides the change; the adapter only applies it. The change
  for each event (claim, release, done, moving to a stage) is written once, in
  flow's work-state rule, and the adapter never second-guesses it.
- For each label family the change names, the adapter removes every label of
  that family and adds the change's label (when it is a string). Every other
  label is kept.
- It computes the new label set from a read taken **immediately before the
  write**, never from the `item` it was handed: a label set written from an
  older read silently deletes labels another session added in between.
- It writes the labels and the state in **one** tracker write where the tracker
  allows it. Where it cannot, it writes the labels first, the same order `claim`
  requires.
- The state it moves to is a state of the change's category (for a tracker with
  several, a stable choice such as the first in the team's order).
- It never creates a label. A label the tracker does not have is a failed write
  that names the label.
- After every write the `flow` command re-reads the item with `getItem` and
  exits 4 when the tracker disagrees with the change. A write the tracker
  reported as done but did not keep is caught there, never trusted.

**`getViewOrder` and `setPositions` (since 3.4.0) keep a saved view in the
work order.** Both are optional; without them `flow order --write-order` and
`--check-order` exit 3 naming the missing one.

- `getViewOrder(kind, viewId)` returns the view's members, lower position
  first, each as `{ id, key, name, position }`: the key is an issue's
  identifier or a project's id. It throws a `ConfigError` (exit 3) when the
  view does not exist or lists the other kind, and drops another team's issue
  or project with a warning. Read-only.
- `setPositions(writes)` writes the position field and nothing else, one
  tracker write per entry, in order. It writes an issue by its key, so the
  check is on what is written: before any write it refuses an issue key
  outside the team, a project that is not one of the team's (exit 5) and a
  position of exactly 0. It throws on the
  first write the tracker does not confirm; `flow` writes only positions that
  differ, so a rerun picks up where it stopped. After writing, `flow` reads
  the views back and exits 4 when the order did not stick. A short lock keeps
  two writing runs from interleaving. `flow` calls it with at most 10 writes
  at a time, pauses between calls, and writes at most `order.maxWrites`
  positions per run.
- The order `flow` writes: the ranked members the view shows, best first,
  then every other member in one block, in the order it had. A member the
  order does not rank (blocked, waiting for triage, new) sitting above the
  last ranked one is drift.
- Where a tracker keeps one position per item for every list ordered by hand
  (Linear's `sortOrder`), say so in the adapter's docs: a write moves the item
  in every such list, not just the view.

**Errors.** Anything a method throws becomes exit 4 ("could not reach the
tracker"), unless it is one of flow's own typed errors, which keep their code.
A method must never return an empty result for a read it could not make.

---

## 4. Conformance invariants

These are the checkable rules `scripts/validate-adapter.ts` asserts against an
adapter's normalized output. Each carries a short id the validator references.

**INV-1 - All five state categories are representable.** Every `stateCategory` the
adapter emits is one of exactly `backlog | unstarted | started | completed |
canceled`. The validator feeds states of each native category and asserts each
maps to one of the five; a holding or un-triaged native state maps to `backlog`.
No sixth category is ever emitted.

**INV-2 - Required fields present and correctly typed.** Every `WorkItem` carries
the required fields with correct types: `id` (non-empty `string`), `identifier`
(non-empty `string`), `title` (`string`), `description` (`string`), `type` (one of
the seven `WorkItemType` values), `stateCategory` (one of the five categories),
`stateName` (`string`), `parent` (`string | null`), `relations` (an object whose
`blocks`/`blockedBy`/`children`/`relatedTo` are `string[]` and whose `duplicateOf`
is an optional `string`), and `labels` (`string[]`). Optional fields (`priority`,
`size`, `project`, `assignee`, `agentDisposition`, `createdAt`, `updatedAt`, `dueDate`,
`triage`, `pin`) are either absent
or correctly typed (`priority` in `{0,1,2,3,4}`; `size` a non-empty `string` or a
non-negative finite `number`;
`agentDisposition` one of its four values). A missing optional MUST be `undefined`,
never a fabricated value (neutral is not "smallest" or "lowest").

**INV-3 - Relation references resolve.** Every identifier in `relations.blockedBy`
(and in `blocks`, `children`, `relatedTo`, `duplicateOf`) is in the **human-key
`identifier` form**, never a tracker-native id. Within a single `getEligibleWork()`
or `getProjectWork()` response, each `blockedBy` reference to an item that is still
open resolves to a member of the returned set; a reference absent from the set is a
closed or out-of-scope item and is treated as non-blocking (neutral). The validator
asserts: no `blockedBy` id has a native-id shape, and every `blockedBy` id either
resolves in-set or is provably terminal/closed.

**INV-4 - Labels are re-namespaced into the generic families.** `labels[]`
contains generic-family labels, not raw native leaf labels or tracker-specific
groupings. The validator asserts the disposition, stage, and type signals appear in
their namespaced form: `agentDisposition` is consistent with an `agent/*` label,
the stage projection appears as a `stage/*` label, and `type` matches a `type/*`
label. A bare leaf (for example `ready` instead of `agent/ready`) fails this
invariant.

**INV-5 - The readiness gate is the `agent/ready` label.** The dispatch
eligibility pass admits an item **only if** it carries the literal, re-namespaced
`agent/ready` label; the adapter must express readiness as that label and nothing
else (not a bare leaf, not a separate field). `getEligibleWork()` and
`getProjectWork()` return the full **candidate** set (items carrying `agent/ready`
**plus** dispatchable-category items that lack it, the "shapeable" set), so the loop
can distinguish done from starved; the engine's eligibility pass, not the adapter,
drops the non-ready items. The validator asserts: (a) every item the eligibility
pass admits carries `agent/ready`, and (b) the readiness signal never appears as a
bare leaf label, which would silently fail the gate.

> Note on INV-5: the verb is named `getEligibleWork`, but it returns **candidates**,
> not pre-filtered eligible work. The `agent/ready` gate is enforced downstream by
> the engine's eligibility pass; the candidate set deliberately includes shapeable,
> not-yet-ready items so starvation ("ready: 0 but shapeable work waits") is
> detectable rather than silently read as "done". An adapter that pre-filters to
> only `agent/ready` items would break starvation detection, so it must not.

**INV-6 - Every comment says whether its author is trusted.** Every comment
`getInbox` or `getItem` returns carries a boolean `authorIsTrusted`, set as
[Trusted authors](#trusted-authors) says; a comment with no author is never
`true`. The fixture must hold comments, at least one from a trusted author and
one from a **named** untrusted one (a guest or an integration; a comment with no
author does not count, since it is untrusted by rule), so an adapter that never
reads membership cannot pass. Since 3.0.0 the fixture is
`{ "items": [...], "comments": [...] }`; a bare array of items fails INV-6.

---

## 5. Versioning

This contract carries a **semver version** (see the top of this file). An adapter
**declares the contract version it targets** (an exported `CONTRACT_VERSION`
constant or a manifest field). That declaration is checked when the adapter is
authored or re-validated against a bumped contract (the `building-adapters`
definition of done), not by `validate-adapter.ts` — the harness reads a fixture of
normalized `WorkItem`s, so it can assert an adapter's **output**, never its
declaration.

- **MAJOR bump** - a breaking change to the `WorkItem` shape, a verb signature, or
  an invariant. Adopters MUST re-validate and likely regenerate their adapter; an
  adapter pinned to an older major is not guaranteed to conform.
- **MINOR bump** - additive only (a new optional field, a new verb, a relaxed
  rule). Existing adapters keep working but SHOULD re-validate to adopt the
  addition.
- **PATCH bump** - clarification or wording only; no behavioral change.

### What each version added

- **3.6.0** - additive (MINOR): who may pin. `pin` gains optional
  `actorIsTrusted`: whether the label was added from a team member's account, by
  them or by an app or agent working for them, and the tracker doesn't record
  that an app added it (the `authorIsTrusted` rule). The work order ignores a pin whose value is `false`,
  and GRM-17 flags it. `pin.reason` now comes only from a team member's comment.
  An adapter whose items people outside the team can open must always set the
  field, `false` when it cannot tell. Without the field a pin counts, as before, so an
  adapter at 3.5 still loads.
- **3.5.0** - additive (MINOR, DOR-5047): the code adapter may declare
  `visibility`, `public` or `private`. Flow signs tracker text in full only for
  `private`; an older adapter, which declares nothing, still loads and its
  tracker text is signed as public.
- **3.4.0** - additive (MINOR, DOR-5068): a saved view's manual order. Two
  optional methods, `getViewOrder` and `setPositions` (rules under the code
  realization). `flow order --write-order` and `--check-order` refuse an adapter
  that targets an older contract or lacks either. An adapter at 3.3 still loads,
  and every other verb works as before.

- **3.3.0** - additive (MINOR, DOR-5069): reclassifying and optional labels.
  `NewItem` gains optional `optionalLabels`, and `WorkStateChange` gains
  optional `typeLabel`, `dropLabels` and `optionalLabels` (rules under the
  `WorkStateChange` shape). `flow triage --type` refuses, before any write, an
  adapter that targets an older contract, which would drop the type change
  without a word. An adapter at 3.2 still loads: `flow create` files without
  the optional label, and every other verb works as before.
- **3.2.0** - additive (MINOR, DOR-5063): the work order's reads. `WorkItem`
  gains optional `dueDate`, `triage` (the tracker's triage inbox, still the
  `backlog` category) and `pin` (who added the `pin` label, when, and the
  reason from the latest `pin:` comment); `getBacklogSnapshot` may carry
  `projectInfo`. `flow order` and `flow next` under `dispatch.ladder: "v2"`
  read them, and the groom's GRM-17 flags a pin with no reason or one added by
  an account outside `order.pinSetters`. An adapter at 3.1 still loads: its
  items rank with no due date, nothing reads as in triage, its pins carry no
  reason (GRM-17 flags them) and its projects rank by status alone.
- **3.1.0** - additive (MINOR, DOR-4546): `NewItem` gains an optional `size`,
  which `createItem` writes as the tracker's estimate (and refuses when the
  tracker cannot hold its shape), and `WorkItem` gains an optional
  `updatedAt`, the time of the item's last change. `flow create` now files
  only a triaged item (type, priority 1-4, size, project, proof and done-when
  sections) and checks the open items for a near-duplicate title first; the
  groom's GRM-16 reads `updatedAt` to close a Could left untouched past
  `groom.couldExpiryDays` (60 days unless set). An adapter at 3.0 still loads, but `flow create`, which always sends a
  size, refuses it (exit 3) until it is regenerated, rather than file an
  unsized item; its items carry no `updatedAt` (GRM-16 then falls back to
  `createdAt`).
- **3.0.2** - wording (PATCH, DOR-3777): `getItem` throws when it cannot read an
  item's labels in full. The shipped Linear code now does.
- **3.0.1** - wording (PATCH, DOR-3677): a trusted author is a member of the
  configured team where the tracker has teams, not only of the workspace; an
  app's comment for a member is untrusted, and a member's own API key acts as
  the member; the marker grants nothing; an acting `flow inbox` entry carries
  the item's title. The shipped Linear code now checks the team and Linear's
  `botActor`.
- **3.0.0** - **only a team member's comment starts or resumes a turn**
  (MAJOR, DOR-3669). Every comment gains a required `authorIsTrusted`, read
  from the tracker's own membership data and `false` when the adapter cannot
  tell (section 3, [Trusted authors](#trusted-authors)), and INV-6 checks it.
  This deliberately reverses 1.3.1's rule that a reply with no author resumes
  a parked item on its text: no tracker can vouch for it. The code realization
  gains `getInbox`, and a model session reads the inbox only through
  `flow inbox`, so membership is parsed by code and an untrusted comment's text
  never reaches a model. `flow` refuses to load
  adapter code below 3.0.0, and a prose adapter that leaves the field out has
  every comment treated as untrusted, so nothing it reads starts a turn until it
  is regenerated.
- **2.2.0** - **`createItem`**, an optional sixth method that files a new item
  in the configured team (section 3, "`createItem`"). Optional, so additive
  (MINOR). `flow selftest --file` creates through it, after deduping by a
  fingerprint in the description, with a `key` made of the fingerprint and
  every item already filed for it, so a failure that returns after its item
  closed gets a new key and a new item.
- **2.1.0** - a closed item in the backlog snapshot may carry **`closedAt`**,
  the date it was completed or canceled (section 3, "The two optional reads").
  Optional, so additive (MINOR): an adapter that cannot tell leaves it out, and
  a reader treats an undated close as recent. `flow selftest --file` uses it to
  refile over a cancel only after 90 days, and a completed item only when the
  failure is newer.
- **2.0.0** - **state, `agent/*` and `stage/*` agree** (MAJOR). `claim` now
  removes `agent/ready` and every `stage/*` label, and `transition` to a stage
  whose category is `started` or `completed` removes every `stage/*` label
  instead of setting one; the run record carries the stage while the item is
  started. `needsInput` sets `agent/needs-input` and leaves the state alone.
  This breaks 1.x's "set the stage's label" rule, so it is a major bump. The
  `flow audit` oracle's GRM-15 checks the rule (`STATE-1..5`): an adapter still
  on 1.x keeps working but trips `STATE-2` on every started item until it is
  regenerated, and the audit names each one.
- **1.4.0** - added the **code realization** (section 3,
  [The code realization](#the-code-realization)): an optional `adapter.ts` beside
  the skill exporting `CONTRACT_VERSION` and `createAdapter(ctx)`, the
  `AdapterContext` the `flow` command hands it, and five methods. `getItem` and
  `getBacklogSnapshot` join the contract as optional reads, and `applyWorkState`
  is the code realization of `claim` and `transition`, applying the change flow's
  work-state rule computes. Additive: an adapter with no code still conforms at
  1.4.0; it simply cannot serve the `flow` command.
- **1.3.1** - spelled out what `getInbox` always had to return: every entry's
  `itemId`, and an `occurredAt` that is an ISO-8601 date-time with an explicit
  zone (section 3). The engine now drops, with a warning, an entry whose
  `occurredAt` is anything else or lies in the future, or that has no comment,
  because one such value used to become the inbox watermark and silence it for
  good. A clarification of the existing shape: an adapter that already emits
  the tracker's own timestamps still conforms unchanged.
- **1.3.0** - added the optional **intake trio** — `listIntake`, `promote` and
  `resolveIntake` (section 3) — plus the `IntakeSource`, `IntakeReport` and
  `IntakeOutcome` types they carry. They serve TRIAGE's Path C, which promotes a
  report from outside the team into work without moving or mirroring it. Their
  outward text carries the 1.2.0 marker and signature. Additive and declared
  all-or-none: an adapter declaring `1.2.0`, `1.1.0` or `1.0.0` still conforms,
  and an install with no tracker intake source (`intake.sources`, or the older `connection.intake`) never reaches them.
- **1.2.0** - outward writes carry the **`agent:provenance` signature**
  ([`../docs/provenance.md`](../docs/provenance.md)) alongside the identity marker:
  `comment`, `needsInput`'s question, and the description `createSubIssue` authors.
  Additive, with a documented degradation (a tracker that mangles HTML comments
  posts unsigned and says so), so an adapter declaring `1.1.0` still conforms — it
  simply produces threads that route as unsigned. Adopters SHOULD re-validate to
  adopt it.
- **1.1.0** - added the first **optional** verb, `completeProject` (section 3),
  and the [optional-verb semantics](#optional-verbs) that make absence safe:
  declared support, a documented caller degradation, and absence-is-never-an-error.
  Additive: an adapter declaring `1.0.0` still conforms, since the 16 required
  verbs and every invariant are unchanged.
- **1.0.0** - the initial contract: the `WorkItem` model, 16 required verbs, and
  invariants INV-1 .. INV-5.

Adopters **pin** the contract version they generated against and **re-validate on
every contract bump**, so drift between the engine and a concrete adapter is caught
at validation time rather than at runtime.
