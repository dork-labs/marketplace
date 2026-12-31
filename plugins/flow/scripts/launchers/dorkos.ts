/**
 * The DorkOS launcher (spec `flow-handoff-dispatch` §2.5): each session is a
 * DorkOS session, started over DorkOS's own API.
 *
 * - **probe:** `GET /api/health` answers 2xx within 3 s.
 * - **start:** the `session_start` MCP tool when `/mcp` lists it and flow has a
 *   token (DorkOS mints the id and applies its guards, launch cap and permission
 *   clamp; a refusal is final, never retried another way); otherwise
 *   `POST /api/sessions/<id>/messages`. Either way, `GET /api/sessions/<id>`
 *   then proves the session exists, names its canonical id, runs on the
 *   requested runtime (else `wrong-runtime`), and shows the account it bills.
 * - **runtimes:** claude-code, codex, opencode and doe. Dork (doe) requires
 *   session_start over MCP with an explicitly requested bypassPermissions mode,
 *   and host-managed billing (no named account). Never use the messages route
 *   to start Dork: it cannot carry the launch permission mode.
 *   Vendor runtimes: `runtime` rides to `session_start` and the route
 *   body. DorkOS supports accounts for claude-code only today, so for codex and
 *   opencode an account is sent only when it is a registered, non-default one;
 *   the `default` account is omitted and DorkOS runs its own default login
 *   (the same machine-wide `default`, spec `flow-cli-core` §1.1a rev 6d).
 *   A non-default codex or opencode account must still be reported back on the
 *   session (`account`), and fails closed as `wrong-account` until DorkOS does.
 * - **send:** `POST /api/sessions/<id>/messages` (DorkOS queues while a turn runs).
 * - **state:** the session's `status` (DorkOS with account-fleet support), else
 *   `unknown`; a session the DorkOS that started it (`dorkosUrl` on the
 *   handle) answers 404 for is `unknown` with `gone`.
 * - **stop:** nothing; the session stays in DorkOS for the person (`left-idle`).
 *
 * The `/mcp` endpoint is DorkOS's stateless Streamable HTTP transport: one
 * JSON-RPC request per POST, no `initialize` and no session header, an `Accept`
 * naming both `application/json` and `text/event-stream`, and the reply as
 * either a JSON body or a server-sent `message` event.
 *
 * The token (`DORKOS_MCP_TOKEN`, else `<dorkHome>/mcp-local-token`, the latter
 * only for a loopback base URL) rides only on `/mcp` requests to the configured
 * base URL. It is never printed, logged,
 * stored on the handle, or left in an error message, even one quoting the
 * server's own words. An existing `DORKOS_AGENT_TOKEN` rides as
 * `X-DorkOS-Agent` on MCP and API requests, preserving caller attribution on
 * lookups and follow-ups. Neither credential follows redirects.
 *
 * Every outside effect comes in through {@link DorkosLauncherDeps}, so the
 * contract suite runs it against an in-process fake server.
 *
 * Dependency-free (node builtins and local zero-dependency modules only).
 *
 * @module @dorkos/flow/launchers/dorkos
 */

import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalAccountPath, resolveDorkHome } from '../fleet/accounts.ts';
import { assertLoopback } from '../fleet/sessions.ts';
import {
  DEFAULT_START_TIMEOUT_MS,
  isAmbientAccount,
  pointerLine,
  validateLaunchRequest,
  validateMessageFile,
} from './common.ts';
import { preparedStart, uncertain } from './prepared-start.ts';
import { requireSupported, supportFor } from './support.ts';
import {
  DEFAULT_ACCOUNT_ID,
  LaunchError,
  type LaunchAccount,
  type LaunchRequest,
  type Launcher,
  type ProbeResult,
  type SendOptions,
  type SendResult,
  type SessionHandle,
  type SessionState,
  type StopResult,
} from './types.ts';

/** What a 401 or 403 on the HTTP API means, and what to do about it. */
export const DORKOS_AUTH_MESSAGE =
  'DorkOS refused API access. This launcher cannot supply a person’s sign-in; an MCP token does not authorize the HTTP API.';

