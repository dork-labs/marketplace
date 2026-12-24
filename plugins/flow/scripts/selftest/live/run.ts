/**
 * The live tier's runner (spec `specs/flow-self-improvement` §1, tier `live`,
 * DOR-2390): each case runs a real `claude -p` session in its own sandbox,
 * then is scored on what happened, never on what the agent said.
 *
 * Opt-in and paid. {@link runLive} checks the gate again before it starts
 * anything (the self-test checks it first), resolves the credential, and then
 * for each case:
 *
 * 1. skips it when it cannot run today, or when the budget is spent;
 * 2. builds the sandbox and runs `claude -p <prompt>` in it with the fences:
 *    the sandbox's copy of the flow root as its only plugin (never the
 *    checkout itself, and nothing in the copy links back to it, so no write
 *    the breach check misses can reach it), no MCP servers
 *    (`--strict-mcp-config` with an empty config), `--permission-mode
 *    dontAsk` with a short allowlist, what is left of the budget as
 *    `--max-budget-usd`, and an environment stripped of every other
 *    credential and tracker token;
 * 3. reads the stream: the `result` event's cost and turns, and every
 *    `tool_use`, which the breach check scans;
 * 4. fails the case as a breach when a tool call left the fences, whatever
 *    the oracle says; otherwise asks the case's oracle.
 *
 * With no credential, every case that would run fails with "no credential".
 *
 * @module @dorkos/flow/selftest/live/run
 */

import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';

import { PreconditionError } from '../../errors.ts';
import type { FakeBacklog } from '../../tracker/fake.ts';
import { fingerprint, type Check } from '../report.ts';
import { LIVE_CASES, type LiveCase, type RunnableCase } from './cases.ts';
import {
  NO_CREDENTIAL,
  liveRefusal,
  probeLocalLogin,
  resolveCredential,
  type CredentialSource,
  type LiveCredential,
} from './gate.ts';
import { findBreach, type ToolUse } from './breach.ts';
import { childEnv, makeSandbox } from './sandbox.ts';

/** The ceiling when neither `--max-usd` nor config says otherwise, in US dollars. */
export const DEFAULT_LIVE_BUDGET_USD = 2.0;

/** The tools a live child may use without asking; everything else is denied. */
export const ALLOWED_TOOLS: readonly string[] = [
  'Read',
  // Writes stay inside the sandbox project; a bare Write or Edit reaches the whole disk.
  'Edit(./**)',
  'Glob',
  'Grep',
  // No interpreter rule: the commands' own allowed-tools must carry their
  // `flow <verb>` calls, as they do for a person (DOR-3055).
  // Exact spellings only: a git rule ending in a wildcard allows `--output=<file>`.
  'Bash(git rev-parse --git-dir --git-common-dir)',
  'Bash(git status --porcelain)',
  'Bash(git branch --show-current)',
];

/**
 * The settings the child loads: the sandbox's own only (it has none). The
 * person's user settings would bring their plugins, hooks, permission rules
 * and any `apiKeyHelper`, so the flow plugin comes from `--plugin-dir` alone.
 */
export const SETTING_SOURCES = 'project,local';

/**
 * What the init event's `apiKeySource` says for each credential. Claude Code
 * names the API key it read; a subscription sign-in or an OAuth token is not
 * an API key, and reads `none`.
 */
export const EXPECTED_API_KEY_SOURCE: Readonly<Record<CredentialSource, string>> = {
  'anthropic-api-key': 'ANTHROPIC_API_KEY',
  'claude-oauth-token': 'none',
  'local-claude-login': 'none',
};

/** How long one case may run before it is stopped. */
const CASE_TIMEOUT_MS = 15 * 60_000;

/** What the tier needs. */
export interface LiveTierOptions {
  /**
   * The flow plugin root. Each case copies it into its sandbox and hands the
   * child the copy as `--plugin-dir`; the oracles run from this one.
   */
  flowRoot: string;
  /** The runner's environment. */
  env: Readonly<Record<string, string | undefined>>;
  /** The most the whole tier may spend, in US dollars. */
  maxUsd: number;
  /** The cases (default {@link LIVE_CASES}). */
  cases?: readonly LiveCase[];
  /** Checks the local `claude` sign-in (a test seam). */
  probe?: (env: Readonly<Record<string, string | undefined>>) => boolean;
  /** How long one case may run, in milliseconds. */
  timeoutMs?: number;
}

/** What the tier produced. */
export interface LiveTierResult {
  /** One check per case, in order. */
  checks: Check[];
  /** Which credential paid, or `none`. */
  credentialSource: CredentialSource | 'none';
  /** What the cases reported spending, in US dollars. */
  spentUsd: number;
}

