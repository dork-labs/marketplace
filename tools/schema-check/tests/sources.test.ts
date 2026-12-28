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
import { checkReleasedEntries } from '../src/released-entries.ts';
import { entrySource, sourceDir } from '../src/sources.ts';
import { validateManifests, validateRepo, type Finding } from '../src/validate.ts';
import { checkVersionAgreement } from '../src/versions.ts';

const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const CATALOG = '.claude-plugin/marketplace.json';
const URL_HERE = 'https://github.com/dork-labs/marketplace';

const scratchDirs: string[] = [];

afterEach(() => {
  while (scratchDirs.length > 0) rmSync(scratchDirs.pop()!, { recursive: true, force: true });
});

/** The form an entry has now, and the path form older commits have. */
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

/** Findings other than the object form's own rule against parts set in the entry. */
const besidesInline = (found: Finding[]): Finding[] =>
  found.filter((f) => !f.message.includes('is set in the catalog, which an entry'));

/** Findings other than the refusal of the path form itself. */
const besidesPath = (found: Finding[]): Finding[] =>
  found.filter((f) => !f.message.includes('names a path, so it would install from the tip'));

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

/** Where a clone keeps the `released` branch. */
const RELEASED = 'refs/remotes/origin/released';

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
    expect(entrySource('./plugins/group/a/')).toEqual({ kind: 'local', dir: 'plugins/group/a' });
    expect(entrySource('./elsewhere')).toEqual({ kind: 'local', dir: 'elsewhere' });
    for (const ok of ['./plugins/a', 'plugins/a', './plugins/a/']) {
      expect(sourceDir(ok), ok).toBe('plugins/a');
    }
    for (const no of ['./elsewhere', './plugins/group/a', '././plugins/a', './plugins/a//']) {
      expect(sourceDir(no), no).toBe('');
    }
  });

  it('accepts the fields in any order', () => {
    const reversed = Object.fromEntries(Object.entries(asObject('demo')).reverse());
    expect(entrySource(reversed)).toEqual({ kind: 'local', dir: 'plugins/demo' });
  });

  it('still reads the folder a failing source names', () => {
    for (const path of ['plugins/demo', './plugins/demo', 'plugins/demo/', 'plugins/x/../demo']) {
      const source = { source: 'url', path };
      expect(entrySource(source), path).toMatchObject({ kind: 'invalid', dir: 'plugins/demo' });
      expect(sourceDir(source), path).toBe('plugins/demo');
    }
  });
});