/** The file DorkOS writes its per-instance MCP token to, under `<dorkHome>`. */
export const MCP_TOKEN_FILE = 'mcp-local-token';

/** The `state` reason for a DorkOS whose sessions carry no `status`. */
const NO_STATUS_REASON = 'this DorkOS does not report session status';

/** How long the probe waits for `/api/health`. */
const PROBE_TIMEOUT_MS = 3_000;

/** How long any other single request may take. */
const REQUEST_TIMEOUT_MS = 30_000;

/** DorkOS routes a session only by UUID. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The lifecycle values that mean a turn is still running (`blocked`: waiting on the operator mid-turn). */
const BUSY_LIFECYCLES = new Set(['streaming', 'blocked', 'running']);

/** Everything the DorkOS launcher touches outside its own memory. */
export interface DorkosLauncherDeps {
  /** The HTTP client (the global `fetch`). */
  fetch: typeof fetch;
  /** The supervisor's environment (`DORKOS_URL`, `DORKOS_PORT`, `DORKOS_MCP_TOKEN`, `DORKOS_AGENT_TOKEN`, `DORK_HOME`). */
  env: Readonly<Record<string, string | undefined>>;
  /** The OS home folder, for the default `<dorkHome>`. */
  osHome: string;
  /** The clock, in epoch milliseconds. */
  now: () => number;
  /** Waits. */
  sleep: (ms: number) => Promise<void>;
  /** How long `start` waits for the session to show up. Default 90 s. */
  startTimeoutMs?: number;
  /** How often `start` looks. Default 1 s. */
  pollMs?: number;
}

/**
 * The real dependencies: the global `fetch`, the process environment and clock.
 *
 * @returns Deps for {@link createDorkosLauncher}.
 */
export function realDorkosLauncherDeps(): DorkosLauncherDeps {
  return {
    fetch: globalThis.fetch,
    env: process.env,
    osHome: os.homedir(),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** Agent identity belongs only to the exact local HTTP listener that minted it. */
function turnOrigin(env: DorkosLauncherDeps['env']): string | undefined {
  try {
    const raw = env.DORKOS_API_URL?.trim().replace(/\/$/, '');
    if (!raw) return;
    const url = new URL(raw);
    assertLoopback(raw);
    const port = env.DORKOS_PORT?.trim();
    if (url.origin === raw && url.protocol === 'http:' && url.port && (!port || url.port === port))
      return raw;
  } catch {
    // A malformed origin grants nothing.
  }
}

/**
 * DorkOS's base URL: `DORKOS_URL`, else the matching turn server, else `http://localhost:<DORKOS_PORT or 4242>` (DorkOS binds `localhost`, which is `::1` on many machines, so `127.0.0.1` would miss it).
 *
 * @param env - The supervisor's environment.
 * @returns The base URL, without a trailing slash.
 */
export function dorkosBaseUrl(env: Readonly<Record<string, string | undefined>>): string {
  const explicit = env.DORKOS_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const turn = turnOrigin(env);
  if (turn) return turn;
  const port = env.DORKOS_PORT?.trim() || '4242';
  return `http://localhost:${port}`;
}

/**
 * The one line of context DorkOS keeps with a session flow started. It carries
 * the id flow minted, so a person (or a restarted supervisor) can find a session
 * whose id DorkOS minted instead (spec §4.3 "Adopt before releasing").
 *
 * @param req - The launch request.
 * @returns The seed-context line.
 */
export function seedContextLine(
  req: Pick<LaunchRequest, 'role' | 'identifier' | 'sessionId'>
): string {
  return `flow started this session as the ${req.role} for ${req.identifier} (flow id ${req.sessionId}).`;
}

/** A parsed HTTP reply: its status and body (JSON when it parsed, else the text). */
interface Reply {
  status: number;
  body: unknown;
}

/** Whether a value is a plain object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The server's own words from an error body: `error`, `message`, a JSON-RPC error, or the text. */
function serverMessage(body: unknown): string {
  if (typeof body === 'string') return body.trim().slice(0, 300);
  if (isObject(body)) {
    if (typeof body.error === 'string') return body.error;
    if (isObject(body.error) && typeof body.error.message === 'string') return body.error.message;
    if (typeof body.message === 'string') return body.message;
  }
  return 'no message';
}

/**
 * Pull the JSON-RPC message with `id` out of a Streamable HTTP reply: a JSON
 * body, or a server-sent event stream of `message` events.
 */
function rpcMessage(text: string, contentType: string, id: number): unknown {
  if (!contentType.includes('text/event-stream')) {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data === '') continue;
    try {
      const message: unknown = JSON.parse(data);
      if (isObject(message) && message.id === id) return message;
    } catch {
      // Not a JSON event; keep looking.
    }
  }
  return undefined;
}

/** The text of an MCP tool result's content blocks. */
function contentText(result: Record<string, unknown>): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  return blocks
    .map((block) => (isObject(block) && typeof block.text === 'string' ? block.text : ''))
    .filter((text) => text !== '')
    .join(' ')
    .trim();
}

