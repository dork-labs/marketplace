/**
 * Flow keeps one list of work item types (DOR-5129): `FLOW_TYPES` in
 * `type-labels.ts`. The adapter conformance harness imports nothing by design,
 * so it keeps a copy; this test fails the moment the copy drifts.
 */
import { describe, expect, it } from 'vitest';

import { FLOW_TYPES } from '../scripts/type-labels.ts';
import { WORK_ITEM_TYPES } from '../scripts/validate-adapter.ts';

describe('the work item type list', () => {
  it("validate-adapter's copy is exactly FLOW_TYPES", () => {
    expect(WORK_ITEM_TYPES).toEqual([...FLOW_TYPES]);
  });
});
