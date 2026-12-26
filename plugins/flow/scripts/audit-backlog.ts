/*
 * audit-backlog.ts - the /flow backlog-groom invariant oracle.
 *
 * Asserts the eighteen groom invariants (GRM-1 .. GRM-18) against a snapshot of
 * NORMALIZED WorkItems - the whole live backlog as the adapter's
 * `getBacklogSnapshot()` verb emits it. Where validate-adapter.ts asks "did the
 * adapter normalize each item correctly?", this oracle asks "is the backlog
 * itself healthy enough to dispatch from?" - the machine-checked verification
 * gate the grooming-backlog skill runs before and after a groom.
 *
 * The invariants were extracted from the 2026-08-03 DorkOS tracker
 * reorganization, where every one of them was seeded with a synthetic violation
 * and proven to go red before being trusted (the engine-tests bad fixtures pin
 * that property permanently). They are tracker-neutral: the two Linear-only
 * checks from that run (nothing left in the Triage state, nothing in the
 * unmappable Duplicate state) are snapshot-time obligations of the ADAPTER,
 * documented in the tracker adapter skill, and never reach this oracle.
 *
 * This script is dependency-free by design (no zod; its only imports are node:fs,
 * node:url and the zero-dependency work-state.ts that GRM-15 reports from) and runs directly under `node --experimental-strip-types`, exactly
 * like the other oracle scripts in this directory (ADR-0294, ADR-0298). Schema
 * types are deliberately NOT imported here, even as `import type` - the checks
 * are hand-rolled over `unknown` so the oracle also survives a NON-conformant
 * snapshot without crashing (and so no value import can ever drag zod into the
 * shipped runtime; see DOR-863 for how that class of defect looks).
 *
 * Interface (matches validate-adapter.ts exactly):
 *   node --experimental-strip-types scripts/audit-backlog.ts --fixture <path>
 *   node --experimental-strip-types scripts/audit-backlog.ts        # stdin
 *   node --experimental-strip-types scripts/audit-backlog.ts --help
 *
 * Output (stdout): a JSON verdict { "ok": boolean, "failures": [{ "invariant", "detail" }] }.
 * Exit codes: 0 pass (ok:true) | 1 invariant failure (ok:false) | 2 invalid input.
 * Diagnostics go to stderr; stdout is always the JSON verdict.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { rankProjects } from './project-order.ts';
import type { ProjectInfo, WorkItem } from './work-item.ts';
import { DONE_WHEN_HEADINGS, hasDoneWhen } from './sections.ts';
import { BARE_TYPE_LABELS } from './type-labels.ts';
import { stateCoherence } from './work-state.ts';

/** State categories an item may still be worked FROM (open, not terminal). */
const OPEN_STATE_CATEGORIES: string[] = ['backlog', 'unstarted', 'started'];

/** State categories that end an item's life (terminal). */
const TERMINAL_STATE_CATEGORIES: string[] = ['completed', 'canceled'];

/** Project state categories that hide every item under them from dispatch. */
const DEAD_PROJECT_STATE_CATEGORIES: string[] = ['completed', 'canceled'];

/** The literal, re-namespaced readiness label that gates dispatch. */
const AGENT_READY_LABEL = 'agent/ready';

/** A single breached invariant in the verdict. */
interface Failure {
  /** The invariant identifier (`GRM-1` .. `GRM-18`, or `INPUT` for malformed input). */
  invariant: string;
  /** The aggregated human-readable breach detail(s). */
  detail: string;
}

/** The groom verdict written to stdout. */
interface Verdict {
  /** `true` when every invariant passed. */
  ok: boolean;
  /** One entry per breached invariant (empty when `ok`). */
  failures: Failure[];
}

/** Options the snapshot may carry alongside its items. */
interface AuditOpts {
  /** The dispatch agent's identity; a ready item assigned to it passes GRM-8. */
  agentIdentity?: string;
  /** Bare labels the team keeps on purpose (config `groom.unnamespacedLabels`); GRM-12 skips them. */
  unnamespacedLabels?: readonly string[];
  /** The time GRM-16 measures an item's age against, ISO-8601. Default: the wall clock. */
  now?: string;
  /** Days a waiting Could may go untouched (config `groom.couldExpiryDays`). Default: 60. */
  couldExpiryDays?: number;
  /** Labels that keep a Could from expiring (config `groom.neverExpireLabels`). Default: `["security", "needs-security-design"]`. */
  neverExpireLabels?: readonly string[];
  /** Accounts allowed to add the `pin` label (config `order.pinSetters`). Default: none, which flags no pin on who added it. */
  pinSetters?: readonly string[];
  /** Every open project of the team (the snapshot's `projectInfo`), for GRM-18. Absent: GRM-18 checks nothing. */
  projects?: readonly unknown[];
  /** How many projects may be Started at once (config `projects.startedCap`). Default: 6. */
  startedCap?: number;
  /** The label that keeps a project out of the agent order (config `order.personLabel`). Default: none. */
  personLabel?: string;
}

