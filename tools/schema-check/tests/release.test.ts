import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { changelogLead, parseNote, prependSection } from '../src/notes.ts';
import { applyRelease, planRelease, releasableDirs, setJsonString } from '../src/release.ts';

const scratchDirs: string[] = [];

afterEach(() => {
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop()!, { recursive: true, force: true });
});

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });

/** Commit everything in a fixture repo: the release runs only on a clean tree. */
function commitAll(root: string): void {
  git(root, 'add', '-A');
  git(
    root,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'x'
  );
}

/**
 * A throwaway git repo from repo-relative path to contents (strings verbatim),
 * everything committed.
 */
function fixtureRepo(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'schema-check-release-'));
  scratchDirs.push(root);
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, contents, 'utf8');
  }
  git(root, 'init', '-q', '-b', 'main');
  commitAll(root);
  return root;
}

const read = (root: string, rel: string) => readFileSync(path.join(root, rel), 'utf8');
const note = (bump: string, body: string) => `---\nbump: ${bump}\n---\n\n${body}\n`;
const NOTES = 'plugins/demo/changelog/unreleased';

// A manifest laid out by hand: an inline array JSON.stringify would not keep.
const MANIFEST = '{\n  "name": "demo",\n  "version": "0.9.0",\n  "tags": ["a", "b"]\n}\n';
const PLUGIN = '{\n  "name": "demo",\n  "version": "0.9.0"\n}\n';
const PACKAGE = '{\n  "name": "demo",\n  "version": "0.9.0",\n  "private": true\n}\n';
const LOCK =
  '{\n  "name": "demo",\n  "version": "0.9.0",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "demo",\n      "version": "0.9.0"\n    },\n    "node_modules/x": {\n      "version": "0.9.0"\n    }\n  }\n}\n';
const FLOW_STYLE =
  '# demo changelog\n\nIntro line.\n\n## 0.9.0\n\n**Reinstall Demo to receive this fix.**\n\n- Old entry.\n';

function demo(extra: Record<string, string> = {}): string {
  return fixtureRepo({
    'plugins/demo/.dork/manifest.json': MANIFEST,
    'plugins/demo/.claude-plugin/plugin.json': PLUGIN,
    'plugins/demo/package.json': PACKAGE,
    'plugins/demo/package-lock.json': LOCK,
    'plugins/demo/CHANGELOG.md': FLOW_STYLE,
    [`${NOTES}/261201-120000-first.md`]: note('patch', '- First change.'),
    [`${NOTES}/261202-120000-second.md`]: note('minor', '- Second change.\n- And more.'),
    ...extra,
  });
}

