import { describe, expect, it } from 'vitest';
import { findReleasedTarget } from '../src/released.ts';
import { Repo } from './git-repo.ts';

const N1 = '261201-120000-first.md';
const N2 = '261202-120000-second.md';

/** `main` and `released` both at a commit holding package `a` 0.1.0 and unversioned `u`. */
function start(): Repo {
  const repo = new Repo().marketplace({ a: 'a', u: 'u' }).plugin('a', '0.1.0').plugin('u', null);
  repo.git('branch', 'released', repo.commit('base'));
  return repo;
}

const find = (repo: Repo) => findReleasedTarget(repo.root, 'released', 'main');

/** Asserts `released` stays, and returns why the newest commit was passed over. */
function whyNot(repo: Repo): string[] {
  const target = find(repo);
  expect(target).toMatchObject({ kind: 'stay', sha: repo.git('rev-parse', 'released') });
  return target.passedOver[0]!.reasons;
}

describe('findReleasedTarget, by content', () => {
  it('stays when released is at the tip of main', () => {
    expect(find(start())).toMatchObject({ kind: 'stay', passedOver: [] });
  });

  it('stays while a change waits for its release', () => {
    const repo = start().note('a', N1);
    repo.write({ 'plugins/a/new.md': 'x\n' }).commit();
    expect(whyNot(repo)).toEqual([
      'plugins/a has 1 change note(s) waiting for a release.',
      "plugins/a: its files changed but its version went from 0.1.0 to 0.1.0, which isn't higher.",
    ]);
  });

  it('moves to the release', () => {
    const repo = start().note('a', N1);
    repo.commit();
    const release = repo.release().commit();
    expect(find(repo)).toMatchObject({ kind: 'move', sha: release });
  });

  it('stays at a release that leaves a note behind', () => {
    const repo = start().note('a', N1);
    repo.commit();
    repo.release().note('a', N2).commit('release with a late note');
    expect(whyNot(repo)).toEqual(['plugins/a has 1 change note(s) waiting for a release.']);
  });

  it('moves to the release when a later change landed in the same push', () => {
    const repo = start().note('a', N1);
    repo.commit();
    const release = repo.release().commit();
    const later = repo.note('a', N2).commit();
    const target = find(repo);
    expect(target).toMatchObject({ kind: 'move', sha: release });
    expect(target.passedOver.map((p) => p.sha)).toEqual([later]);
  });

  it('moves to the newer of two releases', () => {
    const repo = start().note('a', N1);
    repo.commit();
    repo.release().note('a', N2).commit();
    const second = repo.release().commit();
    expect(find(repo)).toMatchObject({ kind: 'move', sha: second });
  });

  it('waits for every package, not only the released one', () => {
    const repo = start().marketplace({ a: 'a', u: 'u', b: 'b' }).plugin('b', '1.0.0');
    repo.note('a', N1).commit();
    repo.release().note('b', N2).commit();
    expect(whyNot(repo)).toEqual(['plugins/b has 1 change note(s) waiting for a release.']);
  });

  it.each([
    ['a file git would not call a note', '.keep'],
    ['a file in a folder below it', 'later/x.md'],
  ])('counts %s in the notes folder', (_, file) => {
    const repo = start().write({ [`plugins/u/changelog/unreleased/${file}`]: 'x\n' });
    repo.commit();
    expect(whyNot(repo)).toHaveLength(1);
  });

  it('counts notes in a folder no entry lists', () => {
    const repo = start().plugin('hidden', '1.0.0').note('hidden', N1);
    repo.commit();
    expect(whyNot(repo)).toEqual(['plugins/hidden has 1 change note(s) waiting for a release.']);
  });

  it("ignores a changelog/unreleased folder that isn't a package's own", () => {
    const repo = start().write({ 'plugins/u/template/changelog/unreleased/x.md': 'x\n' });
    const head = repo.commit();
    expect(find(repo)).toMatchObject({ kind: 'move', sha: head });
  });
});

describe('findReleasedTarget, versions', () => {
  it.each([
    ['the same', '0.1.0', "went from 0.1.0 to 0.1.0, which isn't higher"],
    ['lower', '0.0.9', "went from 0.1.0 to 0.0.9, which isn't higher"],
    ['not semver', 'next', "one isn't semver"],
    ['removed', null, 'its version (0.1.0) was removed'],
  ])('stays when files changed and the version is %s', (_, version, reason) => {
    const repo = start().plugin('a', version).write({ 'plugins/a/new.md': 'x\n' });
    repo.commit();
    expect(whyNot(repo)).toEqual([expect.stringContaining(reason)]);
  });

  it("stays when the version can't be read", () => {
    const repo = start().write({ 'plugins/a/.claude-plugin/plugin.json': '{' });
    repo.commit();
    expect(whyNot(repo)).toEqual(['plugins/a/.claude-plugin/plugin.json is not valid JSON.']);
  });

  it('compares with released, not with the commit before', () => {
    // The unlabelled change is one commit back; the tip only touches docs.
    const repo = start().write({ 'plugins/a/new.md': 'x\n' });
    repo.commit();
    repo.write({ 'README.md': 'x\n' }).commit();
    expect(whyNot(repo)).toHaveLength(1);
  });

  it('moves past a change that was undone', () => {
    const repo = start().write({ 'plugins/a/new.md': 'x\n' });
    repo.commit();
    const head = repo.remove('plugins/a/new.md').commit();
    expect(find(repo)).toMatchObject({ kind: 'move', sha: head });
  });

  it('judges a package by its folder when its entry is renamed', () => {
    const repo = start().marketplace({ renamed: 'a', u: 'u' }).write({ 'plugins/a/x.md': 'x\n' });
    repo.commit();
    expect(whyNot(repo)).toHaveLength(1);
  });

  it.each<[string, (repo: Repo) => Repo]>([
    ['a package with no version changed', (r) => r.write({ 'plugins/u/x.md': 'x\n' })],
    ['a package declares its first version', (r) => r.plugin('u', '0.1.0')],
    ['a package is new', (r) => r.marketplace({ a: 'a', u: 'u', n: 'n' }).plugin('n', '0.1.0')],
    ['a package is deleted', (r) => r.marketplace({ u: 'u' }).remove('plugins/a')],
    ['only files outside plugins/ changed', (r) => r.write({ 'README.md': 'x\n' })],
  ])('moves when %s', (_, change) => {
    const repo = start();
    const head = change(repo).commit();
    expect(find(repo)).toMatchObject({ kind: 'move', sha: head });
  });
});