/** The parsed CLI arguments for the oracle. */
interface HarnessArgs {
  /** Whether `--help` / `-h` was passed. */
  help: boolean;
  /** The `--fixture <path>` value, or `undefined` to read the fixture from stdin. */
  fixturePath?: string;
}

const HELP = `audit-backlog - the /flow backlog-groom invariant oracle.

Asserts the eighteen groom invariants (GRM-1 .. GRM-18) against a snapshot of
NORMALIZED WorkItems - the whole live backlog, as the adapter's
getBacklogSnapshot() verb emits it. Run by the grooming-backlog skill before
and after a groom; runnable standalone for a read-only health check.

Usage:
  node --experimental-strip-types scripts/audit-backlog.ts --fixture <path>
  node --experimental-strip-types scripts/audit-backlog.ts        reads stdin
  node --experimental-strip-types scripts/audit-backlog.ts --help

Fixture: a JSON array of WorkItems, or
  { "items": [...], "opts": { "agentIdentity": "...", "unnamespacedLabels": ["..."],
    "now": "<ISO>", "couldExpiryDays": 60,
    "neverExpireLabels": ["security", "needs-security-design"],
    "pinSetters": ["<account id>"], "projects": [<ProjectInfo>...],
    "startedCap": 6, "personLabel": "owner/someone" } }.
Terminal items (completed/canceled) may be included for context; every
invariant below is asserted over OPEN items only, except GRM-14.

Verdict (stdout): { "ok": boolean, "failures": [{ "invariant": "GRM-N", "detail": "..." }] }
Exit codes: 0 pass (ok:true) | 1 invariant failure (ok:false) | 2 invalid input.

Invariants ("ready" = carries the literal agent/ready label):
  GRM-1   every open item has exactly one type/* label
  GRM-2   every open item has a project
  GRM-3   every open item has priority 1-4 (0 or absent fails - "none" sorts
          behind every concrete value in the ranking ladder)
  GRM-4   ready => size present (a missing estimate sorts last in its tier)
  GRM-5   ready => a "## Done when" or "## Validation criteria" section with
          text in it
  GRM-6   ready => "## On Completion" present in the description (DONE reads it)
  GRM-7   ready => no blockedBy entry that is itself open in the snapshot
          (the eligibility filter drops these; the label would be a lie)
  GRM-8   ready => unassigned, or assigned to opts.agentIdentity
          (claimAssignedToHuman defaults false; an assigned item never claims)
  GRM-9   ready => project stateCategory is not completed/canceled
  GRM-10  ready => carries a stage/* label (where a dispatched session resumes)
  GRM-11  no completed/canceled project holds an open item
  GRM-12  every label is namespaced family/leaf (a bare tracker default fails),
          except Bug, Improvement, Feature and the bare labels in
          opts.unnamespacedLabels
  GRM-13  no item carries more than one agent/* label
  GRM-14  duplicateOf set => the item is terminal (a live duplicate is unresolved)
  GRM-15  state coherence: state, agent/* and stage/* agree (STATE-1 .. STATE-5):
          at most one stage/* label, none on a started item, agent/claimed only
          when started, no agent/ready when started, no agent/completed when open
  GRM-16  no waiting Could (priority 4; backlog or unstarted, not agent/claimed)
          untouched for opts.couldExpiryDays (default 60) or more days (updatedAt,
          else createdAt, against opts.now): close it as canceled with the comment
          "Closed after <N> days as a Could. Reopen it if it matters." A Could
          carrying a label in opts.neverExpireLabels (default ["security",
          "needs-security-design"], matched without case, whole or as a
          family's leaf) never expires.
  GRM-17  every open item with the pin label has a reason (a comment starting
          "pin:", read into pin.reason), and, when opts.pinSetters is set, was
          pinned by one of those accounts (pin.actor); a pin added from outside
          the team (pin.actorIsTrusted false) always fails
  GRM-18  the projects in opts.projects are within opts.startedCap (default 6)
          Started at once, and every Started one has a priority and waits on
          no open project. A project with opts.personLabel is not counted. A target date is never required. A report for a
          person: flow never changes a project's status
`;

