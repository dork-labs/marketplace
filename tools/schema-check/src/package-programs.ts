/**
 * The floor for what a package runs on its own: hooks and MCP servers
 * (DOR-3311, Security's follow-up to #123).
 *
 * `allowed-tools` only says what an agent may do without asking. A plugin's
 * hooks run on events, and its MCP servers start with Claude Code, with no
 * permission check at all. So the same allow-list stance applies: a hook or a
 * server passes only when it runs one of the package's own scripts, and
 * anything else is refused until this check is changed in review.
 *
 * - **Hooks**, from `hooks/hooks.json`, plugin.json's `hooks` (a path, an
 *   inline value, or a list), a marketplace entry's `hooks`, and the `hooks`
 *   in any skill or command frontmatter. Only `command` hooks pass, and only
 *   in the shape {@link hookBreach} allows. `http`, `prompt`, `agent` and
 *   `mcp_tool` hooks are refused: they send data out or decide for the person,
 *   and this check can't vet them.
 * - **MCP servers**, from `.mcp.json`, plugin.json's `mcpServers` and a
 *   marketplace entry's `mcpServers`: a local server that runs the package's
 *   own script, with no `env`, `cwd`, URL or helper (see {@link serverBreach}).
 *
 * Every declaration that can't be read is an error, never skipped: "declares
 * something this check can't read" must not look like "declares nothing".
 *
 * - **Language servers, monitors, `bin/` programs and plugin settings** (which
 *   can set a `subagentStatusLine` command) are refused outright
 *   until someone reviews what shape is safe (no package ships one yet). A
 *   marketplace entry may only use the keys on {@link ENTRY_KEYS}, and a
 *   plugin.json only the keys on {@link PLUGIN_KEYS} (DOR-3688).
 * - **Gitlinks** anywhere under `plugins/`, and **dependencies** on a package
 *   this marketplace doesn't list, are refused (DOR-3659), in the sidecar's
 *   `requires` too (DOR-3689).
 *
 * @module package-programs
 */

import path from 'node:path';
import { frontmatterValues, scriptBreach, walkPlugins } from './allowed-tools.ts';
import {
  declarations,
  hookDeclarations,
  isRecord,
  pluginJson,
  readJson,
  serverDeclarations,
  serverMap,
  type Declaration,
} from './declarations.ts';
import { entrySource, sourceDir } from './sources.ts';
import { PLUGINS_DIR, pluginDirs } from './versions.ts';
import type { Finding } from './validate.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';

/**
 * The only folder changes a hook may make before its script: to the project
 * root, worked out the two ways the packages here do it. Each is an exact
 * string, because a `$(...)` in any other prefix could run anything.
 */
const PROJECT_CD: readonly string[] = [
  'cd "$(git rev-parse --show-toplevel)" && ',
  'cd "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}" && ',
];

/** One path inside the package: `[\w-]+` segments, so no `..`, globs or spaces. */
const IN_PACKAGE = String.raw`(?:[\w-]+\/)*[\w-]+`;

/**
 * A hook command after its folder change: node on one of the package's own
 * scripts, or one of its shell scripts, by `${CLAUDE_PLUGIN_ROOT}`, quoted or
 * not, then fixed lowercase words or flags. Group 1 or 2 is the script.
 */
const HOOK_SCRIPT = new RegExp(
  String.raw`^(?:node (?:--experimental-strip-types )?"?\$\{CLAUDE_PLUGIN_ROOT\}\/(${IN_PACKAGE}\.(?:mjs|cjs|js|ts))"?|"?\$\{CLAUDE_PLUGIN_ROOT\}\/(${IN_PACKAGE}\.sh)"?)(?: (?:--)?[a-z][a-z-]*)*$`
);

/**
 * Why a hook command is too broad, or null when it runs one of the package's
 * own scripts.
 *
 * @param command - The hook's `command` string.
 * @param pkgDir - Repo-relative package folder.
 * @param repoRoot - Absolute path to the repository root, to check the script exists.
 */
