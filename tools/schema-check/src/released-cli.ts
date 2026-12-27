/**
 * `npm run --silent released:target [-- <released> <main>]`: which commit the
 * `released` branch should move to (`released.ts`). Changes nothing.
 *
 * Standard output is the full commit SHA to move to, or empty when `released`
 * should stay or doesn't exist, so a workflow can read it. Everything meant for
 * a person goes to standard error. Exits 1 when `released` is not on `main`, or
 * is missing while the catalog uses it.
 *
 * @module released-cli
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findReleasedTarget } from './released.ts';

// This file is tools/schema-check/src/released-cli.ts, so the repo root is three up.
const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const [released = 'refs/remotes/origin/released', main = 'refs/remotes/origin/main'] =
  process.argv.slice(2);

/** How many passed-over commits to explain, newest first. */
const SHOWN = 10;

let target;
try {
  target = findReleasedTarget(repoRoot, released, main);
} catch (cause) {
  const detail = (cause as { stderr?: string }).stderr?.trim() || (cause as Error).message;
  console.error(`✗ ${detail}`);
  process.exit(1);
}

for (const { sha, reasons } of target.passedOver.slice(0, SHOWN)) {
  console.error(`i Not ${sha}:`);
  for (const reason of reasons) console.error(`    ${reason}`);
}
if (target.passedOver.length > SHOWN) {
  console.error(`i And ${target.passedOver.length - SHOWN} older commit(s) not shown.`);
}

if (target.kind === 'move') {
  console.error(`✓ Move released to ${target.sha}`);
  console.log(target.sha);
} else if (target.kind === 'stay') {
  console.error(`✓ Nothing to move: released stays at ${target.sha}`);
} else {
  console.error(
    `i There is no released branch yet, and this never creates it. ${
      target.first === undefined
        ? 'No commit on main qualifies to start it.'
        : `It would start at ${target.first}.`
    } See tools/schema-check/README.md, "The released branch".`
  );
}