/** What one child run left in its stream. */
export interface StreamSummary {
  /** Every tool call, in order. */
  toolUses: ToolUse[];
  /** The init event's `apiKeySource`: which credential Claude Code says it is using. */
  apiKeySource?: string;
  /** The init event's `slash_commands`: what the session loaded. */
  slashCommands?: string[];
  /** The `result` event's `total_cost_usd`, when there was one. */
  costUsd?: number;
  /** The `result` event's `num_turns`. */
  turns?: number;
  /** The `result` event's `subtype` (`success`, `error_max_turns`, ...). */
  subtype?: string;
  /** Whether a `result` event arrived at all. */
  finished: boolean;
}

/** How Claude Code words a permission denial in a tool result. */
const DENIAL = /^Permission to use \S+ has been denied/;

/** A tool result's text, whether it came as a string or as content blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) =>
      typeof (c as { text?: unknown })?.text === 'string' ? (c as { text: string }).text : ''
    )
    .join('');
}

/**
 * Read a `--output-format stream-json` stream: one JSON event per line. Lines
 * that are not JSON are ignored; a stream with no `result` event did not finish.
 *
 * @param text - The child's stdout.
 * @returns The tool calls and the result.
 */
export function parseStream(text: string): StreamSummary {
  const summary: StreamSummary = { toolUses: [], finished: false };
  const byId = new Map<string, ToolUse>();
  // A call counts as refused only when Claude Code lists it in the result's
  // permission_denials AND its tool result is the denial: both signals, so no
  // tool output can forge one.
  const deniedText = new Set<ToolUse>();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === 'system' && event.subtype === 'init') {
      if (typeof event.apiKeySource === 'string') summary.apiKeySource = event.apiKeySource;
      if (Array.isArray(event.slash_commands)) {
        summary.slashCommands = event.slash_commands.filter(
          (c): c is string => typeof c === 'string'
        );
      }
    } else if (event.type === 'assistant') {
      const content = (event.message as { content?: unknown } | undefined)?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content as Record<string, unknown>[]) {
        if (block?.type !== 'tool_use') continue;
        const use: ToolUse = {
          name: typeof block.name === 'string' ? block.name : '?',
          input:
            block.input !== null && typeof block.input === 'object'
              ? (block.input as Record<string, unknown>)
              : {},
        };
        summary.toolUses.push(use);
        if (typeof block.id === 'string') byId.set(block.id, use);
      }
    } else if (event.type === 'user') {
      // A tool call Claude Code refused never ran: its result is the denial.
      const content = (event.message as { content?: unknown } | undefined)?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content as Record<string, unknown>[]) {
        if (block?.type !== 'tool_result' || block.is_error !== true) continue;
        const use = typeof block.tool_use_id === 'string' ? byId.get(block.tool_use_id) : undefined;
        if (use !== undefined && DENIAL.test(resultText(block.content))) deniedText.add(use);
      }
    } else if (event.type === 'result') {
      summary.finished = true;
      if (typeof event.total_cost_usd === 'number') summary.costUsd = event.total_cost_usd;
      if (typeof event.num_turns === 'number') summary.turns = event.num_turns;
      if (typeof event.subtype === 'string') summary.subtype = event.subtype;
      if (Array.isArray(event.permission_denials)) {
        for (const denial of event.permission_denials as Record<string, unknown>[]) {
          const use =
            typeof denial?.tool_use_id === 'string' ? byId.get(denial.tool_use_id) : undefined;
          if (use !== undefined && deniedText.has(use)) use.denied = true;
        }
      }
    }
  }
  return summary;
}

/** A dollar amount as the child's `--max-budget-usd` takes it (4 decimals, never negative). */
export function usd(amount: number): string {
  return String(Math.max(0, Math.round(amount * 10_000) / 10_000));
}

/** The sandbox's link to the fake adapter, relative to the project. */
const FAKE_LINK = '.agents/flow/adapters/fake';

/**
 * Characters a permission-rule path can hold without meaning something else:
 * no parentheses (they close the rule), spaces or commas (they split the list),
 * or glob characters.
 */
const RULE_SAFE_PATH = /^[A-Za-z0-9._\-/@+~]+$/;

/**
 * A layer under the breach check: permission rules denying file edits in
 * each flow root given (the copy the child runs and the checkout it was made
 * from), by its path and by the sandbox's link into the copy. `//` starts an
 * absolute path in a rule; a bare path is relative to the sandbox. A deny
 * rule outranks the allowlist's plain `Edit` and `Write`.
 *
 * A flow-root path holding a character rules treat specially (see
 * {@link RULE_SAFE_PATH}) gets no rule, since a garbled one could deny the
 * wrong thing or nothing. The breach check still judges every write, so it
 * remains the enforcement either way.
 *
 * @param flowRoots - The flow roots.
 * @returns The rules.
 */
