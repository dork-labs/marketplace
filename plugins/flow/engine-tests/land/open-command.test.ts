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
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
import { FakeTracker } from '../../scripts/tracker/fake.ts';
import { recordingGuard, type RecordingGuard } from '../fixtures/land/recording-guard.ts';
import { ACME_TEAM, AGENT_USER, item, makeProject, type WriteProject } from '../cli/write-harness.ts';

let project: WriteProject;
let origin: string;
let armGuard: RecordingGuard;
/** Every command flow ran, as `cmd args...`. */
let ran: string[];

/** The opener script: records its argv and body, prints a PR address. */
const OPENER = `#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a"; done > opener-args.txt
pwd > opener-cwd.txt
while [ $# -gt 0 ]; do
  if [ "$1" = "--body-file" ]; then cp "$2" opener-body.txt; fi
  shift
done
echo "labels: type/feature"
echo "https://github.com/acme/app/compare/main...work"
echo "opened https://github.com/acme/app/pull/42"
`;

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

/** Write and commit the opener script at `scripts/open-pr.sh`. */
function commitOpener(script = OPENER): void {
  const file = path.join(project.dir, 'scripts', 'open-pr.sh');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, script);
  chmodSync(file, 0o755);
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
 * Make `main` on origin carry `baseLand`, then put the work branch one commit
 * ahead of it, pushed. Returns the work branch's head.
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

/** Real git and the opener; `gh` answered here; every command recorded. */
function runner(answers: { create?: string } = {}): ProcessRunner {
  return async (cmd, args, opts) => {
    ran.push([cmd, ...args].join(' '));
    if (cmd === 'git' && args.join(' ') === 'remote get-url origin') {
      return { code: 0, stdout: 'git@github.com:acme/app.git\n', stderr: '' };
    }
    if (cmd === 'gh') {
      const verb = args.slice(0, 2).join(' ');
      if (verb === 'pr list') return { code: 0, stdout: '[]\n', stderr: '' };
      if (verb === 'pr create') {
        return {
          code: 0,
          stdout: `${answers.create ?? 'https://github.com/acme/app/pull/7'}\n`,
          stderr: '',
        };
      }
      return { code: 1, stdout: '', stderr: 'gh: not answered in this test' };
    }
    return realProcessRunner(cmd, args, opts);
  };
}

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
async function flowPr(extra: string[] = [], run: ProcessRunner = runner()) {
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
    ['pr', 'ACME-12', '--title', 'Export CSV', '--body-file', 'body.md', ...extra, '--json'],
    {
      env: {
        FLOW_SESSION_ID: 'session-abcdef123456',
        CLAUDECODE: '1',
        DORK_HOME: `${project.dir}-no-dork-home`,
      },
      cwd: project.dir,
      now: () => new Date('2026-09-26T12:00:00.000Z'),
      stdout: { write: (c: string) => (out += c) },
      stderr: { write: (c: string) => (err += c) },
      createAdapter: async () => tracker.adapter,
      runProcess: run,
      armGuard: armGuard.guard,
    }
  );
  return { code, json: JSON.parse(out) as Record<string, unknown>, stderr: err };
}