describe('planRelease', () => {
  it('plans the largest bump and writes nothing', () => {
    const root = demo();
    const plan = planRelease(root);
    expect(plan.problems).toEqual([]);
    expect(plan.releases.map((r) => [r.dir, r.from, r.to, r.bump])).toEqual([
      ['plugins/demo', '0.9.0', '0.10.0', 'minor'],
    ]);
    expect(plan.releases[0]!.versionFiles).toEqual([
      'plugins/demo/.dork/manifest.json',
      'plugins/demo/.claude-plugin/plugin.json',
      'plugins/demo/package.json',
      'plugins/demo/package-lock.json',
    ]);
    expect(read(root, 'plugins/demo/.claude-plugin/plugin.json')).toBe(PLUGIN);
    expect(existsSync(path.join(root, NOTES, '261201-120000-first.md'))).toBe(true);
  });

  it('skips packages with no notes', () => {
    const root = fixtureRepo({ 'plugins/demo/.claude-plugin/plugin.json': PLUGIN });
    expect(planRelease(root)).toEqual({ releases: [], problems: [] });
  });

  it('refuses a malformed note, a package with no version, and disagreeing versions', () => {
    const root = fixtureRepo({
      'plugins/bad/.claude-plugin/plugin.json': PLUGIN,
      'plugins/bad/changelog/unreleased/261201-120000-x.md': note('major', '- x'),
      'plugins/none/.claude-plugin/plugin.json': '{ "name": "none" }\n',
      'plugins/none/changelog/unreleased/261201-120000-x.md': note('patch', '- x'),
      'plugins/split/.claude-plugin/plugin.json': PLUGIN,
      'plugins/split/.dork/manifest.json': '{ "name": "split", "version": "0.8.0" }\n',
      'plugins/split/changelog/unreleased/261201-120000-x.md': note('patch', '- x'),
    });
    const { releases, problems } = planRelease(root);
    expect(releases).toEqual([]);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain(
      'plugins/bad/changelog/unreleased/261201-120000-x.md asks for a major release'
    );
    expect(problems[1]).toContain('plugins/none has change notes but declares no version');
    expect(problems[2]).toContain(
      'plugins/split: plugins/split/.dork/manifest.json says 0.8.0, not 0.9.0'
    );
    expect(() => applyRelease(root, { releases, problems })).toThrow(/nothing was written/);
  });

  it('ignores a dot-file in the notes folder', () => {
    const root = demo({ [`${NOTES}/.DS_Store`]: 'x' });
    expect(planRelease(root).problems).toEqual([]);
  });

  it('refuses a note that is a symlink', () => {
    // A link could make the release read, then delete, a file outside the package.
    const root = demo();
    writeFileSync(path.join(root, 'outside.md'), note('patch', '- x'), 'utf8');
    symlinkSync(path.join(root, 'outside.md'), path.join(root, NOTES, '261203-120000-link.md'));
    commitAll(root);
    expect(planRelease(root)).toEqual({
      releases: [],
      problems: [
        `${NOTES}/261203-120000-link.md is a symlink or not a regular file; a note must be a plain file.`,
      ],
    });
  });

  it('refuses to write through a symlinked CHANGELOG.md, and writes nothing', () => {
    const root = demo();
    writeFileSync(path.join(root, 'outside.md'), '# outside\n', 'utf8');
    rmSync(path.join(root, 'plugins/demo/CHANGELOG.md'));
    symlinkSync(path.join(root, 'outside.md'), path.join(root, 'plugins/demo/CHANGELOG.md'));
    commitAll(root);
    const plan = planRelease(root);
    expect(() => applyRelease(root, plan)).toThrow(
      'plugins/demo/CHANGELOG.md is a symlink or not a regular file; nothing was written.'
    );
    expect(read(root, 'outside.md')).toBe('# outside\n');
    expect(read(root, 'plugins/demo/.claude-plugin/plugin.json')).toBe(PLUGIN);
  });

  it('refuses a notes folder that is a symlink', () => {
    const root = demo();
    rmSync(path.join(root, NOTES), { recursive: true });
    mkdirSync(path.join(root, 'elsewhere'));
    writeFileSync(path.join(root, 'elsewhere/261201-120000-x.md'), note('patch', '- x'), 'utf8');
    symlinkSync(path.join(root, 'elsewhere'), path.join(root, NOTES));
    commitAll(root);
    expect(planRelease(root).problems).toEqual([
      `${NOTES} is a symlink or not a folder; notes must be real files in the package.`,
    ]);
  });

  it('refuses to run with uncommitted changes under plugins/, and writes nothing', () => {
    const root = demo();
    writeFileSync(path.join(root, NOTES, '261203-120000-new.md'), note('patch', '- x'), 'utf8');
    const plan = planRelease(root);
    expect(plan.releases).toEqual([]);
    expect(plan.problems).toEqual([
      `There are uncommitted changes under plugins/ (${NOTES}/261203-120000-new.md). Commit or remove them, then run the release on a clean branch from origin/main.`,
    ]);
    // A change outside plugins/ is not the release's business.
    rmSync(path.join(root, NOTES, '261203-120000-new.md'));
    writeFileSync(path.join(root, 'notes.txt'), 'scratch\n', 'utf8');
    expect(planRelease(root).problems).toEqual([]);
  });

  it('refuses a folder that is not a git checkout', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'schema-check-release-'));
    scratchDirs.push(root);
    expect(planRelease(root).problems[0]).toContain('is not a git checkout');
  });

  it('finds packages through marketplace.json sources, the way the check does', () => {
    // A nested source is a package; walking plugins/* alone would miss it.
    const root = fixtureRepo({
      '.claude-plugin/marketplace.json': JSON.stringify({
        name: 'fixture',
        plugins: [
          { name: 'nested', source: './plugins/group/nested/' },
          { name: 'remote', source: { source: 'github', repo: 'x/y' } },
          { name: 'escape', source: './plugins/../outside' },
        ],
      }),
      'plugins/group/nested/.claude-plugin/plugin.json': PLUGIN,
      'plugins/group/nested/changelog/unreleased/261201-120000-x.md': note('patch', '- x'),
      'plugins/loose/.claude-plugin/plugin.json': PLUGIN,
      'plugins/loose/changelog/unreleased/261201-120000-x.md': note('minor', '- y'),
    });
    expect(releasableDirs(root)).toEqual([
      'plugins/group',
      'plugins/group/nested',
      'plugins/loose',
    ]);
    expect(planRelease(root).releases.map((r) => [r.dir, r.to])).toEqual([
      ['plugins/group/nested', '0.9.1'],
      ['plugins/loose', '0.10.0'],
    ]);
  });
});

