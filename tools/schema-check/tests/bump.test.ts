import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkVersionBumps } from '../src/bump.ts';
import { applyRelease, planRelease } from '../src/release.ts';

const REASON = 'Claude Code and DorkOS only deliver a change to people when the version goes up.';
const HOW = 'See tools/schema-check/README.md, "Change notes".';

const scratchDirs: string[] = [];

afterEach(() => {
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop()!, { recursive: true, force: true });
});

/** A real, throwaway git repository. No mocks: the check shells out to git. */
class Repo {
  readonly root: string;

  constructor() {
    this.root = mkdtempSync(path.join(tmpdir(), 'schema-check-bump-'));
    scratchDirs.push(this.root);
    this.git('init', '-q', '-b', 'main');
  }

  git(...args: string[]): string {
    return execFileSync('git', ['-C', this.root, ...args], { encoding: 'utf8' }).trim();
  }

  /** Write files (objects become JSON). */
  write(files: Record<string, unknown>): this {
    for (const [rel, contents] of Object.entries(files)) {
      const abs = path.join(this.root, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(
        abs,
        typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2),
        'utf8'
      );
    }
    return this;
  }

  /** Write `.claude-plugin/marketplace.json` listing each `name -> dir` entry. */
  marketplace(entries: Record<string, string>): this {
    return this.write({
      '.claude-plugin/marketplace.json': {
        name: 'fixture',
        plugins: Object.entries(entries).map(([name, dir]) => ({
          name,
          source: `./plugins/${dir}`,
        })),
      },
    });
  }

  /** A plugin directory with a plugin.json (and optional version) plus a README. */
  plugin(dir: string, version: string | null, name = dir): this {
    return this.write({
      [`plugins/${dir}/.claude-plugin/plugin.json`]:
        version === null ? { name } : { name, version },
      [`plugins/${dir}/README.md`]: `# ${name}\n`,
    });
  }

  /** A change note in `plugins/<dir>/changelog/unreleased/`. */
  note(dir: string, file: string, bump = 'patch', body = '- A change.'): this {
    return this.write({
      [`plugins/${dir}/changelog/unreleased/${file}`]: `---\nbump: ${bump}\n---\n\n${body}\n`,
    });
  }

  /** Run the real release over the working tree. */
  release(): this {
    const plan = planRelease(this.root);
    expect(plan.problems).toEqual([]);
    applyRelease(this.root, plan);
    return this;
  }

  remove(rel: string): this {
    rmSync(path.join(this.root, rel), { recursive: true, force: true });
    return this;
  }

  move(from: string, to: string): this {
    this.git('mv', from, to);
    return this;
  }

  commit(message = 'change'): string {
    this.git('add', '-A');
    this.git(
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      message
    );
    return this.git('rev-parse', 'HEAD');
  }
}

const N1 = '261201-120000-first.md';
const N2 = '261202-120000-second.md';

/** A base commit with one package `a` at `version` (`null`: plugin.json declares none). */
function baseWithA(version: string | null = '0.1.0'): { repo: Repo; base: string } {
  const repo = new Repo().marketplace({ a: 'a' }).plugin('a', version);
  return { repo, base: repo.commit('base') };
}

/** A base commit where `a` already carries notes waiting for the release. */
function baseWithNotes(
  notes: Record<string, string> = { [N1]: 'patch' },
  extra: Record<string, unknown> = {}
): { repo: Repo; base: string } {
  const repo = new Repo().marketplace({ a: 'a' }).plugin('a', '0.1.0').write(extra);
  for (const [file, bump] of Object.entries(notes)) repo.note('a', file, bump);
  return { repo, base: repo.commit('base') };
}

const errors = (findings: ReturnType<typeof checkVersionBumps>) =>
  findings.filter((f) => f.level === 'error');