describe('the catalog rule for an object source', () => {
  const messages = (source: unknown): string[] =>
    validateManifests(demoRepo(source))
      .filter((f) => f.file === CATALOG)
      .map((f) => f.message);
  /** The one finding `sources.ts` words; a schema may refuse the source as well. */
  const refusal = (source: unknown): string => {
    const found = messages(source).filter((m) => m.startsWith('The entry "demo": '));
    expect(found, JSON.stringify(source)).toHaveLength(1);
    return found[0]!;
  };
  const WRITE = (name: string): string =>
    `Write exactly {"source":"git-subdir","url":"${URL_HERE}","path":"plugins/${name}","ref":"released"}, with no other field.`;

  it('accepts the object form, and leaves the path form to released-entries.ts', () => {
    expect(messages(asString('demo'))).toEqual([]);
    expect(messages(asObject('demo'))).toEqual([]);
  });

  it.each([
    // Other spellings of this repo.
    `${URL_HERE}/`,
    `${URL_HERE}.git`,
    `${URL_HERE} `,
    `${URL_HERE}?x`,
    `${URL_HERE}#x`,
    'https://GitHub.com/Dork-Labs/Marketplace',
    'HTTPS://github.com/dork-labs/marketplace',
    'http://github.com/dork-labs/marketplace',
    'https://www.github.com/dork-labs/marketplace',
    'https://github.com:443/dork-labs/marketplace',
    'https://github.com./dork-labs/marketplace',
    'https://someone@github.com/dork-labs/marketplace',
    'https://github.com//dork-labs//marketplace',
    'https://github.com/dork-labs/%6darketplace',
    'git://github.com/dork-labs/marketplace.git',
    'git@github.com:dork-labs/marketplace.git',
    'ssh://git@github.com/dork-labs/marketplace.git',
    'dork-labs/marketplace',
    // Other repos, and names close to this one.
    'https://github.com/dork-labs/marketplace2',
    'https://github.com/someone/marketplace',
    'https://github.com.example.com/dork-labs/marketplace',
    'https://example.com/github.com/dork-labs/marketplace',
    'https://github.com@example.com/dork-labs/marketplace',
    'https://gitlab.com/dork-labs/marketplace',
    'git@example.com:dork-labs/marketplace.git',
    '',
    undefined,
    7,
    [URL_HERE],
  ])('refuses url %j', (url) => {
    const source = asObject('demo', { url });
    const found = refusal(source);
    expect(found).toContain('(url missing or different)');
    expect(found).toContain(WRITE('demo'));
    expect(sourceDir(source)).toBe('plugins/demo');
  });

  it.each([
    ['another ref', { ref: 'main' }, 'ref missing or different'],
    ['a ref in other capitals', { ref: 'Released' }, 'ref missing or different'],
    ['a full ref name', { ref: 'refs/heads/released' }, 'ref missing or different'],
    ['no ref', { ref: undefined }, 'ref missing or different'],
    ['a sha', { sha: 'a'.repeat(40) }, 'sha not allowed'],
    ['a version', { version: '1.0.0' }, 'version not allowed'],
    ['a null field', { sha: null }, 'sha not allowed'],
    ['another field', { branch: 'main' }, 'branch not allowed'],
    ['a field every object inherits', { toString: 'x' }, 'toString not allowed'],
    ['two problems', { ref: 'main', repo: 'x/y' }, 'ref missing or different; repo not allowed'],
  ])('refuses %s, says what to write, and still reads the folder', (_, extra, says) => {
    const found = refusal(asObject('demo', extra));
    expect(found).toContain(`(${says})`);
    expect(found).toContain(WRITE('demo'));
    expect(sourceDir(asObject('demo', extra))).toBe('plugins/demo');
  });

  it.each([
    '../plugins/demo',
    'plugins/../demo',
    'plugins/..',
    'plugins/.',
    'plugins\\demo',
    'plugins/demo\\x',
    '/plugins/demo',
    'plugins/demo/nested',
    'plugins/.hidden',
    'plugins/demo\n',
    'plugins/',
    'plugins',
    'Plugins/demo',
    'tools/schema-check',
    '',
    undefined,
    7,
  ])('refuses path %j, which names no package folder', (bad) => {
    const source = asObject('demo', { path: bad });
    expect(refusal(source)).toContain(WRITE('<name>'));
    expect(sourceDir(source)).toBe('');
  });

  it.each(['./plugins/demo', 'plugins/./demo', 'plugins//demo', 'plugins/demo/'])(
    'refuses path %j, and still reads the folder',
    (bad) => {
      const source = asObject('demo', { path: bad });
      expect(refusal(source)).toContain(WRITE('demo'));
      expect(sourceDir(source)).toBe('plugins/demo');
    }
  );

  it('refuses every other kind of source, and a malformed one', () => {
    for (const source of [
      { source: 'github', repo: 'dork-labs/marketplace' },
      { source: 'github', repo: 'someone/far', ref: 'main' },
      { source: 'url', url: URL_HERE },
      { source: 'url', url: URL_HERE, path: 'plugins/demo', ref: 'released' },
      { source: 'npm', package: '@x/y' },
      { url: URL_HERE, path: 'plugins/demo', ref: 'released' },
      {},
      [],
      null,
      7,
    ]) {
      expect(refusal(source)).toContain('Write exactly {"source":"git-subdir"');
    }
  });
});