describe('findReleasedTarget, a package added again below its old version', () => {
  /** `released` has `a` 2.0.0. While `b` waits, `a` is deleted and comes back at 0.1.0. */
  function addedAgain(): Repo {
    const both = { a: 'a', b: 'b' };
    const repo = new Repo().marketplace(both).plugin('a', '2.0.0').plugin('b', '1.0.0');
    repo.git('branch', 'released', repo.commit('base'));
    repo.note('b', N1).commit();
    repo.marketplace({ b: 'b' }).remove('plugins/a').commit();
    repo.marketplace(both).plugin('a', '0.1.0').commit();
    repo.release().commit();
    return repo;
  }

  it('stays: released never held the deletion, so the version went down', () => {
    expect(whyNot(addedAgain())).toEqual([
      "plugins/a: its files changed but its version went from 2.0.0 to 0.1.0, which isn't higher.",
    ]);
  });

  it('moves again once a deletion of it has gone out', () => {
    const repo = addedAgain();
    const deleted = repo.marketplace({ b: 'b' }).remove('plugins/a').commit();
    expect(find(repo)).toMatchObject({ kind: 'move', sha: deleted });
    repo.git('branch', '-f', 'released', deleted);
    const back = repo.marketplace({ a: 'a', b: 'b' }).plugin('a', '0.1.0').commit();
    expect(find(repo)).toMatchObject({ kind: 'move', sha: back });
  });
});

describe('findReleasedTarget, a release that stays behind', () => {
  it('names the packages whose version rose, and only on that commit', () => {
    const repo = start().note('a', N1);
    repo.commit();
    const release = repo.release().note('u', N2).commit();
    repo.write({ 'README.md': 'x\n' }).commit();
    const raised = find(repo).passedOver.map((p) => [p.sha, p.raised]);
    expect(raised.filter(([, dirs]) => dirs!.length > 0)).toEqual([[release, ['plugins/a']]]);
  });

  it('prints no character from the repository that could spell a workflow command', () => {
    const bad = '1.0.0\n::error::x##[error]%0A';
    const repo = start()
      .plugin('a', bad)
      .write({ [`plugins/x\n::error::y/${bad}`]: 'x\n' });
    repo.write({ 'plugins/x\n::error::y/changelog/unreleased/n.md': 'x\n' }).commit();
    const reasons = whyNot(repo);
    expect(reasons).toEqual([
      'plugins/x???error??y has 1 change note(s) waiting for a release.',
      "plugins/a: its version went from 0.1.0 to 1.0.0???error??x???error??0A, and one isn't semver.",
    ]);
  });
});

describe('findReleasedTarget, the branch itself', () => {
  it('refuses when released is not on main', () => {
    const repo = start();
    repo.git('checkout', '-q', 'released');
    repo.write({ 'x.md': 'x\n' }).commit();
    repo.git('checkout', '-q', 'main');
    repo.write({ 'y.md': 'y\n' }).commit();
    expect(() => find(repo)).toThrow(/is not on main/);
  });

  it('refuses when released is ahead of main', () => {
    const repo = start();
    repo.git('checkout', '-q', 'released');
    repo.write({ 'x.md': 'x\n' }).commit();
    expect(() => find(repo)).toThrow(/is not on main/);
  });

  it('never picks a commit that does not contain released', () => {
    // `released` came in through a merge, so main's previous commit lacks it.
    const repo = start();
    repo.git('checkout', '-q', 'released');
    repo.write({ 'x.md': 'x\n' }).commit();
    repo.git('checkout', '-q', 'main');
    repo.write({ 'y.md': 'y\n' }).commit();
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'released');
    repo.note('a', N1).commit('merge');
    const target = find(repo);
    expect(target.kind).toBe('stay');
    expect(target.passedOver[1]!.reasons).toEqual(['It does not contain released.']);
  });

  it('says where a missing branch would start, and asks for no move', () => {
    const repo = start();
    const base = repo.git('rev-parse', 'released');
    repo.git('branch', '-D', 'released');
    repo.note('a', N1).commit();
    expect(find(repo)).toMatchObject({ kind: 'missing', first: base });
  });

  it('refuses a missing branch the catalog points at', () => {
    const repo = start();
    repo.git('branch', '-D', 'released');
    repo
      .write({
        '.claude-plugin/marketplace.json': {
          name: 'fixture',
          plugins: [
            {
              name: 'a',
              source: {
                source: 'git-subdir',
                url: 'https://github.com/dork-labs/marketplace',
                path: 'plugins/a',
                ref: 'released',
              },
            },
          ],
        },
      })
      .commit();
    expect(() => find(repo)).toThrow(/there is no such branch/);
  });

  it('refuses a main that is not a commit', () => {
    expect(() => findReleasedTarget(start().root, 'released', 'nope')).toThrow(/not a commit/);
  });
});