describe('check:bump, a change', () => {
  it('passes a change that adds a note and leaves the version alone', () => {
    const { repo, base } = baseWithA();
    const head = repo.write({ 'plugins/a/skill.md': 'new\n' }).note('a', N1).commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  it('fails a change with no note, saying where the note goes', () => {
    // The core rule: a change nobody noted never gets a release.
    const { repo, base } = baseWithA();
    const head = repo.write({ 'plugins/a/skill.md': 'new\n' }).commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      {
        pkg: 'a',
        level: 'error',
        message: `a changed without a change note. Add plugins/a/changelog/unreleased/<YYMMDD-HHMMSS>-<slug>.md and leave its version (0.1.0) alone; the release raises it. ${HOW}`,
      },
    ]);
  });

  it('still needs a note for a docs-only change', () => {
    // A README or docs/ page ships inside the install, so it counts as a change.
    const { repo, base } = baseWithA();
    const head = repo.write({ 'plugins/a/docs/guide.md': '# Guide\n' }).commit();
    expect(errors(checkVersionBumps(repo.root, base, head))).toHaveLength(1);
  });

  it('passes a change that only edits a note already waiting', () => {
    // Fixing a note's wording before the release is a change with a note.
    const { repo, base } = baseWithNotes();
    const head = repo.note('a', N1, 'patch', '- Better words.').commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  it('fails a version raised by hand, with no notes', () => {
    // The old habit, and the race this replaces.
    const { repo, base } = baseWithA();
    const head = repo.write({ 'plugins/a/skill.md': 'new\n' }).plugin('a', '0.1.1').commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      {
        pkg: 'a',
        level: 'error',
        message: `a: its version moved to 0.1.1 with no change notes behind it. Don't raise a version by hand: add a change note, and the release raises it. ${HOW}`,
      },
    ]);
  });

  it('fails a version raised by hand next to a new note', () => {
    // The note is right; choosing the number is the release's job.
    const { repo, base } = baseWithA();
    const head = repo.note('a', N1).plugin('a', '0.1.1').commit();
    const messages = errors(checkVersionBumps(repo.root, base, head)).map((f) => f.message);
    expect(messages).toEqual([
      `a: a release can't add or edit a change note (${N1}). Land the note in its own pull request. ${HOW}`,
      `a: its version moved to 0.1.1 with no change notes behind it. Don't raise a version by hand: add a change note, and the release raises it. ${HOW}`,
    ]);
  });

  it('fails deleting notes without a release', () => {
    // The change they describe would ship with no changelog line and no version.
    const { repo, base } = baseWithNotes();
    const head = repo.remove(`plugins/a/changelog/unreleased/${N1}`).note('a', N2).commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      {
        pkg: 'a',
        level: 'error',
        message: `a: deletes change note(s) ${N1} but its version stays 0.1.0. Only a release deletes notes. ${HOW}`,
      },
    ]);
  });

  it('does not count a lockfile change that keeps every version as a release', () => {
    // A dependency update rewrites package-lock.json; only its version fields matter.
    const lock = (dep: string) => ({
      name: 'a',
      version: '0.1.0',
      lockfileVersion: 3,
      packages: { '': { name: 'a', version: '0.1.0' }, 'node_modules/x': { version: dep } },
    });
    const repo = new Repo()
      .marketplace({ a: 'a' })
      .plugin('a', '0.1.0')
      .write({
        'plugins/a/package.json': { name: 'a', version: '0.1.0' },
        'plugins/a/package-lock.json': lock('1.0.0'),
      });
    const base = repo.commit('base');
    const head = repo
      .write({ 'plugins/a/package-lock.json': lock('1.0.1') })
      .note('a', N1)
      .commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  describe('a malformed note fails, naming the file and the fix', () => {
    const dir = 'plugins/a/changelog/unreleased';
    const cases: [string, string, string, string][] = [
      [
        'a bad name',
        'notes.md',
        '---\nbump: patch\n---\n\n- x\n',
        'is not named <YYMMDD-HHMMSS>-<slug>.md',
      ],
      [
        'an uppercase slug',
        '261201-120000-Big.md',
        '---\nbump: patch\n---\n\n- x\n',
        'is not named',
      ],
      ['no frontmatter', N1, '- x\n', 'must start with a --- line'],
      ['unclosed frontmatter', N1, '---\nbump: patch\n\n- x\n', 'never closes it'],
      ['no bump', N1, '---\n---\n\n- x\n', 'has no "bump: patch" or "bump: minor" line'],
      ['a major bump', N1, '---\nbump: major\n---\n\n- x\n', 'asks for a major release'],
      [
        'an unknown bump',
        N1,
        '---\nbump: huge\n---\n\n- x\n',
        'says "bump: huge"; use patch or minor',
      ],
      [
        'another key',
        N1,
        '---\nbump: patch\nscope: x\n---\n\n- x\n',
        'has frontmatter other than "bump:"',
      ],
      ['two bumps', N1, '---\nbump: patch\nbump: minor\n---\n\n- x\n', 'says "bump:" twice'],
      ['no bullet', N1, '---\nbump: patch\n---\n\nJust prose.\n', 'has no bullet'],
      ['a heading', N1, '---\nbump: patch\n---\n\n## 1.0.0\n\n- x\n', 'has a # heading'],
      ['CRLF', N1, '---\r\nbump: patch\r\n---\r\n\r\n- x\r\n', 'Windows line endings'],
      [
        'an unclosed code fence',
        N1,
        '---\nbump: patch\n---\n\n- x\n\n  ```sh\n  run it\n',
        'opens a ``` code fence and never closes it',
      ],
    ];
    for (const [what, file, text, says] of cases) {
      it(`refuses ${what}`, () => {
        const { repo, base } = baseWithA();
        const head = repo.write({ [`${dir}/${file}`]: text }).commit();
        const found = errors(checkVersionBumps(repo.root, base, head));
        expect(found).toHaveLength(1);
        expect(found[0]!.message).toContain(`a: change note ${dir}/${file} `);
        expect(found[0]!.message).toContain(says);
      });
    }

    it('accepts a heading inside a code fence', () => {
      const { repo, base } = baseWithA();
      const head = repo.note('a', N1, 'patch', '- x\n\n  ```md\n  # not a heading\n  ```').commit();
      expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
    });
  });
});