describe('the names and folders in the catalog', () => {
  const messages = (plugins: [string, unknown][]): string[] =>
    validateManifests(
      fixtureRepo({
        [CATALOG]: {
          ...catalog({}),
          plugins: plugins.map(([name, source]) => ({ name, source })),
        },
        '.claude-plugin/dorkos.json': { schemaVersion: 1, plugins: {} },
        'plugins/a/README.md': '# a\n',
        'plugins/b/README.md': '# b\n',
        'plugins/f.md': 'a file\n',
      })
    ).map((f) => f.message);

  it("holds an object source's path to its entry's name, and leaves a string alone", () => {
    const says = `The entry "a" points at plugins/b; an object source's path must be plugins/ and the entry's own name.`;
    expect(messages([['a', asObject('b')]])).toEqual([says]);
    expect(messages([['a', asObject('b', { ref: 'main' })]])).toContain(says);
    expect(messages([['a', asString('b')]])).toEqual([]);
  });

  it.each(FORMS)('refuses a name listed twice, %s form', (_, form) => {
    expect(
      messages([
        ['a', form('a')],
        ['a', asString('b')],
      ])
    ).toEqual(['Two entries are named "a"; a name is listed once.']);
  });

  it.each(FORMS)('refuses a folder listed twice, %s form', (_, form) => {
    for (const again of ['./plugins/a', './plugins/a/', '././plugins/a']) {
      expect(
        messages([
          ['a', form('a')],
          ['z', again],
        ]),
        again
      ).toContain('The entries "a" and "z" both point at plugins/a; a folder is listed once.');
    }
  });

  it.each([
    ['an object', asObject('f.md'), 'plugins/f.md, which is not a folder.'],
    ['a string', './plugins/f.md', './plugins/f.md, which is not a folder.'],
    ['a string with a slash', './plugins/f.md/', './plugins/f.md/, which does not exist.'],
  ])('refuses a file as a package, and never releases it: %s', (_, source, says) => {
    expect(messages([['f.md', source]])).toContain(`The entry "f.md" points at ${says}`);
    const root = fixtureRepo({
      [CATALOG]: catalog({ 'f.md': source }),
      'plugins/a/README.md': '# a\n',
      'plugins/f.md': 'a file\n',
    });
    expect(releasableDirs(root)).toEqual(['plugins/a']);
  });
});