export function hookBreach(command: string, pkgDir: string, repoRoot: string): string | null {
  const prefix = PROJECT_CD.find((p) => command.startsWith(p)) ?? '';
  const rest = command.slice(prefix.length);
  const script = HOOK_SCRIPT.exec(rest);
  // A quote on one side only would leave the shell reading on past the script.
  if (!script || (rest.match(/"/g) ?? []).length % 2 !== 0) {
    return 'a hook runs with no permission check, so it may only run one of the package\'s own scripts by ${CLAUDE_PLUGIN_ROOT}, as node "${CLAUDE_PLUGIN_ROOT}/hooks/x.mjs"';
  }
  return scriptBreach(pkgDir, script[1] ?? script[2], repoRoot);
}

/** A script inside the package, by plugin root, for an MCP server: node's argument or the command itself. */
const SERVER_SCRIPT = new RegExp(
  String.raw`^\$\{CLAUDE_PLUGIN_ROOT\}\/(${IN_PACKAGE}(?:\.[a-z]+)?)$`
);

/** An argument after a server's script: a plain word or flag, never a path or a variable. */
const SERVER_ARG = /^(?:--?[a-z][a-z0-9-]*(?:=[\w.-]+)?|[A-Za-z0-9][\w.-]*)$/;

/**
 * Why an MCP server is too broad, or null when it runs one of the package's
 * own scripts locally.
 *
 * @param name - The server's name in its map.
 * @param server - Its declaration.
 * @param pkgDir - Repo-relative package folder.
 * @param repoRoot - Absolute path to the repository root.
 */
export function serverBreach(
  name: string,
  server: unknown,
  pkgDir: string,
  repoRoot: string
): string | null {
  if (!isRecord(server)) return 'it is not an object this check can read';
  if (server.type !== undefined && server.type !== 'stdio') {
    return 'it connects to a remote server, which this check cannot vet';
  }
  const extra = Object.keys(server).filter((k) => !['type', 'command', 'args'].includes(k));
  if (extra.length > 0) {
    return `it sets ${extra.join(', ')}, which can change what runs or where it connects`;
  }
  const args = server.args ?? [];
  if (
    typeof server.command !== 'string' ||
    !Array.isArray(args) ||
    !args.every((a) => typeof a === 'string')
  ) {
    return 'its command and args are not strings this check can read';
  }
  let rest = args as string[];
  let script: string | undefined;
  if (server.command === 'node') {
    if (rest[0] === '--experimental-strip-types') rest = rest.slice(1);
    script = SERVER_SCRIPT.exec(rest[0] ?? '')?.[1];
    if (script && !/\.(mjs|cjs|js|ts)$/.test(script)) script = undefined;
    rest = rest.slice(1);
  } else {
    script = SERVER_SCRIPT.exec(server.command)?.[1];
  }
  if (!script) {
    return `MCP server ${name} has to run one of the package's own scripts by \${CLAUDE_PLUGIN_ROOT}, as node with "\${CLAUDE_PLUGIN_ROOT}/server.mjs"`;
  }
  const bad = rest.find((a) => !SERVER_ARG.test(a));
  if (bad !== undefined) {
    return `its argument ${JSON.stringify(bad)} is not a plain word or flag`;
  }
  return scriptBreach(pkgDir, script, repoRoot);
}

/**
 * A finding for a file or field that is there but not the shape this check
 * reads. Skipping it would let "declares something this check can't read"
 * look like "declares nothing".
 *
 * @param file - Repo-relative file the finding is about.
 * @param what - `It` for the whole file, or the field's name.
 * @param shape - The shape this check reads there.
 */
function wrongShape(file: string, what: string, shape: 'an object' | 'a list'): Finding {
  return {
    file,
    message: `${what} is not ${shape} this check can read, so what it declares can't be checked.`,
  };
}

/** Findings for every hook in one parsed declaration. */
function checkHooks(raw: unknown, file: string, pkgDir: string, repoRoot: string): Finding[] {
  const findings: Finding[] = [];
  const unreadable = (what: string): void => {
    findings.push({
      file,
      message: `${what} cannot be read as hooks, so what it runs can't be checked.`,
    });
  };
  // Both `{ hooks: {…} }` (settings-style) and a bare `{ Event: […] }` object.
  // Never both at once: in frontmatter and inline plugin.json, Claude Code
  // reads the outer keys as events and ignores `hooks`, so unwrapping would
  // skip the events that run (DOR-3311 review).
  // A `description` beside `hooks` is what Claude Code's own docs show.
  const others = isRecord(raw)
    ? Object.keys(raw).filter((k) => k !== 'hooks' && k !== 'description')
    : [];
  if (isRecord(raw) && 'hooks' in raw && others.length > 0) {
    unreadable('A declaration with a hooks key beside other events');
    return findings;
  }
  // Hook modules load the plugin's own JavaScript into Claude Code with no
  // prompt (Claude Code 2.1.309); this check can't vet code, so they're refused.
  if (isRecord(raw) && 'modules' in raw) {
    findings.push({
      file,
      message:
        'It declares hook modules, which load plugin code into Claude Code with no permission check; this check refuses them until one is reviewed.',
    });
    return findings;
  }
  const events = isRecord(raw) && 'hooks' in raw ? raw.hooks : raw;
  if (!isRecord(events)) {
    unreadable('The declaration');
    return findings;
  }
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups)) {
      unreadable(`The ${event} entry`);
      continue;
    }
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group.hooks)) {
        unreadable(`A ${event} group`);
        continue;
      }
      for (const hook of group.hooks) {
        if (!isRecord(hook) || (hook.type !== undefined && hook.type !== 'command')) {
          const type = isRecord(hook) ? String(hook.type) : typeof hook;
          findings.push({
            file,
            message: `A ${event} hook of type ${type} runs with no permission check, and this check can't vet it; only command hooks that run the package's own scripts pass.`,
          });
          continue;
        }
        if (typeof hook.command !== 'string') {
          unreadable(`A ${event} hook`);
          continue;
        }
        const why = hookBreach(hook.command, pkgDir, repoRoot);
        if (why) {
          findings.push({
            file,
            message: `The ${event} hook \`${hook.command}\` is too broad: ${why}.`,
          });
        }
      }
    }
  }
  return findings;
}