/** The `sessionId` a successful `session_start` result carries, if any. */
function mintedSessionId(result: Record<string, unknown>): string | null {
  if (
    isObject(result.structuredContent) &&
    typeof result.structuredContent.sessionId === 'string'
  ) {
    return result.structuredContent.sessionId;
  }
  try {
    const parsed: unknown = JSON.parse(contentText(result));
    if (isObject(parsed) && typeof parsed.sessionId === 'string') return parsed.sessionId;
  } catch {
    // Not JSON.
  }
  return null;
}

/**
 * The account id DorkOS is sent, or `undefined` to omit it. A standalone
 * `default` is never sent: DorkOS resolves its own default the same
 * machine-wide way (spec §1.1a) and has no registry row by that id, so sending
 * it only earns an "unregistered id" warning. An aliased default arrives here
 * under its registered row's id and is sent. Beyond that, claude-code sends any
 * account that is not the ambient one; codex and opencode send only registered
 * accounts (DorkOS has accounts for claude-code only).
 */
function sentAccount(req: LaunchRequest): string | undefined {
  const account = req.account;
  if (account === null || account.id === DEFAULT_ACCOUNT_ID) return undefined;
  if (req.runtime === 'claude-code') return isAmbientAccount(account) ? undefined : account.id;
  return account.id;
}

/**
 * What DorkOS must report as the session's `account` for a sent account: its
 * path (made absolute), else for a path-less opencode account its provider,
 * else its id.
 */
function expectedAccount(account: LaunchAccount): string {
  if (account.path !== null) return canonicalAccountPath(account.path, os.homedir());
  return account.provider ?? account.id;
}

/**
 * Whether a reported `account` is the expected one. Paths compare canonically
 * (spec §1.1a rule 5: `~`, trailing separators and symlinks), so a DorkOS that
 * reports the real folder behind a symlinked `~/.claude` still matches.
 */
function sameAccount(reported: string, expected: string): boolean {
  return path.isAbsolute(reported)
    ? canonicalAccountPath(reported, os.homedir()) === expected
    : reported === expected;
}

/** How the MCP path went: started, or not usable so the route is taken (a final no throws). */
type McpOutcome = { kind: 'started'; sessionId: string } | { kind: 'use-route' };

/**
 * Create the DorkOS launcher.
 *
 * @param deps - HTTP, clock and environment access (see {@link realDorkosLauncherDeps}).
 * @returns The launcher.
 */