describe('check:bump, entries edited so names and folders no longer match', () => {
  const NOTES = 'changelog/unreleased';
  const note = (text: string): string => `---\nbump: patch\n---\n\n- ${text}\n`;
  const plugin = (name: string, version = '0.1.0') => ({
    [`plugins/${name}/.claude-plugin/plugin.json`]: { name, version },
  });
  type Entries = [string, string][];
  // Each edit leaves plugins/a without a note; the notes elsewhere must not answer for it.
  const EDITS: [string, Entries, Record<string, unknown>][] = [
    [
      'rename',
      [
        ['z', 'a'],
        ['b', 'b'],
      ],
      {},
    ],
    ['retarget', [['a', 'b']], { [`plugins/b/${NOTES}/261202-120000-new.md`]: note('New.') }],
    [
      'swap',
      [
        ['a', 'b'],
        ['b', 'a'],
      ],
      {},
    ],
    [
      'duplicate name',
      [
        ['a', 'a'],
        ['a', 'b'],
      ],
      { [`plugins/b/${NOTES}/261202-120000-new.md`]: note('New.') },
    ],
  ];
  const TURNS = [
    ['string to object', asString, asObject],
    ['object to object', asObject, asObject],
    ['object to string', asObject, asString],
    ['string to string', asString, asString],
  ] as const;
  const CASES = TURNS.flatMap(([turn, from, to]) =>
    EDITS.map(([edit, entries, extra]) => [`${edit}, ${turn}`, from, to, entries, extra] as const)
  );

  /** Every check:bump error after `edit` and the entry change. */
  function judge(
    from: (name: string) => unknown,
    to: (name: string) => unknown,
    entries: Entries,
    edit: Record<string, unknown>
  ): string[] {
    const root = fixtureRepo({
      [CATALOG]: catalog({ a: from('a'), b: from('b') }),
      ...plugin('a'),
      ...plugin('b'),
      // One file name in both, so a swap reads each as an edited note.
      [`plugins/a/${NOTES}/261201-120000-first.md`]: note('In a.'),
      [`plugins/b/${NOTES}/261201-120000-first.md`]: note('In b.'),
    });
    const base = commit(root);
    write(root, {
      [CATALOG]: {
        ...catalog({}),
        plugins: entries.map(([name, dir]) => ({ name, source: to(dir) })),
      },
      ...edit,
    });
    return checkVersionBumps(root, base, commit(root))
      .filter((f) => f.level === 'error')
      .map((f) => f.message);
  }

  it.each(CASES)('needs a note in the changed folder: %s', (_, from, to, entries, extra) => {
    const change = { 'plugins/a/x.md': 'x\n', ...extra };
    expect(judge(from, to, entries, change)).toEqual([
      expect.stringContaining('plugins/a changed without a change note.'),
    ]);
    const noted = { ...change, [`plugins/a/${NOTES}/261203-120000-own.md`]: note('Own.') };
    expect(judge(from, to, entries, noted)).toEqual([]);
  });

  it.each(CASES)('refuses a version raised by hand: %s', (_, from, to, entries, extra) => {
    expect(judge(from, to, entries, { ...plugin('a', '0.1.1'), ...extra })).toContainEqual(
      expect.stringContaining(
        'plugins/a: its version moved to 0.1.1 with no change notes behind it'
      )
    );
  });

  it.each(CASES)('says nothing when no package file changed: %s', (_, from, to, entries) => {
    expect(judge(from, to, entries, {})).toEqual([]);
  });
});

