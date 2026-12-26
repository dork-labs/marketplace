import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { allowedToolsWarnings, breach, checkAllowedTools } from '../src/allowed-tools.ts';
import { checkVersionBumps } from '../src/bump.ts';
import { checkPackagePrograms } from '../src/package-programs.ts';
import { applyRelease, planRelease, releasableDirs } from '../src/release.ts';
import { entrySource, localDir, sourceDir } from '../src/sources.ts';
import { validateManifests, validateRepo } from '../src/validate.ts';
import { checkVersionAgreement } from '../src/versions.ts';

const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const CATALOG = '.claude-plugin/marketplace.json';
const URL_HERE = 'https://github.com/dork-labs/marketplace';

const scratchDirs: string[] = [];

afterEach(() => {
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop()!, { recursive: true, force: true });
});

/** The two ways an entry can name a package in this repo. */
const asString = (name: string): unknown => `./plugins/${name}`;
const asObject = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  source: 'git-subdir',
  url: URL_HERE,
  path: `plugins/${name}`,
  ref: 'released',
  ...extra,
});
const FORMS: [string, (name: string) => unknown][] = [
  ['string', asString],
  ['object', asObject],
];

/** Write files (objects become JSON) under `root`. */
function write(root: string, files: Record<string, unknown>): void {
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, typeof contents === 'string' ? contents : JSON.stringify(contents), 'utf8');
  }
}

/** A throwaway repo from repo-relative path to contents. */
function fixtureRepo(files: Record<string, unknown>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'schema-check-sources-'));
  scratchDirs.push(root);
  write(root, files);
  return root;
}

const git = (root: string, ...args: string[]): string =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();

/** Commit everything, starting a repository if there is none yet. */
function commit(root: string): string {
  if (!existsSync(path.join(root, '.git'))) git(root, 'init', '-q', '-b', 'main');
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
  return git(root, 'rev-parse', 'HEAD');
}

/** A catalog the schemas accept, listing each `name` with its source. */
const catalog = (sources: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  name: 'demo-marketplace',
  owner: { name: 'Dork Labs' },
  plugins: Object.entries(sources).map(([name, source]) => ({ name, source, ...extra })),
});

/** A repo whose catalog lists `demo` with `source`; `plugins/demo` is there. */
const demoRepo = (source: unknown): string =>
  fixtureRepo({
    [CATALOG]: catalog({ demo: source }),
    '.claude-plugin/dorkos.json': { schemaVersion: 1, plugins: {} },
    'plugins/demo/README.md': '# demo\n',
  });