/** The commands that would open or arm a PR on GitHub directly. */
function rawCreates(): string[] {
  return ran.filter(
    (c) => c.startsWith('gh pr create') || (c.startsWith('gh api') && c.includes('pulls'))
  );
}
/** The commands that would arm auto-merge. */
function arms(): string[] {
  return ran.filter((c) => c.startsWith('gh pr merge') || c.includes('enablePullRequestAutoMerge'));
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
  armGuard = recordingGuard();
  project = makeProject();
  origin = `${project.dir}-origin.git`;
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  git('remote', 'add', 'origin', origin);
  writeFileSync(path.join(project.dir, 'body.md'), 'Adds CSV export.\n');
  // Keep the opener's scratch files out of the "unchanged" check's way.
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
      pr: { repo: 'acme/app', number: 42, url: 'https://github.com/acme/app/pull/42', armed: false },
      armRefused: null,
    });
    expect(stored().pr).toEqual({
      repo: 'acme/app',
      number: 42,
      url: 'https://github.com/acme/app/pull/42',
      armed: false,
      disarmedForReview: false,
    });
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
    expect(readFileSync(path.join(project.dir, 'opener-cwd.txt'), 'utf8').trim()).toBe(
      project.dir
    );
    // Flow still signs the body it hands over; an opener keeps a signature it finds.
    expect(readFileSync(path.join(project.dir, 'opener-body.txt'), 'utf8')).toMatch(
      /^Adds CSV export\.\n\n<!-- agent:provenance \{"v":2,/
    );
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

  it('a failing opener is an error, never a fallback to gh pr create', async () => {
    commitOpener('#!/bin/sh\necho "open-pr: the branch is not pushed" >&2\nexit 3\n');
    const head = setUp({ openCommand: ['scripts/open-pr.sh', '--title', '{title}'] });
    writeRun(head);
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('scripts/open-pr.sh exited 3');
    expect(r.stderr).toContain('open-pr: the branch is not pushed');
    expect(rawCreates()).toEqual([]);
    expect(arms()).toEqual([]);
    expect(stored().pr).toBeNull();
  });

  it('an opener that prints no PR address for this repository is an error', async () => {
    commitOpener('#!/bin/sh\necho "https://github.com/someone/else/pull/9"\n');
    const head = setUp({ openCommand: ['scripts/open-pr.sh'] });
    writeRun(head);
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('printed no pull request address for acme/app');
    expect(rawCreates()).toEqual([]);
    expect(stored().pr).toBeNull();
  });

  it('refuses an opener script with changes the review did not see', async () => {
    commitOpener();
    const head = setUp({ openCommand: OPEN_COMMAND });
    writeRun(head);
    writeFileSync(path.join(project.dir, 'scripts', 'open-pr.sh'), '#!/bin/sh\necho changed\n');
    const r = await flowPr();
    expect(r.code).toBe(EXIT.precondition);
    expect(r.stderr).toContain('scripts/open-pr.sh has changes that are not in the reviewed commit');
    expect(rawCreates()).toEqual([]);
    expect(ran.some((c) => c.startsWith('scripts/open-pr.sh') || c.includes('open-pr.sh --'))).toBe(
      false
    );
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
    expect(ran.some((c) => c.includes('open-pr.sh'))).toBe(false);
    expect(r.json).toMatchObject({ openedBy: 'flow' });
  });
});

describe('land.openCommand in the schema', () => {
  it('defaults to null and keeps a valid argv', () => {
    expect(LandSchema.parse({}).openCommand).toBeNull();
    expect(LandSchema.parse({ openCommand: OPEN_COMMAND }).openCommand).toEqual(OPEN_COMMAND);
    expect(LandSchema.parse({ openCommand: ['open-pr'] }).openCommand).toEqual(['open-pr']);
  });

  it.each([
    ['an empty list', []],
    ['a string, not a list', 'scripts/open-pr.sh --title {title}'],
    ['an unknown placeholder', ['scripts/open-pr.sh', '{body}']],
    ['a stray brace', ['scripts/open-pr.sh', '--x={title']],
    ['shell syntax in the command', ['scripts/open-pr.sh;rm']],
    ['a space in the command', ['bash scripts/open-pr.sh']],
    ['an absolute command path', ['/usr/bin/gh']],
    ['a path out of the repository', ['../open-pr.sh']],
    ['a command that is an option', ['--help']],
    ['a placeholder as the command', ['{title}']],
    ['a line break in an argument', ['scripts/open-pr.sh', 'a\nb']],
    ['an empty command', ['']],
  ])('refuses %s', (_what, openCommand) => {
    expect(LandSchema.safeParse({ openCommand }).success).toBe(false);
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

  it('reads the first PR address for this repository from the output', () => {
    expect(
      findPrUrl(
        'see https://github.com/acme/app/compare/x\nhttps://github.com/Acme/App/pull/12.\nhttps://github.com/acme/app/pull/13',
        'acme/app'
      )
    ).toEqual({ number: 12, url: 'https://github.com/Acme/App/pull/12' });
    expect(findPrUrl('https://github.com/acme/application/pull/3', 'acme/app')).toBeNull();
    expect(findPrUrl('nothing here', 'acme/app')).toBeNull();
  });
});
