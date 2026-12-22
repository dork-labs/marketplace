/**
 * `--for-project` resolves the same way in `flow next` and `flow order`
 * (DOR-5129): one lookup, by id first, else by name in any case, among the
 * snapshot's project info, its projects and the items' own projects.
 */
import { describe, expect, it } from 'vitest';

import { findProject } from '../../scripts/cli/project-lookup.ts';
import { PreconditionError } from '../../scripts/errors.ts';
import type { BacklogSnapshot } from '../../scripts/tracker/types.ts';

const snapshot = {
  items: [{ identifier: 'ABC-1', project: { id: 'p-billing', name: 'Billing' } }],
  projects: [{ id: 'p-search', name: 'Search' }],
  projectInfo: [{ id: 'p-mobile', name: 'Mobile' }],
  closed: [],
} as unknown as BacklogSnapshot;

describe('findProject', () => {
  it('finds a project by id from any of the three sources', () => {
    expect(findProject(snapshot, 'p-billing')).toEqual({ id: 'p-billing', name: 'Billing' });
    expect(findProject(snapshot, 'p-search')).toEqual({ id: 'p-search', name: 'Search' });
    // A Planned project with no open item of its own is still found.
    expect(findProject(snapshot, 'p-mobile')).toEqual({ id: 'p-mobile', name: 'Mobile' });
  });

  it('finds a project by name in any case', () => {
    expect(findProject(snapshot, 'mOBILE').id).toBe('p-mobile');
  });

  it('refuses a name two projects share, and one nobody has', () => {
    const twice = {
      ...snapshot,
      projects: [...(snapshot.projects ?? []), { id: 'p-billing-2', name: 'billing' }],
    } as BacklogSnapshot;
    expect(() => findProject(twice, 'Billing')).toThrow(/more than one project is named/);
    expect(() => findProject(snapshot, 'Nope')).toThrow(PreconditionError);
  });
});