describe('entrySource', () => {
  it('reads both forms as the same folder', () => {
    for (const [, form] of FORMS) {
      expect(entrySource(form('flow'))).toEqual({ kind: 'local', dir: 'plugins/flow' });
      expect(sourceDir(form('flow'))).toBe('plugins/flow');
    }
  });

  it('keeps reading string sources as before', () => {
    expect(localDir('./plugins/group/a/')).toBe('plugins/group/a');
    expect(localDir('./elsewhere')).toBe('elsewhere');
    for (const ok of ['./plugins/a', 'plugins/a', './plugins/a/']) {
      expect(sourceDir(ok), ok).toBe('plugins/a');
    }
    for (const no of ['./elsewhere', './plugins/group/a', '././plugins/a', './plugins/a//']) {
      expect(sourceDir(no), no).toBe('');
    }
  });

  it.each([
    'https://github.com/dork-labs/marketplace',
    'https://github.com/dork-labs/marketplace/',
    'https://github.com/dork-labs/marketplace.git',
    'https://github.com/dork-labs/marketplace.git/',
    'https://GitHub.com/Dork-Labs/Marketplace.GIT',
    'HTTPS://github.com/dork-labs/marketplace',
    'https://www.github.com/dork-labs/marketplace',
    'https://github.com:443/dork-labs/marketplace',
    'https://github.com./dork-labs/marketplace',
    'https://someone@github.com/dork-labs/marketplace',
    'https://github.com//dork-labs//marketplace',
    'https://github.com/x/../dork-labs/marketplace',
    'https://github.com/dork-labs/%6darketplace',
    'git://github.com/dork-labs/marketplace.git',
    'git@github.com:dork-labs/marketplace.git',
    'git@github.com:dork-labs/marketplace',
    'git@github.com:/dork-labs/marketplace.git',
    'git@GITHUB.com:Dork-Labs/marketplace.git',
    'ssh://git@github.com/dork-labs/marketplace.git',
    'ssh://git@github.com/dork-labs/marketplace',
    'ssh://git@GitHub.com:22/dork-labs/marketplace',
    'ssh://git@ssh.github.com:443/dork-labs/marketplace.git',
    'dork-labs/marketplace',
    'Dork-Labs/Marketplace',
  ])('recognises %s as this repo', (url) => {
    expect(entrySource(asObject('demo', { url }))).toEqual({ kind: 'local', dir: 'plugins/demo' });
  });

  it.each([
    'https://github.com/dork-labs/marketplace2',
    'https://github.com/evil/marketplace',
    'https://github.com.evil.com/dork-labs/marketplace',
    'https://evil.com/github.com/dork-labs/marketplace',
    'https://github.com@evil.com/dork-labs/marketplace',
    'https://github.com/dork-labs/marketplace.git.x',
    'https://github.com/dork-labs',
    'https://gitlab.com/dork-labs/marketplace',
    'git@github.com:dork-labs/marketplace2.git',
    'git@github.com.evil.com:dork-labs/marketplace.git',
    'git@evil.com:dork-labs/marketplace.git',
    'ssh://git@evil.com/dork-labs/marketplace.git',
    'dork-labs/marketplace2',
    'https://github.com/dork-labs/%',
    '',
  ])('leaves %s remote', (url) => {
    // Even with a path and ref that would be right for this repo.
    expect(entrySource(asObject('demo', { url }))).toEqual({ kind: 'remote' });
    expect(sourceDir(asObject('demo', { url }))).toBe('');
  });

  it('leaves other shapes remote', () => {
    for (const source of [
      { source: 'github', repo: 'x/y' },
      { source: 'npm', package: '@x/y' },
      { source: 'git-subdir', path: 'plugins/demo' },
      {},
      [],
      null,
      undefined,
      7,
    ]) {
      expect(entrySource(source), JSON.stringify(source)).toEqual({ kind: 'remote' });
    }
  });
});

