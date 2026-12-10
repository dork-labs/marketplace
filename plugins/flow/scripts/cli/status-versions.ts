/**
 * `flow status`'s line on versions (DOR-3539): this project's flow commands
 * beside the app, the copy of flow installed for all agents, whose screens
 * DorkOS runs once for every project. Said only when the two differ.
 *
 * @module flow/cli/status-versions
 */
import path from 'node:path';
import { readJsonFile } from '../atomic-json.ts';
import { resolveDorkHome } from '../fleet/accounts.ts';

/** The two versions; `null` where a copy can't be read. */
export interface StatusVersions {
  /** The flow commands this status ran from. */
  commands: string | null;
  /** The flow installed for all agents, whose app DorkOS runs. */
  app: string | null;
}

/** The version in a flow folder's `.claude-plugin/plugin.json`, or `null`. */
function versionIn(folder: string): string | null {
  const { value } = readJsonFile(path.join(folder, '.claude-plugin', 'plugin.json'));
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const version = (value as Record<string, unknown>).version;
  return typeof version === 'string' ? version : null;
}

/**
 * Read both versions.
 *
 * @param flowRoot - The flow folder this command runs from.
 * @param env - The environment, for `DORK_HOME`.
 * @param osHome - The OS home folder, where DorkOS lives without `DORK_HOME`.
 */
export function statusVersions(
  flowRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  osHome?: string
): StatusVersions {
  return {
    commands: versionIn(flowRoot),
    app: versionIn(path.join(resolveDorkHome({ ...env }, osHome), 'plugins', 'flow')),
  };
}

/** `-1`, `0` or `1` for two `x.y.z` versions; `null` when either isn't one. */
function order(a: string, b: string): number | null {
  const parse = (v: string) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
  const pa = parse(a);
  const pb = parse(b);
  if (pa === null || pb === null) return null;
  for (let i = 0; i < 3; i++) if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  return 0;
}

/**
 * The line, or `null` when the versions match or one can't be read.
 *
 * @param versions - Both versions.
 */
export function versionsLine(versions: StatusVersions): string | null {
  const { commands, app } = versions;
  if (commands === null || app === null || commands === app) return null;
  const both = `Flow's commands here are on v${commands}; the app for all agents is on v${app}.`;
  const older = order(commands, app);
  if (older === null) return both;
  return older < 0
    ? `${both} Update Flow for this agent to match the app.`
    : `${both} Update Flow for all agents to match.`;
}
