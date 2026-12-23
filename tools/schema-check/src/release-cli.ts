/**
 * `npm run release:packages [-- --dry-run]` — release every package that has
 * change notes, in the working tree (`release.ts`). `--dry-run` prints the plan
 * and writes nothing. Exits 1 when anything is wrong, with nothing written.
 *
 * This is the daily release's hand run until a release app exists: run it on a
 * fresh branch from `origin/main`, commit, and open the pull request with
 * `scripts/open-pr.sh`. It refuses to run with uncommitted changes under
 * `plugins/`, so it releases only what is committed.
 *
 * @module release-cli
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyRelease, planRelease } from './release.ts';

// This file is tools/schema-check/src/release-cli.ts, so the repo root is three up.
const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const args = process.argv.slice(2);
const unknown = args.filter((arg) => arg !== '--dry-run');
if (unknown.length > 0) {
  console.log('Usage: npm run release:packages [-- --dry-run]');
  process.exit(2);
}
const dryRun = args.includes('--dry-run');

const plan = planRelease(repoRoot);
for (const problem of plan.problems) console.log(`✗ ${problem}`);
if (plan.problems.length > 0) {
  console.log(`\n${plan.problems.length} problem(s); nothing was written.`);
  process.exit(1);
}
if (plan.releases.length === 0) {
  console.log('i No package has change notes, so there is nothing to release.');
  process.exit(0);
}

for (const release of plan.releases) {
  console.log(
    `${release.dir}: ${release.from} -> ${release.to} (${release.bump}, ${release.notes.length} note(s))`
  );
  for (const file of release.versionFiles) console.log(`  version   ${file}`);
  if (release.changelog) console.log(`  changelog ${release.changelog} gains "## ${release.to}"`);
  for (const note of release.notes)
    console.log(`  delete    ${release.dir}/changelog/unreleased/${note.file}`);
}

if (dryRun) {
  console.log('\ni Dry run: nothing was written.');
  process.exit(0);
}
applyRelease(repoRoot, plan);
console.log(
  `\n✓ Released ${plan.releases.length} package(s). Review the diff, commit, and open the pull request.`
);