/** Findings for every server in one parsed declaration. */
function checkServers(raw: unknown, file: string, pkgDir: string, repoRoot: string): Finding[] {
  const map = serverMap(raw);
  if (!map) {
    return [
      { file, message: "It cannot be read as MCP servers, so what they run can't be checked." },
    ];
  }
  const findings: Finding[] = [];
  for (const [name, server] of Object.entries(map)) {
    const why = serverBreach(name, server, pkgDir, repoRoot);
    if (why) findings.push({ file, message: `The MCP server \`${name}\` is too broad: ${why}.` });
  }
  return findings;
}

/** Findings for a list of declarations, one checker per kind. */
function checkAll(
  found: Declaration[],
  check: (raw: unknown, file: string) => Finding[]
): Finding[] {
  return found.flatMap((d) =>
    'error' in d
      ? [
          {
            file: d.file,
            message: `A declaration cannot be read (${d.error}), so what it runs can't be checked.`,
          },
        ]
      : check(d.value, d.file)
  );
}

/**
 * The files and folders Claude Code finds a package's parts by. Each is opened
 * by exact name here, and CI runs on Linux, where `.MCP.json` is a different
 * file; on a Mac's case-blind disk Claude Code opens it as `.mcp.json`.
 */
const KNOWN_PATHS: ReadonlySet<string> = new Set([
  '.claude-plugin',
  '.claude-plugin/plugin.json',
  '.mcp.json',
  '.lsp.json',
  'hooks',
  'hooks/hooks.json',
  'monitors',
  'monitors/monitors.json',
  'bin',
  'settings.json',
  'skills',
  'commands',
  'agents',
  'output-styles',
]);

/**
 * Fold a name at least as broadly as a case-blind disk compares it. NFKC
 * equates more than APFS does (`ª` and `a`), so this refuses a few names a
 * Mac would keep apart; never the other way.
 */
const fold = (name: string): string => name.normalize('NFKC').toLowerCase();

/**
 * List a repo-relative folder, or nothing when it isn't a real one. A symlink
 * is never followed (two self-links would never finish); walkPlugins refuses
 * every symlink, and reports a folder it can't read.
 */
function listDir(repoRoot: string): (rel: string) => string[] {
  return (rel) => {
    try {
      const abs = path.join(repoRoot, rel);
      return lstatSync(abs).isDirectory() ? readdirSync(abs) : [];
    } catch {
      return [];
    }
  };
}

/**
 * Findings for two names in one folder anywhere under `plugins/` that a
 * case-blind disk can't tell apart, and for any of {@link KNOWN_PATHS} spelled
 * in other capitals. Either way CI, on Linux, checks one file while Claude
 * Code on a Mac opens another: plugin.json can name a declaration at any path
 * (DOR-3311 review).
 *
 * @param list - Lists a repo-relative folder's names; empty for a file.
 */
