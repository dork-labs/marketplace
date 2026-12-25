/**
 * `land.openCommand` (DOR-5203): a repository that has its own PR opener names
 * it in its committed config, and `flow pr` opens the PR through it instead of
 * a raw `gh pr create`. Driven through `main` against a real temp git project
 * with a bare `origin` whose default branch is `main`. The forge is the real
 * GitHub forge; `gh` is answered by the test's process runner, which records
 * every command, so a test can show that no `gh pr create` and no arm ran.
 * The opener is a real script committed in the project.
 */

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { realProcessRunner, type ProcessRunner } from '../../scripts/cli/context.ts';
import { LandSchema } from '../../scripts/config-schema.ts';
import type { DrainState } from '../../scripts/drain/state.ts';
import { EXIT } from '../../scripts/errors.ts';
import type { FlowRun } from '../../scripts/flow-run.ts';
import { main } from '../../scripts/flow.ts';
import {
  substituteOpenCommand,
  findPrUrl,
  OPEN_COMMAND_PLACEHOLDERS,
} from '../../scripts/land/open-command.ts';
import { mayRestoreArm } from '../../scripts/drain/drain-step.ts';
import { FakeTracker } from '../../scripts/tracker/fake.ts';
import { recordingGuard, type RecordingGuard } from '../fixtures/land/recording-guard.ts';
import {
  ACME_TEAM,
  AGENT_USER,
  item,
  makeProject,
  type WriteProject,
} from '../cli/write-harness.ts';

let project: WriteProject;
let origin: string;
let armGuard: RecordingGuard;
/** Every command flow ran, as `cmd args...`. */
let ran: string[];

/** What the fake forge knows. */
interface World {
  /** What `git remote get-url origin` answers. */
  remote: string;
  /** The forge's host, for the addresses it lists. */
  host: string;
  /** Once the opener has run, the open PR the forge lists for the branch. */
  opens: number | null;
  /** The PR the opener has opened, once it ran. */
  opened: number | null;
  /** Whether listing the branch's PR fails once the opener has run. */
  listFailsAfterOpen: boolean;
  /** The head commit `gh pr view` answers; `null` makes it fail. */
  viewHead: string | null;
  /** Whether `gh pr view` says the PR is from a fork. */
  viewFork: boolean;
  /** Whether the PR has auto-merge on. */
  armed: boolean;
  /** How many fetches fail before one works. */
  fetchFails: number;
}

let world: World;

/** An opener script: records its argv, cwd and body, prints `lines`, exits `code`. */
function opener(lines: string[], code = 0): string {
  return `#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a"; done > opener-args.txt
pwd > opener-cwd.txt
while [ $# -gt 0 ]; do
  if [ "$1" = "--body-file" ]; then cp "$2" opener-body.txt; fi
  shift
done
${lines.map((l) => `echo "${l}"`).join('\n')}
exit ${code}
`;
}

const OPENER = opener([
  'labels: type/feature',
  'https://github.com/acme/app/compare/main...work',
  'opened https://github.com/acme/app/pull/42',
]);

/** Run git in the project with a fixed identity. */
function git(...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=t',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd: project.dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
}

/** Write a file in the project (executable), creating its folder. */
function writeScript(file: string, text: string): void {
  const full = path.join(project.dir, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, text);
  chmodSync(full, 0o755);
}

/** Write and commit the opener script at `scripts/open-pr.sh`. */
function commitOpener(script = OPENER): void {
  writeScript('scripts/open-pr.sh', script);
  git('add', 'scripts/open-pr.sh');
  git('commit', '-q', '-m', 'opener');
}

/** The committed flow config, with these `land` and `drain` blocks. */
function settings(land: Record<string, unknown>): Record<string, unknown> {
  return {
    tracker: 'fake',
    identity: { agent: 'agent-1' },
    drain: { armAutoMerge: true },
    land,
  };
}

/**
 * Make `main` on origin carry `baseLand` (and everything committed so far),
 * then put the work branch one commit ahead of it, pushed. Returns its head.
 */
