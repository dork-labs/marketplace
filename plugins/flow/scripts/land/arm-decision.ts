/**
 * The arm guard's decision (DOR-3262): whether flow may arm auto-merge on one
 * pull request, from facts already gathered. Pure, so every refusal is pinned
 * by the cases in `scripts/fixtures/arm-decisions.json`, which the repo's own
 * arming gate (`scripts/should-arm-automerge.sh`) runs too.
 *
 * This is a guard rail, not the gate. Flow runs inside the agent, so anything
 * it decides the agent could in principle step around; the gate that holds is
 * on GitHub (the required checks and the ruleset). The guard only ever
 * refuses, and it never sets a check or a label itself.
 *
 * It refuses, in this order (the first that applies is the answer):
 *
 * | Slug | When |
 * | --- | --- |
 * | `not-open` | the PR is not open (or the facts are not an object) |
 * | `draft` | the PR is a draft |
 * | `held-by-label` | it carries `hold`, `do-not-merge`, `wip` or `blocked` |
 * | `fork` | it comes from a fork, or the forge did not say |
 * | `base-not-default` | it merges into anything but the repository's default branch, or the forge did not say which that is |
 * | `not-squash` | the merge would not squash: the merge queue uses another method, or with no queue the repository or a ruleset does not allow squash, or the forge could not say |
 * | `unreviewed` | no full reviewed SHA was recorded |
 * | `head-moved` | the head is not the reviewed SHA |
 * | `freeze` | a release freeze is on |
 * | `changes-requested` | a reviewer asked for changes |
 * | `failing-checks` | a required check failed or was cancelled |
 * | `files-unreadable` | the forge could not give the PR's whole file list |
 * | `workflow-changed` | the PR changes a workflow file or a local action (`.github/workflows/**`, `.github/actions/**`), the one behind Security's check included |
 * | `security-check-missing` | Security's check (`land.securityCheck`, default `pr-gates`) has not reported on the head, or flow could not read it |
 * | `security-check-stale` | the check was read on a commit other than the head |
 * | `security-check-workflow-missing` | the workflow Security's check belongs to (`land.securityWorkflow`, default `.github/workflows/pr-gates.yml`) has not reported it on the head; the same name from another workflow or app never counts |
 * | `security-check-ambiguous` | more than one source (a second workflow file, or another app) reports that name on the head, as a forge that cannot tie the check to one workflow says |
 * | `security-check-pending` | the check is still running on the head |
 * | `security-check-failed` | the check finished on the head with anything but success |
 *
 * Security's sign-off is that one check, green at exactly the PR's current
 * head, from the one workflow the repository names (`securityCheck` in the
 * facts: the newest run of that name in that workflow on the head commit,
 * `Forge.checkRunAt`). The repository's check decides what counts as
 * a sign-off (DorkOS's `pr-gates` takes the cloud lens verdict or Security's
 * signed review), so flow reads no label: not the security label, not
 * `security-deep-reviewed`, not the design label. Every PR needs it, whatever
 * it touches and whoever arms it.
 *
 * Any other pending check passes (GitHub's auto-merge waits for it; a check stuck
 * pending is the watcher's job). Which checks are required comes from the
 * forge; when it cannot say, every check counts as required.
 *
 * Security paths no longer decide an arm. They still route a new PR to its
 * reviewer and pick what VERIFY reviews ({@link securityPathsTouched}):
 * package manifests, lockfiles and flow's own committed config count in every
 * repository ({@link BUILTIN_SECURITY_GLOBS}); the repository adds its own
 * list in `land.securityPaths`.
 *
 * Dependency-free.
 *
 * @module @dorkos/flow/land/arm-decision
 */

import { foldingPattern, matchesAny } from './glob.ts';

/**
 * Paths that count as security paths whatever the repository's own list says:
 * what installs and runs code on every machine that builds it (package
 * manifests and lockfiles, across the common ecosystems), and flow's committed
 * config, which holds the commands flow runs before it arms.
 */