/** True for a non-array, non-null object. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for a string with at least one character. */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** True for an array whose every element is a string. */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/** A short, safe label for an item in failure details (its human key, or its index). */
function itemLabel(item: unknown, index: number): string {
  if (isPlainObject(item) && isNonEmptyString(item.identifier)) return item.identifier;
  return `item[${index}]`;
}

/** The item's labels as a string[], degrading a missing/wrong-typed value to []. */
function labelsOf(item: Record<string, unknown>): string[] {
  return isStringArray(item.labels) ? item.labels : [];
}

/** True when the item is in an open (non-terminal) state category. */
function isOpen(item: Record<string, unknown>): boolean {
  return (
    typeof item.stateCategory === 'string' && OPEN_STATE_CATEGORIES.includes(item.stateCategory)
  );
}

/** True when the item carries the literal agent/ready label. */
function isReady(item: Record<string, unknown>): boolean {
  return labelsOf(item).includes(AGENT_READY_LABEL);
}

/** The set of identifiers of items that are open within the snapshot. */
function buildOpenSet(items: readonly unknown[]): Set<string> {
  const open = new Set<string>();
  for (const item of items) {
    if (isPlainObject(item) && isNonEmptyString(item.identifier) && isOpen(item)) {
      open.add(item.identifier);
    }
  }
  return open;
}

/** One groom check: a callback from (items, opts) to breach detail strings. */
type Check = (items: readonly unknown[], opts: AuditOpts) => string[];

/**
 * Walk the OPEN items, collecting a breach detail per item the predicate flags.
 *
 * @param items - The snapshot items.
 * @param flag - Returns a breach detail for the item, or undefined to pass it.
 * @returns The collected breach details (empty = pass).
 */
function eachOpenItem(
  items: readonly unknown[],
  flag: (item: Record<string, unknown>, label: string) => string | undefined
): string[] {
  const details: string[] = [];
  items.forEach((item, index) => {
    if (!isPlainObject(item) || !isOpen(item)) return;
    const detail = flag(item, itemLabel(item, index));
    if (detail !== undefined) details.push(detail);
  });
  return details;
}

/** Like {@link eachOpenItem}, but only over open items that are READY. */
function eachReadyItem(
  items: readonly unknown[],
  flag: (item: Record<string, unknown>, label: string) => string | undefined
): string[] {
  return eachOpenItem(items, (item, label) => (isReady(item) ? flag(item, label) : undefined));
}

/** GRM-1 - every open item has exactly one type/* label. */
function checkGrm1(items: readonly unknown[]): string[] {
  return eachOpenItem(items, (item, label) => {
    const typeLabels = labelsOf(item).filter((lbl) => lbl.startsWith('type/'));
    if (typeLabels.length === 1) return undefined;
    return `${label} carries ${typeLabels.length} type/* labels (${typeLabels.join(', ') || 'none'}); exactly one is required - WorkItem.type derives from it`;
  });
}

/** GRM-2 - every open item has a project. */
function checkGrm2(items: readonly unknown[]): string[] {
  return eachOpenItem(items, (item, label) =>
    isPlainObject(item.project)
      ? undefined
      : `${label} has no project; a project is the programme home and feeds the projectStatus ranking tier`
  );
}

/** GRM-3 - every open item has a real priority (1-4; 0 or absent fails). */
function checkGrm3(items: readonly unknown[]): string[] {
  return eachOpenItem(items, (item, label) => {
    const p = item.priority;
    if (typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 4) return undefined;
    return `${label} has priority ${JSON.stringify(p)}; must be 1-4 - "none" (0) and absent both sort behind every concrete value in the ranking ladder`;
  });
}

/** GRM-4 - ready implies a size estimate is present. */
function checkGrm4(items: readonly unknown[]): string[] {
  return eachReadyItem(items, (item, label) => {
    const size = item.size;
    const hasSize =
      isNonEmptyString(size) || (typeof size === 'number' && Number.isFinite(size) && size >= 0);
    return hasSize
      ? undefined
      : `${label} is ready but has no size; a missing estimate sorts the item last in the size tier and disables sub-issue promotion`;
  });
}

/**
 * GRM-5 - ready implies a done-when section with text in it: `## Done when`
 * or `## Validation criteria`, read by `sections.ts`, the same reader the work
 * order's readiness and `flow create` use.
 */
function checkGrm5(items: readonly unknown[]): string[] {
  return eachReadyItem(items, (item, label) =>
    typeof item.description === 'string' && hasDoneWhen(item.description)
      ? undefined
      : `${label} is ready but its description lacks a done-when section with text in it (${DONE_WHEN_HEADINGS.map((name) => `"## ${name}"`).join(', ')}, at any heading level or as a bold label); the engine reads this section`
  );
}

