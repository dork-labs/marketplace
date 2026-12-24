/**
 * Settings keys flow does not know, at any depth (DOR-1221: an unknown key
 * never condemns the file; it is a warning).
 *
 * Two kinds of block meet an unknown key differently in Zod. A `.strict()`
 * block reports it as an `unrecognized_keys` issue, which fails the parse; a
 * plain block strips it without a word. {@link parseDroppingUnknownKeys}
 * handles both: it deletes each reported key from a copy of the input and
 * parses again, then compares the input with what the parse returned to name
 * any key a plain block stripped. Every other issue still fails the parse.
 *
 * Dropping is safe for what a parse decides, because an unknown key carries no
 * meaning to this flow: the copy that is parsed again differs from the input
 * only by keys the schema has no field for, so every value this flow does know
 * is checked exactly as it would have been. Only one thing changes: a key that
 * is a misspelling (`land.preArn` for `land.preArm`) leaves its field at the
 * default, which may be looser than what the person meant. So a key inside a
 * {@link FAIL_CLOSED_SETTINGS} entry stops the load. Everywhere else the load
 * only warns, and the actions a block governs refuse on one: the arm and the
 * open ({@link unknownKeysRefusal}), the drain, self-improvement, intake, the
 * claim and the inbox's comment answers.
 *
 * Each dropped key is kept as its path ({@link KeyPath}), and every check here
 * reads the path, never a dotted string: a JSON key may itself hold a dot
 * (`"lnad.preArm"` at the top level, `"qaLabel.//"` inside a block). The dotted
 * form ({@link keyName}) is only for what a person reads.
 *
 * @module @dorkos/flow/unknown-keys
 */

import type { z } from 'zod';

import { isPlainObject } from './_shared.ts';

/** A key's place in the settings: object keys and array indices, outermost first. */
export type KeyPath = readonly (string | number)[];

/**
 * How many times an unknown key is dropped and the input parsed again. One pass
 * finds every key Zod reports; the bound stops a schema that keeps reporting
 * new ones from looping.
 */
const MAX_PASSES = 8;

/** What {@link parseDroppingUnknownKeys} found. */
export interface DroppedParse<T> {
  /** The parse of the input with every unknown key dropped. */
  result: z.ZodSafeParseResult<T>;
  /** Each dropped key, as its path, in the order found. */
  dropped: KeyPath[];
}

/**
 * Parse `value`, dropping every key the schema has no field for, at any depth.
 *
 * @param schema - The schema to parse with.
 * @param value - The input. It is not changed.
 * @param prefix - The path `value` sits at, so a dropped key is named in full.
 * @returns The parse with the unknown keys dropped, and those keys.
 */
export function parseDroppingUnknownKeys<T>(
  schema: z.ZodType<T>,
  value: unknown,
  prefix: KeyPath = []
): DroppedParse<T> {
  const input: unknown = structuredClone(value);
  const dropped: KeyPath[] = [];
  let result = schema.safeParse(input);
  for (let pass = 0; pass < MAX_PASSES && !result.success; pass += 1) {
    let removed = 0;
    // Only a plain `unrecognized_keys` issue is acted on. In a union (a
    // `land.preArm` entry) Zod reports one when a single branch does not abort:
    // `{paths, run, workflow}` with no `wait` fails the workflow branch on the
    // missing `wait`, so it reads as a run check and `workflow` is dropped. An
    // entry whole as both kinds reports `invalid_union` instead, which is
    // never acted on, so it stays invalid.
    for (const issue of result.error.issues) {
      if (issue.code !== 'unrecognized_keys') continue;
      const holder = at(input, issue.path);
      if (!isPlainObject(holder)) continue;
      for (const key of issue.keys) {
        if (!Object.hasOwn(holder, key)) continue;
        delete holder[key];
        dropped.push([...prefix, ...pathOf(issue.path), key]);
        removed += 1;
      }
    }
    if (removed === 0) break;
    result = schema.safeParse(input);
  }
  if (result.success) stripped(input, result.data, [...prefix], dropped);
  return { result, dropped };
}

/**
 * The value at `path` inside `root`, or `undefined`.
 *
 * @param root - A parsed JSON value.
 * @param path - Object keys and array indices, as a Zod issue gives them.
 * @returns What sits there.
 */
export function at(root: unknown, path: readonly PropertyKey[]): unknown {
  let cursor = root;
  for (const step of path) {
    if (Array.isArray(cursor) && typeof step === 'number') cursor = cursor[step];
    else if (isPlainObject(cursor) && typeof step === 'string') cursor = cursor[step];
    else return undefined;
  }
  return cursor;
}

/** A Zod issue path as a {@link KeyPath}. JSON holds no symbol keys. */
function pathOf(path: readonly PropertyKey[]): (string | number)[] {
  return path.map((step) => (typeof step === 'number' ? step : String(step)));
}

/**
 * Add each key a plain (non-strict) block stripped: a key in the input that the
 * parsed output does not have at the same place. The config schema has no
 * transforms, so a known key is never missing from the output.
 */