export const BUILTIN_SECURITY_GLOBS: readonly string[] = [
  // JavaScript and TypeScript, and the code package managers run on install.
  '**/package.json',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/pnpm-lock.yaml',
  '**/pnpm-workspace.yaml',
  '**/.pnpmfile.cjs',
  // Patches pnpm and patch-package apply to installed dependencies.
  '**/patches/**',
  '**/.yarn/patches/**',
  '**/yarn.lock',
  '**/.yarnrc',
  '**/.yarnrc.yml',
  '**/.yarn/releases/**',
  '**/.yarn/plugins/**',
  '**/bun.lock',
  '**/bun.lockb',
  '**/bunfig.toml',
  '**/.npmrc',
  '**/deno.json',
  '**/deno.jsonc',
  '**/deno.lock',
  // Rust, Go, Python, Ruby, PHP, JVM, Swift.
  '**/Cargo.toml',
  '**/Cargo.lock',
  '**/go.mod',
  '**/go.sum',
  '**/pyproject.toml',
  '**/setup.py',
  '**/setup.cfg',
  '**/poetry.lock',
  '**/uv.lock',
  '**/Pipfile',
  '**/Pipfile.lock',
  '**/requirements*.txt',
  '**/requirements/**',
  '**/constraints*.txt',
  '**/Gemfile',
  '**/Gemfile.lock',
  '**/*.gemspec',
  '**/composer.json',
  '**/composer.lock',
  '**/pom.xml',
  '**/build.gradle',
  '**/build.gradle.kts',
  '**/settings.gradle',
  '**/settings.gradle.kts',
  '**/gradle.lockfile',
  '**/Package.swift',
  '**/Package.resolved',
  // Build wrappers that download and run a tool.
  '**/gradlew*',
  '**/gradle/wrapper/**',
  '**/gradle/libs.versions.toml',
  '**/gradle.properties',
  '**/mvnw*',
  '**/.mvn/**',
  // More toolchains and lockfiles.
  '**/.cargo/config*',
  '**/rust-toolchain*',
  '**/.pnp.cjs',
  '**/.pnp.loader.mjs',
  '**/*.csproj',
  '**/nuget.config',
  '**/Directory.Packages.props',
  '**/Directory.Build.props',
  '**/packages.lock.json',
  '**/mix.lock',
  '**/mix.exs',
  '**/pubspec.*',
  '**/Podfile*',
  '**/*.podspec',
  // Code fetched from elsewhere at checkout.
  '.gitmodules',
  // Flow's own committed config, which holds the commands it runs before arming.
  '.agents/flow/config.json',
];

/**
 * Labels that mean "a person is not done with this yet": the same list, in
 * the same spelling, as `scripts/should-arm-automerge.sh` and dork-labs/dorkos.
 */
export const HOLD_LABELS: readonly string[] = [
  'hold',
  'do-not-merge',
  'do not merge',
  'wip',
  'blocked',
];

/**
 * The checks that report Security's verdict (`.github/SECURITY-GATE.md`), and the
 * workflow that writes it. A label, a hold or a rerun clears these; no commit does.
 * The drain sends no worker for them and doesn't arm while one is red. `decideArm`
 * reads only the repository's own Security check (`land.securityCheck`).
 */
const SECURITY_CHECKS: readonly string[] = ['security-review', 'security-gate'];
const SECURITY_VERDICT_WORKFLOW = 'security-review-initialize';

/**
 * Whether a check reports Security's verdict rather than the code's: the
 * label-era checks above, and the repository's own Security check
 * (`land.securityCheck`, e.g. `pr-gates`), which is red until Security signs
 * off the head. Neither is a build a worker can fix.
 *
 * @param check - The check's name, and its workflow when the forge said.
 * @param securityCheck - `land.securityCheck`, when the caller knows it.
 * @returns `true` for those checks and anything in the verdict workflow.
 */
export function isSecurityCheck(
  check: { name: string; workflow?: string },
  securityCheck?: string
): boolean {
  return (
    SECURITY_CHECKS.includes(check.name) ||
    check.workflow === SECURITY_VERDICT_WORKFLOW ||
    (securityCheck !== undefined && check.name === securityCheck)
  );
}