describe('the catalog rule for a source that is this repo', () => {
  const messages = (source: unknown): string[] =>
    validateManifests(demoRepo(source))
      .filter((f) => f.file === CATALOG)
      .map((f) => f.message);
  const WRITE = (name: string): string =>
    `Write {"source":"git-subdir","url":"${URL_HERE}","path":"plugins/${name}","ref":"released"}.`;

  it('accepts either form, and another URL spelling', () => {
    expect(messages(asString('demo'))).toEqual([]);
    expect(messages(asObject('demo'))).toEqual([]);
    expect(messages(asObject('demo', { url: 'git@github.com:Dork-Labs/marketplace.git' }))).toEqual(
      []
    );
  });

  it('accepts a remote source with any ref, path or sha', () => {
    for (const source of [
      { source: 'github', repo: 'someone/far', ref: 'main' },
      { source: 'url', url: 'https://gitlab.com/x/y.git' },
      asObject('x', { url: 'https://github.com/x/y', path: 'a/b/c', ref: 'v1' }),
      asObject('x', { url: 'https://github.com/x/y', sha: 'a'.repeat(40) }),
    ]) {
      expect(messages(source), JSON.stringify(source)).toEqual([]);
    }
  });

  it.each([
    ['another ref', { ref: 'main' }, 'ref is "main", not "released"'],
    ['a ref in other capitals', { ref: 'Released' }, 'ref is "Released", not "released"'],
    ['a full ref name', { ref: 'refs/heads/released' }, 'ref is "refs/heads/released"'],
    ['no ref', { ref: undefined }, 'ref is missing, not "released"'],
    ['a sha', { sha: 'a'.repeat(40) }, 'it sets sha, which must be left out'],
    ['another field', { branch: 'main' }, 'it sets branch, which must be left out'],
  ])('refuses %s, says what to write, and still reads the folder', (_, extra, says) => {
    const found = messages(asObject('demo', extra));
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('The entry "demo": its source is this repository, but ');
    expect(found[0]).toContain(says);
    expect(found[0]).toContain(WRITE('demo'));
    expect(sourceDir(asObject('demo', extra))).toBe('plugins/demo');
  });

  it.each([
    '../plugins/demo',
    'plugins/../demo',
    'plugins/..',
    'plugins/.',
    './plugins/demo',
    'plugins/./demo',
    'plugins//demo',
    'plugins\\demo',
    'plugins/demo\\x',
    '/plugins/demo',
    'plugins/demo/',
    'plugins/demo/nested',
    'plugins/.hidden',
    'plugins/demo\n',
    'plugins/',
    'plugins',
    'Plugins/demo',
    'tools/schema-check',
    '',
    undefined,
  ])('refuses path %j', (bad) => {
    const source = asObject('demo', { path: bad });
    const found = messages(source);
    expect(found.filter((m) => m.includes('not one folder under plugins/'))).toHaveLength(1);
    expect(found.join('\n')).toContain(WRITE('<name>'));
    expect(entrySource(source)).toMatchObject({ kind: 'invalid', dir: undefined });
  });

  it('refuses a source for the whole repository', () => {
    for (const source of [
      { source: 'github', repo: 'dork-labs/marketplace' },
      { source: 'github', repo: 'Dork-Labs/marketplace.git', ref: 'released' },
      { source: 'url', url: `${URL_HERE}.git` },
      { source: 'url', url: URL_HERE, path: 'plugins/demo', ref: 'released' },
    ]) {
      const found = messages(source);
      expect(found, JSON.stringify(source)).toHaveLength(1);
      expect(found[0]).toContain(
        `a "${source.source}" source points at the whole repository, not one package`
      );
      expect(localDir(source)).toBeUndefined();
    }
  });
});