describe('check:bump, a release', () => {
  it('passes the release script output: patch notes, a patch release', () => {
    const { repo, base } = baseWithNotes({ [N1]: 'patch', [N2]: 'patch' });
    const head = repo.release().commit('release');
    expect(repo.git('show', `${head}:plugins/a/.claude-plugin/plugin.json`)).toContain('0.1.1');
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  it('takes the largest bump: one minor note makes a minor release', () => {
    const { repo, base } = baseWithNotes({ [N1]: 'patch', [N2]: 'minor' });
    const head = repo.release().commit('release');
    expect(repo.git('show', `${head}:plugins/a/.claude-plugin/plugin.json`)).toContain('0.2.0');
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  it('fails a release whose version does not match its notes', () => {
    const { repo, base } = baseWithNotes({ [N1]: 'minor' });
    const head = repo.remove('plugins/a/changelog').plugin('a', '0.1.1').commit('release');
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      {
        pkg: 'a',
        level: 'error',
        message: `a: its notes ask for a minor release, 0.1.0 to 0.2.0, but the version is 0.1.1. ${HOW}`,
      },
    ]);
  });

  it('fails a release whose version went down', () => {
    const { repo, base } = baseWithNotes();
    const head = repo.remove('plugins/a/changelog').plugin('a', '0.0.9').commit('release');
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      {
        pkg: 'a',
        level: 'error',
        message: `a: its version went down from 0.1.0 to 0.0.9. ${REASON}`,
      },
    ]);
  });

  it('fails a release that adds no section to the package changelog', () => {
    const { repo, base } = baseWithNotes({ [N1]: 'patch' }, { 'plugins/a/CHANGELOG.md': '# a\n' });
    const head = repo.remove('plugins/a/changelog').plugin('a', '0.1.1').commit('release');
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      {
        pkg: 'a',
        level: 'error',
        message: 'a: the release to 0.1.1 adds no "## 0.1.1" section to plugins/a/CHANGELOG.md.',
      },
    ]);
  });

  it('fails a release that deletes the package changelog', () => {
    // Without this, deleting CHANGELOG.md would pass as a package that keeps none.
    const { repo, base } = baseWithNotes({ [N1]: 'patch' }, { 'plugins/a/CHANGELOG.md': '# a\n' });
    const head = repo.release().remove('plugins/a/CHANGELOG.md').commit('release');
    expect(errors(checkVersionBumps(repo.root, base, head)).map((f) => f.message)).toEqual([
      'a: the release to 0.1.1 deletes plugins/a/CHANGELOG.md. A release adds a "## 0.1.1" section to it instead.',
    ]);
  });

  it('fails a release that also changes code, and passes the same release alone', () => {
    // Code in a release ships with no note of its own and nobody reviewing it as code.
    const { repo, base } = baseWithNotes({ [N1]: 'patch' }, { 'plugins/a/CHANGELOG.md': '# a\n' });
    repo.git('checkout', '-q', '-b', 'pure');
    const pure = repo.release().commit('release');
    expect(checkVersionBumps(repo.root, base, pure)).toEqual([]);
    repo.git('checkout', '-q', '-b', 'mixed', base);
    const mixed = repo
      .release()
      .write({ 'plugins/a/skill.md': 'sneaked in\n', 'plugins/a/README.md': '# a, reworded\n' })
      .commit('release');
    expect(errors(checkVersionBumps(repo.root, base, mixed)).map((f) => f.message)).toEqual([
      `a: a release may change only its version fields, CHANGELOG.md and the notes it deletes, but this one also changes plugins/a/README.md, plugins/a/skill.md. Land code changes in their own pull request with a change note. ${HOW}`,
    ]);
  });

  it('fails a release that changes a version file beyond its version', () => {
    const { repo, base } = baseWithNotes();
    repo.release();
    const head = repo
      .write({
        'plugins/a/.claude-plugin/plugin.json': { name: 'a', version: '0.1.1', description: 'new' },
      })
      .commit('release');
    expect(errors(checkVersionBumps(repo.root, base, head)).map((f) => f.message)).toEqual([
      `a: a release may change only its version fields, CHANGELOG.md and the notes it deletes, but this one also changes plugins/a/.claude-plugin/plugin.json. Land code changes in their own pull request with a change note. ${HOW}`,
    ]);
  });

  it('passes a release with its changelog section', () => {
    const { repo, base } = baseWithNotes({ [N1]: 'patch' }, { 'plugins/a/CHANGELOG.md': '# a\n' });
    const head = repo.release().commit('release');
    expect(repo.git('show', `${head}:plugins/a/CHANGELOG.md`)).toContain('## 0.1.1');
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  it('notes, without failing, a note the release leaves for next time', () => {
    // In the queue this is a note that landed after the release was built.
    const { repo, base } = baseWithNotes({ [N1]: 'patch', [N2]: 'patch' });
    const head = repo
      .remove(`plugins/a/changelog/unreleased/${N1}`)
      .plugin('a', '0.1.1')
      .commit('release');
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      { pkg: 'a', level: 'note', message: `a: change note(s) ${N2} stay for the next release.` },
    ]);
  });

  it('fails a second release built on the same main: a version is never taken twice', () => {
    // The race this replaces (Flow 0.100.0, twice): two releases from one main both say 0.1.1.
    const { repo, base } = baseWithNotes();
    repo.git('checkout', '-q', '-b', 'release-2');
    const second = repo.release().commit('release 2');
    repo.git('checkout', '-q', 'main');
    repo.release().commit('release 1');
    const main = repo.note('a', N2).write({ 'plugins/a/x.md': 'x\n' }).commit('a later change');
    expect(checkVersionBumps(repo.root, base, second)).toEqual([]);
    const found = errors(checkVersionBumps(repo.root, main, second));
    expect(found.map((f) => f.message)).toEqual([
      `a: releases 1 change note(s) but its version stays 0.1.1, which the base already has. If another release went out first, run the release again on current main. ${HOW}`,
    ]);
  });
});