/**
 * How flow arms a PR that may squash (DOR-3256): `queue` when the base has a
 * merge queue that squashes (the queue sets the method, so flow passes no
 * method flag), `squash` when it has none and squash merges are allowed
 * (flow passes `--squash`).
 */
export type ArmMerge = 'queue' | 'squash';

/**
 * How the base merges, as the forge reads it (`Forge.mergeSettings`). Squash
 * is the only method flow arms: its post-merge squash check needs one.
 */
export interface MergeSettings {
  /** The merge queue's method (`SQUASH`, `MERGE`, `REBASE`), `null` when the base has no queue. */
  queueMethod: string | null;
  /** Whether the repository allows squash merges, `null` when the forge did not say. */
  squashAllowed: boolean | null;
  /** The merge methods the base's rulesets allow (lower case), `null` when no ruleset limits them. */
  allowedMethods: string[] | null;
}

/** The repository's security paths (`land.securityPaths`) and Security's check (`land.securityCheck`). */
export interface ArmPolicy {
  /** Globs, on top of {@link BUILTIN_SECURITY_GLOBS}. */
  securityGlobs: readonly string[];
  /** A regular expression tested against each path, or `null`. */
  securityPattern: string | null;
  /** The check that carries Security's sign-off, green at the head before any arm. */
  securityCheck: string;
  /** The workflow file that check must come from (`land.securityWorkflow`). */
  securityWorkflow: string;
}

/** Security's check as the guard read it on one commit (`Forge.checkRunAt`). */
export interface SecurityCheckFacts {
  /** The check's name. */
  name: string;
  /** The commit it was read on. */
  headSha: string;
  /** The workflow file the read counted runs from (`land.securityWorkflow`). */
  workflow: string;
  /**
   * The newest run of that workflow there: finished green, still running,
   * finished otherwise, or none of that name at all (`missing`).
   * `workflow-missing`: the name reported only from other workflows or apps.
   * `ambiguous`: more than one source reported it, from a forge that could
   * not tie the check to the workflow.
   */
  state: 'success' | 'pending' | 'failure' | 'missing' | 'workflow-missing' | 'ambiguous';
}

/** Why the guard refused. */
export type RefusalSlug =
  | 'not-open'
  | 'draft'
  | 'labels-unreadable'
  | 'held-by-label'
  | 'fork'
  | 'base-not-default'
  | 'not-squash'
  | 'unreviewed'
  | 'head-moved'
  | 'freeze'
  | 'changes-requested'
  | 'failing-checks'
  | 'files-unreadable'
  | 'workflow-changed'
  | 'security-check-missing'
  | 'security-check-stale'
  | 'security-check-pending'
  | 'security-check-failed'
  | 'security-check-ambiguous'
  | 'security-check-workflow-missing';

/** The guard's answer. */
export type ArmDecision =
  | { verdict: 'ARM' }
  | {
      verdict: 'REFUSE';
      /** A stable, machine-readable reason. */
      reason: RefusalSlug;
      /** For a person and the agent working for them: what is wrong, and who can act. */
      detail: string;
    };

/** A plain object, or `undefined`. */
function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A string field, or `undefined`. */
function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

const FULL_SHA = /^[0-9a-f]{40}$/i;

/** A short SHA for a sentence. */
function short(sha: string | undefined): string {
  return sha === undefined ? 'nothing' : sha.slice(0, 7);
}

/** The PR's complete label names, lower-cased, or `null` when any are unreadable. */
function labelNames(facts: Record<string, unknown>): string[] | null {
  if (!Array.isArray(facts.labels)) return null;
  const names: string[] = [];
  for (const label of facts.labels) {
    const name = typeof label === 'string' ? label : str(record(label)?.name);
    if (name === undefined || name.trim() === '') return null;
    names.push(name.toLowerCase());
  }
  return names;
}

/**
 * The workflow files and local actions among the PR's files, or `null` when
 * the list is missing or incomplete. Exact case: GitHub reads workflows only
 * from `.github/workflows/` and `.github/actions/` as written.
 */
