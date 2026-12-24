/**
 * Contract suite for `scripts/config-load.ts`: how the flow CLI turns the
 * settings files into one validated config (spec `flow-cli-core` §3). Every case
 * runs against real temporary folders, because the loader reads the same files
 * `config-files.ts` resolves.
 *
 * @see specs/flow-cli-core/02-specification.md §3
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type ConfigRoots } from '../scripts/config-files.ts';
import { loadConfig } from '../scripts/config-load.ts';
import { ConfigError, EXIT } from '../scripts/errors.ts';
import {
  unknownDrainRefusal,
  unknownKeysRefusal,
  unknownSelfImprovementRefusal,
} from '../scripts/unknown-keys.ts';

let base: string;
let project: string;
let plugin: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'flow-config-load-')));
  project = path.join(base, 'project');
  plugin = path.join(base, 'plugin');
  mkdirSync(project, { recursive: true });
  mkdirSync(plugin, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function roots(checkout = project, pluginRoot = plugin): ConfigRoots {
  return { checkout, mainCheckout: null, inGit: true, pluginRoot };
}

function write(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function writeCommitted(value: unknown): void {
  write(path.join(project, '.agents/flow/config.json'), value);
}

function writeLocal(value: unknown): void {
  write(path.join(project, '.agents/flow/config.local.json'), value);
}

/** The error `fn` throws, so a test can assert on its type and text. */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

describe('precedence', () => {
  it('fills every field the files leave out from the schema defaults', () => {
    // Purpose: the lowest layer. A config.json naming almost nothing must still
    // resolve to the full default config the engine runs on.
    writeCommitted({ tracker: 'linear' });
    const { config } = loadConfig(roots(), {});
    expect(config.autonomy.default).toBe('auto');
    expect(config.autonomy.wipCap.global).toBe(2);
    expect(config.connection.transport).toBe('cli');
  });

  it('lets config.json win over the schema defaults', () => {
    // Purpose: the committed file overrides a default.
    writeCommitted({ autonomy: { wipCap: { global: 5 } } });
    const { config } = loadConfig(roots(), {});
    expect(config.autonomy.wipCap.global).toBe(5);
    expect(config.autonomy.wipCap.perProject).toBe(1);
  });

  it('lets config.local.json win over config.json, deep-merging objects', () => {
    // Purpose: the local file overrides one leaf and keeps its committed siblings,
    // so a local override never has to restate the team's whole block.
    writeCommitted({ autonomy: { default: 'auto', wipCap: { global: 5, perProject: 3 } } });
    writeLocal({ autonomy: { default: 'manual', wipCap: { global: 1 } } });
    const { config } = loadConfig(roots(), {});
    expect(config.autonomy.default).toBe('manual');
    expect(config.autonomy.wipCap).toEqual({ global: 1, perProject: 3 });
  });

  it('replaces arrays rather than concatenating them', () => {
    // Purpose: arrays are values, not sets to union. A local `scope` of one entry
    // must mean exactly that one entry.
    writeCommitted({ ownership: { scope: ['issues', 'projects'] } });
    writeLocal({ ownership: { scope: ['issues'] } });
    const { config } = loadConfig(roots(), {});
    expect(config.ownership.scope).toEqual(['issues']);
  });

  it('lets the environment win over config.local.json for the tracker secrets', () => {
    // Purpose: the top layer. FLOW_TRACKER_* beat whatever the local file holds.
    writeCommitted({});
    writeLocal({ secrets: { trackerAccount: 'file-account', trackerToken: 'file-token' } });
    const { secrets } = loadConfig(roots(), {
      FLOW_TRACKER_ACCOUNT: 'env-account',
      FLOW_TRACKER_TOKEN: 'env-token',
    });
    expect(secrets).toEqual({ trackerAccount: 'env-account', trackerToken: 'env-token' });
  });

  it('keeps the file secrets when the environment names none, and reads no other variable', () => {
    // Purpose: an unset or empty variable is not an override, and a FLOW_-prefixed
    // variable the spec does not name changes nothing.
    writeCommitted({});
    writeLocal({ secrets: { trackerAccount: 'file-account' } });
    const { config, secrets } = loadConfig(roots(), {
      FLOW_TRACKER_TOKEN: '',
      FLOW_TRACKER: 'jira',
      FLOW_AUTONOMY_DEFAULT: 'manual',
    });
    expect(secrets).toEqual({ trackerAccount: 'file-account' });
    expect(config.tracker).toBe('linear');
    expect(config.autonomy.default).toBe('auto');
  });
});