/** GRM-6 - ready implies "## On Completion" in the description. */
function checkGrm6(items: readonly unknown[]): string[] {
  return eachReadyItem(items, (item, label) =>
    typeof item.description === 'string' && item.description.includes('## On Completion')
      ? undefined
      : `${label} is ready but its description lacks "## On Completion"; the DONE stage reads it to route follow-ups`
  );
}

/** GRM-7 - ready implies no blockedBy entry that is itself open in the snapshot. */
function checkGrm7(items: readonly unknown[]): string[] {
  const open = buildOpenSet(items);
  return eachReadyItem(items, (item, label) => {
    const relations = isPlainObject(item.relations) ? item.relations : {};
    const blockedBy = isStringArray(relations.blockedBy) ? relations.blockedBy : [];
    const live = blockedBy.filter((ref) => open.has(ref));
    return live.length === 0
      ? undefined
      : `${label} is ready but blocked by open ${live.join(', ')}; the eligibility filter drops it, so the ready label is a lie`;
  });
}

/**
 * GRM-8 - ready implies unassigned, or assigned to the dispatch agent's own
 * identity. `claimAssignedToHuman` defaults false, so a ready item assigned to
 * anyone else can never be claimed.
 */
function checkGrm8(items: readonly unknown[], opts: AuditOpts): string[] {
  return eachReadyItem(items, (item, label) => {
    const assignee = item.assignee;
    if (assignee === undefined) return undefined;
    if (isNonEmptyString(assignee) && assignee === opts.agentIdentity) return undefined;
    return `${label} is ready but assigned to ${JSON.stringify(assignee)}; claimAssignedToHuman defaults false, so it can never be claimed`;
  });
}

/** GRM-9 - ready implies the item's project is not completed/canceled. */
function checkGrm9(items: readonly unknown[]): string[] {
  return eachReadyItem(items, (item, label) => {
    const project = isPlainObject(item.project) ? item.project : undefined;
    const category = project?.stateCategory;
    return typeof category === 'string' && DEAD_PROJECT_STATE_CATEGORIES.includes(category)
      ? `${label} is ready but sits in a ${category} project; eligibility rule 4 drops every item under a dead project`
      : undefined;
  });
}

/** GRM-10 - ready implies a stage/* label is present. */
function checkGrm10(items: readonly unknown[]): string[] {
  return eachReadyItem(items, (item, label) =>
    labelsOf(item).some((lbl) => lbl.startsWith('stage/'))
      ? undefined
      : `${label} is ready but carries no stage/* label; the stage label is where a dispatched session resumes`
  );
}

/** GRM-11 - no completed/canceled project holds an open item. */
function checkGrm11(items: readonly unknown[]): string[] {
  return eachOpenItem(items, (item, label) => {
    const project = isPlainObject(item.project) ? item.project : undefined;
    const category = project?.stateCategory;
    return typeof category === 'string' && DEAD_PROJECT_STATE_CATEGORIES.includes(category)
      ? `${label} is open inside ${category} project ${JSON.stringify(project?.name ?? project?.id)}; closing a project permanently hides its open items from dispatch`
      : undefined;
  });
}

/**
 * GRM-12 - every label on an open item is namespaced family/leaf, except the
 * allowed bare ones and the bare `Bug`, `Improvement` and `Feature` type
 * labels, which `flow create` writes and the work order reads.
 */
function checkGrm12(items: readonly unknown[], opts: AuditOpts): string[] {
  const allowed = new Set([...BARE_TYPE_LABELS, ...(opts.unnamespacedLabels ?? [])]);
  return eachOpenItem(items, (item, label) => {
    const bare = labelsOf(item).filter((lbl) => !/^[^/]+\/.+$/.test(lbl) && !allowed.has(lbl));
    return bare.length === 0
      ? undefined
      : `${label} carries bare label(s) ${bare.join(', ')}; bare tracker labels other than Bug, Improvement and Feature are invisible to the engine and must be re-namespaced or removed`;
  });
}

/** GRM-13 - no item carries more than one agent/* label. */
function checkGrm13(items: readonly unknown[]): string[] {
  return eachOpenItem(items, (item, label) => {
    const agentLabels = labelsOf(item).filter((lbl) => lbl.startsWith('agent/'));
    return agentLabels.length <= 1
      ? undefined
      : `${label} carries ${agentLabels.length} agent/* labels (${agentLabels.join(', ')}); the durable agent state machine is single-valued`;
  });
}

/**
 * GRM-14 - duplicateOf set implies the item is terminal. A LIVE item still
 * pointing at its duplicate target is an unresolved merge: it double-counts in
 * every backlog view and can be dispatched alongside its twin. This is the one
 * invariant asserted over non-open items too (a terminal duplicate passes; the
 * check exists to catch the live ones, wherever they sit).
 */