function workflowFiles(files: unknown): string[] | null {
  if (!Array.isArray(files)) return null;
  const hits: string[] = [];
  for (const file of files) {
    if (typeof file !== 'string') return null;
    const path = file.replace(/^\.\//, '');
    if (path.startsWith('.github/workflows/') || path.startsWith('.github/actions/')) {
      hits.push(path);
    }
  }
  return hits;
}

/** The refusal shape. */
function refuse(reason: RefusalSlug, detail: string): ArmDecision {
  return { verdict: 'REFUSE', reason, detail };
}

/**
 * The red checks that count: failed or cancelled, and required (every check,
 * when the required list is unknown). Security's own check is left out: it is
 * red until Security signs off, which is no code failure, and
 * {@link decideSecurityCheck} refuses it by name.
 */
function redRequiredChecks(facts: Record<string, unknown>, securityCheck: string): string[] {
  const checks = Array.isArray(facts.checks) ? facts.checks : [];
  const required = Array.isArray(facts.requiredChecks)
    ? new Set(facts.requiredChecks.filter((n): n is string => typeof n === 'string'))
    : null;
  const red: string[] = [];
  for (const entry of checks) {
    const check = record(entry);
    const bucket = (str(check?.bucket) ?? '').toLowerCase();
    if (bucket !== 'fail' && bucket !== 'cancel') continue;
    const name = str(check?.name) ?? '(unnamed check)';
    if (name === securityCheck) continue;
    if (required === null || required.has(name)) red.push(name);
  }
  return red;
}

/**
 * The security paths among `files`, or `null` when the policy's pattern is not
 * a valid regular expression (a list that cannot be read never matches nothing).
 */
function securityHits(files: readonly string[], policy: ArmPolicy): string[] | null {
  let pattern: ((file: string) => boolean) | null = null;
  if (policy.securityPattern !== null && policy.securityPattern !== '') {
    pattern = foldingPattern(policy.securityPattern);
    if (pattern === null) return null;
  }
  // Every security path matches in any case, the built-ins and the repo's own
  // alike: on a case-insensitive disk (macOS's default) `Package.json` and
  // `APPS/Server/src/auth/x.ts` are the files the tools read.
  return files.filter(
    (file) =>
      matchesAny(file, BUILTIN_SECURITY_GLOBS, { ignoreCase: true }) ||
      matchesAny(file, policy.securityGlobs, { ignoreCase: true }) ||
      (pattern?.(file) ?? false)
  );
}

/**
 * The security paths among `files`, under `policy` and the built-in list.
 *
 * @param files - Repo-relative paths.
 * @param policy - The repository's security paths.
 * @returns The paths that are security paths; every path when the policy's
 *   pattern cannot be read (so nothing is ever ruled out by a broken list).
 */
export function securityPathsTouched(files: readonly string[], policy: ArmPolicy): string[] {
  return securityHits(files, policy) ?? [...files];
}

/**
 * How flow arms a PR into a base with these merge settings, or why it may not:
 * with a merge queue, only one that squashes (armed with no method flag);
 * without one, only when the repository allows squash and no ruleset rules it
 * out (armed with `--squash`). Anything unread or malformed refuses.
 *
 * @param input - The settings, in {@link MergeSettings}' shape; anything else refuses.
 * @returns The way to arm, or a refusal sentence.
 */
export function armMergeFor(
  input: unknown
): { ok: true; merge: ArmMerge } | { ok: false; detail: string } {
  const settings = record(input);
  if (settings === undefined || !('queueMethod' in settings)) {
    return {
      ok: false,
      detail: 'the forge did not say how the base branch merges. Ask a person to merge it by hand',
    };
  }
  const queue = settings.queueMethod;
  if (queue !== null) {
    const method = str(queue)?.toUpperCase();
    if (method === 'SQUASH') return { ok: true, merge: 'queue' };
    return {
      ok: false,
      detail:
        method === undefined || method === ''
          ? "the base branch's merge queue did not say how it merges"
          : `the base branch's merge queue merges with ${method}, not SQUASH; flow arms only a squash`,
    };
  }
  if (settings.squashAllowed !== true) {
    return {
      ok: false,
      detail:
        settings.squashAllowed === false
          ? 'the repository does not allow squash merges; flow arms only a squash'
          : 'the forge did not say whether the repository allows squash merges',
    };
  }
  const allowed = settings.allowedMethods;
  if (allowed !== null && allowed !== undefined) {
    const methods = Array.isArray(allowed)
      ? allowed.filter((m): m is string => typeof m === 'string').map((m) => m.toLowerCase())
      : null;
    if (methods === null || !methods.includes('squash')) {
      return {
        ok: false,
        detail:
          'a ruleset on the base branch does not allow squash merges; flow arms only a squash',
      };
    }
  }
  return { ok: true, merge: 'squash' };
}

/**
 * Decide whether flow may arm auto-merge on a pull request.
 *
 * @param input - The facts, in the shape of `scripts/fixtures/arm-decisions.json`'s
 *   `green` payload: the PR as `gh` reports it (state, isDraft, labels,
 *   reviewDecision, checks with `bucket`s, headRefOid, baseRefName,
 *   isCrossRepository), plus `defaultBranch` (the repository's default
 *   branch, as the forge says), `mergeSettings` ({@link MergeSettings}),
 *   `requiredChecks` (`null`: unknown), `reviewedSha` (the commit the review
 *   covered), `freeze` (`null`, or the freeze marker) and `securityCheck`
 *   ({@link SecurityCheckFacts}: Security's check as read on the head;
 *   absent or `null` when it could not be read).
 * @param policy - The repository's security paths and Security's check.
 * @returns `ARM`, or a refusal with its reason.
 */
export function decideArm(input: unknown, policy: ArmPolicy): ArmDecision {
  const facts = record(input);
  if (facts === undefined || str(facts.state)?.toUpperCase() !== 'OPEN') {
    return refuse('not-open', 'the pull request is not open');
  }
  if (facts.isDraft === true) {
    return refuse('draft', 'the pull request is a draft; mark it ready for review first');
  }
  const labels = labelNames(facts);
  if (labels === null) {
    return refuse(
      'labels-unreadable',
      'the forge could not read the pull request labels; flow cannot rule out a hold, so it will not arm it'
    );
  }
  const hold = HOLD_LABELS.find((h) => labels.includes(h));
  if (hold !== undefined) {
    return refuse('held-by-label', `the pull request is labelled "${hold}"; a person lifts that`);
  }
  if (facts.isCrossRepository !== false) {
    return refuse(
      'fork',
      facts.isCrossRepository === true
        ? 'the pull request comes from a fork; flow never arms one'
        : 'the forge did not say whether the pull request comes from a fork'
    );
  }
  // Exact: a branch name's case is part of it.
  const defaultBranch = str(facts.defaultBranch);
  if (defaultBranch === undefined || defaultBranch === '') {
    return refuse(
      'base-not-default',
      "the forge did not say which branch is the repository's default, so flow cannot tell whether the pull request merges into it"
    );
  }
  const base = str(facts.baseRefName);
  if (base !== defaultBranch) {
    return refuse(
      'base-not-default',
      `the pull request merges into ${base === undefined || base === '' ? 'an unknown branch' : `"${base}"`}, not the default branch "${defaultBranch}"; retarget it, or land the branch it stacks on first`
    );
  }
  const merge = armMergeFor(facts.mergeSettings);
  if (!merge.ok) return refuse('not-squash', merge.detail);
  const reviewed = str(facts.reviewedSha);
  if (reviewed === undefined || !FULL_SHA.test(reviewed)) {
    return refuse(
      'unreviewed',
      reviewed === undefined
        ? 'no reviewed commit is recorded; review the head first'
        : `the reviewed commit "${reviewed}" is not a full SHA; name the whole commit`
    );
  }
  const head = str(facts.headRefOid);
  if (head === undefined || head.toLowerCase() !== reviewed.toLowerCase()) {
    return refuse(
      'head-moved',
      `the head moved to ${short(head)} after ${short(reviewed)} was reviewed; review the new commits first`
    );
  }
  const freeze = record(facts.freeze);
  if (facts.freeze !== null && facts.freeze !== undefined) {
    const reason = str(freeze?.reason);
    return refuse(
      'freeze',
      `a release freeze is on${reason ? ` (${reason})` : ''}; flow arms nothing until "flow freeze off"`
    );
  }
  if (str(facts.reviewDecision)?.toUpperCase() === 'CHANGES_REQUESTED') {
    return refuse('changes-requested', 'a reviewer asked for changes');
  }
  const red = redRequiredChecks(facts, policy.securityCheck);
  if (red.length > 0) {
    return refuse('failing-checks', `required checks are red: ${red.join(', ')}`);
  }
  const workflows = workflowFiles(facts.files);
  if (workflows === null) {
    return refuse(
      'files-unreadable',
      'the forge could not give the whole file list, so flow cannot rule out a workflow change; a person arms it after Security reads it'
    );
  }
  if (workflows.length > 0) {
    return refuse(
      'workflow-changed',
      `it changes ${workflows.join(', ')}; flow never arms a PR that changes a workflow or a local action, so a person arms it after Security reads it`
    );
  }
  return decideSecurityCheck(facts, policy, reviewed);
}

/**
 * Security's sign-off: the check `policy.securityCheck` names, read at the
 * PR's current head (`securityCheck` in the facts) from the workflow
 * `policy.securityWorkflow` names. Only a finished, green run of that workflow
 * at exactly that commit passes; a pending one refuses too, so flow never arms
 * on a sign-off it has not seen.
 */
function decideSecurityCheck(
  facts: Record<string, unknown>,
  policy: ArmPolicy,
  head: string
): ArmDecision {
  const name = policy.securityCheck;
  const check = record(facts.securityCheck);
  const state = str(check?.state);
  if (
    check === undefined ||
    str(check.name) !== name ||
    state === 'missing' ||
    state === undefined
  ) {
    return refuse(
      'security-check-missing',
      `"${name}" has not reported on ${short(head)}; flow arms this PR only once Security's check is green on its head`
    );
  }
  const at = str(check.headSha);
  if (at === undefined || at.toLowerCase() !== head.toLowerCase()) {
    return refuse(
      'security-check-stale',
      `"${name}" was read on ${short(at)}, not on the head ${short(head)}; a sign-off on an older commit does not cover new ones`
    );
  }
  // Before success (hardening): only a run of the configured workflow counts,
  // so a read from any other workflow, one that does not say which it counted,
  // or a policy that names no workflow is no sign-off.
  const workflow = policy.securityWorkflow;
  if (
    typeof workflow !== 'string' ||
    workflow.trim() === '' ||
    state === 'workflow-missing' ||
    str(check.workflow) !== workflow
  ) {
    return refuse(
      'security-check-workflow-missing',
      `"${workflow}" has not reported "${name}" on ${short(head)}; flow counts that check only from that workflow`
    );
  }
  // Before success: a green run from a second source must not count.
  if (state === 'ambiguous') {
    return refuse(
      'security-check-ambiguous',
      `more than one workflow or app reports "${name}" on ${short(head)}, so flow cannot tell which is Security's; ask a person to merge it by hand`
    );
  }
  if (state === 'success') return { verdict: 'ARM' };
  if (state === 'pending') {
    return refuse(
      'security-check-pending',
      `"${name}" is still running on ${short(head)}; flow arms this PR once it is green`
    );
  }
  return refuse(
    'security-check-failed',
    `"${name}" is not green on ${short(head)}; Security has not signed off this commit`
  );
}

/**
 * A decision as one line, in the fixtures' spelling: `ARM` or `REFUSE <slug>`.
 *
 * @param decision - The decision.
 * @returns The line.
 */
export function formatDecision(decision: ArmDecision): string {
  return decision.verdict === 'ARM' ? 'ARM' : `REFUSE ${decision.reason}`;
}