function stripped(
  input: unknown,
  output: unknown,
  path: (string | number)[],
  dropped: KeyPath[]
): void {
  if (isPlainObject(input) && isPlainObject(output)) {
    for (const [key, value] of Object.entries(input)) {
      if (!Object.hasOwn(output, key)) dropped.push([...path, key]);
      else stripped(value, output[key], [...path, key], dropped);
    }
  } else if (Array.isArray(input) && Array.isArray(output) && input.length === output.length) {
    input.forEach((entry, index) => stripped(entry, output[index], [...path, index], dropped));
  }
}

/**
 * A key's name as a person reads it: its path joined with dots
 * (`land.preArm.0.run`).
 *
 * @param path - The key's path.
 * @returns The dotted name.
 */
export function keyName(path: KeyPath): string {
  return path.map(String).join('.');
}

/** Whether `path` starts with every step of `block`. */
function startsWith(path: KeyPath, block: KeyPath): boolean {
  return block.length <= path.length && block.every((step, index) => path[index] === step);
}

/**
 * The settings that fail closed at load. Each is a limit a person may write
 * stricter than its default, read by commands that run work without a person
 * (plan approval, the circuit breaker, when to proceed without asking, how much
 * runs at once, the drain's permission mode, the self-test's spend). An unknown
 * key inside one (`autonomy.wipcap`, `gates.circuitBreaker.tokenBudgt`) may be a
 * misspelling of a limit, so it stops the load ({@link stopsTheLoad}). Two are
 * single values, which hold no key; a misspelling of one lands in its parent
 * block, which {@link PARENT_BLOCKS} covers.
 */
export const FAIL_CLOSED_SETTINGS: readonly KeyPath[] = [
  ['gates', 'planApproval'],
  ['gates', 'circuitBreaker'],
  ['involvement', 'calibration'],
  ['autonomy'],
  ['drain', 'permissionMode'],
  ['selfImprovement', 'selftest'],
];

/**
 * Whether a dropped key must stop the load: it sits inside a
 * {@link FAIL_CLOSED_SETTINGS} entry.
 *
 * @param key - Its path, as {@link parseDroppingUnknownKeys} gives it.
 * @returns `true` when the key may be a misspelled limit.
 */
export function stopsTheLoad(key: KeyPath): boolean {
  return (
    !isNote(key) &&
    FAIL_CLOSED_SETTINGS.some((setting) => key.length > setting.length && startsWith(key, setting))
  );
}

/**
 * The top-level blocks where an unknown key directly inside may misspell a
 * stricter setting, and the action that refuses on one. `gates`,
 * `involvement`, `drain` and `selfImprovement` hold a
 * {@link FAIL_CLOSED_SETTINGS} entry, so a key there may misspell it or its name
 * (`gates.planAproval`, `drain.permisionMode`). `ownership.claimUnassigned`
 * defaults to `true`, so a misspelled `false` would let flow claim unassigned
 * work. `comments` decides which comments the inbox hands over to answer. Today
 * code reads only `ambiguousBias`, whose default `quiet` is already the
 * stricter value, and `respondWhen` only in skill prose, so its refusal guards
 * mostly what a later flow wires up. A newer flow may also add a key, so
 * the load only warns, read commands keep working, and only the action the
 * block governs refuses.
 */
export const PARENT_BLOCKS = {
  gates: 'arm',
  involvement: 'arm',
  drain: 'drain',
  selfImprovement: 'self-improvement',
  ownership: 'claim',
  comments: 'comments',
} as const;

/** The dropped keys directly in a {@link PARENT_BLOCKS} entry that governs `action`. */
function directlyUnder(
  dropped: readonly KeyPath[],
  action: (typeof PARENT_BLOCKS)[keyof typeof PARENT_BLOCKS]
): KeyPath[] {
  return dropped.filter((key) => {
    const [parent] = key;
    return (
      key.length === 2 &&
      typeof parent === 'string' &&
      Object.hasOwn(PARENT_BLOCKS, parent) &&
      PARENT_BLOCKS[parent as keyof typeof PARENT_BLOCKS] === action
    );
  });
}

/**
 * The blocks where a missing value can be looser than one a person could
 * write, and that decide whether flow arms a PR or opens one: the landing
 * checks and opener, the open-PR cap, the merge-on-approval gate, and the
 * review a PR must pass before it opens. A key under one of them that this
 * flow does not know may be a misspelt stricter setting, so the arm and the
 * open refuse rather than fall back to the default.
 */
export const SAFETY_BLOCKS: readonly KeyPath[] = [
  ['land'],
  ['pr'],
  ['gates', 'review'],
  ['review'],
];

/**
 * The dropped keys inside any of `blocks`.
 *
 * @param dropped - Their paths, as {@link parseDroppingUnknownKeys} gives them.
 * @param blocks - The blocks' paths.
 * @returns Those inside one of the blocks, in order.
 */
export function unknownKeysUnder(
  dropped: readonly KeyPath[],
  blocks: readonly KeyPath[]
): KeyPath[] {
  return dropped.filter((key) => blocks.some((block) => startsWith(key, block)));
}