function checkGrm14(items: readonly unknown[]): string[] {
  const details: string[] = [];
  items.forEach((item, index) => {
    if (!isPlainObject(item)) return;
    const relations = isPlainObject(item.relations) ? item.relations : {};
    if (!isNonEmptyString(relations.duplicateOf)) return;
    if (
      typeof item.stateCategory === 'string' &&
      TERMINAL_STATE_CATEGORIES.includes(item.stateCategory)
    )
      return;
    details.push(
      `${itemLabel(item, index)} has duplicateOf ${relations.duplicateOf} but is not terminal (stateCategory ${JSON.stringify(item.stateCategory)}); cancel the duplicate or drop the relation`
    );
  });
  return details;
}

/** The days a Could (priority 4) may sit untouched before the groom closes it, unless configured. */
const COULD_EXPIRY_DAYS = 60;

/** The labels that keep a Could from expiring, unless configured: security work is never closed for being old. */
const NEVER_EXPIRE_LABELS: readonly string[] = ['security', 'needs-security-design'];

/**
 * Whether an item carries one of the never-expire labels, matched without
 * case, whole or as a family's leaf (`security` matches `Security` and
 * `area/security`).
 */
function neverExpires(labels: readonly string[], names: readonly string[]): boolean {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  return labels.some((raw) => {
    const label = raw.toLowerCase();
    const leaf = label.includes('/') ? label.slice(label.indexOf('/') + 1) : label;
    return wanted.has(label) || wanted.has(leaf);
  });
}

/**
 * The comment the groom closes an expired Could with.
 *
 * @param days - The configured expiry, in days.
 * @returns The comment.
 */
function couldExpiryComment(days: number): string {
  return `Closed after ${days} days as a Could. Reopen it if it matters.`;
}

/** One day, in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000;

/** An open Could item past its expiry, as {@link expiredCoulds} reports it. */
interface ExpiredCould {
  /** The item's human key. */
  identifier: string;
  /** Its title. */
  title: string;
  /** Whole days since it was last touched. */
  days: number;
}

/**
 * The waiting Could (priority 4) items, in a `backlog` or `unstarted` state and
 * not `agent/claimed`, untouched for `days` or more days: the ones the groom
 * proposes to close as canceled with {@link couldExpiryComment}. A Could
 * carrying one of `keep` (by {@link neverExpires}) never expires. "Touched" is the tracker's `updatedAt`, else
 * `createdAt`; an item with neither, or an unreadable date, never expires
 * (missing is neutral). Every other priority is left alone.
 *
 * @param items - The snapshot's normalized WorkItems.
 * @param now - The time to measure against, ISO-8601. Default: the wall clock.
 * @param days - The expiry, in days. Default: {@link COULD_EXPIRY_DAYS}.
 * @param keep - The never-expire labels. Default: {@link NEVER_EXPIRE_LABELS}.
 * @returns The expired items, in snapshot order.
 */
function expiredCoulds(
  items: readonly unknown[],
  now?: string,
  days: number = COULD_EXPIRY_DAYS,
  keep: readonly string[] = NEVER_EXPIRE_LABELS
): ExpiredCould[] {
  const at = now === undefined ? Date.now() : Date.parse(now);
  const expired: ExpiredCould[] = [];
  items.forEach((item, index) => {
    if (!isPlainObject(item) || item.priority !== 4) return;
    // Waiting work only: a started or claimed Could is being worked on.
    if (item.stateCategory !== 'backlog' && item.stateCategory !== 'unstarted') return;
    if (labelsOf(item).includes('agent/claimed')) return;
    if (neverExpires(labelsOf(item), keep)) return;
    let touched: string | undefined;
    if (isNonEmptyString(item.updatedAt)) touched = item.updatedAt;
    else if (isNonEmptyString(item.createdAt)) touched = item.createdAt;
    if (touched === undefined) return;
    const since = Date.parse(touched);
    if (!Number.isFinite(since) || !Number.isFinite(at)) return;
    const untouched = Math.floor((at - since) / DAY_MS);
    if (untouched < days) return;
    expired.push({
      identifier: itemLabel(item, index),
      title: typeof item.title === 'string' ? item.title : '',
      days: untouched,
    });
  });
  return expired;
}

/** GRM-16 - no waiting Could untouched for the configured days or more. */
function checkGrm16(items: readonly unknown[], opts: AuditOpts): string[] {
  const days = opts.couldExpiryDays ?? COULD_EXPIRY_DAYS;
  return expiredCoulds(items, opts.now, days, opts.neverExpireLabels ?? NEVER_EXPIRE_LABELS).map(
    (could) =>
      `${could.identifier} is a Could untouched for ${could.days} days; close it as canceled with the comment "${couldExpiryComment(days)}"`
  );
}