describe('secrets', () => {
  it('never reach the config', () => {
    // Purpose: the policy schema is strict and has no secrets key; the loader
    // must split them off before parsing, and the parsed config must not carry
    // them anywhere.
    writeCommitted({});
    writeLocal({ secrets: { trackerAccount: 'acct', trackerToken: 'tok-123' } });
    const { config, secrets, warnings } = loadConfig(roots(), { FLOW_TRACKER_TOKEN: 'env-tok' });
    expect(secrets).toEqual({ trackerAccount: 'acct', trackerToken: 'env-tok' });
    expect(config).not.toHaveProperty('secrets');
    // Split, not merely dropped as an unknown key: a local secrets block is
    // expected there and earns no warning.
    expect(warnings).toEqual([]);
    const text = JSON.stringify(config);
    expect(text).not.toContain('tok-123');
    expect(text).not.toContain('env-tok');
    expect(text).not.toContain('acct');
  });

  it('in the committed file are still split off, with a warning', () => {
    // Purpose: credentials committed by mistake must not break the parse, and a
    // person must be told they are in a file git shares.
    writeCommitted({ secrets: { trackerToken: 'oops' } });
    const { config, secrets, warnings } = loadConfig(roots(), {});
    expect(config).not.toHaveProperty('secrets');
    expect(secrets).toEqual({ trackerToken: 'oops' });
    expect(warnings.join('\n')).toMatch(/config\.json.*secrets|secrets.*config\.json/);
  });
});

describe('invalid settings', () => {
  it('raise a ConfigError that lists each path and message', () => {
    // Purpose: a Zod failure maps to exit 3 and names every bad field, so a
    // person can fix all of them in one pass.
    writeCommitted({ autonomy: { wipCap: { global: -1 }, default: 'sometimes' } });
    const error = thrown(() => loadConfig(roots(), {}));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).exitCode).toBe(EXIT.config);
    const message = (error as ConfigError).message;
    expect(message).toContain('autonomy.wipCap.global');
    expect(message).toContain('autonomy.default');
  });

  it('report an unknown top-level key as a warning, not an error (config/CONFIG.md)', () => {
    // Purpose: the strict schema must not condemn a file for a key flow does not
    // know (a `//` note, a setting a later flow removed); it is dropped and named.
    writeCommitted({ '//': 'a note', retiredSetting: true });
    const { config, warnings } = loadConfig(roots(), {});
    expect(config).not.toHaveProperty('retiredSetting');
    expect(config).not.toHaveProperty('//');
    expect(warnings.join('\n')).toContain('retiredSetting');
  });

  it('raise a ConfigError for a file that is not a JSON object', () => {
    // Purpose: a broken file is a config error naming the file, not a crash.
    writeCommitted('{ not json');
    const error = thrown(() => loadConfig(roots(), {}));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain('config.json');
  });
});

