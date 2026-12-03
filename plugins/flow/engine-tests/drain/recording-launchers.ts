import { readFileSync } from 'node:fs';
import {
  LaunchError,
  type HostName,
  type LaunchRequest,
  type Launcher,
  type SessionHandle,
  type SessionState,
} from '../../scripts/launchers/types.ts';

/** Every call a fake launcher saw. */
export interface LauncherLog {
  starts: { host: HostName; req: LaunchRequest; handle: SessionHandle }[];
  sends: { handle: SessionHandle; file: string; text: string; model?: string }[];
  stops: SessionHandle[];
}

/** How the fake launcher should behave. */
export interface LauncherScript {
  /** Throw this from the next start, before anything starts. */
  failNext?: LaunchError | ((req: LaunchRequest) => Promise<LaunchError>);
  /** Record the next start as started, then throw a plain error (the supervisor dies). */
  crashNext?: boolean;
  /** Called during each start, after the session "exists". */
  onStart?: (req: LaunchRequest) => void;
  /** Called during each state read. */
  onState?: (handle: SessionHandle) => void;
  /** Awaited during each stop. */
  onStop?: (handle: SessionHandle) => Promise<void>;
  /** Session states by session id (default busy). */
  states: Map<string, SessionState>;
  /** When set, every probe fails with this reason. */
  probeFail?: string;
}

/** A launcher per host that records every call and starts nothing real. */
export function fakeLaunchers(log: LauncherLog, script: LauncherScript) {
  let pid = 5000;
  return (host: HostName): Launcher => ({
    host,
    supports: () => ({ ok: true }),
    probe: async () =>
      script.probeFail === undefined ? { ok: true } : { ok: false, reason: script.probeFail },
    async start(req) {
      if (script.failNext) {
        const error = script.failNext;
        script.failNext = undefined;
        throw typeof error === 'function' ? await error(req) : error;
      }
      const handle: SessionHandle = {
        host,
        runtime: req.runtime,
        sessionId: req.sessionId,
        account: req.account?.id ?? null,
        cwd: req.cwd,
        ...(host === 'dorkos' ? {} : { pid: (pid += 1) }),
      };
      log.starts.push({ host, req, handle });
      script.onStart?.(req);
      if (script.crashNext) {
        script.crashNext = false;
        throw new Error('simulated crash after the session started');
      }
      return handle;
    },
    async send(handle, file, opts) {
      log.sends.push({
        handle,
        file,
        text: readFileSync(file, 'utf8'),
        ...(opts?.model ? { model: opts.model } : {}),
      });
      return {
        result: 'delivered',
        handle: opts?.model ? { ...handle, model: opts.model } : handle,
      };
    },
    async state(handle) {
      script.onState?.(handle);
      return script.states.get(handle.sessionId) ?? { kind: 'busy' };
    },
    async stop(handle) {
      log.stops.push(handle);
      await script.onStop?.(handle);
      // A stopped cli session reads exited, as the real launcher reports it.
      script.states.set(handle.sessionId, { kind: 'exited', code: null });
      return 'stopped';
    },
  });
}