/** The bare label that pins an item to the top of the work order. */
const PIN_LABEL = 'pin';

/**
 * GRM-17 - a pin carries its reason, and was set by someone allowed to. The
 * work order puts a pinned item above Urgent, so a pin nobody explained, or one
 * set by an account outside `order.pinSetters`, is flagged for a person.
 */
function checkGrm17(items: readonly unknown[], opts: AuditOpts): string[] {
  const setters = opts.pinSetters ?? [];
  return eachOpenItem(items, (item, label) => {
    if (!labelsOf(item).includes(PIN_LABEL)) return undefined;
    const pin = isPlainObject(item.pin) ? item.pin : {};
    const problems: string[] = [];
    if (!isNonEmptyString(pin.reason)) {
      problems.push(
        `${label} is pinned with no reason: add a comment starting "pin:" that says why`
      );
    }
    if (pin.actorIsTrusted === false) {
      problems.push(
        `${label} was pinned by an account outside the team, so the pin does not count: remove the label, or have a team member add it again`
      );
    }
    if (setters.length > 0 && !(isNonEmptyString(pin.actor) && setters.includes(pin.actor))) {
      const who = isNonEmptyString(pin.actor) ? pin.actor : 'an unknown account';
      problems.push(`${label} was pinned by ${who}, who is not in order.pinSetters`);
    }
    return problems.length === 0 ? undefined : problems.join('; ');
  });
}

/** `projects.startedCap`'s default, so the standalone oracle agrees with the config. */
const DEFAULT_STARTED_CAP = 6;

/**
 * GRM-18 - the project layer of the work order is in order (DOR-5067): no more
 * Started projects than `projects.startedCap`, and every Started one has a
 * priority and waits on no open project (a target date is never required).
 * It reports the work order's own project flags, so the groom and
 * `flow order --projects` always agree. Read only: a person pauses, finishes
 * or prioritizes a project; flow never changes one. Checks nothing when the snapshot carries no project info.
 */
function checkGrm18(items: readonly unknown[], opts: AuditOpts): string[] {
  if (!Array.isArray(opts.projects)) return [];
  const ranking = rankProjects(opts.projects as ProjectInfo[], items as WorkItem[], {
    orderKeys: [],
    sizeOrder: 'small-first',
    startedCap: opts.startedCap ?? DEFAULT_STARTED_CAP,
    ...(opts.personLabel === undefined ? {} : { personLabel: opts.personLabel }),
  });
  const details = [...ranking.flags];
  for (const project of ranking.now) {
    const flags = project.flags.filter((flag) => flag !== 'over cap');
    if (flags.length > 0) details.push(`Started project ${project.name}: ${flags.join(', ')}`);
  }
  return details;
}

/** One groom invariant: its id, a one-line summary, and the check that asserts it. */
interface Invariant {
  /** The invariant identifier, e.g. `GRM-4`. */
  id: string;
  /** What the invariant requires, in one line (the `--help` list, shortened). */
  summary: string;
  /** The check itself. */
  check: Check;
}

/**
 * Every groom invariant, in order. The one list: {@link audit} runs it, and the
 * `flow audit` verb renders its report from it, so a new invariant is one row
 * here and never a hard-coded range anywhere else.
 */
const INVARIANTS: readonly Invariant[] = [
  { id: 'GRM-1', summary: 'every open item has exactly one type/* label', check: checkGrm1 },
  { id: 'GRM-2', summary: 'every open item has a project', check: checkGrm2 },
  { id: 'GRM-3', summary: 'every open item has priority 1-4', check: checkGrm3 },
  { id: 'GRM-4', summary: 'a ready item has a size', check: checkGrm4 },
  {
    id: 'GRM-5',
    summary: 'a ready item has "## Done when" or "## Validation criteria"',
    check: checkGrm5,
  },
  { id: 'GRM-6', summary: 'a ready item has "## On Completion"', check: checkGrm6 },
  { id: 'GRM-7', summary: 'a ready item has no open blocker', check: checkGrm7 },
  { id: 'GRM-8', summary: 'a ready item is unassigned or assigned to the agent', check: checkGrm8 },
  { id: 'GRM-9', summary: "a ready item's project is not closed", check: checkGrm9 },
  { id: 'GRM-10', summary: 'a ready item carries a stage/* label', check: checkGrm10 },
  { id: 'GRM-11', summary: 'no closed project holds an open item', check: checkGrm11 },
  { id: 'GRM-12', summary: 'every label is namespaced family/leaf', check: checkGrm12 },
  { id: 'GRM-13', summary: 'no item carries more than one agent/* label', check: checkGrm13 },
  { id: 'GRM-14', summary: 'an item with duplicateOf is closed', check: checkGrm14 },
  {
    id: 'GRM-15',
    summary: 'state, the agent/* label and the stage/* label agree',
    check: checkGrm15,
  },
  { id: 'GRM-16', summary: 'no waiting Could untouched past its expiry', check: checkGrm16 },
  { id: 'GRM-17', summary: 'a pin has a reason and an allowed setter', check: checkGrm17 },
  {
    id: 'GRM-18',
    summary: 'Started projects are within the cap, prioritised and free to start',
    check: checkGrm18,
  },
];