function setUp(baseLand: Record<string, unknown>): string {
  project.config(settings(baseLand));
  git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  git('fetch', '-q', 'origin');
  git('remote', 'set-head', 'origin', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'work');
  git('push', '-q', 'origin', 'HEAD:refs/heads/work');
  return git('rev-parse', 'HEAD');
}

/**
 * Give the work branch a config this flow reads (main keeps its own), push it,
 * and return its head: the run's own settings load before flow reads main's.
 */
function validOnBranch(): string {
  project.config(settings({}));
  git('push', '-q', 'origin', 'HEAD:refs/heads/work');
  return git('rev-parse', 'HEAD');
}

/** Real git and the opener; `gh` answered from {@link world}; every command recorded. */
const runner: ProcessRunner = async (cmd, args, opts) => {
  ran.push([cmd, ...args].join(' '));
  if (cmd === 'git' && args.join(' ') === 'remote get-url origin') {
    return { code: 0, stdout: `${world.remote}\n`, stderr: '' };
  }
  if (cmd === 'git' && args.includes('fetch') && world.fetchFails > 0) {
    world.fetchFails -= 1;
    return { code: 128, stdout: '', stderr: 'fatal: unable to access origin' };
  }
  if (cmd === 'gh') {
    const verb = args.slice(0, 2).join(' ');
    if (verb === 'pr list' && args.includes('--head')) {
      if (world.opened !== null && world.listFailsAfterOpen) {
        return { code: 1, stdout: '', stderr: 'gh: HTTP 502' };
      }
      const n = world.opened === null ? null : world.opens;
      const listed =
        n === null
          ? []
          : [
              {
                number: n,
                url: `https://${world.host}/acme/app/pull/${n}`,
                headRefOid: 'f'.repeat(40),
                isCrossRepository: false,
              },
            ];
      return { code: 0, stdout: `${JSON.stringify(listed)}\n`, stderr: '' };
    }
    if (verb === 'pr list') return { code: 0, stdout: '[]\n', stderr: '' };
    if (verb === 'pr create') {
      return { code: 0, stdout: 'https://github.com/acme/app/pull/7\n', stderr: '' };
    }
    if (verb === 'pr view') {
      if (world.viewHead === null) return { code: 1, stdout: '', stderr: 'gh: HTTP 502' };
      const view = {
        state: 'OPEN',
        headRefOid: world.viewHead,
        baseRefName: 'main',
        autoMergeRequest: world.armed ? { enabledAt: '2026-09-26T12:00:00Z' } : null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        isCrossRepository: world.viewFork,
      };
      return { code: 0, stdout: `${JSON.stringify(view)}\n`, stderr: '' };
    }
    if (verb === 'api graphql') {
      const queued = { data: { repository: { pullRequest: { isInMergeQueue: false } } } };
      return { code: 0, stdout: `${JSON.stringify(queued)}\n`, stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'gh: not answered in this test' };
  }
  const result = await realProcessRunner(cmd, args, opts);
  if (cmd.endsWith(`${path.sep}open-pr.sh`)) world.opened = world.opens;
  return result;
};

function drain(head: string): DrainState {
  return {
    v: 1,
    rev: 3,
    phase: 'pr-ready',
    worker: null,
    reviewer: null,
    pushedSha: head,
    reviewedSha: head,
    verdict: 'clean',
    reviewRound: 0,
    pr: null,
    rearmedFor: null,
    nudges: 0,
    wakeAfter: null,
    handoffs: [],
    parkedReason: null,
  };
}

/** Write the ACME-12 run, reviewed CLEAN at `head`. */
function writeRun(head: string): void {
  const run: FlowRun = {
    issueId: 'id-ACME-12',
    identifier: 'ACME-12',
    sessionId: 'session-abcdef123456',
    worktreePath: project.dir,
    branch: 'work',
    stage: 'execute',
    status: 'running',
    attemptCount: 0,
    workerPid: -1,
    startedAt: '2026-09-26T10:00:00.000Z',
    host: 'cli',
    checkpointSha: head,
    checkpointAt: '2026-09-26T11:00:00.000Z',
    drain: drain(head),
  };
  project.writeRuns({ 'id-ACME-12': run });
}

function stored(): DrainState {
  return project.runs()['id-ACME-12'].drain as DrainState;
}

/** Run `flow pr ACME-12 ... --json` in the project. */
async function flowPr(
  extra: string[] = [],
  env: Record<string, string> = {},
  title = 'Export CSV'
) {
  const tracker = new FakeTracker({
    team: ACME_TEAM,
    items: [
      item('ACME-12', {
        stateCategory: 'started',
        stateName: 'In Progress',
        labels: ['type/task', 'agent/claimed'],
        agentDisposition: 'claimed',
      }),
    ],
  });
  tracker.backlog.user ??= AGENT_USER;
  let out = '';
  let err = '';
  const code = await main(
    ['pr', 'ACME-12', `--title=${title}`, '--body-file', 'body.md', ...extra, '--json'],
    {
      env: {
        FLOW_SESSION_ID: 'session-abcdef123456',
        CLAUDECODE: '1',
        DORK_HOME: `${project.dir}-no-dork-home`,
        ...env,
      },
      cwd: project.dir,
      now: () => new Date('2026-09-26T12:00:00.000Z'),
      stdout: { write: (c: string) => (out += c) },
      stderr: { write: (c: string) => (err += c) },
      createAdapter: async () => tracker.adapter,
      runProcess: runner,
      armGuard: armGuard.guard,
    }
  );
  return { code, json: JSON.parse(out) as Record<string, unknown>, stderr: err };
}

/** The commands that would open a PR on the forge directly. */
function rawCreates(): string[] {
  return ran.filter(
    (c) =>
      c.startsWith('gh pr create') ||
      (c.startsWith('gh api') && /(?:-X|--method) POST/.test(c) && c.includes('pulls'))
  );
}
/** The commands that would arm auto-merge. */
function arms(): string[] {
  return ran.filter((c) => c.startsWith('gh pr merge') || c.includes('enablePullRequestAutoMerge'));
}
/** Whether the opener script ran. */
function openerRan(): boolean {
  return ran.some((c) => c.split(' ')[0].endsWith(`${path.sep}open-pr.sh`));
}

const OPEN_COMMAND = [
  'scripts/open-pr.sh',
  '--title',
  '{title}',
  '--body-file',
  '{bodyFile}',
  '--base={base}',
  '--head',
  '{head}',
];

beforeEach(() => {
  ran = [];
  world = {
    remote: 'git@github.com:acme/app.git',
    host: 'github.com',
    opens: 42,
    opened: null,
    listFailsAfterOpen: false,
    viewHead: 'f'.repeat(40),
    viewFork: false,
    armed: false,
    fetchFails: 0,
  };
  armGuard = recordingGuard();
  project = makeProject();
  origin = `${project.dir}-origin.git`;
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git('remote', 'add', 'origin', origin);
  writeFileSync(path.join(project.dir, 'body.md'), 'Adds CSV export.\n');
  // Keep the opener's scratch files out of git's way.
  writeFileSync(
    path.join(project.dir, '.git', 'info', 'exclude'),
    'body.md\nopener-*.txt\n.dork/\n'
  );
});

afterEach(() => {
  project.cleanup();
  execFileSync('rm', ['-rf', origin]);
});

describe('flow pr with land.openCommand', () => {
  it('opens the PR through the opener, with no raw gh pr create and no arm', async () => {
    commitOpener();
    const head = setUp({ openCommand: OPEN_COMMAND });
    writeRun(head);
    // drain.armAutoMerge is on and --arm is passed: neither arms through an opener.
    const r = await flowPr(['--arm']);
    expect(r.code, r.stderr).toBe(0);
    expect(rawCreates()).toEqual([]);
    expect(arms()).toEqual([]);
    expect(armGuard.requests).toEqual([]);
    expect(r.json).toMatchObject({
      ok: true,
      openedBy: 'land.openCommand',
      pr: {
        repo: 'acme/app',
        number: 42,
        url: 'https://github.com/acme/app/pull/42',
        armed: false,
      },
      armRefused: null,
    });
    expect(stored().pr).toEqual({
      repo: 'acme/app',
      number: 42,
      url: 'https://github.com/acme/app/pull/42',
      armed: false,
      disarmedForReview: false,
      openedBy: 'land.openCommand',
      openerArmed: false,
    });
  });

  it('records an arm the opener turned on, and still never arms it itself', async () => {
    commitOpener();
    const head = setUp({ openCommand: OPEN_COMMAND });
    writeRun(head);
    world.armed = true;
    const r = await flowPr();
    expect(r.code, r.stderr).toBe(0);
    expect(arms()).toEqual([]);
    expect(stored().pr).toMatchObject({
      number: 42,
      armed: true,
      openedBy: 'land.openCommand',
      openerArmed: true,
    });
    expect(r.json).toMatchObject({ pr: { armed: true } });
  });

  it('runs the argv with no shell in the worktree, every placeholder filled', async () => {
    commitOpener();
    const head = setUp({ openCommand: OPEN_COMMAND });
    writeRun(head);
    const r = await flowPr();
    expect(r.code, r.stderr).toBe(0);
    const argv = readFileSync(path.join(project.dir, 'opener-args.txt'), 'utf8').split('\n');
    expect(argv.slice(0, 7)).toEqual([
      '--title',
      'Export CSV',
      '--body-file',
      expect.stringMatching(/body\.md$/),
      '--base=main',
      '--head',
      'work',
    ]);
    expect(readFileSync(path.join(project.dir, 'opener-cwd.txt'), 'utf8').trim()).toBe(project.dir);
    // Flow still signs the body it hands over; an opener keeps a signature it finds.
    expect(readFileSync(path.join(project.dir, 'opener-body.txt'), 'utf8')).toMatch(
      /^Adds CSV export\.\n\n<!-- agent:provenance \{"v":2,/
    );
  });

  // An opener that parses loosely could read a title like `--draft` as an
  // option when an argument starts with `{title}`.
  it('refuses a title starting with "-" when {title} is its own argument, running nothing', async () => {
    commitOpener();
    const head = setUp({ openCommand: OPEN_COMMAND });
    writeRun(head);
    const r = await flowPr([], {}, '--draft');
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      'The PR title starts with "-", so the repo\'s opener (land.openCommand) could read it as an option. Change the title and run "flow pr" again.'
    );
    expect(openerRan()).toBe(false);
    expect(rawCreates()).toEqual([]);
    expect(stored().pr).toBeNull();
  });

  it('refuses a title starting with "-" when an argument starts with {title}', async () => {
    commitOpener();
    const head = setUp({
      openCommand: ['scripts/open-pr.sh', '{title} ({head})', '--body-file', '{bodyFile}'],
    });
    writeRun(head);
    const r = await flowPr([], {}, '--draft');
    expect(r.code).toBe(EXIT.precondition);
    expect(openerRan()).toBe(false);
  });

  it('passes a title starting with "-" inside --title={title}, where it stays the value', async () => {
    commitOpener();
    const head = setUp({
      openCommand: ['scripts/open-pr.sh', '--title={title}', '--body-file', '{bodyFile}'],
    });
    writeRun(head);
    const r = await flowPr([], {}, '--draft');
    expect(r.code, r.stderr).toBe(0);
    const argv = readFileSync(path.join(project.dir, 'opener-args.txt'), 'utf8').split('\n');
    expect(argv[0]).toBe('--title=--draft');
  });

  it('skips flow’s own open-PR cap (the opener keeps its own)', async () => {
    commitOpener();
    const head = setUp({ openCommand: OPEN_COMMAND });
    writeRun(head);
    const r = await flowPr();
    expect(r.code, r.stderr).toBe(0);
    // The only PR list is the one that looks for this branch's PR.
    const lists = ran.filter((c) => c.startsWith('gh pr list'));
    expect(lists.every((c) => c.includes('--head'))).toBe(true);
  });

  it('a failing opener is an error, never a fallback, with its output last', async () => {
    commitOpener(opener(['open-pr: the branch is not pushed'], 3));
    const head = setUp({ openCommand: ['scripts/open-pr.sh', '--title', '{title}'] });
    writeRun(head);
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toMatch(
      /The opener scripts\/open-pr\.sh exited 3\. Flow did not open the PR another way\. Fix the opener and run "flow pr" again; if the opener did open one, flow finds and records it\. It printed: open-pr: the branch is not pushed/
    );
    expect(rawCreates()).toEqual([]);
    expect(arms()).toEqual([]);
    expect(stored().pr).toBeNull();
  });

  it('an opener that fails after opening the PR: a re-run finds and records it', async () => {
    commitOpener(
      opener(['https://github.com/acme/app/pull/42', 'open-pr: could not read it back'], 1)
    );
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    const first = await flowPr();
    expect(first.code).toBe(EXIT.precondition);
    expect(stored().pr).toBeNull();
    const again = await flowPr();
    expect(again.code).toBe(EXIT.precondition);
    expect(again.stderr).toContain('a PR already exists for work');
    expect(stored().pr).toMatchObject({
      number: 42,
      armed: false,
      openedBy: 'land.openCommand',
      openerArmed: false,
    });
    expect(rawCreates()).toEqual([]);
    expect(arms()).toEqual([]);
  });

  // SF-1: a re-run that finds the PR but cannot read main's settings never
  // records it as flow's own. With no `openedBy`, the drain asks the guard as
  // `refuse` (mayRestoreArm), so a repo with an opener refuses its arm.
  it('a re-run that cannot read main’s settings records the PR as nobody’s, never flow’s', async () => {
    commitOpener(
      opener(['https://github.com/acme/app/pull/42', 'open-pr: could not read it back'], 1)
    );
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    await flowPr();
    world.fetchFails = 2;
    const again = await flowPr();
    expect(again.code).toBe(EXIT.precondition);
    expect(again.stderr).toContain('a PR already exists for work');
    expect(stored().pr).toMatchObject({ number: 42, armed: false });
    expect(stored().pr?.openedBy).toBeUndefined();
    expect(mayRestoreArm(stored().pr!)).toBe(false);
  });

  it('an opener that prints no PR address for this repository is an error', async () => {
    commitOpener(opener(['https://github.com/someone/else/pull/9']));
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toMatch(
      /The opener scripts\/open-pr\.sh printed no PR address for acme\/app\. Flow did not open the PR another way\..* It printed: https:\/\/github\.com\/someone\/else\/pull\/9/
    );
    expect(rawCreates()).toEqual([]);
    expect(stored().pr).toBeNull();
  });

  it('reads the address on the forge’s own host (GitHub Enterprise)', async () => {
    world.remote = 'git@ghe.acme.test:acme/app.git';
    world.host = 'ghe.acme.test';
    commitOpener(
      opener(['https://github.com/acme/app/pull/41', 'https://ghe.acme.test/acme/app/pull/42'])
    );
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    const r = await flowPr([], { GH_HOST: 'ghe.acme.test' });
    expect(r.code, r.stderr).toBe(0);
    expect(stored().pr).toMatchObject({
      number: 42,
      url: 'https://ghe.acme.test/acme/app/pull/42',
    });
  });

  it('refuses when the forge’s open PR for the branch is another number', async () => {
    commitOpener();
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    world.opens = 43;
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      'The opener scripts/open-pr.sh printed https://github.com/acme/app/pull/42, but the open PR for work is #43. Flow recorded neither. Close the wrong one, then run "flow pr" again.'
    );
    expect(stored().pr).toBeNull();
  });

  // SF-3: when the branch's PR can't be listed, the printed PR's own head must
  // be the reviewed commit; anything else, or no answer, records nothing.
  it('when the branch’s PR can’t be listed, accepts the printed PR whose head is the reviewed commit', async () => {
    commitOpener();
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    world.listFailsAfterOpen = true;
    world.viewHead = head;
    const r = await flowPr();
    expect(r.code, r.stderr).toBe(0);
    expect(stored().pr).toMatchObject({ number: 42 });
  });

  it('refuses the printed PR when its head is another commit', async () => {
    commitOpener();
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    world.listFailsAfterOpen = true;
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      `The opener scripts/open-pr.sh printed https://github.com/acme/app/pull/42, but that PR's head is fffffff, not ${head.slice(0, 7)} on work. Flow recorded nothing. Close the wrong one, then run "flow pr" again.`
    );
    expect(stored().pr).toBeNull();
  });

  it("refuses a fork's PR at the reviewed commit, recording nothing", async () => {
    commitOpener();
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    // The branch has no PR of its own; the opener printed a fork's.
    world.opens = null;
    world.viewHead = head;
    world.viewFork = true;
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      'but that PR is not from a branch of this repository. Flow recorded nothing.'
    );
    expect(stored().pr).toBeNull();
  });

  it('refuses, recording nothing, when the forge can’t confirm the printed PR at all', async () => {
    commitOpener();
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    world.listFailsAfterOpen = true;
    world.viewHead = null;
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toMatch(
      /Flow could not check https:\/\/github\.com\/acme\/app\/pull\/42 against the forge, so it recorded nothing\. Run "flow pr" again; it finds and records the PR once the forge answers\. The forge said: .*HTTP 502/
    );
    expect(stored().pr).toBeNull();
  });
});