describe('unknown keys at any depth', () => {
  // DOR-1221: a key flow does not know never condemns the file, at any depth. A
  // config written for a newer flow (say a new land setting read by an older
  // flow) must still load, so every ordinary command keeps working.
  const said = (path: string) => `flow does not know "${path}" and ignored it`;

  it('drop an unknown key inside a known strict block, naming its full path', () => {
    writeCommitted({ land: { someFutureKey: true, securityCheck: 'gates' } });
    const { config, warnings, ignoredKeys } = loadConfig(roots(), {});
    expect(config.land).not.toHaveProperty('someFutureKey');
    expect(config.land.securityCheck).toBe('gates');
    expect(warnings).toContain(said('land.someFutureKey'));
    expect(ignoredKeys).toEqual([['land', 'someFutureKey']]);
  });

  it('drop an unknown key in a deeper object, strict or not', () => {
    writeCommitted({
      land: { securityPaths: { globs: ['src/**'], someFutureKey: 1 } },
      gates: { review: { requireCiGreen: true, someFutureKey: 1 } },
    });
    const { config, warnings, ignoredKeys } = loadConfig(roots(), {});
    expect(config.land.securityPaths.globs).toEqual(['src/**']);
    expect(config.gates.review).not.toHaveProperty('someFutureKey');
    expect(warnings).toContain(said('land.securityPaths.someFutureKey'));
    expect(warnings).toContain(said('gates.review.someFutureKey'));
    expect(ignoredKeys.map((key) => key.join('.')).sort()).toEqual([
      'gates.review.someFutureKey',
      'land.securityPaths.someFutureKey',
    ]);
  });

  it('drop an unknown key inside an array entry, naming its index', () => {
    writeCommitted({
      land: { preArm: [{ paths: ['src/**'], run: 'npm test', someFutureKey: 'x' }] },
      intake: { sources: [{ kind: 'tracker', id: 'DOR', someFutureKey: 1 }] },
    });
    const { config, warnings } = loadConfig(roots(), {});
    expect(config.land.preArm).toEqual([{ paths: ['src/**'], run: 'npm test', timeout: 30 }]);
    expect(config.intake.sources).toEqual([{ kind: 'tracker', id: 'DOR' }]);
    expect(warnings).toContain(said('land.preArm.0.someFutureKey'));
    expect(warnings).toContain(said('intake.sources.0.someFutureKey'));
  });

  it('still refuse an invalid value next to an unknown key', () => {
    writeCommitted({ land: { someFutureKey: true, securityCheck: '  ' } });
    const error = thrown(() => loadConfig(roots(), {}));
    expect(error).toBeInstanceOf(ConfigError);
    const message = (error as ConfigError).message;
    expect(message).toContain('land.securityCheck');
    expect(message).not.toContain('someFutureKey');
  });

  it('load a misspelt land key with a warning, so ordinary commands keep working', () => {
    writeCommitted({ land: { preArn: [{ paths: ['src/**'], run: 'npm test' }] } });
    const { config, warnings } = loadConfig(roots(), {});
    expect(config.land.preArm).toEqual([]);
    expect(warnings).toContain(said('land.preArn'));
  });

  it('drop a nested unknown key in a block that guards nothing, from either file', () => {
    writeCommitted({ dispatch: { sizeOrder: 'large-first', someFutureKey: 1 } });
    writeLocal({ context: { stageBudgets: { someFutureKey: 1 } } });
    const { config, warnings } = loadConfig(roots(), {});
    expect(config.dispatch.sizeOrder).toBe('large-first');
    expect(warnings).toContain(said('dispatch.someFutureKey'));
    expect(warnings).toContain(said('context.stageBudgets.someFutureKey'));
  });
});

describe('refusals', () => {
  it('raise a ConfigError when flow is not configured', () => {
    // Purpose: origin none means there is nothing to load; the CLI exits 3.
    const error = thrown(() => loadConfig(roots(), {}));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toMatch(/not configured/);
  });

  it('raise a ConfigError carrying the refusal text for the home folder', () => {
    // Purpose: refusalFor wins before any file is read, and its text is the message.
    const home = roots(os.homedir());
    home.inGit = false;
    const error = thrown(() => loadConfig(home, {}));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain('home folder');
  });

  it('raise a ConfigError for legacy settings no one confirmed are this project’s', () => {
    // Purpose: settings in a plugin folder outside the project may be another
    // project's; they must never drive this one.
    write(path.join(plugin, 'config/config.json'), { tracker: 'linear' });
    const error = thrown(() => loadConfig(roots(), {}));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toMatch(/another project/);
  });

  it('load legacy settings inside the project, with a warning to move them', () => {
    // Purpose: a plugin folder inside this project is its own; it still works,
    // but a person is told an update can erase it.
    const inside = path.join(project, 'plugins/flow');
    write(path.join(inside, 'config/config.json'), { autonomy: { default: 'manual' } });
    const { config, files, warnings } = loadConfig(roots(project, inside), {});
    expect(files.origin).toBe('legacy');
    expect(config.autonomy.default).toBe('manual');
    expect(warnings.join('\n')).toMatch(/migrate/);
  });
});