/** One invariant's outcome: the breach details, one per offending item (empty = pass). */
interface InvariantResult {
  /** The invariant that was checked. */
  invariant: Invariant;
  /** One breach detail per offending item; empty when the invariant holds. */
  details: string[];
}

/**
 * Run every groom check in {@link INVARIANTS} and keep each breach detail
 * separate, for a caller that renders them one per line.
 *
 * @param items - The snapshot's normalized WorkItems.
 * @param opts - Snapshot options (the dispatch agent's identity for GRM-8).
 * @returns One result per invariant, in {@link INVARIANTS} order.
 */
function runInvariants(items: readonly unknown[], opts: AuditOpts = {}): InvariantResult[] {
  return INVARIANTS.map((invariant) => ({ invariant, details: invariant.check(items, opts) }));
}

/**
 * GRM-15 - state coherence (spec flow-cli-core §5): the tracker state, the one
 * agent/* label and the one stage/* label agree. Reports every STATE-n breach
 * per item from work-state.ts, the one place the rule is written.
 */
function checkGrm15(items: readonly unknown[]): string[] {
  return eachOpenItem(items, (item, label) => {
    const breaches = stateCoherence(item).map((v) => `${label} ${v.check}: ${v.detail}`);
    return breaches.length === 0 ? undefined : breaches.join('; ');
  });
}

/**
 * Fold per-invariant results into the verdict: one failures[] entry per
 * breached invariant, its details joined with `; `.
 *
 * @param results - What {@link runInvariants} returned.
 * @returns The groom verdict.
 */
function verdictOf(results: readonly InvariantResult[]): Verdict {
  const failures: Failure[] = results
    .filter((result) => result.details.length > 0)
    .map((result) => ({ invariant: result.invariant.id, detail: result.details.join('; ') }));
  return { ok: failures.length === 0, failures };
}

/**
 * Run every groom check in {@link INVARIANTS} over the snapshot and assemble
 * the verdict. One failures[] entry per breached invariant (details aggregated).
 *
 * @param items - The snapshot's normalized WorkItems.
 * @param opts - Snapshot options (the dispatch agent's identity for GRM-8).
 * @returns The groom verdict.
 */
function audit(items: readonly unknown[], opts: AuditOpts = {}): Verdict {
  return verdictOf(runInvariants(items, opts));
}

/**
 * Parse argv into `{ help, fixturePath }`. Accepts `--fixture <path>` and
 * `--fixture=<path>`.
 *
 * @param argv - Args after the node + script entries (`process.argv.slice(2)`).
 * @returns The parsed help flag and optional fixture path.
 */
function parseArgs(argv: readonly string[]): HarnessArgs {
  const out: HarnessArgs = { help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (arg === '--fixture') {
      out.fixturePath = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--fixture=')) {
      out.fixturePath = arg.slice('--fixture='.length);
    }
  }
  return out;
}

/**
 * Read the raw fixture text from the given path, or from stdin (fd 0) when absent.
 *
 * @param fixturePath - The `--fixture` path, or `undefined` to read stdin.
 * @returns The raw fixture text.
 */
function readRawInput(fixturePath?: string): string {
  return readFileSync(fixturePath ?? 0, 'utf8');
}

/**
 * Coerce a parsed snapshot (array, or `{ items, opts? }`) into items + opts,
 * or throw.
 *
 * @param parsed - The parsed-JSON snapshot value.
 * @returns The extracted items and options.
 */
