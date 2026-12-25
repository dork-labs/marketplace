/**
 * Tracker-confinement guard (spec §3, §Security; task 1.1).
 *
 * The architectural invariant: ALL `/flow` tracker I/O is confined to the single
 * adapter skill (`linear-adapter`). Every `mcp__linear__*` /
 * `mcp__plugin_linear_linear__*` string, every `composio` invocation, and every
 * `LINEAR_*` tracker slug must appear ONLY inside that adapter skill dir (or the
 * reference adapter implementations) — giving the agnosticism win ("all Linear in
 * one place") and a single audit surface for tracker writes.
 *
 * SCOPE — the FLOW PLUGIN BUNDLE ONLY (the plugin is self-contained, so this is
 * the whole shipped surface, not a sub-slice of a larger repo):
 *   - `plugins/flow/skills/**`     (canonical flow stage + adapter + loop skills)
 *   - `plugins/flow/commands/**`   (thin /flow + /flow:<stage> commands)
 *   - `plugins/flow/hooks/**`      (the Stop hook + hooks manifest)
 *   - `plugins/flow/scripts/**`    (the runnable engine oracles, ADR-0294)
 *
 * The `'linear'` enum carve-out: the lowercase `z.enum(['linear'])` literal in
 * `scripts/config-schema.ts` `TrackerSchema` and `scripts/tasks-schema.ts`
 * `ProvenanceTrackerSchema` is the generic tracker *name*, not a tracker API
 * string. It is bare `linear` — it does NOT match the `mcp__linear__` /
 * `LINEAR_[A-Z_]+` / `composio` I/O patterns below, so it passes the guard
 * naturally with no allowlist entry.
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

import { SHIPPED_ADAPTERS } from '../scripts/config-files.ts';

// engine-tests -> plugins/flow (the plugin bundle root)
const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Where flow ships a tracker's adapter. */
const shippedAdapterDir = (tracker: string) =>
  path.join(pluginRoot, 'skills', `${tracker}-adapter`);

/** The Linear adapter: the home of every pattern in {@link TRACKER_PATTERNS}. */
const ADAPTER_SKILL_DIR = shippedAdapterDir('linear');

/**
 * The reference adapter implementations (`linear-composio`, `linear-mcp`) live
 * here. Like the adapter skill, they legitimately carry tracker API strings —
 * they ARE the concrete tracker bindings the adapter seam points at — so they are
 * carved out alongside `linear-adapter`. Included so the carve-out stays correct
 * even if the reference adapters are ever swept into a scanned bundle root.
 */
const REFERENCE_ADAPTERS_DIR = path.join(pluginRoot, 'adapters', 'reference');

/**
 * The adapter-authoring meta-skill. Like the concrete adapter skill, it
 * legitimately names trackers and reference adapters (e.g. `linear-composio`)
 * while teaching adapter-building, so it is carved out of the bundle scan. The
 * GENERIC stage skills stay strictly guarded by the G8 scan below.
 */
const BUILDING_ADAPTERS_SKILL_DIR = path.join(pluginRoot, 'skills', 'building-adapters');

/**
 * Roots that make up the flow plugin bundle this guard scopes to. Each is a
 * directory walked recursively. Covers the skills, commands, the Stop hook, and
 * the runnable engine oracles, so tracker I/O can't leak into any shipped layer.
 */
const FLOW_BUNDLE_ROOTS = [
  path.join(pluginRoot, 'skills'),
  path.join(pluginRoot, 'commands'),
  path.join(pluginRoot, 'hooks'),
  path.join(pluginRoot, 'scripts'),
];

/**
 * Files inside the bundle roots that LEGITIMATELY carry the pattern strings as
 * fixtures / assertions ABOUT the adapter contract rather than as live tracker
 * I/O. In the plugin layout the guard's own pattern literals and the adapter-doc
 * assertions live in `engine-tests/` — which is NOT a bundle root — so they are
 * never scanned and need no entry here.
 *
 * - `scripts/selftest/live/denylist.ts`: the live self-test's breach check names
 *   `composio` in its denylist, so a live run that calls it fails. It is the one
 *   small file that must spell the word to forbid it, and holds nothing else.
 */
const SCAN_EXCLUSIONS = new Set<string>([
  path.join(pluginRoot, 'scripts', 'selftest', 'live', 'denylist.ts'),
]);

