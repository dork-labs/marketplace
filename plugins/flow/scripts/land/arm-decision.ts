/**
 * The arm guard's decision (DOR-3262): whether flow may arm auto-merge on one
 * pull request, from facts already gathered. Pure, so every refusal is pinned
 * by the cases in `scripts/fixtures/arm-decisions.json`, which the repo's own
 * arming gate (`scripts/should-arm-automerge.sh`) runs too.
 *
 * This is a guard rail, not the gate. Flow runs inside the agent, so anything
 * it decides the agent could in principle step around; the gate that holds is
 * on GitHub (a required security status and the ruleset). The guard only ever
 * refuses, and it never sets that status or the security label itself.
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
 * | `security-label-missing` | `securityLabelOnEveryPr` is set and it has no security label, or it is `review:deep` with no deep label |
 * | `files-unreadable` | the file list is incomplete, and the PR has no security label |
 * | `security-path-unlabelled` | it touches a security path without the security label |
 * | `security-label-unverified` | it needs the security or deep label, and flow cannot tell when the label was added or when the head arrived |
 * | `security-label-stale` | it needs the security or deep label, and the label was added before the head arrived |
 *
 * The security label counts only when it was added after the current head
 * arrived (`securityLabelledAt` against `headArrivedAt`, server times a
 * commit's own dates cannot move: `Forge.labelledAt` and `Forge.headPushedAt`).
 * A label on a PR that needs none is never read. With `headBoundGate` (from
 * `land.headBoundGate`: the repository's own required checks hold Security's
 * sign-off to the current head) a person's label carries across pushes, and
 * the head's arrival is not read. `securityLabelOnEveryPr`
 * (DOR-3724) makes every PR need it, whatever it touches: the guard sets it on
 * every arm but a person's approval.
 *
 * A PR labelled `review:deep` also needs `security-deep-reviewed`, on any arm, by
 * the same rules (`deepLabelledAt`, DOR-3766). It adds to the security label and
 * never stands in for it. The gate never reads `review:deep`: it goes by its own
 * path list, and only the gate holds.
 *
 * A pending check passes (GitHub's auto-merge waits for it; a check stuck
 * pending is the watcher's job). Which checks are required comes from the
 * forge; when it cannot say, every check counts as required.
 *
 * Package manifests, lockfiles and flow's own committed config are security
 * paths in every repository ({@link BUILTIN_SECURITY_GLOBS}); the repository
 * adds its own list in `land.securityPaths`.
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
 * doesn't read them.
 */
const SECURITY_CHECKS: readonly string[] = ['security-review', 'security-gate'];
const SECURITY_VERDICT_WORKFLOW = 'security-review-initialize';

/**
 * Whether a check reports Security's verdict rather than the code's.
 *
 * @param check - The check's name, and its workflow when the forge said.
 * @returns `true` for {@link SECURITY_CHECKS} and anything in the verdict workflow.
 */
export function isSecurityCheck(check: { name: string; workflow?: string }): boolean {
  return SECURITY_CHECKS.includes(check.name) || check.workflow === SECURITY_VERDICT_WORKFLOW;
}

/** The label that asks for a deep review, in the spelling this team uses. */
export const DEEP_REVIEW_LABEL = 'review:deep';

/** The label that says the deep review was done: `.github/SECURITY-GATE.md`'s spelling. */
export const SECURITY_DEEP_LABEL = 'security-deep-reviewed';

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