describe('check:bump, parallel pull requests', () => {
  it('two PRs that each add a note pass against either base, merged in either order', () => {
    const { repo, base } = baseWithA();
    repo.git('checkout', '-q', '-b', 'pr-1');
    const pr1 = repo.write({ 'plugins/a/one.md': '1\n' }).note('a', N1).commit('pr 1');
    repo.git('checkout', '-q', '-b', 'pr-2', base);
    const pr2 = repo.write({ 'plugins/a/two.md': '2\n' }).note('a', N2, 'minor').commit('pr 2');

    for (const [first, second] of [
      ['pr-1', 'pr-2'],
      ['pr-2', 'pr-1'],
    ] as const) {
      repo.git('checkout', '-q', '-B', `main-${first}`, base);
      expect(checkVersionBumps(repo.root, base, first === 'pr-1' ? pr1 : pr2)).toEqual([]);
      repo.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--squash', first);
      const afterFirst = repo.commit(`squash ${first}`);
      // The pull request run: the second PR's head against main with the first in it.
      const secondHead = second === 'pr-1' ? pr1 : pr2;
      expect(checkVersionBumps(repo.root, afterFirst, secondHead)).toEqual([]);
      // The merge-queue run, and the push to main: the commit the queue built on that base.
      repo.git('-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--squash', second);
      const afterSecond = repo.commit(`squash ${second}`);
      expect(checkVersionBumps(repo.root, afterFirst, afterSecond)).toEqual([]);
      expect(
        repo.git('ls-tree', '--name-only', afterSecond, 'plugins/a/changelog/unreleased/')
      ).toBe(`plugins/a/changelog/unreleased/${N1}\nplugins/a/changelog/unreleased/${N2}`);
    }
  });

  it('passes a note PR that forked before a release, against main after it', () => {
    // Its versions differ from the new main, but it never touched them.
    const { repo, base } = baseWithNotes();
    repo.git('checkout', '-q', '-b', 'pr');
    const pr = repo.write({ 'plugins/a/y.md': 'y\n' }).note('a', N2).commit('pr');
    repo.git('checkout', '-q', 'main');
    const released = repo.release().commit('release');
    expect(checkVersionBumps(repo.root, released, pr)).toEqual([]);
  });
});