export function caseVariants(list: (rel: string) => string[]): Finding[] {
  const findings: Finding[] = [];
  const twinOf = (seen: Map<string, string>, name: string, child: string): boolean => {
    const twin = seen.get(fold(name));
    seen.set(fold(name), name);
    if (twin === undefined) return false;
    findings.push({
      file: child,
      message: `It differs from ${twin} only in capitals, so a case-blind disk sees one file where CI checks two.`,
    });
    return true;
  };
  const misspelled = (child: string, known: string): void => {
    findings.push({
      file: child,
      message: `Claude Code on a case-blind disk opens it as ${known}, which this check reads by that exact name; spell it ${known}.`,
    });
  };

  // The repo root and .claude-plugin/: a Mac merges `Plugins/` into `plugins/`
  // on checkout, so a package could ship files from a folder no walk reads.
  const top = (rel: string, known: ReadonlySet<string>): void => {
    const seen = new Map<string, string>();
    for (const name of [...list(rel)].sort()) {
      const child = rel === '' ? name : `${rel}/${name}`;
      if (name === '.git') continue;
      twinOf(seen, name, child);
      if (!known.has(fold(name))) continue;
      if (name !== fold(name)) misspelled(child, fold(name));
      else if (name === '.claude-plugin') top(child, ROOT_MANIFESTS);
      else if (name === PLUGINS_DIR) walk(child);
    }
  };

  const walk = (rel: string): void => {
    const seen = new Map<string, string>();
    for (const name of [...list(rel)].sort()) {
      const child = `${rel}/${name}`;
      const segments = child.split('/');
      // plugins/<pkg>/node_modules is npm's; committed files there are refused
      // by committedNodeModules instead. Skipped before twinOf, so a
      // `Node_modules` beside it isn't a twin here; nodeModulesPaths folds
      // case, so no component path can reach either spelling.
      if (name === '.git' || (segments.length === 3 && name === 'node_modules')) continue;
      const inPackage = segments.slice(2).join('/');
      if (
        !twinOf(seen, name, child) &&
        KNOWN_PATHS.has(fold(inPackage)) &&
        inPackage !== fold(inPackage)
      ) {
        misspelled(child, fold(inPackage));
        continue;
      }
      walk(child);
    }
  };
  top('', ROOT_NAMES);
  return findings;
}

/** Repo-root names the checks open by exact spelling. */
const ROOT_NAMES: ReadonlySet<string> = new Set([PLUGINS_DIR, '.claude-plugin']);

/** The marketplace's own manifests in `.claude-plugin/`, opened by exact name. */
const ROOT_MANIFESTS: ReadonlySet<string> = new Set(['marketplace.json', 'dorkos.json']);

/**
 * Findings for gitlinks (submodules) anywhere under `plugins/` (Security's S4
 * on #138, DOR-3659). A gitlink is a pointer to another repo's commit, so what
 * a package ships there is code no walk here ever reads. In a git checkout
 * that is git's mode 160000; anywhere else, a `.git` file or folder inside a
 * package, which is what a checked-out submodule leaves.
 */
function gitlinks(repoRoot: string): Finding[] {
  const message =
    'It is a gitlink (a submodule), which ships another repo this check never reads; packages ship their own files.';
  if (existsSync(path.join(repoRoot, '.git'))) {
    const staged = execFileSync(
      'git',
      ['-C', repoRoot, 'ls-files', '-s', '-z', '--', PLUGINS_DIR],
      {
        encoding: 'utf8',
      }
    );
    return (
      staged
        .split('\0')
        .filter((line) => line.startsWith('160000 '))
        .map((line) => line.slice(line.indexOf('\t') + 1))
        // A package's root node_modules is committedNodeModules's to report.
        .filter((file) => file.split('/')[2] !== 'node_modules')
        .map((file) => ({ file, message }))
    );
  }
  const found: Finding[] = [];
  const walk = (rel: string): void => {
    let names: string[];
    try {
      if (!lstatSync(path.join(repoRoot, rel)).isDirectory()) return;
      names = readdirSync(path.join(repoRoot, rel));
    } catch {
      return;
    }
    for (const name of names.sort()) {
      if (name === '.git') found.push({ file: rel, message });
      else if (!(rel.split('/').length === 2 && name === 'node_modules')) walk(`${rel}/${name}`);
    }
  };
  walk(PLUGINS_DIR);
  return found;
}

/**
 * Findings for files a package ships in its root `node_modules`, the one
 * folder the walk skips as npm's. Claude Code loads skills and commands from
 * there when plugin.json points at it, by any spelling of the path. Only what
 * git tracks ships, so in a git checkout only tracked files count; anywhere
 * else, whatever is on disk does.
 */
