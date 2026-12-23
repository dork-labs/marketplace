/**
 * The arm guard's decision, on the same cases as the repo's arming gate
 * (`scripts/should-arm-automerge.sh`). The cases live in
 * `scripts/fixtures/arm-decisions.json`, two folders above this plugin: every
 * row says what the gate answers (`gate`) and what this guard answers
 * (`guard`). `scripts/test-should-arm-automerge.sh` checks the first column and
 * this file the second, so a change to either rule fails a suite until the row
 * says what the other one does with the same pull request.
 *
 * Each case is the fixture's `green` payload bent by one jq mutation; the test
 * runs `jq` for it, exactly as the bash suite does, so both read the same bytes.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  armMergeFor,
  BUILTIN_SECURITY_GLOBS,
  decideArm,
  formatDecision,
  securityPathsTouched,
  type ArmPolicy,
} from '../../scripts/land/arm-decision.ts';
import { armRefusalFor } from '../../scripts/flow-run.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesPath = path.resolve(here, '../../../../scripts/fixtures/arm-decisions.json');

interface Case {
  name: string;
  mutation: string;
  gate?: unknown;
  guard?: unknown;
}

interface Fixtures {
  green: Record<string, unknown>;
  guardPolicy: {
    securityGlobs: string[];
    securityPattern: string | null;
    securityCheck: string;
    securityWorkflow: string;
  };
  cases: Case[];
}

/** Whether jq is on PATH. */
function hasJq(): boolean {
  try {
    execFileSync('jq', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// The fixtures live in the marketplace repo beside this plugin, and the cases
// need jq. A copy of flow installed on its own (flow:self-test runs this suite
// there) has neither the file nor, maybe, jq, so it skips. CI never skips: in
// CI a missing file or jq fails the suite, so the parity check cannot quietly
// stop running.
const runnable = existsSync(fixturesPath) && hasJq();
if (!runnable && process.env.CI) {
  throw new Error(`arm-decision parity needs ${fixturesPath} and jq in CI`);
}
const fixtures = (
  runnable
    ? JSON.parse(readFileSync(fixturesPath, 'utf8'))
    : {
        green: {},
        guardPolicy: {
          securityGlobs: [],
          securityPattern: null,
          securityCheck: 'pr-gates',
          securityWorkflow: '.github/workflows/pr-gates.yml',
        },
        cases: [],
      }
) as Fixtures;

const policy: ArmPolicy = {
  securityGlobs: fixtures.guardPolicy.securityGlobs,
  securityPattern: fixtures.guardPolicy.securityPattern,
  securityCheck: fixtures.guardPolicy.securityCheck,
  securityWorkflow: fixtures.guardPolicy.securityWorkflow,
};

/** Whether `file` is a security path under `own` (the routing list; it no longer decides an arm). */
function isSecurityPath(file: string, own: ArmPolicy): boolean {
  return securityPathsTouched([file], own).length > 0;
}

/** The green payload bent by `mutation`, through jq like the bash suite. */
function payload(mutation: string): unknown {
  const out = execFileSync('jq', [mutation], {
    input: JSON.stringify(fixtures.green),
    encoding: 'utf8',
  });
  return JSON.parse(out) as unknown;
}

/** The case and Unicode spellings dork-labs/dorkos copies as-is (its #3191). */
const variantsPath = path.resolve(here, '../../../../scripts/fixtures/security-path-variants.json');
const variants = existsSync(variantsPath)
  ? (JSON.parse(readFileSync(variantsPath, 'utf8')) as { match: string[]; noMatch: string[] })
  : null;
if (variants === null && process.env.CI) throw new Error(`${variantsPath} is missing in CI`);

describe.skipIf(variants === null)('security path spellings (shared with dork-labs/dorkos)', () => {
  const builtin: ArmPolicy = {
    securityGlobs: [],
    securityPattern: null,
    securityCheck: 'pr-gates',
    securityWorkflow: '.github/workflows/pr-gates.yml',
  };
  it.each(variants?.match ?? [])('%s counts as a security path', (file) => {
    expect(isSecurityPath(file, builtin)).toBe(true);
  });
  it.each(variants?.noMatch ?? [])('%s does not', (file) => {
    expect(isSecurityPath(file, builtin)).toBe(false);
  });
});

describe.skipIf(!runnable)(
  'arm guard decisions (shared with scripts/should-arm-automerge.sh)',
  () => {
    it('reads the shared fixture file', () => {
      expect(fixtures.cases.length).toBeGreaterThan(40);
    });

    it('every row carries both answers', () => {
      const oneSided = fixtures.cases
        .filter((c) => typeof c.gate !== 'string' || typeof c.guard !== 'string')
        .map((c) => c.name);
      expect(oneSided).toEqual([]);
    });

    it('every row has a distinct name', () => {
      const names = fixtures.cases.map((c) => c.name);
      expect(new Set(names).size).toBe(names.length);
    });

    for (const c of fixtures.cases) {
      it(`${c.name}: ${String(c.guard)}`, () => {
        expect(formatDecision(decideArm(payload(c.mutation), policy))).toBe(c.guard);
      });
    }

    // The rows the agreed design names one by one (DOR-3262).
    it.each([
      ['head moved after the review', 'REFUSE head-moved'],
      ['base is not main', 'REFUSE base-not-default'],
      ['stacked PR into its parent branch', 'REFUSE base-not-default'],
      ['default branch is not main', 'ARM'],
      ['merge queue merges', 'REFUSE not-squash'],
      ['no merge queue, squash turned off', 'REFUSE not-squash'],
      ["Security's check missing on the head", 'REFUSE security-check-missing'],
      ["Security's check still running", 'REFUSE security-check-pending'],
      ["Security's check red", 'REFUSE security-check-failed'],
      ["Security's check green on an older head only", 'REFUSE security-check-stale'],
      ['a security label does not stand in for the check', 'REFUSE security-check-missing'],
      ['security path, check green, no label', 'ARM'],
      ['a failing check', 'REFUSE failing-checks'],
      ['a check still running', 'ARM'],
      ['release freeze on', 'REFUSE freeze'],
      ['from a fork', 'REFUSE fork'],
    ])('the agreed row "%s" is present and answers %s', (name, verdict) => {
      expect(fixtures.cases.find((c) => c.name === name)?.guard).toBe(verdict);
    });

    it.each([
      undefined,
      null,
      {},
      'hold',
      [null],
      [{}],
      [{ name: 'security-reviewed' }, {}],
      [{ name: 42 }],
      [{ name: '' }],
    ])('refuses unreadable labels %j even on a non-security path', (labels) => {
      const decision = decideArm({ ...fixtures.green, labels }, policy);
      expect(decision).toMatchObject({ verdict: 'REFUSE', reason: 'labels-unreadable' });
      expect(decision.verdict === 'REFUSE' && decision.detail).toMatch(/could not read.*labels/i);
    });

    it('an actual empty labels array can still arm', () => {
      expect(decideArm({ ...fixtures.green, labels: [] }, policy)).toEqual({ verdict: 'ARM' });
    });

    it('an empty object is not an open pull request', () => {
      expect(formatDecision(decideArm({}, policy))).toBe('REFUSE not-open');
    });

    it('something that is not an object refuses', () => {
      for (const value of [null, 'ARM', 42, []]) {
        expect(formatDecision(decideArm(value, policy))).toBe('REFUSE not-open');
      }
    });

    it('a refusal says what to do, in a sentence', () => {
      const decision = decideArm(
        payload('.headRefOid = "2222222222222222222222222222222222222222"'),
        policy
      );
      expect(decision.verdict).toBe('REFUSE');
      expect(decision.verdict === 'REFUSE' && decision.detail).toMatch(/2222222.*1111111/);
    });

    it("a refusal on Security's check names the check and both commits", () => {
      const decision = decideArm(
        payload('.securityCheck.headSha = "2222222222222222222222222222222222222222"'),
        policy
      );
      expect(decision.verdict === 'REFUSE' && decision.detail).toMatch(
        /"pr-gates".*2222222.*1111111/
      );
    });

    it('reads the check the policy names', () => {
      const other: ArmPolicy = { ...policy, securityCheck: 'security-signoff' };
      expect(formatDecision(decideArm(payload('.'), other))).toBe('REFUSE security-check-missing');
      expect(
        formatDecision(decideArm(payload('.securityCheck.name = "security-signoff"'), other))
      ).toBe('ARM');
    });
  }
);

// Security paths no longer decide an arm; they route a new PR's reviewer and
// pick what VERIFY reviews, so the list is pinned here on its own.
describe('securityPathsTouched', () => {
  it('a configured pattern counts like the globs', () => {
    const withPattern: ArmPolicy = {
      ...policy,
      securityGlobs: [],
      securityPattern: '^apps/server/src/(http|routes)/',
    };
    expect(isSecurityPath('apps/server/src/routes/x.ts', withPattern)).toBe(true);
    expect(isSecurityPath('apps/client/x.ts', withPattern)).toBe(false);
  });

  it('a pattern that is not a valid regular expression counts every path', () => {
    const broken: ArmPolicy = { ...policy, securityPattern: '(' };
    expect(securityPathsTouched(['README.md', 'a.ts'], broken)).toEqual(['README.md', 'a.ts']);
  });

  it('built-in security paths match after NFKC folding, in any case', () => {
    const builtin: ArmPolicy = { ...policy, securityGlobs: [] };
    for (const file of [
      'pacKage.json',
      'PACKAGE.JSON',
      'apps/web/Package.json',
      '.NPMRC',
      'ｐackage.json',
    ]) {
      expect(isSecurityPath(file, builtin), file).toBe(true);
    }
  });

  it('built-in security paths still match what they matched before folding (a fullwidth slash in a name)', () => {
    const builtin: ArmPolicy = { ...policy, securityGlobs: [] };
    for (const file of ['Podfile／x', 'android/gradlew／x', 'constraints／a.txt']) {
      expect(isSecurityPath(file, builtin), file).toBe(true);
    }
  });

  // Security's Must on #121: a Mac opens APPS/Server/src/auth/x.ts in the
  // real auth/ folder, so the repo's own globs and pattern fold too.
  it("the repo's own security globs match in any case", () => {
    const own: ArmPolicy = { ...policy, securityGlobs: ['apps/server/src/auth/**'] };
    for (const file of [
      'apps/server/src/auth/x.ts',
      'APPS/Server/src/auth/x.ts',
      'apps/ſerver/src/auth/x.ts',
    ]) {
      expect(isSecurityPath(file, own), file).toBe(true);
    }
    expect(isSecurityPath('apps/server/src/other/x.ts', own)).toBe(false);
  });

  it("the repo's own pattern matches in any case, under the same folds", () => {
    const own: ArmPolicy = {
      ...policy,
      securityGlobs: [],
      securityPattern: '^apps/server/src/(http|routes)/',
    };
    for (const file of [
      'apps/server/src/routes/a.ts',
      'Apps/Server/SRC/Routes/a.ts',
      'apps/server/src/ｒoutes/a.ts',
    ]) {
      expect(isSecurityPath(file, own), file).toBe(true);
    }
    expect(isSecurityPath('apps/client/routes/a.ts', own)).toBe(false);
  });

  it('folding never drops what the pattern matched as written', () => {
    for (const [pattern, file] of [
      ['^(?!docs/)', 'DOCS/run.sh'],
      ['^[^a-z]', 'Secrets/a'],
      ['^(?!.*\\.md$)', 'x.MD'],
    ]) {
      const own: ArmPolicy = { ...policy, securityGlobs: [], securityPattern: pattern };
      expect(isSecurityPath(file, own), pattern).toBe(true);
    }
  });

  it('a pattern that only compiles without the u flag still folds case', () => {
    const own: ArmPolicy = { ...policy, securityGlobs: [], securityPattern: '^ops\\-scripts/' };
    expect(isSecurityPath('OPS-scripts/x.sh', own)).toBe(true);
  });

  it('the built-in security paths cover the common manifests and lockfiles at any depth', () => {
    const builtin: ArmPolicy = { ...policy, securityGlobs: [] };
    for (const file of [
      'package.json',
      'a/b/package.json',
      'package-lock.json',
      'npm-shrinkwrap.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'yarn.lock',
      'bun.lock',
      'bun.lockb',
      '.npmrc',
      'Cargo.toml',
      'Cargo.lock',
      'go.mod',
      'go.sum',
      'pyproject.toml',
      'poetry.lock',
      'uv.lock',
      'requirements.txt',
      'requirements-dev.txt',
      'Gemfile',
      'Gemfile.lock',
      'composer.json',
      'composer.lock',
      '.pnpmfile.cjs',
      '.yarn/releases/yarn-4.1.0.cjs',
      '.yarnrc',
      'deno.lock',
      'setup.py',
      'pom.xml',
      'app/build.gradle.kts',
      'x.gemspec',
      'requirements/base.txt',
      'constraints.txt',
      'Package.resolved',
      '.gitmodules',
      '.agents/flow/config.json',
      'gradle/wrapper/gradle-wrapper.properties',
      'android/gradlew',
      '.mvn/wrapper/maven-wrapper.jar',
      '.cargo/config.toml',
      'ios/Podfile.lock',
      'src/App/App.csproj',
    ]) {
      expect(isSecurityPath(file, builtin), file).toBe(true);
    }
    for (const file of [
      'README.md',
      'packages.md',
      'src/package.ts',
      '.agents/flow/config.local.example.json',
    ]) {
      expect(isSecurityPath(file, builtin), file).toBe(false);
    }
    expect(BUILTIN_SECURITY_GLOBS).toContain('**/package.json');
  });
});

// DOR-3256: how flow arms follows the base's merge settings. A queue sets the
// method itself, so flow passes no flag there; without one it passes --squash.
describe('armMergeFor', () => {
  it('a queue that squashes arms with no method flag', () => {
    expect(
      armMergeFor({ queueMethod: 'SQUASH', squashAllowed: false, allowedMethods: ['merge'] })
    ).toEqual({ ok: true, merge: 'queue' });
  });

  it('no queue and squash allowed arms with --squash', () => {
    expect(armMergeFor({ queueMethod: null, squashAllowed: true, allowedMethods: null })).toEqual({
      ok: true,
      merge: 'squash',
    });
  });

  it('anything unread or malformed refuses', () => {
    for (const value of [
      undefined,
      null,
      'SQUASH',
      [],
      {},
      { queueMethod: 42, squashAllowed: true, allowedMethods: null },
      { queueMethod: null, squashAllowed: 'yes', allowedMethods: null },
      { queueMethod: null, squashAllowed: true, allowedMethods: 'squash' },
      { queueMethod: null, squashAllowed: true, allowedMethods: [7] },
    ]) {
      expect(armMergeFor(value).ok).toBe(false);
    }
  });

  it('names the method a queue uses', () => {
    const out = armMergeFor({ queueMethod: 'merge', squashAllowed: true, allowedMethods: null });
    expect(out.ok === false && out.detail).toContain('MERGE');
  });
});

// Dec 22: the security refusals wait on Security's check, which turns green on
// its own once Security signs off the head. An agent reads them too, so they
// never ask anyone to add a label and never say how to work the check.
describe("the refusals on Security's check", () => {
  const HEAD = 'a'.repeat(40);
  const green = {
    state: 'OPEN',
    isDraft: false,
    labels: [] as { name: string }[],
    isCrossRepository: false,
    baseRefName: 'main',
    defaultBranch: 'main',
    mergeSettings: { queueMethod: 'SQUASH', squashAllowed: true, allowedMethods: null },
    headRefOid: HEAD,
    reviewedSha: HEAD,
    reviewDecision: '',
    checks: [],
    requiredChecks: [],
    files: ['src/app.ts'],
    freeze: null,
    securityCheck: {
      name: 'pr-gates',
      headSha: HEAD,
      workflow: '.github/workflows/pr-gates.yml',
      state: 'success',
    },
  };
  const policy: ArmPolicy = {
    securityGlobs: [],
    securityPattern: null,
    securityCheck: 'pr-gates',
    securityWorkflow: '.github/workflows/pr-gates.yml',
  };
  const cases: [string, string, Record<string, unknown>][] = [
    ['not read', 'security-check-missing', { securityCheck: null }],
    [
      'never reported',
      'security-check-missing',
      { securityCheck: { ...green.securityCheck, state: 'missing' } },
    ],
    [
      'still running',
      'security-check-pending',
      { securityCheck: { ...green.securityCheck, state: 'pending' } },
    ],
    [
      'red',
      'security-check-failed',
      { securityCheck: { ...green.securityCheck, state: 'failure' } },
    ],
    [
      'green on an older head only',
      'security-check-stale',
      { securityCheck: { ...green.securityCheck, headSha: 'b'.repeat(40) } },
    ],
    [
      'green from another workflow only',
      'security-check-workflow-missing',
      { securityCheck: { ...green.securityCheck, workflow: '.github/workflows/fake.yml' } },
    ],
    [
      'the configured workflow has not reported it',
      'security-check-workflow-missing',
      { securityCheck: { ...green.securityCheck, state: 'workflow-missing' } },
    ],
  ];

  it('arms on the check green at the head, with no label at all', () => {
    expect(decideArm(green, policy)).toEqual({ verdict: 'ARM' });
  });

  it.each(cases)('%s', (_name, slug, facts) => {
    const decision = decideArm({ ...green, ...facts }, policy);
    expect(decision).toMatchObject({ verdict: 'REFUSE', reason: slug });
    const detail = decision.verdict === 'REFUSE' ? decision.detail : '';
    expect(detail).toContain('"pr-gates"');
    expect(detail).not.toMatch(/\blabel\b/i);
    // No how-to: no command, nothing an agent could run.
    expect(detail).not.toMatch(/\bgh\b|--add-label|\brerun\b|\bcurl\b|\bAPI\b/i);
  });

  it.each([
    ['names none', undefined],
    ['names an empty one', ''],
    ['names a blank one', '  '],
  ])('refuses when the policy %s, even when the read says no workflow either', (_name, wf) => {
    const loose = { ...policy, securityWorkflow: wf } as unknown as ArmPolicy;
    const { workflow: _dropped, ...noWorkflow } = green.securityCheck as Record<string, unknown>;
    for (const securityCheck of [noWorkflow, { ...noWorkflow, workflow: wf }]) {
      expect(decideArm({ ...green, securityCheck }, loose)).toMatchObject({
        verdict: 'REFUSE',
        reason: 'security-check-workflow-missing',
      });
    }
  });

  it('keeps a refusal on one line, with no control or direction characters', () => {
    const kept = armRefusalFor(HEAD, { reason: 'r', detail: 'a\nb‮c⁦d\u0007e' }, new Date(0));
    expect(kept.detail).toBe('a b c d e');
    expect(
      armRefusalFor(HEAD, { reason: 'r', detail: 'y'.repeat(900) }, new Date(0)).detail
    ).toHaveLength(600);
  });

  it('says to merge by hand when GitHub will not say how the branch merges', () => {
    const decision = decideArm({ ...green, mergeSettings: undefined }, policy);
    expect(decision).toMatchObject({ verdict: 'REFUSE', reason: 'not-squash' });
    expect(decision.verdict === 'REFUSE' && decision.detail).toMatch(/merge it by hand/);
  });
});