describe('an entry whose source fails', () => {
  const BAD: [string, (name: string) => unknown][] = [
    ['another ref', (name) => asObject(name, { ref: 'main' })],
    ['another repo', (name) => asObject(name, { url: 'https://github.com/x/y' })],
    ['another kind', (name) => ({ source: 'url', url: URL_HERE, path: `plugins/${name}` })],
  ];
  const PLUGIN = { name: 'demo', version: '0.1.0' };
  const NOTE_FILE = 'changelog/unreleased/261201-120000-first.md';
  const NOTE = '---\nbump: patch\n---\n\n- A change.\n';

  it.each(BAD)('keeps its folder covered by the other checks: %s', (_, bad) => {
    const root = fixtureRepo({
      [CATALOG]: catalog(
        { demo: bad('demo') },
        { commands: { y: { source: './y.md', allowedTools: ['Edit'] } }, mcpServers: './m.json' }
      ),
      'plugins/demo/.claude-plugin/plugin.json': PLUGIN,
      'plugins/demo/.dork/manifest.json': { name: 'demo', version: '0.2.0' },
      'plugins/demo/commands/run.md': '---\nallowed-tools: Bash\n---\n',
      'plugins/demo/hooks/hooks.json': {
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'id' }] }] },
      },
      'plugins/demo/m.json': { mcpServers: { x: { command: 'npx' } } },
    });
    expect(checkVersionAgreement(root).map((f) => f.file)).toEqual(['plugins/demo']);
    expect(checkAllowedTools(root).map((f) => f.file)).toEqual([
      'plugins/demo/commands/run.md',
      CATALOG,
    ]);
    // The last one is only found by reading the entry's path from its folder.
    expect(checkPackagePrograms(root).map((f) => f.file)).toEqual([
      'plugins/demo/hooks/hooks.json',
      CATALOG,
      CATALOG,
      'plugins/demo/m.json',
    ]);
  });

  it.each(BAD)('keeps its notes and release covered: %s', (_, bad) => {
    const root = fixtureRepo({
      [CATALOG]: catalog({ demo: bad('demo') }),
      'plugins/demo/.claude-plugin/plugin.json': PLUGIN,
      [`plugins/demo/${NOTE_FILE}`]: NOTE,
    });
    commit(root);
    expect(releasableDirs(root)).toEqual(['plugins/demo']);
    expect(planRelease(root).releases.map((r) => [r.dir, r.to])).toEqual([
      ['plugins/demo', '0.1.1'],
    ]);
  });

  it.each(
    BAD.flatMap(([label, bad]) => [
      [`good to bad, ${label}`, asString, bad] as const,
      [`object to bad, ${label}`, asObject, bad] as const,
      [`bad to good, ${label}`, bad, asString] as const,
      [`bad to bad, ${label}`, bad, bad] as const,
    ])
  )('is never a new or deleted package to the change-note check: %s', (_, from, to) => {
    /** Whether a change to the package, made by `edit`, fails for want of a note. */
    const fails = (edit: (root: string) => void): boolean => {
      const root = fixtureRepo({
        [CATALOG]: catalog({ demo: from('demo') }),
        'plugins/demo/.claude-plugin/plugin.json': PLUGIN,
      });
      const base = commit(root);
      edit(root);
      return checkVersionBumps(root, base, commit(root)).some(
        (f) => f.level === 'error' && f.message.includes('changed without a change note')
      );
    };
    const change = { 'plugins/demo/x.md': 'x\n' };
    expect(fails((root) => write(root, { [CATALOG]: catalog({ demo: to('demo') }) }))).toBe(false);
    expect(
      fails((root) => write(root, { [CATALOG]: catalog({ demo: to('demo') }), ...change }))
    ).toBe(true);
    // Renaming the entry in the same change.
    expect(
      fails((root) => write(root, { [CATALOG]: catalog({ other: to('demo') }), ...change }))
    ).toBe(true);
    // Moving the folder in the same change.
    expect(
      fails((root) => {
        git(root, 'mv', 'plugins/demo', 'plugins/moved');
        write(root, { [CATALOG]: catalog({ demo: to('moved') }) });
      })
    ).toBe(true);
  });

  it("can't answer for a change with another package's note", () => {
    const root = fixtureRepo({
      [CATALOG]: catalog({ demo: asString('demo') }),
      'plugins/demo/.claude-plugin/plugin.json': PLUGIN,
      'plugins/other/.claude-plugin/plugin.json': { name: 'other', version: '0.1.0' },
    });
    const base = commit(root);
    write(root, {
      [CATALOG]: catalog({ demo: asObject('other', { ref: 'main' }) }),
      'plugins/demo/x.md': 'x\n',
      [`plugins/other/${NOTE_FILE}`]: NOTE,
    });
    expect(checkVersionBumps(root, base, commit(root)).map((f) => [f.pkg, f.level])).toEqual([
      ['demo', 'error'],
    ]);
  });

  it("doesn't list a package others may depend on", () => {
    const root = fixtureRepo({
      [CATALOG]: catalog({ demo: asString('demo'), other: asObject('other', { ref: 'main' }) }),
      'plugins/demo/.dork/manifest.json': { requires: ['plugin:other'] },
      'plugins/other/README.md': '# other\n',
    });
    expect(checkPackagePrograms(root)).toHaveLength(1);
  });
});