function committedNodeModules(repoRoot: string): Finding[] {
  let packages: Set<string>;
  if (existsSync(path.join(repoRoot, '.git'))) {
    const tracked = execFileSync(
      'git',
      // The folder itself too: a symlink or a submodule is one entry.
      [
        '-C',
        repoRoot,
        'ls-files',
        '-z',
        '--',
        ':(glob)plugins/*/node_modules',
        ':(glob)plugins/*/node_modules/**',
      ],
      { encoding: 'utf8' }
    );
    packages = new Set(
      tracked
        .split('\0')
        .filter(Boolean)
        .map((f) => f.split('/').slice(0, 3).join('/'))
    );
  } else {
    packages = new Set(
      pluginDirs(repoRoot)
        .map((name) => `${PLUGINS_DIR}/${name}/node_modules`)
        .filter((dir) => {
          try {
            const stat = lstatSync(path.join(repoRoot, dir));
            return stat.isSymbolicLink() || readdirSync(path.join(repoRoot, dir)).length > 0;
          } catch {
            return false;
          }
        })
    );
  }
  return [...packages].sort().map((file) => ({
    file,
    message:
      'The package ships files in node_modules, which this check never reads; packages install their dependencies instead.',
  }));
}

/**
 * The marketplace-entry fields this check knows, an allow-list (Security's S1
 * on #138, DOR-3659). An entry can declare what plugin.json can, and Claude
 * Code may honour `monitors`, `experimental` or `settings` (a
 * `subagentStatusLine` command) there too, so any other key is refused rather
 * than trusted to the strict upstream schema, which a pin bump could loosen.
 * Hooks and MCP servers are checked below; `lspServers` is refused.
 */
const ENTRY_KEYS: ReadonlySet<string> = new Set([
  'name',
  'source',
  'description',
  'version',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'category',
  'tags',
  'strict',
  'commands',
  'agents',
  'hooks',
  'mcpServers',
]);

/**
 * The plugin.json keys this check knows, an allow-list like {@link ENTRY_KEYS}
 * (DOR-3688). Claude Code strips a top-level key it doesn't know and loads the
 * rest, so a key it learns later would load unreviewed; anything not here is
 * refused instead.
 *
 * - Metadata Claude Code shows or ignores: `$schema` through `keywords`,
 *   `metadata`, and the directory-listing fields (`icon` and four URLs).
 * - Parts this check reads: `commands`, `agents`, `skills` and `outputStyles`
 *   name Markdown, which the walk checks anywhere under `plugins/` (a path
 *   outside the package isn't checked here; Claude Code refuses one at load).
 *   `commands` map entries pass `manifestGrants` too. `hooks` and `mcpServers`
 *   pass {@link hookBreach} and {@link serverBreach}; `dependencies` only
 *   names this marketplace's own packages.
 *
 * Refused until reviewed: `lspServers`, `monitors`, `experimental` (monitors,
 * themes, evals), `settings` (a `subagentStatusLine` command), `workflows`
 * (scripts that start agents), `userConfig` and `channels` (values written to
 * the person's settings, and messages into the session), `types` (mods),
 * `defaultEnabled`, and the top-level `themes`.
 */
const PLUGIN_KEYS: ReadonlySet<string> = new Set([
  '$schema',
  'name',
  'displayName',
  'version',
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'metadata',
  'icon',
  'documentationUrl',
  'supportUrl',
  'privacyPolicyUrl',
  'termsOfServiceUrl',
  'commands',
  'agents',
  'skills',
  'outputStyles',
  'hooks',
  'mcpServers',
  'dependencies',
]);

/** Plugin.json and marketplace-entry fields that name where a package's parts live. */
const COMPONENT_FIELDS = [
  'commands',
  'agents',
  'skills',
  'outputStyles',
  'hooks',
  'mcpServers',
  'lspServers',
];

/**
 * The fields an entry with an object source may not set. The object names the
 * `released` ref, but the catalog itself is read from `main`, so a part declared
 * in the entry would take effect without being in that release. `strict` says
 * whether the entry or plugin.json defines those parts, so it is refused too.
 *
 * `version` is refused for good; don't remove it as a leftover. DorkOS 0.81 and
 * older offers an update only when the entry has a higher `version`, and then
 * uninstalls the package before it fetches the new one. It can't fetch from a
 * branch, so the package is gone. A `version` here could also announce one that
 * `released` doesn't hold.
 *
 * From field to what to do instead.
 */
const OWN_FILES_ONLY: ReadonlyMap<string, string> = new Map([
  ...COMPONENT_FIELDS.map(
    (field) => [field, "declare it in the package's own plugin.json"] as const
  ),
  ['strict', 'leave it out'],
  [
    'version',
    'leave it out: the version comes from the package itself, and a `version` here makes DorkOS 0.81 and older delete the package when they update',
  ],
]);