describe('files and pause', () => {
  it('reports the files it read', () => {
    // Purpose: the caller can say which files the config came from.
    writeCommitted({});
    writeLocal({});
    const { files } = loadConfig(roots(), {});
    expect(files.origin).toBe('project');
    expect(files.committed).toBe(path.join(project, '.agents/flow/config.json'));
    expect(files.local).toBe(path.join(project, '.agents/flow/config.local.json'));
  });

  it('reports the pause when the flag exists, and null when it does not', () => {
    // Purpose: paused comes from pauseState, so the CLI can refuse autonomous verbs.
    writeCommitted({});
    expect(loadConfig(roots(), {}).paused).toBeNull();
    write(path.join(project, '.agents/flow/paused.json'), {
      pausedAt: '2026-09-26T00:00:00.000Z',
    });
    const { paused } = loadConfig(roots(), {});
    expect(paused?.pausedAt).toBe('2026-09-26T00:00:00.000Z');
  });
});

describe('unknown keys where they guard an arm or an open', () => {
  // A misspelt stricter setting (pr.maxOpn for pr.maxOpen) would fall back to
  // a looser default, so the arm and the open refuse on one; nothing else does.
  it.each(['land.preArn', 'pr.maxOpn', 'gates.review.requireCiGren', 'review.adversarialOnn'])(
    'refuse on %s',
    (key) => {
      expect(unknownKeysRefusal([key.split('.')])).toBe(
        `this flow does not know ${key}, so it won't arm or open a PR. Update flow, or fix the name if it's misspelled.`
      );
    }
  );

  it.each([
    'dispatch.someFutureKey',
    'involvement.nudge.relayy',
    'dispatch.landing',
    'order.reviewers',
  ])('say nothing about %s', (key) => {
    expect(unknownKeysRefusal([key.split('.')])).toBeNull();
  });

  it('refuse on the keys a load ignored under a safety block', () => {
    writeLocal({ gates: { review: { mergeOnAprovl: false } }, dispatch: { x: 1 } });
    writeCommitted({ tracker: 'linear' });
    const { ignoredKeys } = loadConfig(roots(), {});
    expect(unknownKeysRefusal(ignoredKeys)).toContain('gates.review.mergeOnAprovl');
    expect(unknownKeysRefusal(ignoredKeys)).not.toContain('dispatch.x');
  });
});

describe('unknown keys inside a setting that fails closed', () => {
  // A misspelled stricter value inside one of these settings must not fall
  // back to a looser default, so an unknown key there stops the load.
  it.each([
    [
      'gates.circuitBreaker',
      { gates: { circuitBreaker: { tokenBudgt: 1000 } } },
      'gates.circuitBreaker.tokenBudgt',
    ],
    [
      'involvement.calibration',
      { involvement: { calibration: { proceedSilentlyWen: ['reversible'] } } },
      'involvement.calibration.proceedSilentlyWen',
    ],
    [
      'involvement.calibration, deeper',
      { involvement: { calibration: { stageBias: { executon: 'ask' } } } },
      'involvement.calibration.stageBias.executon',
    ],
    ['autonomy', { autonomy: { wipcap: { global: 1 } } }, 'autonomy.wipcap'],
    ['autonomy, deeper', { autonomy: { wipCap: { globl: 1 } } }, 'autonomy.wipCap.globl'],
    [
      'selfImprovement.selftest',
      { selfImprovement: { selftest: { liveBudgetUSD: 0.5 } } },
      'selfImprovement.selftest.liveBudgetUSD',
    ],
  ])('stop the load on an unknown key inside %s, naming it', (_setting, value, key) => {
    writeCommitted(value);
    const error = thrown(() => loadConfig(roots(), {}));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toContain(
      `  ${key}: flow does not know this setting. If it's a misspelled limit, it would fall back to a looser default. Fix the name, or update flow`
    );
  });

  it('stop the load on an invalid known value, naming its path and value', () => {
    writeCommitted({ drain: { permissionMode: 'yolo' }, autonomy: { wipCap: { global: -1 } } });
    const message = (thrown(() => loadConfig(roots(), {})) as ConfigError).message;
    expect(message).toMatch(/ {2}drain\.permissionMode: .*\(got "yolo"\)/);
    expect(message).toMatch(/ {2}autonomy\.wipCap\.global: .*\(got -1\)/);
  });

  it('still drop an unknown key in a neighbouring block that guards nothing', () => {
    writeCommitted({
      involvement: { nudge: { someFutureKey: 1 } },
      selfImprovement: { journal: { someFutureKey: 1 } },
    });
    const { warnings } = loadConfig(roots(), {});
    expect(warnings).toContain(
      'flow does not know "involvement.nudge.someFutureKey" and ignored it'
    );
    expect(warnings).toContain(
      'flow does not know "selfImprovement.journal.someFutureKey" and ignored it'
    );
  });
});