describe('applyRelease', () => {
  it('writes the version everywhere it is declared, keeping each file’s layout', () => {
    const root = demo();
    applyRelease(root, planRelease(root));
    expect(read(root, 'plugins/demo/.dork/manifest.json')).toBe(
      MANIFEST.replace('0.9.0', '0.10.0')
    );
    expect(read(root, 'plugins/demo/.claude-plugin/plugin.json')).toBe(
      PLUGIN.replace('0.9.0', '0.10.0')
    );
    expect(read(root, 'plugins/demo/package.json')).toBe(PACKAGE.replace('0.9.0', '0.10.0'));
    const lock = JSON.parse(read(root, 'plugins/demo/package-lock.json'));
    expect(lock.version).toBe('0.10.0');
    expect(lock.packages[''].version).toBe('0.10.0');
    // A dependency that happens to share the old number is not the package's version.
    expect(lock.packages['node_modules/x'].version).toBe('0.9.0');
  });

  it("adds the section in the package's own format and deletes the notes", () => {
    const root = demo();
    applyRelease(root, planRelease(root));
    expect(read(root, 'plugins/demo/CHANGELOG.md')).toBe(
      '# demo changelog\n\nIntro line.\n\n## 0.10.0\n\n**Reinstall Demo to receive this change.**\n\n- First change.\n- Second change.\n- And more.\n\n## 0.9.0\n\n**Reinstall Demo to receive this fix.**\n\n- Old entry.\n'
    );
    expect(existsSync(path.join(root, 'plugins/demo/changelog'))).toBe(false);
  });

  it('writes no lead line for a changelog that keeps none, and skips a package with no changelog', () => {
    const root = demo({
      'plugins/demo/CHANGELOG.md': '# Demo changelog\n\n## 0.9.0\n\n**First release.**\n\n- x\n',
    });
    const bare = fixtureRepo({});
    applyRelease(root, planRelease(root));
    expect(read(root, 'plugins/demo/CHANGELOG.md')).toBe(
      '# Demo changelog\n\n## 0.10.0\n\n- First change.\n- Second change.\n- And more.\n\n## 0.9.0\n\n**First release.**\n\n- x\n'
    );
    expect(planRelease(bare).releases).toEqual([]);
    const noLog = demo();
    rmSync(path.join(noLog, 'plugins/demo/CHANGELOG.md'));
    commitAll(noLog);
    const plan = planRelease(noLog);
    expect(plan.releases[0]!.changelog).toBeUndefined();
    applyRelease(noLog, plan);
    expect(existsSync(path.join(noLog, 'plugins/demo/CHANGELOG.md'))).toBe(false);
  });

  it('refuses a release whose section the changelog already has', () => {
    const root = demo({ 'plugins/demo/CHANGELOG.md': '# x\n\n## 0.10.0\n\n- y\n' });
    expect(planRelease(root).problems).toEqual([
      'plugins/demo/CHANGELOG.md already has a "## 0.10.0" section.',
    ]);
  });
});

describe('notes helpers', () => {
  it('appends below the intro when a changelog has no section yet', () => {
    const parsed = parseNote('261201-120000-x.md', note('patch', '- x'));
    expect(prependSection('# Log\n\nIntro.\n', '1.0.1', [parsed])).toBe(
      '# Log\n\nIntro.\n\n## 1.0.1\n\n- x\n'
    );
  });

  it("reads the lead line from the changelog's own entries", () => {
    expect(changelogLead(FLOW_STYLE)).toBe('**Reinstall Demo to receive this change.**');
    expect(changelogLead('# x\n\n## 1.0.0\n\n- y\n')).toBeUndefined();
  });
});

describe('setJsonString', () => {
  it('replaces only the value at the path', () => {
    const text = '{ "a": { "version": "1" }, "version": "1", "b": ["version", "1"] }';
    expect(setJsonString(text, ['version'], '2')).toBe(
      '{ "a": { "version": "1" }, "version": "2", "b": ["version", "1"] }'
    );
    expect(setJsonString(text, ['a', 'version'], '3')).toContain('"a": { "version": "3" }');
  });

  it('refuses a path with no string at it', () => {
    expect(() => setJsonString('{ "version": 1 }', ['version'], '2')).toThrow(/No string/);
    expect(() => setJsonString('{}', ['version'], '2')).toThrow(/No string/);
  });
});