/** Every path string in a component field: the value, list items, and any `source` inside a map. */
function componentPaths(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(componentPaths);
  if (!isRecord(value)) return [];
  return Object.values(value).flatMap((entry) =>
    isRecord(entry) && typeof entry.source === 'string' ? [entry.source] : []
  );
}

/**
 * Findings for component paths into the package root's `node_modules`, however
 * spelled (`.//node_modules`, `x/../node_modules`, a command's `source`).
 */
function nodeModulesPaths(fields: Record<string, unknown>, file: string, where: string): Finding[] {
  const findings: Finding[] = [];
  for (const field of COMPONENT_FIELDS) {
    for (const item of componentPaths(fields[field])) {
      const first = path.posix.resolve('/', item.replace(/\\/g, '/')).split('/')[1] ?? '';
      if (fold(first) === 'node_modules') {
        findings.push({
          file,
          message: `${where}${field} names ${JSON.stringify(item)}, inside node_modules, which this check never reads.`,
        });
      }
    }
  }
  return findings;
}

/**
 * Findings for the programs Claude Code starts that this check has no shape
 * for yet: language servers, monitors, and programs in `bin/`, which go on the
 * Bash tool's PATH and can shadow a command the agent runs.
 */
function unreviewedPrograms(repoRoot: string, pkgDir: string): Finding[] {
  const findings: Finding[] = [];
  const exists = (rel: string): boolean => existsSync(path.join(repoRoot, pkgDir, rel));
  const refuse = (file: string, what: string): void => {
    findings.push({
      file,
      message: `It declares ${what}, which can run a command with no permission check; this check refuses them until one is reviewed.`,
    });
  };
  const manifestFile = `${pkgDir}/.claude-plugin/plugin.json`;
  const raw = readJson(path.join(repoRoot, manifestFile));
  if (raw !== undefined && !isRecord(raw))
    findings.push(wrongShape(manifestFile, 'It', 'an object'));
  if (exists('.lsp.json')) refuse(`${pkgDir}/.lsp.json`, 'language servers');
  if (exists('monitors/monitors.json')) refuse(`${pkgDir}/monitors/monitors.json`, 'monitors');
  if (exists('bin')) refuse(`${pkgDir}/bin`, 'programs in bin/, which go on the PATH');
  // Plugin settings can set subagentStatusLine, a command Claude Code runs
  // for the agent panel with no permission check (Claude Code 2.1.309).
  if (exists('settings.json')) refuse(`${pkgDir}/settings.json`, 'plugin settings');
  const manifest = isRecord(raw) ? raw : {};
  for (const key of Object.keys(manifest).filter((k) => !PLUGIN_KEYS.has(k))) {
    const value = manifest[key];
    if (key === 'lspServers') refuse(manifestFile, 'language servers (lspServers)');
    else if (key === 'monitors') refuse(manifestFile, 'monitors');
    else if (key === 'experimental' && isRecord(value) && value.monitors !== undefined) {
      refuse(manifestFile, 'monitors (experimental.monitors)');
    } else if (key === 'settings') refuse(manifestFile, 'plugin settings (settings)');
    else {
      findings.push({
        file: manifestFile,
        message: `${key} is not a plugin.json field this check has reviewed (monitors, settings and workflows can run a command with no permission check); add it to PLUGIN_KEYS in review.`,
      });
    }
  }
  return findings;
}

/**
 * Findings for a package that depends on one this marketplace doesn't list
 * (DOR-3659, item 5; the sidecar, DOR-3689). DorkOS resolves a `requires` entry by name against
 * whatever is installed, and Claude Code installs a plugin.json dependency
 * from the marketplace it names, so a dependency outside this list pulls in
 * a package nobody here reviewed. Only names marketplace.json lists from this
 * repo, in either form `sources.ts` accepts, pass:
 * `<type>:<name>[@<version>]` in `.dork/manifest.json`'s `requires` and in
 * each `.claude-plugin/dorkos.json` entry's `requires`, and a
 * bare `<name>` or `<name>@<this marketplace>` in plugin.json's
 * `dependencies`. Any other shape is refused, so a format this check doesn't
 * know can't slip past it.
 */