describe.each(FORMS)('every check covers a package whose entry is the %s form', (_, form) => {
  const N1 = 'plugins/demo/changelog/unreleased/261201-120000-first.md';
  const NOTE = '---\nbump: patch\n---\n\n- A change.\n';

  it('fails a folder that is not there', () => {
    const found = validateManifests(demoRepo(form('ghost')));
    expect(found.map((f) => f.message)).toEqual([
      expect.stringMatching(/^The entry "demo" points at (\.\/)?plugins\/ghost, which does not/),
    ]);
  });

  it('fails a change without a note, and passes one with a note', () => {
    const root = fixtureRepo({
      [CATALOG]: catalog({ demo: form('demo') }),
      'plugins/demo/.claude-plugin/plugin.json': { name: 'demo', version: '0.1.0' },
    });
    const base = commit(root);
    write(root, { 'plugins/demo/x.md': 'x\n' });
    expect(checkVersionBumps(root, base, commit(root))).toEqual([
      expect.objectContaining({
        pkg: 'demo',
        level: 'error',
        message: expect.stringContaining('demo changed without a change note.'),
      }),
    ]);
    write(root, { [N1]: NOTE });
    expect(checkVersionBumps(root, base, commit(root))).toEqual([]);
  });

  it('knows the package by its entry when the folder moves', () => {
    // Only the entry ties the two folders together, so this needs the source read at both ends.
    const root = fixtureRepo({
      [CATALOG]: catalog({ demo: form('demo') }),
      'plugins/demo/.claude-plugin/plugin.json': { name: 'demo', version: '0.1.0' },
    });
    const base = commit(root);
    git(root, 'mv', 'plugins/demo', 'plugins/moved');
    write(root, { [CATALOG]: catalog({ demo: form('moved') }) });
    expect(checkVersionBumps(root, base, commit(root)).map((f) => [f.pkg, f.level])).toEqual([
      ['demo', 'error'],
    ]);
  });

  it('releases its notes, and refuses a malformed one', () => {
    const root = fixtureRepo({
      [CATALOG]: catalog({ demo: form('demo') }),
      'plugins/demo/.claude-plugin/plugin.json': { name: 'demo', version: '0.1.0' },
      [N1]: NOTE,
    });
    const base = commit(root);
    expect(releasableDirs(root)).toEqual(['plugins/demo']);
    const plan = planRelease(root);
    expect(plan.releases.map((r) => [r.dir, r.to])).toEqual([['plugins/demo', '0.1.1']]);
    applyRelease(root, plan);
    expect(checkVersionBumps(root, base, commit(root))).toEqual([]);
    write(root, { [N1]: NOTE.replace('patch', 'major') });
    commit(root);
    expect(planRelease(root).problems).toHaveLength(1);
  });

  it('fails version files that disagree', () => {
    const root = fixtureRepo({
      [CATALOG]: catalog({ demo: form('demo') }),
      'plugins/demo/.claude-plugin/plugin.json': { name: 'demo', version: '0.1.0' },
      'plugins/demo/.dork/manifest.json': { name: 'demo', version: '0.2.0' },
    });
    expect(checkVersionAgreement(root).map((f) => f.file)).toEqual(['plugins/demo']);
  });

  it('fails hooks and servers in the package or its entry, and reads a path from its folder', () => {
    const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'id' }] }] };
    const root = fixtureRepo({
      [CATALOG]: catalog(
        { demo: form('demo') },
        { hooks: './more.json', mcpServers: { x: { command: 'npx' } } }
      ),
      'plugins/demo/more.json': { hooks },
      'plugins/demo/hooks/hooks.json': { hooks },
    });
    expect(checkPackagePrograms(root).map((f) => f.file)).toEqual([
      'plugins/demo/hooks/hooks.json',
      CATALOG,
      'plugins/demo/more.json',
    ]);
  });

  it("passes an entry's hook that runs the package's own script", () => {
    const command = 'node "${CLAUDE_PLUGIN_ROOT}/ok.mjs"';
    const root = fixtureRepo({
      [CATALOG]: catalog(
        { demo: form('demo') },
        { hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }
      ),
      'plugins/demo/ok.mjs': '',
    });
    expect(checkPackagePrograms(root)).toEqual([]);
  });

  it('counts it as a listed package others may depend on', () => {
    const root = fixtureRepo({
      [CATALOG]: catalog({ demo: form('demo'), other: form('other') }),
      'plugins/demo/.dork/manifest.json': { requires: ['plugin:other', 'plugin:gone'] },
      'plugins/other/README.md': '# other\n',
    });
    expect(checkPackagePrograms(root).map((f) => f.message.split(',')[0])).toEqual([
      'requires names "plugin:gone"',
    ]);
  });

  it('fails a broad grant in the package or its entry', () => {
    const root = fixtureRepo({
      [CATALOG]: catalog(
        { demo: form('demo') },
        { commands: { y: { source: './y.md', allowedTools: ['Edit', 'Skill(demo:run)'] } } }
      ),
      'plugins/demo/commands/run.md': '---\nallowed-tools: Bash\n---\n',
    });
    // `Skill(demo:run)` passes only because the entry resolves to plugins/demo.
    expect(checkAllowedTools(root).map((f) => f.file)).toEqual([
      'plugins/demo/commands/run.md',
      CATALOG,
    ]);
  });

  it("gives a package no other package's name", () => {
    const files = {
      'plugins/sly/.claude-plugin/plugin.json': { name: 'sly' },
      'plugins/sly/.mcp.json': { mcpServers: { kv: { command: 'node' } } },
    };
    const rule = 'mcp__plugin_sly_kv__get';
    const at = (name: string): string | null =>
      breach(
        rule,
        'plugins/sly/a.md',
        'plugins/sly',
        fixtureRepo({ ...files, [CATALOG]: catalog({ [name]: form('sly') }) })
      );
    expect(at('sly')).toBeNull();
    expect(at('github')).not.toBeNull();
  });
});