function extractSnapshot(parsed: unknown): { items: unknown[]; opts: AuditOpts } {
  if (Array.isArray(parsed)) return { items: parsed, opts: {} };
  if (isPlainObject(parsed) && Array.isArray(parsed.items)) {
    const opts: AuditOpts = {};
    if (isPlainObject(parsed.opts) && isNonEmptyString(parsed.opts.agentIdentity)) {
      opts.agentIdentity = parsed.opts.agentIdentity;
    }
    if (isPlainObject(parsed.opts) && Array.isArray(parsed.opts.unnamespacedLabels)) {
      // Same rule as the config's groom.unnamespacedLabels: a bare label (no
      // slash, no surrounding space), so stdin cannot exempt a malformed one.
      opts.unnamespacedLabels = parsed.opts.unnamespacedLabels.filter(
        (label): label is string =>
          isNonEmptyString(label) && !label.includes('/') && label.trim() === label
      );
    }
    if (isPlainObject(parsed.opts) && isNonEmptyString(parsed.opts.now)) {
      opts.now = parsed.opts.now;
    }
    // The config's rule: a positive whole number of days; anything else keeps the default.
    const days = isPlainObject(parsed.opts) ? parsed.opts.couldExpiryDays : undefined;
    if (typeof days === 'number' && Number.isInteger(days) && days > 0) {
      opts.couldExpiryDays = days;
    }
    // A list of non-empty names, as the config allows; anything else keeps the default.
    const keep = isPlainObject(parsed.opts) ? parsed.opts.neverExpireLabels : undefined;
    if (Array.isArray(keep) && keep.every((name) => isNonEmptyString(name) && name.trim() !== '')) {
      opts.neverExpireLabels = keep;
    }
    // Account ids, as the config allows; anything else keeps the default (none).
    const setters = isPlainObject(parsed.opts) ? parsed.opts.pinSetters : undefined;
    if (Array.isArray(setters) && setters.every((id) => isNonEmptyString(id))) {
      opts.pinSetters = setters;
    }
    // Project objects for GRM-18; the ranking degrades on bad fields itself.
    const projects = isPlainObject(parsed.opts) ? parsed.opts.projects : undefined;
    if (Array.isArray(projects) && projects.every((project) => isPlainObject(project))) {
      opts.projects = projects;
    }
    // The config's rule: a positive whole number; anything else keeps the default.
    const cap = isPlainObject(parsed.opts) ? parsed.opts.startedCap : undefined;
    if (typeof cap === 'number' && Number.isInteger(cap) && cap > 0) opts.startedCap = cap;
    // A label, as the config allows; anything else keeps the default (none).
    const personLabel = isPlainObject(parsed.opts) ? parsed.opts.personLabel : undefined;
    if (isNonEmptyString(personLabel)) opts.personLabel = personLabel;
    return { items: parsed.items, opts };
  }
  throw new Error(
    'snapshot must be a JSON array of WorkItems, or an object { "items": [...], "opts"?: {...} }'
  );
}

/**
 * Whether this module is the process entry point (not imported by a test).
 *
 * @param metaUrl - The entry module's `import.meta.url`.
 * @returns `true` when this module is the process entry point.
 */
function invokedDirectly(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(entry);
  } catch {
    return false;
  }
}

/**
 * CLI entry. Returns the process exit code; writes the verdict to stdout.
 *
 * @param argv - Process args after node + script (`process.argv.slice(2)`).
 * @returns The exit code: 0 pass, 1 invariant failure, 2 invalid input.
 */
function main(argv: readonly string[]): number {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readRawInput(args.fixturePath));
  } catch (err) {
    const detail = `invalid input - could not read or parse the snapshot: ${(err as Error).message}`;
    process.stderr.write(`audit-backlog: ${detail}\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, failures: [{ invariant: 'INPUT', detail }] }, null, 2)}\n`
    );
    return 2;
  }

  let snapshot: { items: unknown[]; opts: AuditOpts };
  try {
    snapshot = extractSnapshot(parsed);
  } catch (err) {
    const detail = `invalid input - ${(err as Error).message}`;
    process.stderr.write(`audit-backlog: ${detail}\n`);
    process.stdout.write(
      `${JSON.stringify({ ok: false, failures: [{ invariant: 'INPUT', detail }] }, null, 2)}\n`
    );
    return 2;
  }

  const verdict = audit(snapshot.items, snapshot.opts);
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  if (!verdict.ok) {
    process.stderr.write(
      `audit-backlog: ${verdict.failures.length} invariant(s) failed: ${verdict.failures
        .map((f) => f.invariant)
        .join(', ')}\n`
    );
  }
  return verdict.ok ? 0 : 1;
}

if (invokedDirectly(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}

export {
  main,
  audit,
  runInvariants,
  verdictOf,
  expiredCoulds,
  INVARIANTS,
  COULD_EXPIRY_DAYS,
  NEVER_EXPIRE_LABELS,
  couldExpiryComment,
};
export type { AuditOpts, ExpiredCould, Failure, Invariant, InvariantResult, Verdict };