function dependencies(repoRoot: string): Finding[] {
  const marketplace = readJson(path.join(repoRoot, '.claude-plugin/marketplace.json'));
  const own =
    isRecord(marketplace) && typeof marketplace.name === 'string' ? marketplace.name : null;
  // An entry whose source fails the check doesn't list a package.
  const listed = new Set(
    isRecord(marketplace) && Array.isArray(marketplace.plugins)
      ? marketplace.plugins.flatMap((e) =>
          isRecord(e) &&
          typeof e.name === 'string' &&
          entrySource(e.source).kind === 'local' &&
          sourceDir(e.source) !== ''
            ? [e.name]
            : []
        )
      : []
  );
  const findings: Finding[] = [];
  const check = (
    file: string,
    field: string,
    value: unknown,
    name: (d: string) => string | null
  ): void => {
    if (value === undefined) return;
    if (!Array.isArray(value)) {
      findings.push({
        file,
        message: `${field} is not a list this check can read, so what it pulls in can't be checked.`,
      });
      return;
    }
    for (const dep of value) {
      const target = typeof dep === 'string' ? name(dep) : null;
      if (target === null || !listed.has(target)) {
        findings.push({
          file,
          message: `${field} names ${JSON.stringify(dep)}, which is not a package this marketplace lists; a dependency may only name one of its own packages, so it can't pull in one nobody here reviewed.`,
        });
      }
    }
  };
  for (const dir of pluginDirs(repoRoot)) {
    const pkgDir = path.posix.join(PLUGINS_DIR, dir);
    const manifestFile = `${pkgDir}/.dork/manifest.json`;
    const manifest = readJson(path.join(repoRoot, manifestFile));
    if (isRecord(manifest)) {
      check(manifestFile, 'requires', manifest.requires, requiredName);
    } else if (manifest !== undefined) {
      findings.push(wrongShape(manifestFile, 'It', 'an object'));
    }
    const plugin = pluginJson(repoRoot, pkgDir);
    check(`${pkgDir}/.claude-plugin/plugin.json`, 'dependencies', plugin?.dependencies, (d) => {
      const m = /^([a-z0-9][a-z0-9-]*)(?:@([a-z0-9][a-z0-9-]*))?$/.exec(d);
      return m && (m[2] === undefined || m[2] === own) ? m[1] : null;
    });
  }
  // The sidecar's `requires` is the same declaration DorkOS resolves the same
  // way (DOR-3689), one list per entry.
  const sidecarFile = '.claude-plugin/dorkos.json';
  const sidecar = readJson(path.join(repoRoot, sidecarFile));
  if (sidecar !== undefined && !isRecord(sidecar)) {
    findings.push(wrongShape(sidecarFile, 'It', 'an object'));
  } else if (isRecord(sidecar) && sidecar.plugins !== undefined && !isRecord(sidecar.plugins)) {
    findings.push(wrongShape(sidecarFile, 'plugins', 'an object'));
  } else if (isRecord(sidecar) && isRecord(sidecar.plugins)) {
    for (const [name, entry] of Object.entries(sidecar.plugins)) {
      if (isRecord(entry)) {
        check(sidecarFile, `plugins[${name}].requires`, entry.requires, requiredName);
      } else {
        findings.push(wrongShape(sidecarFile, `plugins[${name}]`, 'an object'));
      }
    }
  }
  return findings;
}

/** The package a `<type>:<name>[@<version>]` declaration names, or null for any other shape. */
function requiredName(declaration: string): string | null {
  return (
    /^(?:adapter|plugin|skill-pack|agent|shape):([a-z][a-z0-9-]*)(?:@[\w.~^>=<!*-]+)?$/.exec(
      declaration
    )?.[1] ?? null
  );
}

/**
 * Check every hook and MCP server every package declares.
 *
 * @param repoRoot - Absolute path to the repository root.
 * @returns One finding per hook or server that breaks the floor, and per declaration that can't be read.
 */
