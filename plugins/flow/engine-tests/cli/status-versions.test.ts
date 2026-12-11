/**
 * `flow status`'s line on this project's flow commands beside the app (DOR-3539).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { statusVersions, versionsLine } from '../../scripts/cli/status-versions.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A flow folder at `version`. */
function flowAt(root: string, version: string): string {
  mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ version }));
  return root;
}

describe('statusVersions', () => {
  it('reads these commands and the install for all agents under DORK_HOME', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'flow-status-versions-'));
    dirs.push(home);
    const commands = flowAt(path.join(home, 'project', '.dork', 'plugins', 'flow'), '0.104.4');
    flowAt(path.join(home, 'dork', 'plugins', 'flow'), '0.105.0');
    expect(statusVersions(commands, { DORK_HOME: path.join(home, 'dork') })).toEqual({
      commands: '0.104.4',
      app: '0.105.0',
    });
    expect(statusVersions(commands, { DORK_HOME: path.join(home, 'none') }).app).toBeNull();
  });
});

describe('versionsLine', () => {
  it('says nothing when they match or one is unknown', () => {
    expect(versionsLine({ commands: '0.105.0', app: '0.105.0' })).toBeNull();
    expect(versionsLine({ commands: '0.105.0', app: null })).toBeNull();
  });

  it('names both and the update that matches them', () => {
    expect(versionsLine({ commands: '0.104.4', app: '0.105.0' })).toBe(
      "Flow's commands here are on v0.104.4; the app for all agents is on v0.105.0. Update Flow for this agent to match the app."
    );
    expect(versionsLine({ commands: '0.106.0', app: '0.105.0' })).toBe(
      "Flow's commands here are on v0.106.0; the app for all agents is on v0.105.0. Update Flow for all agents to match."
    );
  });
});