/**
 * The dropped keys that stop an arm or an open: those under
 * {@link SAFETY_BLOCKS}, those directly in `gates` or `involvement`, and any
 * top-level key but a `//` note, because a misspelled block name (`lnad`,
 * `reveiw`) drops the whole block.
 *
 * @param dropped - Their paths, as {@link parseDroppingUnknownKeys} gives them.
 * @returns Those keys, in order.
 */
export function unknownSafetyKeys(dropped: readonly KeyPath[]): KeyPath[] {
  const parents = new Set(directlyUnder(dropped, 'arm'));
  return dropped.filter(
    (key) =>
      key.length === 1 || parents.has(key) || unknownKeysUnder([key], SAFETY_BLOCKS).length > 0
  );
}

/**
 * The dropped top-level keys. A misspelled block name (`autonmy`, `drian`)
 * drops the whole block, so every action refuses on one.
 */
function topLevel(dropped: readonly KeyPath[]): KeyPath[] {
  return dropped.filter((key) => key.length === 1);
}

/**
 * Whether a key is a `//` note, at any depth: its own name is exactly `//`.
 * Notes never refuse anything.
 */
function isNote(key: KeyPath): boolean {
  return key.at(-1) === '//';
}

/** The sentence every refusal on an unknown key says. */
function refusal(found: readonly KeyPath[], doing: string): string | null {
  const keys = [...new Set(found.filter((key) => !isNote(key)).map(keyName))];
  if (keys.length === 0) return null;
  return `this flow does not know ${keys.join(', ')}, so it won't ${doing}. Update flow, or fix the name if it's misspelled.`;
}

/**
 * The blocks `flow intake` reads its sources from. Their entries were strict
 * before unknown keys were dropped; a misspelled `labels` would now read every
 * open issue, so intake refuses on one ({@link unknownIntakeRefusal}).
 */
export const INTAKE_BLOCKS: readonly KeyPath[] = [['intake'], ['connection', 'intake']];

/**
 * The `selfImprovement` sub-blocks that hold limits on what a run files
 * (`retro.maxItemsPerRun`). An unknown key anywhere under one refuses the run.
 */
export const SELF_IMPROVEMENT_LIMITS: readonly KeyPath[] = [['selfImprovement', 'retro']];

/**
 * The refusal for `flow intake` when its blocks hold keys this flow does not
 * know, or `null` when they do not.
 *
 * @param dropped - The path of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownIntakeRefusal(dropped: readonly KeyPath[]): string | null {
  return refusal(
    [...topLevel(dropped), ...unknownKeysUnder(dropped, INTAKE_BLOCKS)],
    'read intake'
  );
}

/**
 * The refusal for an arm or an open when the settings hold a key this flow
 * does not know where it guards them ({@link unknownSafetyKeys}), or `null`.
 *
 * @param dropped - The path of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownKeysRefusal(dropped: readonly KeyPath[]): string | null {
  return refusal(unknownSafetyKeys(dropped), 'arm or open a PR');
}

/**
 * The refusal for starting the drain when `drain` or `ownership` holds a key
 * this flow does not know directly in it, or `null`. The drain claims work
 * itself, without `flow claim`, so it refuses on the claim's block too.
 *
 * @param dropped - The path of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownDrainRefusal(dropped: readonly KeyPath[]): string | null {
  return refusal(
    [...topLevel(dropped), ...directlyUnder(dropped, 'drain'), ...directlyUnder(dropped, 'claim')],
    'start the drain'
  );
}

/**
 * The same refusal for every other verb that starts a session in
 * `drain.permissionMode` (the reviewer launch, a hand-off), or `null`.
 *
 * @param dropped - The path of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownSessionRefusal(dropped: readonly KeyPath[]): string | null {
  return refusal(
    [...topLevel(dropped), ...directlyUnder(dropped, 'drain')],
    'start an unattended session'
  );
}

/**
 * The refusal for `flow claim` when the settings hold a top-level key or a key
 * directly in `ownership` this flow does not know, or `null`.
 *
 * @param dropped - The path of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownClaimRefusal(dropped: readonly KeyPath[]): string | null {
  return refusal([...topLevel(dropped), ...directlyUnder(dropped, 'claim')], 'claim work');
}

/**
 * The refusal for `flow inbox` handing over comments to answer when the
 * settings hold a top-level key or a key directly in `comments` this flow does
 * not know, or `null`.
 *
 * @param dropped - The path of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownCommentsRefusal(dropped: readonly KeyPath[]): string | null {
  return refusal(
    [...topLevel(dropped), ...directlyUnder(dropped, 'comments')],
    'hand over comments to answer'
  );
}

/**
 * The refusal for a self-improvement run (the retro, the live self-test, filing
 * what either found) when `selfImprovement` holds a key this flow does not know
 * directly in it, or `null`.
 *
 * @param dropped - The path of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownSelfImprovementRefusal(dropped: readonly KeyPath[]): string | null {
  return refusal(
    [
      ...topLevel(dropped),
      ...directlyUnder(dropped, 'self-improvement'),
      ...unknownKeysUnder(dropped, SELF_IMPROVEMENT_LIMITS),
    ],
    'start a self-improve run'
  );
}