describe('check:bump, versions and packages', () => {
  it('passes a new package', () => {
    const { repo, base } = baseWithA();
    const head = repo.marketplace({ a: 'a', b: 'b' }).plugin('b', '0.1.0').commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  it('passes a deleted package', () => {
    const { repo, base } = baseWithA();
    const head = repo.marketplace({}).remove('plugins/a').commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  it('exempts a package that declares no version at base and head, with a note', () => {
    // Claude Code serves a version-less package by commit, so every change already reaches people.
    const { repo, base } = baseWithA(null);
    const head = repo.write({ 'plugins/a/skill.md': 'new\n' }).commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      {
        pkg: 'a',
        level: 'note',
        message:
          'a declares no version, so Claude Code serves it by commit and every change already reaches people. Declare a version to opt in to version-based updates.',
      },
    ]);
  });

  it('passes a package that declares its first version', () => {
    const { repo, base } = baseWithA(null);
    const head = repo.plugin('a', '0.1.0').commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  it('fails a package whose version was removed', () => {
    const { repo, base } = baseWithA('0.3.0');
    const head = repo.plugin('a', null).commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      { pkg: 'a', level: 'error', message: `a: its version (0.3.0) was removed. ${REASON}` },
    ]);
  });

  it('fails a version that is not semver', () => {
    const { repo, base } = baseWithA('0.2.0');
    const head = repo.plugin('a', 'next').commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      {
        pkg: 'a',
        level: 'error',
        message: `a: version "next" is not semver, so the change can't be checked. ${REASON}`,
      },
    ]);
  });

  it('matches a moved directory through its marketplace entry: one package, needing a note', () => {
    const { repo, base } = baseWithA();
    const head = repo.move('plugins/a', 'plugins/a-moved').marketplace({ a: 'a-moved' }).commit();
    expect(errors(checkVersionBumps(repo.root, base, head))[0]!.message).toContain(
      'a changed without a change note. Add plugins/a-moved/changelog/unreleased/'
    );
    const noted = repo.note('a-moved', N1).commit();
    expect(checkVersionBumps(repo.root, base, noted)).toEqual([]);
  });

  it('judges the folder of a renamed entry on its own: a change there still needs a note', () => {
    const { repo, base } = baseWithA();
    const renamed = repo.marketplace({ b: 'a' }).commit();
    expect(checkVersionBumps(repo.root, base, renamed)).toEqual([]);
    const head = repo.write({ 'plugins/a/skill.md': 'new\n' }).commit();
    expect(errors(checkVersionBumps(repo.root, base, head)).map((f) => f.message)).toEqual([
      expect.stringContaining('plugins/a changed without a change note.'),
    ]);
  });

  it('ignores changes outside plugins/', () => {
    const { repo, base } = baseWithA();
    const head = repo
      .write({ 'tools/a/index.ts': 'export {};\n', '.github/a/x.yml': 'on: push\n' })
      .commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  it('only counts changes since the merge base', () => {
    const { repo, base } = baseWithA();
    repo.git('checkout', '-q', '-b', 'feature');
    const head = repo.write({ 'tools/y.ts': 'export {};\n' }).commit();
    repo.git('checkout', '-q', 'main');
    const mainMoved = repo.write({ 'plugins/a/skill.md': 'on main\n' }).commit();
    expect(base).not.toBe(mainMoved);
    expect(checkVersionBumps(repo.root, mainMoved, head)).toEqual([]);
  });

  it('falls back to the directory name for a changed package no entry lists', () => {
    const repo = new Repo().marketplace({}).plugin('loose', '1.0.0');
    const base = repo.commit('base');
    const head = repo.write({ 'plugins/loose/x.md': 'x\n' }).commit();
    expect(errors(checkVersionBumps(repo.root, base, head))[0]!.message).toContain(
      'plugins/loose changed without a change note.'
    );
  });

  it('uses the manifest version when plugin.json has none', () => {
    const repo = new Repo()
      .marketplace({ a: 'a' })
      .write({ 'plugins/a/.dork/manifest.json': { name: 'a', version: '0.5.0' } });
    const base = repo.commit('base');
    const head = repo.write({ 'plugins/a/x.md': 'x\n' }).commit();
    expect(errors(checkVersionBumps(repo.root, base, head))[0]!.message).toContain(
      'leave its version (0.5.0) alone'
    );
  });

  it('checks an unlisted directory even when an entry shares its name', () => {
    // Entry `foo` points at plugins/bar; the unlisted plugins/foo is a different package.
    const repo = new Repo().marketplace({ foo: 'bar' }).plugin('bar', '1.0.0', 'foo');
    repo.plugin('foo', '2.0.0');
    const base = repo.commit('base');
    const head = repo.write({ 'plugins/foo/x.md': 'x\n' }).note('bar', N1).commit();
    expect(errors(checkVersionBumps(repo.root, base, head)).map((f) => f.pkg)).toEqual([
      'plugins/foo',
    ]);
  });

  it('compares by directory when an unlisted directory gains an entry', () => {
    const repo = new Repo().marketplace({}).plugin('a', '0.1.0');
    const base = repo.commit('base');
    const head = repo.marketplace({ a: 'a' }).write({ 'plugins/a/x.md': 'x\n' }).commit();
    expect(errors(checkVersionBumps(repo.root, base, head)).map((f) => f.pkg)).toEqual(['a']);
  });

  it('compares by directory when an entry is dropped but its directory stays', () => {
    const { repo, base } = baseWithA();
    const head = repo.marketplace({}).write({ 'plugins/a/x.md': 'x\n' }).commit();
    expect(errors(checkVersionBumps(repo.root, base, head)).map((f) => f.pkg)).toEqual(['a']);
  });

  it('compares by directory when marketplace.json at head is unparseable', () => {
    const { repo, base } = baseWithA();
    const head = repo
      .write({ '.claude-plugin/marketplace.json': '{ broken', 'plugins/a/x.md': 'x\n' })
      .commit();
    expect(errors(checkVersionBumps(repo.root, base, head))).toHaveLength(1);
  });

  it('reads a nested source from its own directory', () => {
    const repo = new Repo().marketplace({ a: 'group/a' }).plugin('group/a', '0.1.0', 'a');
    const base = repo.commit('base');
    const failing = repo.write({ 'plugins/group/a/x.md': 'x\n' }).commit();
    expect(errors(checkVersionBumps(repo.root, base, failing)).map((f) => f.pkg)).toEqual(['a']);
    const passing = repo.note('group/a', N1).commit();
    expect(checkVersionBumps(repo.root, base, passing)).toEqual([]);
  });

  it('gives a file to the deepest entry when sources nest', () => {
    const repo = new Repo()
      .marketplace({ a: 'group/a', group: 'group' })
      .plugin('group', '1.0.0')
      .plugin('group/a', '0.1.0', 'a');
    const base = repo.commit('base');
    const head = repo.write({ 'plugins/group/a/x.md': 'x\n' }).note('group/a', N1).commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([]);
  });

  it('says the version cannot be read when plugin.json at head is not valid JSON', () => {
    const { repo, base } = baseWithA();
    const head = repo.write({ 'plugins/a/.claude-plugin/plugin.json': '{ "name": ' }).commit();
    expect(checkVersionBumps(repo.root, base, head)).toEqual([
      {
        pkg: 'a',
        level: 'error',
        message: `a: plugins/a/.claude-plugin/plugin.json is not valid JSON, so its version can't be read and the change can't be checked. ${REASON}`,
      },
    ]);
  });

  it('refuses a revision that is not a commit, and never hands git an option', () => {
    // `--output=<file>` as a "revision" once wrote a file and printed success.
    const { repo, base } = baseWithA();
    const out = path.join(repo.root, 'written-by-git');
    expect(() => checkVersionBumps(repo.root, `--output=${out}`, base)).toThrow(
      /is not a commit in this repository/
    );
    expect(() => checkVersionBumps(repo.root, base, 'no-such-ref')).toThrow(
      /"no-such-ref" is not a commit in this repository/
    );
    expect(existsSync(out)).toBe(false);
  });
});