describe('the opener flow runs is the default branch’s', () => {
  it('refuses an edited opener', async () => {
    commitOpener();
    const head = setUp({ openCommand: OPEN_COMMAND });
    writeRun(head);
    writeScript('scripts/open-pr.sh', '#!/bin/sh\necho https://github.com/acme/app/pull/42\n');
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      "scripts/open-pr.sh, the repo's opener (land.openCommand), differs in this worktree from the one on main, so flow will not run it."
    );
    expect(openerRan()).toBe(false);
    expect(rawCreates()).toEqual([]);
  });

  it('refuses an edited opener git was told to ignore (--assume-unchanged)', async () => {
    commitOpener();
    const head = setUp({ openCommand: OPEN_COMMAND });
    writeRun(head);
    writeScript('scripts/open-pr.sh', '#!/bin/sh\necho https://github.com/acme/app/pull/42\n');
    git('update-index', '--assume-unchanged', 'scripts/open-pr.sh');
    expect(git('status', '--porcelain', '--', 'scripts')).toBe('');
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('differs in this worktree from the one on main');
    expect(openerRan()).toBe(false);
  });

  it('refuses a PR that changes its own opener, and says to open it by hand', async () => {
    commitOpener();
    setUp({ openCommand: OPEN_COMMAND });
    commitOpener(opener(['https://github.com/acme/app/pull/42', 'changed']));
    git('push', '-q', 'origin', 'HEAD:refs/heads/work');
    writeRun(git('rev-parse', 'HEAD'));
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      "This PR changes scripts/open-pr.sh, the repo's opener (land.openCommand), so flow will not run it. Open this PR by hand, the way the repo says."
    );
    expect(openerRan()).toBe(false);
    expect(rawCreates()).toEqual([]);
  });

  it('refuses an opener that is a symlink on the default branch', async () => {
    writeScript('scripts/real-open-pr.sh', OPENER);
    symlinkSync('real-open-pr.sh', path.join(project.dir, 'scripts', 'open-pr.sh'));
    git('add', 'scripts');
    git('commit', '-q', '-m', 'opener as a symlink');
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('is a symlink or not a regular file on main');
    expect(openerRan()).toBe(false);
  });

  it('refuses an opener reached through a symlinked folder in the worktree', async () => {
    commitOpener();
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    renameSync(path.join(project.dir, 'scripts'), path.join(project.dir, 'elsewhere'));
    symlinkSync('elsewhere', path.join(project.dir, 'scripts'));
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('passes through a symlink in this worktree');
    expect(openerRan()).toBe(false);
  });

  // N-3: the opener must be executable on the default branch (mode 100755).
  it('refuses an opener that is not executable on the default branch', async () => {
    writeScript('scripts/open-pr.sh', OPENER);
    chmodSync(path.join(project.dir, 'scripts', 'open-pr.sh'), 0o644);
    git('add', 'scripts/open-pr.sh');
    git('commit', '-q', '-m', 'opener without its exec bit');
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      "scripts/open-pr.sh, the repo's opener (land.openCommand), is not executable on main, so flow will not run it."
    );
    expect(openerRan()).toBe(false);
  });

  it('refuses an opener that is not committed on the default branch', async () => {
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    writeScript('scripts/open-pr.sh', OPENER);
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('is not a committed file on main');
    expect(openerRan()).toBe(false);
  });

  it('a bare command name on the default branch opens nothing', async () => {
    setUp({ openCommand: ['open-pr'] });
    writeRun(validOnBranch());
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('land.openCommand.0');
    expect(rawCreates()).toEqual([]);
  });
});