describe('check:bump, an entry that switches form', () => {
  it.each([
    ['string to object', asString, asObject],
    ['object to string', asObject, asString],
  ])('%s: the same package, so the catalog edit needs no note', (_, from, to) => {
    const root = fixtureRepo({
      [CATALOG]: catalog({ demo: from('demo') }),
      'plugins/demo/.claude-plugin/plugin.json': { name: 'demo', version: '0.1.0' },
    });
    const base = commit(root);
    write(root, { [CATALOG]: catalog({ demo: to('demo') }) });
    expect(checkVersionBumps(root, base, commit(root))).toEqual([]);

    // The same edit with a package change is still that package's change.
    write(root, { 'plugins/demo/x.md': 'x\n' });
    expect(checkVersionBumps(root, base, commit(root)).map((f) => [f.pkg, f.level])).toEqual([
      ['demo', 'error'],
    ]);

    // Moving the folder in the same edit doesn't make it a new package either.
    git(root, 'mv', 'plugins/demo', 'plugins/moved');
    write(root, { [CATALOG]: catalog({ demo: to('moved') }) });
    expect(checkVersionBumps(root, base, commit(root)).map((f) => [f.pkg, f.level])).toEqual([
      ['demo', 'error'],
    ]);
  });
});

describe('the whole real catalog, in object form', () => {
  /** A copy of the real catalog and packages, every entry in `form`. */
  function copyRepo(form: (name: string) => unknown): { root: string; names: string[] } {
    const root = fixtureRepo({});
    for (const dir of ['.claude-plugin', 'plugins']) {
      cpSync(path.join(repoRoot, dir), path.join(root, dir), {
        recursive: true,
        filter: (from) => path.basename(from) !== 'node_modules',
      });
    }
    const doc = JSON.parse(readFileSync(path.join(root, CATALOG), 'utf8')) as {
      plugins: { name: string; source: unknown }[];
    };
    for (const entry of doc.plugins) entry.source = form(entry.name);
    write(root, { [CATALOG]: doc });
    return { root, names: doc.plugins.map((entry) => entry.name) };
  }

  it('reports the same as the string form, clean and with problems', { timeout: 60_000 }, () => {
    const reports = FORMS.map(([, form]) => {
      const { root, names } = copyRepo(form);
      const base = commit(root);
      const clean = validateRepo(root);
      const warnings = allowedToolsWarnings(root);
      const dirs = releasableDirs(root);

      // One problem per package for each check that reads the folder.
      const doc = JSON.parse(readFileSync(path.join(root, CATALOG), 'utf8')) as {
        plugins: Record<string, unknown>[];
      };
      for (const entry of doc.plugins) entry.hooks = './no-such-hooks.json';
      write(root, { [CATALOG]: doc });
      for (const name of names) {
        write(root, { [`plugins/${name}/broad.md`]: '---\nallowed-tools: Bash\n---\n' });
      }
      const broken = validateRepo(root);
      const bumps = checkVersionBumps(root, base, commit(root));
      return { names, clean, warnings, dirs, broken, bumps };
    });

    const [strings, objects] = reports;
    expect(objects).toEqual(strings);
    const { names, clean, dirs, broken, bumps } = objects!;
    expect(clean).toEqual([]);
    expect(dirs).toEqual(names.map((name) => `plugins/${name}`).sort());
    expect(broken).toHaveLength(names.length * 2);
    expect(bumps.map((f) => f.pkg).sort()).toEqual([...names].sort());
  });
});
