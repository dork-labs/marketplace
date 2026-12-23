/**
 * Prints the version 2 provenance line scripts/open-pr.sh appends to a PR
 * body, cut for a public repository (dork-labs/marketplace is public): the
 * chat id to 8 characters, and no `host`.
 *
 * It is a thin wrapper over the flow plugin's builder
 * (plugins/flow/scripts/cli/provenance.ts), the one place the rules for this
 * line live in this repo, so a PR opened by hand signs exactly as `flow pr`
 * does. That module uses node builtins only, so this runs with no install:
 *
 *   node --experimental-strip-types --no-warnings scripts/provenance-line.mts
 *
 * The output is one line, or nothing and exit 1 when nothing but the version
 * is known (open-pr.sh then appends the minimal line). The open-pr.sh fixtures
 * in scripts/test-open-pr.sh run it for real.
 */

import { buildProvenance, provenanceLine } from '../plugins/flow/scripts/cli/provenance.ts';
import { runtimeSession } from '../plugins/flow/scripts/cli/session-id.ts';

const line = provenanceLine(
  buildProvenance({
    env: process.env,
    sessionId: runtimeSession(process.env).sessionId ?? undefined,
  }),
  'public'
);

if (line === undefined) {
  console.error('provenance-line: nothing is known about this session');
  process.exit(1);
}
console.log(line);