describe('an unknown key in a block that holds a setting that fails closed', () => {
  // The parent blocks, like the top level, only warn at load, so read commands
  // keep working; the actions each block governs refuse, naming the key.
  const refusal = (key: string, doing: string) =>
    `this flow does not know ${key}, so it won't ${doing}. Update flow, or fix the name if it's misspelled.`;

  it.each([
    ['gates.planAproval', { gates: { planAproval: true } }],
    ['gates.circuitBreakr', { gates: { circuitBreakr: { tokenBudget: 1000 } } }],
    ['gates.revew', { gates: { revew: { mergeOnApproval: false } } }],
    ['involvement.calibraton', { involvement: { calibraton: { proceedSilentlyWhen: [] } } }],
  ])('warn on %s at load, and refuse the arm and the open', (key, value) => {
    writeCommitted(value);
    const { warnings, ignoredKeys } = loadConfig(roots(), {});
    expect(warnings).toContain(`flow does not know "${key}" and ignored it`);
    expect(unknownKeysRefusal(ignoredKeys)).toBe(refusal(key, 'arm or open a PR'));
    expect(unknownDrainRefusal(ignoredKeys)).toBeNull();
  });

  it('warn on drain.permisionMode at load, and refuse to start the drain', () => {
    writeCommitted({ drain: { permisionMode: 'default' } });
    const { warnings, ignoredKeys } = loadConfig(roots(), {});
    expect(warnings).toContain('flow does not know "drain.permisionMode" and ignored it');
    expect(unknownDrainRefusal(ignoredKeys)).toBe(
      refusal('drain.permisionMode', 'start the drain')
    );
    expect(unknownKeysRefusal(ignoredKeys)).toBeNull();
  });

  it('warn on selfImprovement.selftst at load, and refuse to run self-improvement', () => {
    writeCommitted({ selfImprovement: { selftst: { liveBudgetUsd: 0.5 } } });
    const { warnings, ignoredKeys } = loadConfig(roots(), {});
    expect(warnings).toContain('flow does not know "selfImprovement.selftst" and ignored it');
    expect(unknownSelfImprovementRefusal(ignoredKeys)).toBe(
      refusal('selfImprovement.selftst', 'start a self-improve run')
    );
    expect(unknownKeysRefusal(ignoredKeys)).toBeNull();
  });

  it.each(['lnad', 'prr', 'reveiw'])('only warn on a top-level %s at load', (key) => {
    writeCommitted({ [key]: { anything: true } });
    const { warnings, ignoredKeys } = loadConfig(roots(), {});
    expect(warnings).toContain(`flow does not know "${key}" and ignored it`);
    expect(unknownKeysRefusal(ignoredKeys)).toBe(
      `this flow does not know ${key}, so it won't arm or open a PR. Update flow, or fix the name if it's misspelled.`
    );
  });

  it('never refuse an arm on a top-level // note', () => {
    expect(unknownKeysRefusal([['//']])).toBeNull();
  });
});

describe('a preArm entry that mixes the two kinds', () => {
  // Zod takes the only branch that does not abort: with no `wait`, the
  // workflow branch aborts, so the entry is a run check and `workflow` is
  // dropped (and, being in land, refuses the arm and the open).
  it('read a run entry with a stray workflow as a run check, warning', () => {
    writeCommitted({
      land: { preArm: [{ paths: ['src/**'], run: 'npm test', workflow: 'x.yml' }] },
    });
    const { config, warnings, ignoredKeys } = loadConfig(roots(), {});
    expect(config.land.preArm).toEqual([{ paths: ['src/**'], run: 'npm test', timeout: 30 }]);
    expect(warnings).toContain('flow does not know "land.preArm.0.workflow" and ignored it');
    expect(unknownKeysRefusal(ignoredKeys)).not.toBeNull();
  });

  it('refuse an entry that is whole as both kinds, dropping nothing', () => {
    writeCommitted({
      land: {
        preArm: [{ paths: ['src/**'], run: 'npm test', wait: 'workflow', workflow: 'x.yml' }],
      },
    });
    const error = thrown(() => loadConfig(roots(), {}));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toContain('land.preArm.0');
  });
});