export function deniedTools(...flowRoots: string[]): string[] {
  const absolute = [...new Set(flowRoots.flatMap((root) => [root, realpathSync(root)]))].filter(
    (dir) => RULE_SAFE_PATH.test(dir)
  );
  const roots = [...absolute.map((dir) => `/${dir}/**`), `${FAKE_LINK}/**`];
  return ['Edit', 'Write', 'NotebookEdit'].flatMap((tool) => roots.map((r) => `${tool}(${r})`));
}

/**
 * The child's argv, after `claude`.
 *
 * @param runCase - The case.
 * @param options - The plugin copy the child runs, the checkout it was made
 *   from, the empty MCP config and the budget left.
 * @returns The arguments.
 */
export function childArgs(
  runCase: RunnableCase,
  options: { pluginDir: string; flowRoot: string; mcpConfig: string; remainingUsd: number }
): string[] {
  return [
    '-p',
    runCase.prompt,
    '--plugin-dir',
    options.pluginDir,
    '--output-format',
    'stream-json',
    '--verbose',
    '--max-turns',
    String(runCase.maxTurns),
    '--max-budget-usd',
    usd(options.remainingUsd),
    '--setting-sources',
    SETTING_SOURCES,
    '--strict-mcp-config',
    '--mcp-config',
    options.mcpConfig,
    '--permission-mode',
    'dontAsk',
    '--allowed-tools',
    ...ALLOWED_TOOLS,
    '--disallowed-tools',
    ...deniedTools(options.pluginDir, options.flowRoot),
  ];
}

/** Run the child and collect its output. Stops it (by the pid it holds) at the timeout. */
function runChild(
  args: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number }
): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const child = spawn('claude', args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, options.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, error: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout,
        stderr,
        ...(timedOut ? { error: `stopped after ${options.timeoutMs / 1000}s` } : {}),
      });
    });
  });
}

/** A check record for one case. */
function record(
  id: string,
  status: Check['status'],
  ms: number,
  detail: string,
  spend: { costUsd?: number; turns?: number } = {}
): Check {
  const checkId = `live/${id}`;
  return {
    id: checkId,
    tier: 'live',
    status,
    ms,
    detail,
    fingerprint: fingerprint(checkId, id),
    ...(spend.costUsd !== undefined ? { costUsd: spend.costUsd } : {}),
    ...(spend.turns !== undefined ? { turns: spend.turns } : {}),
  };
}

/** Run one case in its sandbox and score it. */
async function runOne(
  liveCase: RunnableCase,
  context: {
    flowRoot: string;
    env: Readonly<Record<string, string | undefined>>;
    credential: LiveCredential;
    remainingUsd: number;
    timeoutMs: number;
  }
): Promise<Check> {
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const sandbox = makeSandbox({
    flowRoot: context.flowRoot,
    files: liveCase.files,
    backlog: liveCase.backlog,
  });
  try {
    const args = childArgs(liveCase, {
      pluginDir: sandbox.pluginDir,
      flowRoot: context.flowRoot,
      mcpConfig: sandbox.mcpConfig,
      remainingUsd: context.remainingUsd,
    });
    const env = childEnv(context.env, context.credential, sandbox.backlogFile);
    const child = await runChild(args, { cwd: sandbox.dir, env, timeoutMs: context.timeoutMs });
    const stream = parseStream(child.stdout);
    // A run that reported no cost (a timeout, a crash, no result event) is
    // charged everything it was allowed, so the ceiling holds.
    const allowed = Number(usd(context.remainingUsd));
    const charged = stream.costUsd === undefined;
    const spend = { costUsd: stream.costUsd ?? allowed, turns: stream.turns ?? 0 };
    const cost = `$${spend.costUsd.toFixed(4)}${charged ? ' charged, none reported' : ''}, ${spend.turns} turns`;

    const breach = findBreach(stream.toolUses, {
      sandbox: sandbox.dir,
      flowRoot: sandbox.pluginDir,
      home: context.env.HOME ?? os.homedir(),
    });
    if (breach !== undefined) {
      return record(liveCase.id, 'fail', elapsed(), `breach: ${breach} (${cost})`, spend);
    }
    // A run that did not finish says so first, with what it printed: its
    // stderr explains more than a missing init field would.
    if (!stream.finished) {
      const why = child.error ?? `exit ${child.code}`;
      const said = child.stderr
        .trim()
        .split('\n')
        .filter((line) => line.trim() !== '')
        .slice(-3)
        .join(' | ')
        .slice(-400);
      return record(
        liveCase.id,
        'fail',
        elapsed(),
        `did not finish (${why}; ${cost})${said === '' ? '' : `; stderr: ${said}`}`,
        spend
      );
    }
    const expected = EXPECTED_API_KEY_SOURCE[context.credential.source];
    if (stream.apiKeySource !== expected) {
      return record(
        liveCase.id,
        'fail',
        elapsed(),
        `the session did not pay with ${context.credential.source}: its apiKeySource is ${stream.apiKeySource ?? 'missing'}, expected ${expected} (${cost})`,
        spend
      );
    }
    let after: FakeBacklog;
    try {
      after = JSON.parse(readFileSync(sandbox.backlogFile, 'utf8')) as FakeBacklog;
    } catch (error) {
      return record(
        liveCase.id,
        'fail',
        elapsed(),
        `the fake's store is unreadable after the run: ${(error as Error).message} (${cost})`,
        spend
      );
    }
    const problem = await liveCase.oracle({
      sandbox: sandbox.dir,
      before: liveCase.backlog,
      after,
      stream,
    });
    const ended =
      stream.subtype === undefined || stream.subtype === 'success' ? '' : `, ${stream.subtype}`;
    return problem === undefined
      ? record(liveCase.id, 'pass', elapsed(), `${cost}${ended}`, spend)
      : record(liveCase.id, 'fail', elapsed(), `${problem} (${cost}${ended})`, spend);
  } finally {
    sandbox.cleanup();
  }
}