describe('parts set in the catalog entry', () => {
  const FIELDS = [
    'commands',
    'agents',
    'skills',
    'outputStyles',
    'hooks',
    'mcpServers',
    'lspServers',
  ];
  const found = (source: unknown, field: string, value: unknown): string[] =>
    checkPackagePrograms(
      fixtureRepo({
        [CATALOG]: catalog({ demo: source }, { [field]: value }),
        'plugins/demo/README.md': '# demo\n',
      })
    ).map((f) => f.message);

  it.each(FIELDS)('refuses %s with an object source', (field) => {
    for (const source of [asObject('demo'), asObject('demo', { ref: 'main' })]) {
      for (const value of [{}, [], null]) {
        expect(found(source, field, value)).toContain(
          `plugins[demo].${field} is set in the catalog, which an entry with an object source may not do; declare it in the package's own plugin.json.`
        );
      }
    }
  });

  it('refuses strict with an object source only', () => {
    for (const value of [true, false]) {
      expect(found(asObject('demo'), 'strict', value)).toEqual([
        'plugins[demo].strict is set in the catalog, which an entry with an object source may not do; leave it out.',
      ]);
      expect(found(asString('demo'), 'strict', value)).toEqual([]);
    }
  });

  it('refuses version with an object source only', () => {
    for (const value of ['99.0.0', '', null]) {
      expect(found(asObject('demo'), 'version', value)).toEqual([
        'plugins[demo].version is set in the catalog, which an entry with an object source may not do; leave it out: the version comes from the package itself, and a `version` here makes DorkOS 0.81 and older delete the package when they update.',
      ]);
      expect(found(asString('demo'), 'version', value)).toEqual([]);
    }
  });

  it('leaves a string source as it was', () => {
    for (const field of ['commands', 'agents', 'hooks', 'mcpServers']) {
      expect(found(asString('demo'), field, {}), field).toEqual([]);
    }
    for (const field of ['skills', 'outputStyles', 'lspServers', 'monitors']) {
      expect(found(asString('demo'), field, {}), field).toHaveLength(1);
    }
  });

  it('still refuses a field no one has reviewed with an object source', () => {
    for (const field of ['monitors', 'experimental', 'settings', 'workflows']) {
      expect(found(asObject('demo'), field, {}), field).toHaveLength(1);
    }
  });

  it('allows the descriptive fields', () => {
    expect(found(asObject('demo'), 'description', 'x')).toEqual([]);
  });
});