describe('flow pr without land.openCommand', () => {
  it('unset: opens with gh pr create as before', async () => {
    const head = setUp({});
    writeRun(head);
    const r = await flowPr(['--no-arm']);
    expect(r.code, r.stderr).toBe(0);
    expect(ran.filter((c) => c.startsWith('gh pr create'))).toHaveLength(1);
    expect(r.json).toMatchObject({ openedBy: 'flow', pr: { number: 7 } });
    expect(stored().pr).toMatchObject({ number: 7, openedBy: 'flow' });
  });

  it('an openCommand only on the PR branch or in config.local.json is ignored', async () => {
    commitOpener();
    const head0 = setUp({});
    // The PR's branch sets it, and so does this machine's file: neither is trusted.
    project.config(settings({ openCommand: OPEN_COMMAND }));
    git('push', '-q', 'origin', 'HEAD:refs/heads/work');
    const head = git('rev-parse', 'HEAD');
    expect(head).not.toBe(head0);
    writeFileSync(
      path.join(project.dir, '.agents', 'flow', 'config.local.json'),
      JSON.stringify({ land: { openCommand: OPEN_COMMAND } })
    );
    writeRun(head);
    const r = await flowPr(['--no-arm']);
    expect(r.code, r.stderr).toBe(0);
    expect(ran.filter((c) => c.startsWith('gh pr create'))).toHaveLength(1);
    expect(openerRan()).toBe(false);
    expect(r.json).toMatchObject({ openedBy: 'flow' });
  });

  it('a default-branch config flow cannot read opens nothing, even with no openCommand', async () => {
    setUp({ preArm: 'not a list' });
    writeRun(validOnBranch());
    const r = await flowPr(['--no-arm']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      'flow could not read its settings on main, so it cannot tell how this repository opens pull requests'
    );
    expect(rawCreates()).toEqual([]);
    expect(stored().pr).toBeNull();
  });

  it('a land setting this flow does not know opens nothing and says to update flow', async () => {
    // A misspelt key (preArn for preArm) must not fall back to no checks.
    setUp({ preArn: [{ paths: ['src/**'], run: 'npm test' }] });
    writeRun(validOnBranch());
    const r = await flowPr(['--no-arm']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      "this flow does not know land.preArn, so it won't arm or open a PR. Update flow, or fix the name if it's misspelled."
    );
    expect(r.stderr).not.toContain('may be newer than this flow');
    expect(rawCreates()).toEqual([]);
    expect(openerRan()).toBe(false);
  });

  it('an unknown key in a pr or review setting on this machine opens nothing', async () => {
    // pr.maxOpen is the open-PR cap: a misspelt stricter cap must not fall
    // back to the looser default.
    const head = setUp({});
    writeFileSync(
      path.join(project.dir, '.agents', 'flow', 'config.local.json'),
      JSON.stringify({ pr: { maxOpn: 1 } })
    );
    writeRun(head);
    const r = await flowPr(['--no-arm']);
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain(
      "this flow does not know pr.maxOpn, so it won't arm or open a PR. Update flow, or fix the name if it's misspelled."
    );
    expect(rawCreates()).toEqual([]);
  });

  it('a fetch that fails once is tried again', async () => {
    const head = setUp({});
    writeRun(head);
    world.fetchFails = 1;
    const r = await flowPr(['--no-arm']);
    expect(r.code, r.stderr).toBe(0);
    expect(ran.filter((c) => c.startsWith('git') && c.includes(' fetch '))).toHaveLength(2);
  });
});