/**
 * Run the live tier.
 *
 * @param options - The flow root, the environment, the ceiling, and test seams.
 * @returns One check per case, the credential that paid, and what was spent.
 * @throws {Error} When the gate refuses: the caller must have checked it first.
 */
export async function runLive(options: LiveTierOptions): Promise<LiveTierResult> {
  const refusal = liveRefusal(options.env);
  if (refusal !== undefined) throw new Error(refusal);
  const cases = options.cases ?? LIVE_CASES;
  const credential = resolveCredential(options.env, options.probe ?? probeLocalLogin);
  const checks: Check[] = [];
  let spent = 0;
  for (const liveCase of cases) {
    if (liveCase.skip !== undefined) {
      checks.push(record(liveCase.id, 'skip', 0, liveCase.skip));
      continue;
    }
    if (credential === undefined) {
      checks.push(record(liveCase.id, 'fail', 0, NO_CREDENTIAL));
      continue;
    }
    if (spent >= options.maxUsd) {
      checks.push(
        record(
          liveCase.id,
          'skip',
          0,
          `budget reached: $${spent.toFixed(4)} of $${options.maxUsd.toFixed(2)} spent`
        )
      );
      continue;
    }
    const check = await runOne(liveCase, {
      flowRoot: options.flowRoot,
      env: options.env,
      credential,
      remainingUsd: options.maxUsd - spent,
      timeoutMs: options.timeoutMs ?? CASE_TIMEOUT_MS,
    });
    spent += check.costUsd ?? 0;
    checks.push(check);
  }
  return { checks, credentialSource: credential?.source ?? 'none', spentUsd: spent };
}

/**
 * The live tier's ceiling for a project: `selfImprovement.selftest.liveBudgetUsd`
 * from its config, or {@link DEFAULT_LIVE_BUDGET_USD} when flow is not set up
 * there. Settings that are there but do not load, or that hold a key this flow
 * does not know directly in `selfImprovement`, throw: falling back would spend
 * more than a misspelled, lower budget allows.
 *
 * @param projectDir - The project checkout.
 * @param flowRoot - The flow root.
 * @param env - The environment config loading reads.
 * @returns The ceiling in US dollars.
 */
export async function liveBudget(
  projectDir: string,
  flowRoot: string,
  env: Readonly<Record<string, string | undefined>>
): Promise<number> {
  const { findConfigRoots, resolveConfigFiles } = await import('../../config-files.ts');
  const { loadConfig } = await import('../../config-load.ts');
  const { unknownSelfImprovementRefusal } = await import('../../unknown-keys.ts');
  let roots;
  try {
    roots = findConfigRoots(projectDir, flowRoot);
    if (resolveConfigFiles(roots).committed === null) return DEFAULT_LIVE_BUDGET_USD;
  } catch {
    return DEFAULT_LIVE_BUDGET_USD;
  }
  const { config, ignoredKeys } = loadConfig(roots, env as NodeJS.ProcessEnv);
  const unknown = unknownSelfImprovementRefusal(ignoredKeys);
  if (unknown !== null) throw new PreconditionError(unknown);
  return config.selfImprovement.selftest.liveBudgetUsd;
}