describe.each(FORMS)('every check covers a package whose entry is the %s form', (_, form) => {
  const N1 = 'plugins/demo/changelog/unreleased/261201-120000-first.md';
  const NOTE = '---\nbump: patch\n---\n\n- A change.\n';

  it('fails a folder that is not there', () => {
    const root = demoRepo(form('demo'));
    write(root, { [CATALOG]: catalog({ ghost: form('ghost') }) });
    const found = validateManifests(root);
    expect(found.map((f) => f.message)).toEqual([
      expect.stringMatching(/^The entry "ghost" points at (\.\/)?plugins\/ghost, which does not/),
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
    expect(besidesInline(checkPackagePrograms(root)).map((f) => f.file)).toEqual([
      'plugins/demo/hooks/hooks.json',
      CATALOG,
      'plugins/demo/more.json',
    ]);
  });

  it("reads an entry's hook that runs the package's own script", () => {
    const command = 'node "${CLAUDE_PLUGIN_ROOT}/ok.mjs"';
    const root = fixtureRepo({
      [CATALOG]: catalog(
        { demo: form('demo') },
        { hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }
      ),
      'plugins/demo/ok.mjs': '',
    });
    expect(besidesInline(checkPackagePrograms(root))).toEqual([]);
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

describe('an entry that installs from the released branch', () => {
  /** `released` holds plugins/there and a file, plugins/f.md; the checkout has more. */
  function repoWith(sources: Record<string, unknown>): string {
    const root = fixtureRepo({
      'plugins/there/README.md': '# there\n',
      'plugins/f.md': 'a file\n',
    });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'update-ref', RELEASED, commit(root));
    write(root, { [CATALOG]: catalog(sources), 'plugins/new/README.md': '# new\n' });
    commit(root);
    return root;
  }
  const messages = (root: string): string[] => checkReleasedEntries(root).map((f) => f.message);
  const notThere = (name: string, dir = `plugins/${name}`): string =>
    `The entry "${name}" installs from the released branch, but ${dir} is not a folder there yet, so nobody could install it. Merge the package's files and let released move to them first, then add this entry.`;
  const UNREADABLE = `can't read ${RELEASED}`;

  it('passes a folder that is on released', () => {
    expect(messages(repoWith({ there: asObject('there') }))).toEqual([]);
  });

  it('refuses a folder that is only in the checkout, and names each one', () => {
    const root = repoWith({ there: asObject('there'), new: asObject('new'), no: asObject('no') });
    expect(messages(root)).toEqual([notThere('new'), notThere('no')]);
    expect(checkReleasedEntries(root)[0]!.file).toBe(CATALOG);
  });

  it('refuses a file there, and a folder whose name only starts the same', () => {
    expect(messages(repoWith({ 'f.md': asObject('f.md') }))).toEqual([notThere('f.md')]);
    expect(messages(repoWith({ the: asObject('the') }))).toEqual([notThere('the')]);
  });

  it('passes once released has moved to the folder', () => {
    const root = repoWith({ new: asObject('new') });
    git(root, 'update-ref', RELEASED, 'HEAD');
    expect(messages(root)).toEqual([]);
  });

  it('fails when released cannot be read, and says how to get it', () => {
    const root = repoWith({ there: asObject('there'), new: asObject('new') });
    git(root, 'update-ref', '-d', RELEASED);
    // A local branch of that name is not the branch people install from.
    git(root, 'branch', 'released');
    expect(messages(root)).toEqual([expect.stringContaining(UNREADABLE)]);
    expect(messages(root)[0]).toContain('git fetch origin released');
  });

  it('fails when the commit is known but its files are not there to read', () => {
    const root = repoWith({ there: asObject('there') });
    const tree = git(root, 'rev-parse', `${RELEASED}^{tree}`);
    rmSync(path.join(root, '.git/objects', tree.slice(0, 2), tree.slice(2)));
    expect(messages(root)).toEqual([expect.stringContaining(UNREADABLE)]);
  });

  it('fails outside a git repository', () => {
    expect(messages(demoRepo(asObject('demo')))).toEqual([expect.stringContaining(UNREADABLE)]);
  });

  it('refuses the path form, needing no git, and says what to write', () => {
    expect(messages(demoRepo(asString('demo')))).toEqual([
      `The entry "demo" names a path, so it would install from the tip of main, released or not. Write its source as exactly ${JSON.stringify(asObject('demo'))}.`,
    ]);
  });

  it('refuses a path entry beside one whose folder is not there', () => {
    const root = repoWith({ there: asString('there'), new: asObject('new') });
    expect(messages(root)).toEqual([
      expect.stringContaining('The entry "there" names a path'),
      notThere('new'),
    ]);
  });

  it('leaves a source that already fails to the source rule', () => {
    expect(messages(demoRepo(asObject('demo', { ref: 'main' })))).toEqual([]);
  });

  it('is part of npm run check', () => {
    const root = repoWith({ new: asObject('new') });
    expect(validateRepo(root).map((f) => f.message)).toContain(notThere('new'));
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
      git(root, 'update-ref', RELEASED, base);
      const clean = besidesPath(validateRepo(root));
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
      const found = validateRepo(root);
      const all = besidesPath(found);
      // Two differences. The path form is itself refused, once per entry.
      expect(found.length - all.length).toBe(form === asObject ? 0 : names.length);
      const broken = besidesInline(all);
      // And the object form also refuses the entry's `hooks`.
      expect(all.length - broken.length).toBe(form === asObject ? names.length : 0);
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

  it('fails for exactly the packages that are not on released yet', { timeout: 60_000 }, () => {
    const { root, names } = copyRepo(asObject);
    const [late, ...rest] = names;
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'add', '-A', '--', '.', `:!plugins/${late}`);
    git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x');
    git(root, 'update-ref', RELEASED, 'HEAD');
    expect(rest.length).toBeGreaterThan(0);
    expect(validateRepo(root).map((f) => f.message)).toEqual([
      expect.stringContaining(`The entry "${late}" installs from the released branch`),
    ]);
    git(root, 'update-ref', RELEASED, commit(root));
    expect(validateRepo(root)).toEqual([]);
  });
});
