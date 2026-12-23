/**
 * The one lookup `--for-project` uses, in `flow next` and `flow order` alike
 * (DOR-5129): a project id first, else a project name in any case, among every
 * project the pull knows.
 *
 * @module @dorkos/flow/cli/project-lookup
 */

import { PreconditionError } from '../errors.ts';
import type { BacklogSnapshot } from '../tracker/types.ts';

/** A project as the lookup returns it. */
export interface FoundProject {
  /** Tracker-native project id. */
  id: string;
  /** Project name. */
  name: string;
}

/**
 * The project `--for-project` names: by id first, else by name in any case.
 * It looks among the snapshot's project info and projects, and each open
 * item's own project, so a project with only Planned work is found too.
 *
 * @param snapshot - The backlog pull.
 * @param wanted - The flag's value.
 * @returns The project's id and name.
 * @throws {PreconditionError} When none matches, or the name matches more than one.
 */
export function findProject(snapshot: BacklogSnapshot, wanted: string): FoundProject {
  const known = new Map<string, string>();
  for (const project of snapshot.projectInfo ?? []) known.set(project.id, project.name);
  for (const project of snapshot.projects ?? []) known.set(project.id, project.name);
  for (const item of snapshot.items)
    if (item.project) known.set(item.project.id, item.project.name);

  const byId = known.get(wanted);
  if (byId !== undefined) return { id: wanted, name: byId };
  const byName = [...known].filter(([, name]) => name.toLowerCase() === wanted.toLowerCase());
  if (byName.length === 1) return { id: byName[0][0], name: byName[0][1] };
  if (byName.length > 1) {
    throw new PreconditionError(
      `more than one project is named "${wanted}"; pass one id: ${byName.map(([id]) => id).join(', ')}`
    );
  }
  throw new PreconditionError(`no open project has the id or name "${wanted}"`);
}
