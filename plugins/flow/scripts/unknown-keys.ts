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
 * open ({@link unknownKeysRefusal}), the drain, self-improvement and intake.
 *
 * @module @dorkos/flow/unknown-keys
 */

import type { z } from 'zod';

import { isPlainObject } from './_shared.ts';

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
  /** Each dropped key, as its dotted path (array entries by index), in the order found. */
  dropped: string[];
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
  prefix: readonly (string | number)[] = []
): DroppedParse<T> {
  const input: unknown = structuredClone(value);
  const dropped: string[] = [];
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
        dropped.push(dotted([...prefix, ...issue.path, key]));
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

/**
 * Add each key a plain (non-strict) block stripped: a key in the input that the
 * parsed output does not have at the same place. The config schema has no
 * transforms, so a known key is never missing from the output.
 */
function stripped(
  input: unknown,
  output: unknown,
  path: (string | number)[],
  dropped: string[]
): void {
  if (isPlainObject(input) && isPlainObject(output)) {
    for (const [key, value] of Object.entries(input)) {
      if (!Object.hasOwn(output, key)) dropped.push(dotted([...path, key]));
      else stripped(value, output[key], [...path, key], dropped);
    }
  } else if (Array.isArray(input) && Array.isArray(output) && input.length === output.length) {
    input.forEach((entry, index) => stripped(entry, output[index], [...path, index], dropped));
  }
}

/** A path as one dotted string: `land.preArm.0.run`. */
function dotted(path: readonly PropertyKey[]): string {
  return path.map(String).join('.');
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
export const FAIL_CLOSED_SETTINGS = [
  'gates.planApproval',
  'gates.circuitBreaker',
  'involvement.calibration',
  'autonomy',
  'drain.permissionMode',
  'selfImprovement.selftest',
] as const;

/**
 * Whether a dropped key must stop the load: it sits inside a
 * {@link FAIL_CLOSED_SETTINGS} entry.
 *
 * @param key - A dotted path, as {@link parseDroppingUnknownKeys} names it.
 * @returns `true` when the key may be a misspelled limit.
 */
export function stopsTheLoad(key: string): boolean {
  return !isNote(key) && FAIL_CLOSED_SETTINGS.some((setting) => key.startsWith(`${setting}.`));
}

/**
 * The blocks that hold a {@link FAIL_CLOSED_SETTINGS} entry, and what refuses on
 * an unknown key directly in each. A key there may misspell a fail-closed
 * setting or a block's name (`gates.planAproval`, `drain.permisionMode`), but a
 * newer flow may also add one, so the load only warns, read commands keep
 * working, and only the action the block governs refuses.
 */
export const PARENT_BLOCKS = {
  gates: 'arm',
  involvement: 'arm',
  drain: 'drain',
  selfImprovement: 'self-improvement',
} as const;

/** The dropped keys directly in a {@link PARENT_BLOCKS} entry that governs `action`. */
function directlyUnder(
  dropped: readonly string[],
  action: (typeof PARENT_BLOCKS)[keyof typeof PARENT_BLOCKS]
): string[] {
  return dropped.filter((key) => {
    const parent = key.includes('.') ? key.slice(0, key.lastIndexOf('.')) : '';
    return (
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
export const SAFETY_BLOCKS = ['land', 'pr', 'gates.review', 'review'] as const;

/**
 * The dropped keys inside any of `blocks`.
 *
 * @param dropped - Dotted paths, as {@link parseDroppingUnknownKeys} names them.
 * @param blocks - Dotted block paths.
 * @returns Those inside one of the blocks, in order.
 */
export function unknownKeysUnder(dropped: readonly string[], blocks: readonly string[]): string[] {
  return dropped.filter((key) =>
    blocks.some((block) => key === block || key.startsWith(`${block}.`))
  );
}

/**
 * The dropped keys that stop an arm or an open: those under
 * {@link SAFETY_BLOCKS}, those directly in `gates` or `involvement`, and any
 * top-level key but a `//` note, because a misspelled block name (`lnad`,
 * `reveiw`) drops the whole block.
 *
 * @param dropped - Dotted paths, as {@link parseDroppingUnknownKeys} names them.
 * @returns Those keys, in order.
 */
export function unknownSafetyKeys(dropped: readonly string[]): string[] {
  const parents = new Set(directlyUnder(dropped, 'arm'));
  return dropped.filter(
    (key) =>
      !key.includes('.') || parents.has(key) || unknownKeysUnder([key], SAFETY_BLOCKS).length > 0
  );
}

/**
 * The dropped top-level keys. A misspelled block name (`autonmy`, `drian`)
 * drops the whole block, so every action refuses on one.
 */
function topLevel(dropped: readonly string[]): string[] {
  return dropped.filter((key) => !key.includes('.'));
}

/** Whether a key is a `//` note, at any depth. Notes never refuse anything. */
function isNote(key: string): boolean {
  return key === '//' || key.endsWith('.//');
}

/** The sentence every refusal on an unknown key says. */
function refusal(found: readonly string[], doing: string): string | null {
  const keys = [...new Set(found)].filter((key) => !isNote(key));
  if (keys.length === 0) return null;
  return `this flow does not know ${keys.join(', ')}, so it won't ${doing}. Update flow, or fix the name if it's misspelled.`;
}

/**
 * The blocks `flow intake` reads its sources from. Their entries were strict
 * before unknown keys were dropped; a misspelled `labels` would now read every
 * open issue, so intake refuses on one ({@link unknownIntakeRefusal}).
 */
export const INTAKE_BLOCKS = ['intake', 'connection.intake'] as const;

/**
 * The `selfImprovement` sub-blocks that hold limits on what a run files
 * (`retro.maxItemsPerRun`). An unknown key anywhere under one refuses the run.
 */
export const SELF_IMPROVEMENT_LIMITS = ['selfImprovement.retro'] as const;

/**
 * The refusal for `flow intake` when its blocks hold keys this flow does not
 * know, or `null` when they do not.
 *
 * @param dropped - Dotted paths of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownIntakeRefusal(dropped: readonly string[]): string | null {
  return refusal(
    [...topLevel(dropped), ...unknownKeysUnder(dropped, INTAKE_BLOCKS)],
    'read intake'
  );
}

/**
 * The refusal for an arm or an open when the settings hold a key this flow
 * does not know where it guards them ({@link unknownSafetyKeys}), or `null`.
 *
 * @param dropped - Dotted paths of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownKeysRefusal(dropped: readonly string[]): string | null {
  return refusal(unknownSafetyKeys(dropped), 'arm or open a PR');
}

/**
 * The refusal for starting the drain when `drain` holds a key this flow does
 * not know directly in it, or `null`.
 *
 * @param dropped - Dotted paths of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownDrainRefusal(dropped: readonly string[]): string | null {
  return refusal([...topLevel(dropped), ...directlyUnder(dropped, 'drain')], 'start the drain');
}

/**
 * The same refusal for every other verb that starts a session in
 * `drain.permissionMode` (the reviewer launch, a hand-off), or `null`.
 *
 * @param dropped - Dotted paths of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownSessionRefusal(dropped: readonly string[]): string | null {
  return refusal(
    [...topLevel(dropped), ...directlyUnder(dropped, 'drain')],
    'start an unattended session'
  );
}

/**
 * The refusal for a self-improvement run (the retro, the live self-test, filing
 * what either found) when `selfImprovement` holds a key this flow does not know
 * directly in it, or `null`.
 *
 * @param dropped - Dotted paths of every dropped key.
 * @returns One sentence naming the keys, or `null`.
 */
export function unknownSelfImprovementRefusal(dropped: readonly string[]): string | null {
  return refusal(
    [
      ...topLevel(dropped),
      ...directlyUnder(dropped, 'self-improvement'),
      ...unknownKeysUnder(dropped, SELF_IMPROVEMENT_LIMITS),
    ],
    'start a self-improve run'
  );
}