/** The repository's security-path list and label (from `land.securityPaths`). */
export interface ArmPolicy {
  /** Globs, on top of {@link BUILTIN_SECURITY_GLOBS}. */
  securityGlobs: readonly string[];
  /** A regular expression tested against each path, or `null`. */
  securityPattern: string | null;
  /** The label that says a person has looked. */
  securityLabel: string;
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
  | 'security-label-missing'
  | 'files-unreadable'
  | 'security-path-unlabelled'
  | 'security-label-unverified'
  | 'security-label-stale';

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
 * What every refusal a person can clear with the label ends with (DOR-3768).
 * An agent reads these too, so it says who acts and never how: how-to steps live
 * in text aimed at people (`docs/security-label.mdx`, the panel's Ship row).
 */
const ASK_A_PERSON = 'Ask them to, or to merge it by hand. An agent must not add it';

/** How many paths a refusal names. */
const MAX_PATHS_SHOWN = 5;

/** The refusal shape. */
function refuse(reason: RefusalSlug, detail: string): ArmDecision {
  return { verdict: 'REFUSE', reason, detail };
}

/**
 * The red checks that count: failed or cancelled, and required (every check,
 * when the required list is unknown).
 */
function redRequiredChecks(facts: Record<string, unknown>): string[] {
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
 *   `requiredChecks` (`null`: unknown), `files` (every
 *   path the PR touches, both names of a rename; `null`: the list is
 *   incomplete), `reviewedSha` (the commit the review covered) and `freeze`
 *   (`null`, or the freeze marker), and, for a PR with the security label,
 *   `securityLabelledAt` (when it was last added) and `headArrivedAt` (when
 *   the head arrived), ISO-8601 or `null` when unknown; and
 *   `securityLabelOnEveryPr` (`true`: this arm needs the label on any PR);
 *   `headBoundGate` (`true`: a person's label carries across pushes); and,
 *   on a `review:deep` PR, `deepLabelledAt` (when {@link SECURITY_DEEP_LABEL} was last added).
 * @param policy - The repository's security paths and label.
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
  const red = redRequiredChecks(facts);
  if (red.length > 0) {
    return refuse('failing-checks', `required checks are red: ${red.join(', ')}`);
  }
  const security = decideSecurityLabel(facts, labels, policy, reviewed);
  if (security.verdict === 'REFUSE' || !labels.includes(DEEP_REVIEW_LABEL)) return security;
  if (!labels.includes(SECURITY_DEEP_LABEL)) {
    return refuse(
      'security-label-missing',
      `it is labelled "${DEEP_REVIEW_LABEL}" and has no "${SECURITY_DEEP_LABEL}" label; flow arms it only after a person reviews its head in depth and adds that label. ${ASK_A_PERSON}`
    );
  }
  return labelFresh(facts, 'deepLabelledAt', SECURITY_DEEP_LABEL, reviewed);
}

/**
 * Paths for a sentence an agent reads. A PR's author picks them, so they are
 * quoted and few, and they can't push the sentence's end out of a clipped copy.
 */
function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, MAX_PATHS_SHOWN).map((p) => JSON.stringify(p.slice(0, 60)));
  const more = paths.length - shown.length;
  return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** The security label's rule: on every PR, or on what touches a security path. */
function decideSecurityLabel(
  facts: Record<string, unknown>,
  labels: readonly string[],
  policy: ArmPolicy,
  reviewed: string
): ArmDecision {
  const labelled = labels.includes(policy.securityLabel.toLowerCase());
  if (facts.securityLabelOnEveryPr === true) {
    if (!labelled) {
      return refuse(
        'security-label-missing',
        `it has no "${policy.securityLabel}" label; flow arms this PR only after a person reads it and adds the label. ${ASK_A_PERSON}`
      );
    }
    return labelFresh(facts, 'securityLabelledAt', policy.securityLabel, reviewed);
  }
  const files = Array.isArray(facts.files)
    ? facts.files.filter((f): f is string => typeof f === 'string')
    : null;
  if (files === null || files.length !== (facts.files as unknown[]).length) {
    if (!labelled) {
      return refuse(
        'files-unreadable',
        `the forge did not give the full list of changed files, so flow cannot rule out a security path; flow arms this PR only after a person reads it and adds the "${policy.securityLabel}" label. ${ASK_A_PERSON}`
      );
    }
    return labelFresh(facts, 'securityLabelledAt', policy.securityLabel, reviewed);
  }
  const hits = securityHits(files, policy);
  if (hits === null) {
    if (!labelled) {
      return refuse(
        'files-unreadable',
        `land.securityPaths.pattern is not a valid regular expression, so flow cannot rule out a security path; flow arms this PR only after a person reads it and adds the "${policy.securityLabel}" label. ${ASK_A_PERSON}`
      );
    }
    return labelFresh(facts, 'securityLabelledAt', policy.securityLabel, reviewed);
  }
  if (hits.length === 0) return { verdict: 'ARM' };
  if (!labelled) {
    return refuse(
      'security-path-unlabelled',
      `it touches security paths (${listPaths(hits)}) and has no "${policy.securityLabel}" label; flow arms this PR only after a person reads it and adds the label. ${ASK_A_PERSON}`
    );
  }
  return labelFresh(facts, 'securityLabelledAt', policy.securityLabel, reviewed);
}

/**
 * Whether a label a PR needs was added after the head arrived. An unknown or
 * unreadable time on either side refuses, and so does a tie: the label has to
 * come after the head, not with it.
 */
function labelFresh(
  facts: Record<string, unknown>,
  timeField: 'securityLabelledAt' | 'deepLabelledAt',
  label: string,
  head: string
): ArmDecision {
  const labelledAt = Date.parse(str(facts[timeField]) ?? '');
  if (facts.headBoundGate === true) {
    // The repository's own checks re-run Security's sign-off on every push.
    if (!Number.isNaN(labelledAt)) return { verdict: 'ARM' };
    return refuse(
      'security-label-unverified',
      `flow cannot tell that a person added "${label}" to the PR at ${short(head)}; flow arms this PR only after a person reads it and adds the label. ${ASK_A_PERSON}`
    );
  }
  const arrivedAt = Date.parse(str(facts.headArrivedAt) ?? '');
  if (Number.isNaN(arrivedAt)) {
    return refuse(
      'security-label-unverified',
      `flow cannot tell when ${short(head)} arrived as the head (GitHub gave no force-push, check suite or push it could date it by), so it cannot tell whether "${label}" covers it. Ask a person to merge it by hand`
    );
  }
  if (Number.isNaN(labelledAt)) {
    return refuse(
      'security-label-unverified',
      `flow cannot tell when a person added "${label}", so it cannot tell whether it covers ${short(head)}; flow arms this PR only after a person reads it and adds the label. ${ASK_A_PERSON}`
    );
  }
  if (labelledAt <= arrivedAt) {
    return refuse(
      'security-label-stale',
      `"${label}" predates the head: it was added before ${short(head)} arrived, so flow arms this PR only after a person reads the new commits and adds the label again. ${ASK_A_PERSON}`
    );
  }
  return { verdict: 'ARM' };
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