export function createDorkosLauncher(deps: DorkosLauncherDeps): Launcher {
  const base = dorkosBaseUrl(deps.env);
  const timeoutMs = deps.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? 1_000;
  let rpcId = 0;

  /**
   * The MCP token, read fresh each start: `DORKOS_MCP_TOKEN`, else DorkOS's
   * token file. `null` when neither is there.
   *
   * The file token is this machine's own instance credential, so it goes only
   * to a DorkOS on loopback (127.0.0.1, ::1, localhost). A remote `DORKOS_URL`
   * with no explicit token gets none: the start skips MCP and takes the route.
   * An explicit `DORKOS_MCP_TOKEN` is the person's own choice and may go anywhere.
   */
  function readToken(kind: 'mcp' | 'api' = 'mcp'): string | null {
    const fromEnv = (kind === 'api' ? deps.env.DORKOS_API_KEY : deps.env.DORKOS_MCP_TOKEN)?.trim();
    if (fromEnv) return fromEnv;
    try {
      assertLoopback(base);
    } catch {
      return null;
    }
    const dorkHome = resolveDorkHome({ ...deps.env }, deps.osHome);
    try {
      const fromFile = readFileSync(
        path.join(dorkHome, kind === 'api' ? 'api-key' : MCP_TOKEN_FILE),
        'utf8'
      ).trim();
      return fromFile === '' ? null : fromFile;
    } catch {
      return null;
    }
  }

  /** Remove both transport and identity credentials from text bound for a person. */
  function redact(text: string, token: string | null = readToken()): string {
    for (const secret of [
      token,
      deps.env.DORKOS_MCP_TOKEN?.trim(),
      deps.env.DORKOS_AGENT_TOKEN?.trim(),
    ]) {
      if (secret) text = text.split(secret).join('[token]');
    }
    return text;
  }

  /** One HTTP request to DorkOS. Throws `unavailable` when DorkOS does not answer at all. */
  async function request(
    method: 'GET' | 'POST' | 'PATCH',
    route: string,
    init: { body?: unknown; headers?: Record<string, string>; timeout?: number } = {}
  ): Promise<Reply & { text: string; contentType: string }> {
    let response: Response;
    try {
      response = await deps.fetch(`${base}${route}`, {
        method,
        // A custom identity header otherwise follows cross-origin redirects.
        // Every credential stays at the configured server, including lookups.
        redirect: 'manual',
        headers: {
          ...(deps.env.DORKOS_AGENT_TOKEN?.trim() &&
          (!deps.env.DORKOS_API_URL || turnOrigin(deps.env) === base)
            ? { 'x-dorkos-agent': deps.env.DORKOS_AGENT_TOKEN.trim() }
            : {}),
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...init.headers,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(init.timeout ?? REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new LaunchError('unavailable', `DorkOS is not answering at ${base}.`);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new LaunchError(
        'unavailable',
        'DorkOS redirected the request; credentials were not forwarded.'
      );
    }
    if (init.headers?.['x-dorkos-agent'] && !response.ok) {
      // Managed requests must never echo secrets from an error response.
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, body: null, text: '', contentType: '' };
    }
    const text = await response.text().catch(() => '');
    const contentType = response.headers.get('content-type') ?? '';
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON; keep the text.
    }
    return { status: response.status, body, text, contentType };
  }

  /** Throw the error the spec gives a failed HTTP API reply. */
  function apiFailure(reply: Reply, what: string): never {
    // A 403 that names its own reason is a policy refusal, not sign-in: DorkOS
    // answers `OUTSIDE_BOUNDARY` for a session whose folder is outside the
    // directories it serves (found in the live proof, 2026-09-27). Say that.
    const code =
      typeof reply.body === 'object' && reply.body !== null
        ? (reply.body as { code?: unknown }).code
        : undefined;
    if (reply.status === 403 && typeof code === 'string' && !/AUTH|LOGIN|TOKEN/i.test(code)) {
      throw new LaunchError(
        'refused',
        redact(`DorkOS refused ${what} (${code}): ${serverMessage(reply.body)}`)
      );
    }
    if (reply.status === 401 || reply.status === 403) {
      throw new LaunchError('auth', DORKOS_AUTH_MESSAGE);
    }
    throw new LaunchError(
      'unavailable',
      redact(`DorkOS answered ${reply.status} to ${what}: ${serverMessage(reply.body)}`)
    );
  }

  /** One JSON-RPC call on `/mcp` with the token. */
  async function rpc(
    token: string,
    method: string,
    params: Record<string, unknown>
  ): Promise<{ status: number; message: unknown; body: unknown }> {
    rpcId += 1;
    const id = rpcId;
    const reply = await request('POST', '/mcp', {
      body: { jsonrpc: '2.0', id, method, params },
      headers: {
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
    });
    const message =
      reply.status >= 200 && reply.status < 300
        ? rpcMessage(reply.text, reply.contentType, id)
        : undefined;
    return { status: reply.status, message, body: reply.body };
  }

  /**
   * Start through `session_start` when DorkOS offers it. Anything short of the
   * tool being available (no token, no `/mcp`, no such tool) means the route.
   * Authentication and policy refusals, during discovery or call, are final.
   */
  async function startOverMcp(req: LaunchRequest, token: string | null): Promise<McpOutcome> {
    if (token === null) return { kind: 'use-route' };
    const listed = await rpc(token, 'tools/list', {});
    if (listed.status === 404 || listed.status === 405) return { kind: 'use-route' };
    if (listed.status < 200 || listed.status >= 300) {
      throw new LaunchError(
        listed.status === 401 ? 'auth' : 'refused',
        redact(
          `DorkOS refused MCP discovery (${listed.status}): ${serverMessage(listed.body)}`,
          token
        )
      );
    }
    if (isObject(listed.message) && isObject(listed.message.error)) {
      throw new LaunchError(
        'refused',
        redact(`DorkOS refused MCP discovery: ${serverMessage(listed.message)}`, token)
      );
    }
    if (
      !isObject(listed.message) ||
      !isObject(listed.message.result) ||
      !Array.isArray(listed.message.result.tools)
    ) {
      throw new LaunchError('unavailable', 'DorkOS gave MCP discovery no readable tool list.');
    }
    const tools = Array.isArray(listed.message.result.tools) ? listed.message.result.tools : [];
    if (!tools.some((tool) => isObject(tool) && tool.name === 'session_start')) {
      return { kind: 'use-route' };
    }

    const args = startArgs(req);
    const called = await rpc(token, 'tools/call', { name: 'session_start', arguments: args });
    if (called.status < 200 || called.status >= 300) {
      throw new LaunchError(
        called.status === 401 ? 'auth' : 'refused',
        redact(
          `DorkOS answered ${called.status} to session_start: ${serverMessage(called.body)}`,
          token
        )
      );
    }
    const message = called.message;
    if (!isObject(message)) {
      throw new LaunchError('refused', 'DorkOS gave session_start no readable answer.');
    }
    if (isObject(message.error)) {
      throw new LaunchError(
        'refused',
        redact(`DorkOS refused to start the session: ${serverMessage(message)}`, token)
      );
    }
    const result = isObject(message.result) ? message.result : {};
    if (result.isError === true) {
      const words = contentText(result) || 'no reason given';
      throw new LaunchError(
        'refused',
        redact(`DorkOS refused to start the session: ${words}`, token)
      );
    }
    const sessionId = mintedSessionId(result);
    if (sessionId === null) {
      throw new LaunchError('not-started', 'session_start answered without a session id.');
    }
    return { kind: 'started', sessionId };
  }

  function startArgs(req: LaunchRequest) {
    return {
      prompt: pointerLine(req.promptFile),
      cwd: req.cwd,
      ...(sentAccount(req) === undefined ? {} : { account: sentAccount(req) }),
      runtime: req.runtime,
      ...(req.model === undefined ? {} : { model: req.model }),
      permissionMode: req.permissionMode,
      seedContext: seedContextLine(req),
    };
  }

  /** Use the CLI's API key convention and this caller's existing agent identity. */
  function managedHeaders(): Record<string, string> {
    if (turnOrigin(deps.env) !== base)
      throw new LaunchError('auth', 'Prepared chats require the original DorkOS server.');
    const agent = deps.env.DORKOS_AGENT_TOKEN?.trim();
    const key = readToken('api');
    if (!agent || !key)
      throw new LaunchError('auth', 'Prepared chats require agent and API access.');
    return { authorization: 'Bearer ' + key, 'x-dorkos-agent': agent };
  }

  function sameManagedChat(h: SessionHandle, session: Record<string, unknown> | null) {
    return (
      session?.id === h.sessionId &&
      session.runtime === h.runtime &&
      [h.account, session.account, session.accountId].every(
        (a) => a == null || a === DEFAULT_ACCOUNT_ID
      )
    );
  }

  async function startManaged(req: LaunchRequest): Promise<SessionHandle> {
    if ((req.runtime !== 'codex' && req.runtime !== 'opencode') || sentAccount(req) !== undefined)
      throw new LaunchError('unsupported', 'This runtime or account cannot prepare a chat.');
    if (!req.model?.trim() || (req.runtime === 'opencode' && !/^[^/]+\/.+$/.test(req.model)))
      throw new LaunchError('unsupported', 'Choose a fixed model before preparing this chat.');
    const headers = managedHeaders();
    const handle = await preparedStart(
      req,
      base,
      startArgs(req),
      (route, body) => request(body === undefined ? 'GET' : 'POST', route, { headers, body }),
      deps.now
    );
    // The host accepted input. A failed lookup must not release the pending claim.
    try {
      const deadline = deps.now() + timeoutMs;
      for (;;) {
        const session = await getSession(handle.sessionId, headers);
        if (session) {
          if (!sameManagedChat(handle, session)) uncertain();
          return handle;
        }
        if (req.signal?.aborted || deps.now() >= deadline) break;
        await deps.sleep(pollMs);
      }
    } catch {
      // A lookup failure says nothing about the launch itself.
    }
    uncertain();
  }

  /** Start through the messages route with the id flow minted. */
  async function startOverRoute(req: LaunchRequest): Promise<string> {
    const reply = await request(
      'POST',
      `/api/sessions/${encodeURIComponent(req.sessionId)}/messages`,
      {
        body: {
          content: pointerLine(req.promptFile),
          create: true,
          cwd: req.cwd,
          runtime: req.runtime,
          ...(sentAccount(req) === undefined ? {} : { account: sentAccount(req) }),
          seedContext: seedContextLine(req),
        },
      }
    );
    if (reply.status < 200 || reply.status >= 300) apiFailure(reply, 'the first message');
    return req.sessionId;
  }

  /** `GET /api/sessions/<id>`: the session, or `null` while DorkOS does not know it yet. */
  async function getSession(
    sessionId: string,
    headers?: Record<string, string>
  ): Promise<Record<string, unknown> | null> {
    const reply = await request('GET', `/api/sessions/${encodeURIComponent(sessionId)}`, {
      headers,
    });
    if (reply.status === 404) return null;
    if (reply.status < 200 || reply.status >= 300) apiFailure(reply, 'the session lookup');
    if (headers && !isObject(reply.body))
      throw new LaunchError('refused', 'The host did not identify the managed chat.');
    return isObject(reply.body) ? reply.body : null;
  }

  async function probe(): Promise<ProbeResult> {
    const reason = `DorkOS is not answering at ${base}`;
    try {
      const response = await deps.fetch(`${base}/api/health`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => undefined);
      return response.ok ? { ok: true } : { ok: false, reason };
    } catch {
      return { ok: false, reason };
    }
  }

  async function start(req: LaunchRequest): Promise<SessionHandle> {
    requireSupported('dorkos', req.runtime);
    validateLaunchRequest(req);
    if (req.runtime === 'doe' && req.permissionMode !== 'bypassPermissions') {
      throw new LaunchError(
        'unsupported',
        'Dork (doe) shell steps require an explicitly requested bypassPermissions mode; flow will not raise autonomy.'
      );
    }
    if (!UUID_PATTERN.test(req.sessionId)) {
      throw new LaunchError(
        'bad-request',
        `DorkOS needs a UUID session id, not "${req.sessionId}".`
      );
    }
    if (req.onPrepared) return startManaged(req);
    const probed = await probe();
    if (!probed.ok) throw new LaunchError('unavailable', probed.reason);

    const token = readToken();
    const viaMcp = await startOverMcp(req, token);
    if (req.runtime === 'doe' && viaMcp.kind !== 'started') {
      throw new LaunchError(
        'unsupported',
        'Dork (doe) requires the session_start MCP tool and authorized MCP access to preserve its requested permission mode; no route fallback was used.'
      );
    }
    const launchPath = viaMcp.kind === 'started' ? 'mcp' : 'route';
    const startedId = viaMcp.kind === 'started' ? viaMcp.sessionId : await startOverRoute(req);

    // Prove it: the session exists, its canonical id, its runtime, and the
    // account it bills. DorkOS derives `account` from where the transcript
    // lives, so it can lag the session itself; keep looking until the deadline.
    const sent = sentAccount(req);
    // A standalone Claude Code `default` is not sent (DorkOS resolves its own
    // default), but it has a machine-wide folder, so the session must still be
    // proved to bill that folder: a DorkOS whose own environment points at
    // another account would otherwise spend it unnoticed (spec §1.1a rev 6d).
    const expected =
      req.account === null
        ? null
        : sent !== undefined
          ? expectedAccount(req.account)
          : req.runtime === 'claude-code' && req.account.path !== null
            ? canonicalAccountPath(req.account.path, os.homedir())
            : null;
    const deadline = deps.now() + timeoutMs;
    let seen: Record<string, unknown> | null = null;
    for (;;) {
      const session = await getSession(startedId);
      if (session !== null) {
        seen = session;
        // A DorkOS old enough to omit `runtime` runs Claude Code only.
        const runtime = typeof session.runtime === 'string' ? session.runtime : 'claude-code';
        if (runtime !== req.runtime) {
          throw new LaunchError(
            'wrong-runtime',
            `DorkOS started session ${startedId} on ${runtime} instead of ${req.runtime}; flow left it idle in DorkOS.`
          );
        }
        if (req.runtime === 'doe' && session.permissionMode !== req.permissionMode) {
          throw new LaunchError(
            'refused',
            'DorkOS did not confirm the requested Dork shell permission mode; flow left the session alone without changing it.'
          );
        }
        const reported = typeof session.account === 'string' ? session.account : null;
        if (expected === null || reported !== null) {
          if (expected !== null && !sameAccount(reported ?? '', expected)) {
            throw new LaunchError(
              'wrong-account',
              `DorkOS started the session on ${reported} instead of ${expected}; flow left it idle in DorkOS.`
            );
          }
          return {
            host: 'dorkos',
            runtime: req.runtime,
            sessionId: typeof session.id === 'string' && session.id !== '' ? session.id : startedId,
            account: req.account?.id ?? null,
            cwd: req.cwd,
            launchPath,
            dorkosUrl: base,
            ...(req.runtime === 'doe'
              ? {
                  permissionMode: req.permissionMode,
                  ...(req.model === undefined ? {} : { model: req.model }),
                }
              : {}),
          };
        }
      }
      if (deps.now() >= deadline) break;
      await deps.sleep(pollMs);
    }
    if (seen !== null) {
      throw new LaunchError(
        'wrong-account',
        `DorkOS never said which account session ${startedId} bills, so flow cannot confirm it runs on ${expected}; flow left it idle in DorkOS.`
      );
    }
    throw new LaunchError(
      'not-started',
      `DorkOS did not show session ${startedId} within ${Math.round(timeoutMs / 1000)} s.`
    );
  }

  async function send(
    h: SessionHandle,
    messageFile: string,
    opts: SendOptions = {}
  ): Promise<SendResult> {
    validateMessageFile(messageFile);
    const headers = h.launchPath === 'prepared' ? managedHeaders() : undefined;
    if (headers && h.dorkosUrl !== base)
      throw new LaunchError('refused', 'The chat belongs to a different DorkOS host.');
    if (opts.signal?.aborted) throw new LaunchError('not-started', 'The message was canceled.');
    if (headers && !sameManagedChat(h, await getSession(h.sessionId, headers)))
      throw new LaunchError('refused', 'DorkOS could not confirm the original chat and account.');
    if (h.runtime === 'doe') {
      const session = await getSession(h.sessionId);
      if (
        h.permissionMode !== 'bypassPermissions' ||
        session?.runtime !== 'doe' ||
        session.permissionMode !== h.permissionMode
      ) {
        throw new LaunchError(
          'refused',
          'DorkOS no longer confirms this Dork session at its requested shell permission mode; no follow-up was sent and autonomy was not changed.'
        );
      }
    }
    if (opts.model !== undefined) {
      // The session's model setting, written before the message so the turn
      // runs on it. DorkOS refusing it means this session cannot switch.
      const patched = await request('PATCH', `/api/sessions/${encodeURIComponent(h.sessionId)}`, {
        headers,
        body: { model: opts.model },
      });
      if (patched.status === 401 || patched.status === 403) apiFailure(patched, 'the model change');
      if (patched.status < 200 || patched.status >= 300) {
        throw new LaunchError(
          'unsupported',
          redact(
            `DorkOS would not switch this session to ${opts.model}: ${serverMessage(patched.body)}`
          )
        );
      }
    }
    if (opts.signal?.aborted) throw new LaunchError('not-started', 'The message was canceled.');
    const reply = await request(
      'POST',
      `/api/sessions/${encodeURIComponent(h.sessionId)}/messages`,
      {
        headers,
        body: { content: pointerLine(messageFile) },
      }
    );
    if (reply.status < 200 || reply.status >= 300) apiFailure(reply, 'the message');
    if (
      headers &&
      (reply.status !== 202 ||
        !isObject(reply.body) ||
        reply.body.sessionId !== h.sessionId ||
        typeof reply.body.messageId !== 'string' ||
        !reply.body.messageId.trim())
    )
      uncertain();
    return {
      result: 'delivered',
      handle: opts.model === undefined ? h : { ...h, model: opts.model },
    };
  }

  async function state(h: SessionHandle): Promise<SessionState> {
    let session: Record<string, unknown> | null;
    try {
      if (h.launchPath === 'prepared' && h.dorkosUrl !== base)
        return { kind: 'unknown', reason: 'The chat belongs to a different DorkOS host.' };
      session = await getSession(
        h.sessionId,
        h.launchPath === 'prepared' ? managedHeaders() : undefined
      );
    } catch (error) {
      return {
        kind: 'unknown',
        reason: (error as Error).message,
        ...(h.launchPath === 'prepared' ? { cannotTell: true } : {}),
      };
    }
    if (session !== null && h.launchPath === 'prepared' && !sameManagedChat(h, session))
      return {
        kind: 'unknown',
        reason: 'DorkOS could not confirm the original chat.',
        cannotTell: true,
      };
    if (session === null) {
      const reason = 'DorkOS no longer knows this session';
      // Only the DorkOS that started it can say so: another one never knew it.
      return h.dorkosUrl === base
        ? { kind: 'unknown', reason, gone: true }
        : { kind: 'unknown', reason, cannotTell: true };
    }
    const status = session.status;
    if (!isObject(status)) return { kind: 'unknown', reason: NO_STATUS_REASON, cannotTell: true };
    if (isObject(status.limit)) {
      return {
        kind: 'limited',
        window: typeof status.limit.window === 'string' ? status.limit.window : null,
        resetsAt: typeof status.limit.resetsAt === 'string' ? status.limit.resetsAt : null,
      };
    }
    if (typeof status.lifecycle === 'string' && BUSY_LIFECYCLES.has(status.lifecycle)) {
      // For Claude Code, `updatedAt` is the transcript's mtime, so it moves
      // whenever the agent writes: the lane supervisor's sign of progress
      // (DOR-3263). Codex and OpenCode move it only when a message is sent, so
      // they report none rather than look stalled. `blocked` waits on a person.
      const runtime = typeof session.runtime === 'string' ? session.runtime : h.runtime;
      const activityAt =
        runtime === 'claude-code' && typeof session.updatedAt === 'string'
          ? session.updatedAt
          : undefined;
      return {
        kind: 'busy',
        ...(status.lifecycle === 'blocked' ? { waiting: 'person' as const } : {}),
        ...(activityAt === undefined ? {} : { activityAt }),
      };
    }
    return { kind: 'idle' };
  }

  async function stop(): Promise<StopResult> {
    return 'left-idle';
  }

  return {
    host: 'dorkos',
    supports: (runtime) => supportFor('dorkos', runtime),
    probe,
    start,
    send,
    state,
    stop,
  };
}