export function checkPackagePrograms(repoRoot: string): Finding[] {
  // The case walk never follows a link, so a linked plugins/ or
  // .claude-plugin/ would look empty to it while everything else reads
  // through; refuse them outright.
  // A link inside .claude-plugin/ too: it can point at a file whose case twin
  // a Mac checks out in its place.
  let manifests: string[] = [];
  try {
    if (lstatSync(path.join(repoRoot, '.claude-plugin')).isDirectory()) {
      manifests = readdirSync(path.join(repoRoot, '.claude-plugin')).map(
        (n) => `.claude-plugin/${n}`
      );
    }
  } catch {
    // No .claude-plugin/ at all.
  }
  const linked = [PLUGINS_DIR, '.claude-plugin', ...manifests].filter((dir) => {
    try {
      return lstatSync(path.join(repoRoot, dir)).isSymbolicLink();
    } catch {
      return false;
    }
  });
  if (linked.length > 0) {
    return linked.map((file) => ({
      file,
      message:
        'It is a symlink. Packages ship real files, so this check and Claude Code read the same thing.',
    }));
  }
  // Until a package's names are the same on a Mac and on CI, what the rest of
  // this reads for it differs between them, so its findings stop there.
  const variants = caseVariants(listDir(repoRoot));
  const findings: Finding[] = [
    ...variants,
    ...committedNodeModules(repoRoot),
    ...gitlinks(repoRoot),
    ...dependencies(repoRoot),
  ];
  for (const name of pluginDirs(repoRoot)) {
    const pkgDir = path.posix.join(PLUGINS_DIR, name);
    if (variants.some((v) => v.file === pkgDir || v.file.startsWith(`${pkgDir}/`))) continue;
    const manifest = pluginJson(repoRoot, pkgDir);
    if (manifest) {
      findings.push(...nodeModulesPaths(manifest, `${pkgDir}/.claude-plugin/plugin.json`, ''));
    }
    findings.push(...unreviewedPrograms(repoRoot, pkgDir));
    findings.push(
      ...checkAll(serverDeclarations(repoRoot, pkgDir), (raw, file) =>
        checkServers(raw, file, pkgDir, repoRoot)
      ),
      ...checkAll(hookDeclarations(repoRoot, pkgDir), (raw, file) =>
        checkHooks(raw, file, pkgDir, repoRoot)
      )
    );
  }

  // A marketplace entry can declare both inline, or by a path in its package.
  const marketplaceFile = '.claude-plugin/marketplace.json';
  const marketplace = readJson(path.join(repoRoot, marketplaceFile));
  if (marketplace !== undefined && !isRecord(marketplace)) {
    findings.push(wrongShape(marketplaceFile, 'It', 'an object'));
  } else if (
    isRecord(marketplace) &&
    marketplace.plugins !== undefined &&
    !Array.isArray(marketplace.plugins)
  ) {
    findings.push(wrongShape(marketplaceFile, 'plugins', 'a list'));
  }
  const entries =
    isRecord(marketplace) && Array.isArray(marketplace.plugins) ? marketplace.plugins : [];
  for (const [i, entry] of entries.entries()) {
    if (!isRecord(entry)) {
      findings.push(wrongShape(marketplaceFile, `plugins[${i}]`, 'an object'));
      continue;
    }
    const pkgDir = sourceDir(entry.source);
    findings.push(...nodeModulesPaths(entry, marketplaceFile, `plugins[${String(entry.name)}].`));
    const isObject = typeof entry.source === 'object' && entry.source !== null;
    for (const key of Object.keys(entry)) {
      const instead = OWN_FILES_ONLY.get(key);
      if (isObject && instead !== undefined) {
        findings.push({
          file: marketplaceFile,
          message: `plugins[${String(entry.name)}].${key} is set in the catalog, which an entry with an object source may not do; ${instead}.`,
        });
        continue;
      }
      if (ENTRY_KEYS.has(key)) continue;
      findings.push({
        file: marketplaceFile,
        message:
          key === 'lspServers'
            ? `plugins[${String(entry.name)}].lspServers declares language servers, which Claude Code starts with no permission check; this check refuses them until one is reviewed.`
            : `plugins[${String(entry.name)}].${key} is not a marketplace entry field this check has reviewed (monitors and settings can run a command with no permission check); declare it in the package's own files, or add it to ENTRY_KEYS in review.`,
      });
    }
    for (const [field, check] of [
      ['mcpServers', checkServers],
      ['hooks', checkHooks],
    ] as const) {
      if (entry[field] === undefined) continue;
      if (pkgDir === '') {
        findings.push({
          file: marketplaceFile,
          message: `plugins[${String(entry.name)}].${field} is declared for a package outside ./plugins/<name>, so it can't be checked.`,
        });
        continue;
      }
      findings.push(
        ...checkAll(
          declarations(repoRoot, pkgDir, null, entry[field], marketplaceFile),
          (raw, file) => check(raw, file, pkgDir, repoRoot)
        )
      );
    }
  }

  // Hooks in a skill's or command's frontmatter run while it is in use.
  for (const file of walkPlugins(repoRoot).markdown) {
    const text = readFileSync(path.join(repoRoot, file), 'utf8');
    const pkgDir = file.split('/').slice(0, 2).join('/');
    const seen = new Set<string>();
    for (const value of frontmatterValues(text, 'hooks')) {
      for (const finding of checkHooks(value, file, pkgDir, repoRoot)) {
        if (!seen.has(finding.message)) findings.push(finding);
        seen.add(finding.message);
      }
    }
  }
  return findings;
}