/**
 * Tracker-string patterns that may only live in the adapter skill. Case-sensitive
 * where it matters: `composio` is matched case-insensitively (CLI is lowercase but
 * prose may capitalize); the MCP/slug families are matched as written.
 */
const TRACKER_PATTERNS: { label: string; re: RegExp }[] = [
  { label: 'linear MCP tool', re: /mcp__(plugin_)?linear[_a-z]*__/ },
  { label: 'composio invocation', re: /\bcomposio\b/i },
  { label: 'Composio LINEAR_ slug', re: /\bLINEAR_[A-Z_]+\b/ },
];

/** Recursively collect every file path under `dir` (skips nothing — flow dirs are small). */
function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

/** Collect every file under a root that may be a directory OR a single file. */
function collectFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return statSync(root).isFile() ? [root] : walkFiles(root);
}

/** Whether `file` sits inside `dir` (path-prefix containment, no `..` escape). */
function isInside(dir: string, file: string): boolean {
  const rel = path.relative(dir, file);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Whether `file` is one of the adapter homes allowed to carry tracker strings. */
function isInsideAdapter(file: string): boolean {
  return isInside(ADAPTER_SKILL_DIR, file) || isInside(REFERENCE_ADAPTERS_DIR, file);
}

/** The tracker-pattern labels a given content blob trips, in pattern order. */
function trackerOffenses(content: string): string[] {
  return TRACKER_PATTERNS.filter(({ re }) => re.test(content)).map(({ label }) => label);
}

/**
 * Scan a set of (file, content) pairs and return offender descriptions, applying
 * the adapter carve-out and the fixture allowlist. The real scan and the
 * planted-offender unit both run through this one function so they exercise the
 * same matching + exclusion logic.
 */
function scanForOffenders(files: { file: string; content: string }[]): string[] {
  const offenders: string[] = [];
  for (const { file, content } of files) {
    if (isInsideAdapter(file)) continue;
    if (isInside(BUILDING_ADAPTERS_SKILL_DIR, file)) continue;
    if (SCAN_EXCLUSIONS.has(file)) continue;
    for (const label of trackerOffenses(content)) {
      offenders.push(`${path.relative(pluginRoot, file)} — contains a ${label}`);
    }
  }
  return offenders;
}

// ---------------------------------------------------------------------------
// Charter goal G8 — the GENERIC stage skills must name NO tracker (task 2.2).
//
// The bundle-wide rule above forbids tracker *API strings* outside the adapter.
// G8 holds the generic stage skills (every flow stage skill EXCEPT the adapter,
// adapter-authoring, and autonomy/loop infra skills) to a STRICTER rule: they may
// not even *name* a tracker — not the adapter skill's own name, not the "Linear"
// product name, not a concrete ticket id. That keeps the stage layer fully
// PM-agnostic; only the adapter knows the tracker exists.
// ---------------------------------------------------------------------------

/** The flow skills dir whose generic stage skills G8 governs. */
const FLOW_SKILLS_DIR = path.join(pluginRoot, 'skills');

/**
 * Non-generic skills exempt from G8. The adapter + adapter-authoring skills
 * legitimately name trackers. `flow-drain` is the autonomous-loop cron tick (the
 * plugin home of the former `.dork/tasks/flow-drain/` bundle root): it is an
 * autonomy/infra skill, not a generic stage skill, and — like the old bundle root
 * — may carry a concrete `DOR-<n>` migration-note ticket ref. It stays governed
 * by the looser bundle rule above (which forbids only tracker API strings), never
 * the strict name-level G8 rule. Excluded by literal name so a newly added
 * generic STAGE skill is never accidentally exempted.
 */
const G8_EXEMPT_SKILLS = new Set(['linear-adapter', 'building-adapters', 'flow-drain']);

/**
 * The generic stage skills — derived dynamically (NOT hardcoded) so a newly
 * added generic skill is auto-covered: keep only directories, then drop the
 * G8-exempt skills and any `*-adapter` dir.
 */
const GENERIC_STAGE_SKILL_DIRS: string[] = readdirSync(FLOW_SKILLS_DIR)
  .filter((entry) => statSync(path.join(FLOW_SKILLS_DIR, entry)).isDirectory())
  .filter((name) => !G8_EXEMPT_SKILLS.has(name) && !name.endsWith('-adapter'))
  .map((name) => path.join(FLOW_SKILLS_DIR, name));

/**
 * The stricter pattern set for the generic stage skills: the three tracker
 * API-string families PLUS the tracker NAME forms. `Linear` is matched
 * case-sensitively (capital L) so the legacy lowercase `/linear:idea` slug refs
 * do NOT trip it; `DOR-<n>` is a concrete Linear (team key `DOR`) ticket id.
 */
const GENERIC_FORBIDDEN_PATTERNS: { label: string; re: RegExp }[] = [
  ...TRACKER_PATTERNS,
  { label: 'linear-adapter name', re: /linear-adapter/ },
  { label: 'tracker name "Linear"', re: /\bLinear\b/ },
  { label: 'DOR ticket id', re: /\bDOR-[0-9]+/ },
];

/** The generic-forbidden-pattern labels a given content blob trips, in order. */
function genericOffenses(content: string): string[] {
  return GENERIC_FORBIDDEN_PATTERNS.filter(({ re }) => re.test(content)).map(({ label }) => label);
}

/**
 * Scan (file, content) pairs against the STRICTER generic-skill rule. No adapter
 * carve-out (the generic set already excludes every adapter dir) and no fixture
 * allowlist (the generic skills carry none). Offender format mirrors
 * scanForOffenders so failure messages read the same way.
 */
function scanGenericSkills(files: { file: string; content: string }[]): string[] {
  const offenders: string[] = [];
  for (const { file, content } of files) {
    for (const label of genericOffenses(content)) {
      offenders.push(`${path.relative(pluginRoot, file)} — contains a ${label}`);
    }
  }
  return offenders;
}

describe('tracker confinement — the flow plugin keeps all tracker I/O in linear-adapter', () => {
  it('the adapter skill exists and is the single confinement target', () => {
    expect(existsSync(path.join(ADAPTER_SKILL_DIR, 'SKILL.md'))).toBe(true);
  });

  it('no tracker string appears in the flow bundle OUTSIDE the linear-adapter skill', () => {
    const files = FLOW_BUNDLE_ROOTS.flatMap((root) =>
      collectFiles(root).map((file) => ({
        file,
        content: readFileSync(file, 'utf8'),
      }))
    );
    const offenders = scanForOffenders(files);

    expect(
      offenders,
      `tracker strings leaked outside linear-adapter:\n${offenders.join('\n')}`
    ).toEqual([]);
  });

  it('the scan is non-vacuous — it actually visits files in every bundle root', () => {
    // Guard against an empty or mis-rooted scan silently passing: each bundle
    // root must contribute at least one scanned file.
    for (const root of FLOW_BUNDLE_ROOTS) {
      expect(collectFiles(root).length, `root produced no files: ${root}`).toBeGreaterThan(0);
    }
  });

  it('a planted mcp__linear__ string in any bundle root fails the guard', () => {
    // Unit on the matcher + scan logic, not real files: plant an offender directly
    // under the engine scripts, the commands, and the Stop hook, and assert each
    // is caught (proving the roots are genuinely scanned, not allowlisted).
    const planted = 'await mcp__linear__create_issue({ title: "x" });';
    const plantedRoots = [
      path.join(pluginRoot, 'scripts', '__planted-offender__.ts'),
      path.join(pluginRoot, 'commands', 'flow', '__planted-offender__.md'),
      path.join(pluginRoot, 'hooks', 'flow-loop.mjs'),
    ];
    for (const file of plantedRoots) {
      const offenders = scanForOffenders([{ file, content: planted }]);
      expect(offenders.length, `planted offender not caught at ${file}`).toBeGreaterThan(0);
    }
  });

  it('the adapter skill DOES carry tracker strings (proves the guard is meaningful, not vacuous)', () => {
    const skill = readFileSync(path.join(ADAPTER_SKILL_DIR, 'SKILL.md'), 'utf8');
    // If the adapter had no tracker strings, the "zero outside" assertion would be
    // trivially true. Pin that the adapter is where they actually live.
    expect(TRACKER_PATTERNS.some(({ re }) => re.test(skill))).toBe(true);
  });
});

describe('charter goal G8 — generic stage skills name no tracker (stricter than the bundle rule)', () => {
  it('no generic stage skill contains any tracker NAME or API string', () => {
    const files = GENERIC_STAGE_SKILL_DIRS.flatMap((dir) =>
      collectFiles(dir).map((file) => ({
        file,
        content: readFileSync(file, 'utf8'),
      }))
    );
    const offenders = scanGenericSkills(files);

    expect(
      offenders,
      `generic stage skills must name no tracker (G8):\n${offenders.join('\n')}`
    ).toEqual([]);
  });

  it('the generic scan is non-vacuous — the set is non-empty and every dir contributes a file', () => {
    // Guard against a mis-rooted or over-filtered set silently passing: the
    // generic set must be non-empty AND each dir must yield at least one file.
    expect(GENERIC_STAGE_SKILL_DIRS.length).toBeGreaterThan(0);
    for (const dir of GENERIC_STAGE_SKILL_DIRS) {
      expect(
        collectFiles(dir).length,
        `generic skill dir produced no files: ${dir}`
      ).toBeGreaterThan(0);
    }
  });

  it('the stricter patterns catch a planted tracker NAME (not just an API string)', () => {
    // Mirrors the bundle-wide planted-offender unit, but proves the *name*-level
    // patterns bite: a bare adapter-skill name and a bare "Linear" product name —
    // neither of which trips the looser TRACKER_PATTERNS — must each be flagged.
    const adapterName = scanGenericSkills([
      {
        file: path.join(FLOW_SKILLS_DIR, 'capturing-work', '__planted-offender__.md'),
        content: 'route this through the linear-adapter skill',
      },
    ]);
    expect(adapterName.length, 'planted "linear-adapter" name not caught').toBeGreaterThan(0);

    const productName = scanGenericSkills([
      {
        file: path.join(FLOW_SKILLS_DIR, 'capturing-work', '__planted-offender__.md'),
        content: 'create the issue in Linear',
      },
    ]);
    expect(productName.length, 'planted "Linear" product name not caught').toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// F1 — the COMMANDS layer is held to the same name-level rule as the generic
// stage skills.
//
// The commands were the last shipped layer still hard-coding `linear-adapter`.
// That was not cosmetic: five of them told the agent to read
// `${CLAUDE_PLUGIN_ROOT}/skills/linear-adapter/SKILL.md` by literal path, so for
// the GitHub adapter init had just recommended, generated and conformance-gated,
// every one of those was a path that does not exist. DorkOS also regenerates
// `.claude/commands/flow/*.md` from these files verbatim, so the broken
// instruction propagates into every install.
//
// The rule is therefore the same G8 rule the generic skills already pass, and it
// is deliberately two-sided: a command may not NAME a tracker (negative), and the
// command layer as a whole must still route through the adapter by the path
// `config-files.ts` resolves, `adapter.path` (positive). Without the positive
// half, deleting every mention of the adapter would satisfy the guard while
// breaking the engine — the test would pass at its most broken.
//
// DOR-2285 moved a generated adapter out of the plugin (an update erased it) into
// the project, `.agents/flow/adapters/<tracker>/`, so the old config-driven path
// `skills/<tracker>-adapter/SKILL.md` is now wrong for every generated adapter.
// ---------------------------------------------------------------------------

/** The commands dir — every file in it is a generic command; none is adapter-owned. */
const FLOW_COMMANDS_DIR = path.join(pluginRoot, 'commands');

/** The resolved adapter reference commands and stage skills must use instead of a fixed path. */
const RESOLVED_ADAPTER = '`adapter.path`';

/**
 * An adapter inside the plugin's `skills/` folder, the place flow used before
 * DOR-2285: the `<tracker>` placeholder or any concrete tracker. For a generated
 * adapter it names a folder a plugin update erases, so no command, skill or doc
 * may send the agent or a reader there. The adapters flow ships
 * (`SHIPPED_ADAPTERS`) really do live there and are the exception.
 */
const PLUGIN_ADAPTER_PATH = new RegExp(
  `skills/(?:<tracker>|(?!(?:${SHIPPED_ADAPTERS.join('|')})-adapter/)[a-z0-9-]+)-adapter/`,
  'g'
);

/** Every place the old plugin path is named, as `file: match`. */
function pluginAdapterPaths(files: { file: string; content: string }[]): string[] {
  return files.flatMap(({ file, content }) =>
    [...content.matchAll(PLUGIN_ADAPTER_PATH)].map(
      (m) => `${path.relative(pluginRoot, file)}: ${m[0]}`
    )
  );
}

describe('F1 — generic commands name no tracker and route through the resolved adapter', () => {
  const commandFiles = collectFiles(FLOW_COMMANDS_DIR).filter((file) => file.endsWith('.md'));

  it('no command contains a tracker NAME or API string', () => {
    const offenders = scanGenericSkills(
      commandFiles.map((file) => ({ file, content: readFileSync(file, 'utf8') }))
    );

    expect(
      offenders,
      `generic commands must name no tracker (F1):\n${offenders.join('\n')}`
    ).toEqual([]);
  });

  it('the command scan is non-vacuous — every stage command is actually read', () => {
    // A mis-rooted or over-filtered scan would pass the assertion above while
    // reading nothing. Pin the real command set by name so a renamed or dropped
    // command surfaces here rather than silently leaving the guard.
    const names = commandFiles.map((file) => path.basename(file, '.md')).sort();
    expect(names).toEqual(
      [
        'capture',
        'decompose',
        'done',
        'execute',
        'flow',
        'groom',
        'ideate',
        'init',
        'pause',
        'resume',
        'self-test',
        'specify',
        'status',
        'triage',
        'verify',
      ].sort()
    );
  });

  it('the guard catches a planted tracker name in a command', () => {
    // The negative half must genuinely bite on the exact regression it exists to
    // stop: the phrasing every command carried before this change.
    for (const planted of [
      'All tracker I/O routes through the `linear-adapter` skill.',
      'Read `${CLAUDE_PLUGIN_ROOT}/skills/linear-adapter/SKILL.md` first.',
      'Render any named item as `DOR-123 - Title`.',
      'create the issue in Linear',
    ]) {
      const offenders = scanGenericSkills([
        { file: path.join(FLOW_COMMANDS_DIR, '__planted-offender__.md'), content: planted },
      ]);
      expect(offenders.length, `planted offender not caught: ${planted}`).toBeGreaterThan(0);
    }
  });

  it('the commands that read the adapter contract point at the resolved path', () => {
    // The positive half. The commands that send the agent to the adapter must
    // name it by `adapter.path`, so the instruction resolves for the project's
    // own adapter as well as a shipped one. Pinned by name so dropping the line
    // from any of them fails here. `status` and `capture` are not: `flow status`
    // and `flow create` reach the adapter's code themselves.
    const readers = ['flow', 'groom', 'ideate', 'specify', 'triage'];
    for (const name of readers) {
      const content = readFileSync(path.join(FLOW_COMMANDS_DIR, `${name}.md`), 'utf8');
      expect(
        content,
        `commands/${name}.md must reference the adapter as ${RESOLVED_ADAPTER}`
      ).toContain(RESOLVED_ADAPTER);
    }
  });

  it('no command, skill or doc points at a generated adapter inside the plugin', () => {
    // A generated adapter no longer lives in the plugin, so this path would point
    // at nothing (or at a stale copy an update is about to erase).
    const files = [
      ...commandFiles,
      ...collectFiles(FLOW_SKILLS_DIR).filter((file) => file.endsWith('.md')),
      ...collectFiles(path.join(pluginRoot, 'docs')).filter((file) => /\.mdx?$/.test(file)),
    ].map((file) => ({ file, content: readFileSync(file, 'utf8') }));
    expect(pluginAdapterPaths(files)).toEqual([]);
    expect(files.length).toBeGreaterThan(commandFiles.length + 20);
  });

  it('the old-path guard catches every spelling, and spares the shipped adapter', () => {
    // Plant-a-break: the guard must bite on the placeholder and on a concrete
    // generated tracker, and must not flag the reference adapter that ships.
    const at = (content: string) =>
      pluginAdapterPaths([{ file: path.join(pluginRoot, 'docs', 'planted.mdx'), content }]);
    expect(at('read `skills/<tracker>-adapter/SKILL.md`')).toHaveLength(1);
    expect(at('see <flow-root>/skills/jira-adapter/SKILL.md')).toHaveLength(1);
    expect(at('see skills/github-issues-adapter/')).toHaveLength(1);
    expect(at('the shipped `skills/linear-adapter/SKILL.md`')).toEqual([]);
  });

  it('every stage skill that routes through the adapter says where to find it', () => {
    // Stage skills used to lean on the harness having the adapter loaded as a
    // skill. A project adapter is not a harness skill (nothing scans
    // `.agents/flow/`), so each skill names the resolved path itself.
    const routers = GENERIC_STAGE_SKILL_DIRS.filter((dir) =>
      /\badapter\b/i.test(readFileSync(path.join(dir, 'SKILL.md'), 'utf8'))
    );
    expect(routers.length).toBeGreaterThan(5);
    for (const dir of [...routers, path.join(FLOW_SKILLS_DIR, 'flow-drain')]) {
      expect(
        readFileSync(path.join(dir, 'SKILL.md'), 'utf8'),
        `${path.relative(pluginRoot, dir)}/SKILL.md must say the adapter is at ${RESOLVED_ADAPTER}`
      ).toContain(RESOLVED_ADAPTER);
    }
  });

  it('every command still routes tracker work through an adapter at all', () => {
    // The other positive half: a command that dropped the word "adapter"
    // entirely would pass the negative rule while losing the routing
    // instruction. `init` is the one exception — it is setup, and it runs
    // BEFORE any adapter exists. A command that only hands over to a stage
    // skill carries no tracker instruction of its own (the rule lives once, in
    // the adapter skill, DOR-2377); the skill's routing is pinned above.
    const delegatesOnly = (text: string) =>
      /skills\/[a-z-]+\/SKILL\.md` and follow its process\s+exactly/.test(text);
    const checked = commandFiles.filter(
      (file) => path.basename(file) !== 'init.md' && !delegatesOnly(readFileSync(file, 'utf8'))
    );
    // Non-vacuous: the commands that drive the tracker themselves are still read.
    expect(checked.map((file) => path.basename(file, '.md'))).toEqual(
      expect.arrayContaining(['flow', 'pause', 'resume'])
    );
    for (const file of checked) {
      expect(
        readFileSync(file, 'utf8'),
        `${path.relative(pluginRoot, file)} no longer mentions the adapter at all`
      ).toMatch(/adapter/i);
    }
  });
});

// ---------------------------------------------------------------------------
// DOR-2285: a project may override the shipped adapter with its own. An agent
// that reached the shipped file directly (it is still a harness skill) must be
// sent to the project's override, or the override is silently bypassed.
// ---------------------------------------------------------------------------

describe.each(SHIPPED_ADAPTERS)(
  'the shipped %s adapter defers to a project override',
  (tracker) => {
    /** What the preface must say, before anything else in the skill. */
    function prefaceGaps(content: string): string[] {
      // Everything before the first section heading: the preface an agent reads first.
      const head = content.slice(0, content.search(/^## /m));
      const needs: [string, RegExp][] = [
        ['has the preface', /\*\*Is this the adapter to use\?\*\*/],
        ['runs the resolver', /scripts\/config-files\.ts/],
        ['names adapter.path', /`adapter\.path`/],
        [
          'reads the override instead',
          /is not this file, stop reading this one and read that file/,
        ],
        ['fails closed', /cannot run or its output cannot be read, stop/],
      ];
      return needs.filter(([, re]) => !re.test(head)).map(([label]) => label);
    }

    const skill = () => readFileSync(path.join(shippedAdapterDir(tracker), 'SKILL.md'), 'utf8');

    it('opens with the override check', () => {
      expect(prefaceGaps(skill())).toEqual([]);
    });

    it('the guard bites when the preface is removed or loses adapter.path', () => {
      const withoutPreface = skill().replace(
        /> \*\*Is this the adapter to use\?\*\*[\s\S]*?\n\n/,
        ''
      );
      expect(prefaceGaps(withoutPreface)).toContain('has the preface');
      expect(prefaceGaps(skill().replace('`adapter.path`', '`adapter`'))).toEqual([
        'names adapter.path',
      ]);
    });
  }
);

// ---------------------------------------------------------------------------
// One default: the engine never branches on a tracker's name. A quoted slug in
// it is a second default, or a special case only one tracker's users get.
// ---------------------------------------------------------------------------

/** The files that may quote a tracker's slug: the default, and the shipped list. */
const TRACKER_NAME_FILES = new Set(
  ['config-names.ts', 'config-files.ts'].map((name) => path.join(pluginRoot, 'scripts', name))
);

/** A shipped tracker's slug as a whole quoted string. */
const QUOTED_TRACKER = new RegExp(`(['"\`])(?:${SHIPPED_ADAPTERS.join('|')})\\1`);

/** Every line of code that quotes a tracker's slug. Comments may name one as an example. */
function quotedTrackers(files: { file: string; content: string }[]): string[] {
  return files
    .filter(({ file }) => !TRACKER_NAME_FILES.has(file))
    .flatMap(({ file, content }) =>
      content
        .split('\n')
        .filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line) && QUOTED_TRACKER.test(line))
        .map((line) => `${path.relative(pluginRoot, file)}: ${line.trim()}`)
    );
}

describe('one default: the engine never quotes a tracker name', () => {
  const sources = collectFiles(path.join(pluginRoot, 'scripts'))
    .filter((file) => file.endsWith('.ts'))
    .map((file) => ({ file, content: readFileSync(file, 'utf8') }));

  it('only the default and the shipped list do', () => {
    expect(quotedTrackers(sources)).toEqual([]);
    for (const file of TRACKER_NAME_FILES) {
      expect(sources.some((source) => source.file === file)).toBe(true);
    }
  });

  it('catches a planted default and a planted special case, and spares a comment', () => {
    const file = path.join(pluginRoot, 'scripts', 'cli', 'status.ts');
    const at = (content: string) => quotedTrackers([{ file, content }]);
    expect(at("const id = value ?? 'linear';")).toHaveLength(1);
    expect(at('if (config.tracker === "linear") {')).toHaveLength(1);
    expect(at(" * for example 'linear'")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// One ranking (DOR-5063): nothing outside the work order's own files sorts
// work items. A second sort anywhere else is a second answer to "what is
// next?", which is exactly what the work order exists to prevent.
// ---------------------------------------------------------------------------

/** The only files allowed to order work items. */
const RANKING_FILES = new Set(
  ['work-order.ts', 'project-order.ts', 'dispatch-policy.ts'].map((name) =>
    path.join(pluginRoot, 'scripts', name)
  )
);

/** Where shipped code lives: the engine, the adapter and the DorkOS extension. */
const SORT_SCAN_ROOTS = [
  path.join(pluginRoot, 'scripts'),
  path.join(pluginRoot, 'skills'),
  path.join(pluginRoot, '.dork', 'extensions'),
];

/** The work-item fields a ranking reads. A comparator that reads one is ranking work. */
const RANKING_FIELD = /^(?:priority|size|estimate|dueDate)$/;

/**
 * Every sort in `content` whose comparator reads a ranking field off one of its
 * own parameters (`(a, b) => a.priority - b.priority`), or sizes an item with
 * `sizeOrdinal`. Reads through another object (`a.config.priority`, a
 * scheduler's own priority) are not work items and do not count.
 *
 * @param content - The source text.
 * @returns One line per offending sort.
 */
function workItemSorts(content: string): string[] {
  const found: string[] = [];
  /** Whether a comparator body reads a ranking field off its own parameters `a` and `b`. */
  const ranks = (body: string, a: string, b: string): boolean => {
    const field = new RegExp(`\\b(?:${a}|${b})\\.(\\w+)\\b(?!\\s*\\.)`, 'g');
    const reads = [...body.matchAll(field)].map((m) => m[1]);
    return reads.some((name) => RANKING_FIELD.test(name)) || /\bsizeOrdinal\(/.test(body);
  };
  const inline =
    /\.(?:sort|toSorted)\(\s*\(\s*(\w+)\s*(?::[^,)]*)?,\s*(\w+)\s*(?::[^)]*)?\)\s*(?::[^=]*)?=>/g;
  for (let match = inline.exec(content); match !== null; match = inline.exec(content)) {
    const body = content.slice(match.index, match.index + 400);
    if (ranks(body, match[1], match[2])) found.push(body.split('\n')[0].trim());
  }
  // `.sort(byRank)`: read the comparator where this file defines it. A
  // comparator imported from another file is not followed: the guard reads
  // one file at a time, so a ranking hidden behind an import needs review.
  const named = /\.(?:sort|toSorted)\(\s*(\w+)\s*\)/g;
  for (let match = named.exec(content); match !== null; match = named.exec(content)) {
    const name = match[1];
    const definition = new RegExp(
      `(?:function\\s+${name}\\s*(?:<[^>(]*>)?\\s*\\(|(?:const|let)\\s+${name}\\s*=\\s*(?:function\\s*)?(?:<[^>(]*>)?\\s*\\()\\s*(\\w+)[^,]*,\\s*(\\w+)`
    ).exec(content);
    if (definition === null) continue;
    const body = content.slice(definition.index, definition.index + 400);
    if (ranks(body, definition[1], definition[2])) found.push(match[0]);
  }
  return found;
}

/** Every shipped source file outside the ranking files that sorts work items. */
function sortOffenders(files: { file: string; content: string }[]): string[] {
  return files
    .filter(({ file }) => !RANKING_FILES.has(file))
    .flatMap(({ file, content }) =>
      workItemSorts(content).map((line) => `${path.relative(pluginRoot, file)}: ${line}`)
    );
}

describe('one ranking: only the work order files sort work items (DOR-5063)', () => {
  const sources = SORT_SCAN_ROOTS.flatMap(collectFiles)
    .filter((file) => /\.(?:ts|tsx)$/.test(file))
    .filter((file) => !file.split(path.sep).includes('__tests__'))
    .filter((file) => !file.split(path.sep).includes('node_modules'))
    .map((file) => ({ file, content: readFileSync(file, 'utf8') }));

  it('no shipped file outside work-order.ts, project-order.ts and dispatch-policy.ts sorts work items', () => {
    expect(sortOffenders(sources)).toEqual([]);
  });

  it('the scan reads every root and all three ranking files exist', () => {
    for (const root of SORT_SCAN_ROOTS) {
      expect(sources.some(({ file }) => isInside(root, file))).toBe(true);
    }
    for (const file of RANKING_FILES) expect(existsSync(file)).toBe(true);
  });

  it('a planted sort by priority, size or due date fails it; one in a ranking file does not', () => {
    const planted = (file: string, content: string) => sortOffenders([{ file, content }]);
    const elsewhere = path.join(pluginRoot, 'scripts', 'cli', 'status.ts');
    expect(planted(elsewhere, 'items.sort((a, b) => a.priority - b.priority);')).toHaveLength(1);
    expect(
      planted(elsewhere, 'list.toSorted((x, y) => (x.dueDate < y.dueDate ? -1 : 1));')
    ).toHaveLength(1);
    expect(
      planted(elsewhere, 'picked.sort((a: WorkItem, b: WorkItem) => sizeOrdinal(a.size) - 1);')
    ).toHaveLength(1);
    // Not a work item: a scheduler's own priority, and a comment sorted by time.
    expect(
      planted(elsewhere, 'rows.sort((a, b) => a.config.priority - b.config.priority);')
    ).toEqual([]);
    expect(planted(elsewhere, 'c.sort((a, b) => a.createdAt.localeCompare(b.createdAt));')).toEqual(
      []
    );
    // A named comparator defined in the same file is read too.
    expect(
      planted(
        elsewhere,
        'function byRank(a: WorkItem, b: WorkItem): number {\n  return (a.priority ?? 9) - (b.priority ?? 9);\n}\nitems.sort(byRank);'
      )
    ).toHaveLength(1);
    // A generic comparator too.
    expect(
      planted(
        elsewhere,
        'function byDue<T extends WorkItem>(a: T, b: T): number {\n  return (a.dueDate ?? "") < (b.dueDate ?? "") ? -1 : 1;\n}\nitems.sort(byDue);'
      )
    ).toHaveLength(1);
    expect(
      planted(
        elsewhere,
        'const bySize = (x, y) => sizeOrdinal(x.size) - 1;\nlist.toSorted(bySize);'
      )
    ).toHaveLength(1);
    expect(
      planted(
        elsewhere,
        'function byTime(a, b) { return a.createdAt.localeCompare(b.createdAt); }\nc.sort(byTime);'
      )
    ).toEqual([]);
    const allowed = path.join(pluginRoot, 'scripts', 'work-order.ts');
    expect(planted(allowed, 'items.sort((a, b) => a.priority - b.priority);')).toEqual([]);
  });
});