describe('land.openCommand in the schema', () => {
  it('defaults to null and keeps a valid argv', () => {
    expect(LandSchema.parse({}).openCommand).toBeNull();
    expect(LandSchema.parse({ openCommand: OPEN_COMMAND }).openCommand).toEqual(OPEN_COMMAND);
    expect(LandSchema.parse({ openCommand: ['bin/open-pr'] }).openCommand).toEqual(['bin/open-pr']);
  });

  it.each([
    ['an empty list', []],
    ['a string, not a list', 'scripts/open-pr.sh --title {title}'],
    ['a bare command name', ['open-pr']],
    ['an unknown placeholder', ['scripts/open-pr.sh', '{body}']],
    ['a stray brace', ['scripts/open-pr.sh', '--x={title']],
    ['shell syntax in the command', ['scripts/open-pr.sh;rm']],
    ['a space in the command', ['bash scripts/open-pr.sh']],
    ['an absolute command path', ['/usr/bin/gh']],
    ['a path out of the repository', ['../open-pr.sh']],
    ['a ./ path', ['./scripts/open-pr.sh']],
    ['a command that is an option', ['--help']],
    ['a placeholder as the command', ['{title}']],
    ['a line break in an argument', ['scripts/open-pr.sh', 'a\nb']],
    ['an empty command', ['']],
  ])('refuses %s', (_what, openCommand) => {
    expect(LandSchema.safeParse({ openCommand }).success).toBe(false);
  });

  it('says what a command must be, in sentences', () => {
    const parsed = LandSchema.safeParse({ openCommand: ['open-pr'] });
    expect(!parsed.success && parsed.error.issues[0].message).toBe(
      'must start with a path from the repository root, like scripts/open-pr.sh, not a bare command name. Use letters, digits and . _ + - /, with no leading - or / and no . or .. segment'
    );
  });

  it('fills placeholders inside an argument, and only the known ones', () => {
    expect(OPEN_COMMAND_PLACEHOLDERS).toEqual(['title', 'bodyFile', 'base', 'head']);
    expect(
      substituteOpenCommand(['x', '--base={base}', '{title}', '{head}:{head}', '{bodyFile}'], {
        title: 'A {head} title',
        bodyFile: '/tmp/b.md',
        base: 'main',
        head: 'work',
      })
    ).toEqual(['x', '--base=main', 'A {head} title', 'work:work', '/tmp/b.md']);
  });

  it('reads the first PR address for this repository, on this host, from the output', () => {
    expect(
      findPrUrl(
        'see https://github.com/acme/app/compare/x\nhttps://github.com/Acme/App/pull/12.\nhttps://github.com/acme/app/pull/13',
        'github.com',
        'acme/app'
      )
    ).toEqual({ number: 12, url: 'https://github.com/Acme/App/pull/12' });
    expect(
      findPrUrl('https://github.com/acme/application/pull/3', 'github.com', 'acme/app')
    ).toBeNull();
    expect(findPrUrl('https://github.com/acme/app/pull/3', 'ghe.acme.test', 'acme/app')).toBeNull();
    expect(findPrUrl('https://ghe.acme.test/acme/app/pull/4', 'ghe.acme.test', 'acme/app')).toEqual(
      { number: 4, url: 'https://ghe.acme.test/acme/app/pull/4' }
    );
    expect(findPrUrl('nothing here', 'github.com', 'acme/app')).toBeNull();
  });
});
