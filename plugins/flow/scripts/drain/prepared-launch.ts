/** In-process transaction between the managed launcher's allocation and first input. */
import { isDeepStrictEqual } from 'node:util';
import type { DrainWorkerHandle } from './state.ts';
import type { FlowRun } from '../flow-run.ts';
import {
  holdsPendingLaunch,
  matchesPendingLaunch,
  sameExceptStamp,
  type FlowStateFile,
} from '../flow-state-file.ts';
import { LaunchError, type OnPrepared, type SessionHandle } from '../launchers/types.ts';

/** A prepared chat can exist before release. Its existence cannot settle either intent. */
export function pendingConfirmation(run: FlowRun): string | undefined {
  for (const role of ['worker', 'reviewer'] as const) {
    const slot = run.drain?.[role];
    if (slot?.pending && slot.launchPath === 'prepared')
      return role + ' launch pending confirmation for ' + slot.sessionId;
  }
}

/** Only a verified managed claim gets this callback. The host never sees the claim. */
export function preparedLaunch(
  store: FlowStateFile,
  original: FlowRun,
  role: 'worker' | 'reviewer',
  replacement?: DrainWorkerHandle
) {
  const intent = replacement ?? original.drain?.[role];
  if (intent?.host !== 'dorkos' || (intent.runtime !== 'codex' && intent.runtime !== 'opencode'))
    return;
  let committed: FlowRun | undefined;
  const onPrepared: OnPrepared = async ({ handle, operation, replaces, launchId }) => {
    if (
      committed ||
      operation !== 'start' ||
      replaces ||
      launchId !== intent.sessionId ||
      handle.host !== intent.host ||
      handle.runtime !== intent.runtime ||
      handle.account !== intent.account ||
      handle.cwd !== intent.cwd ||
      handle.launchPath !== 'prepared' ||
      !handle.dorkosUrl ||
      !handle.sessionId ||
      (replacement &&
        (!replacement.pending ||
          role !== 'worker' ||
          original.limit?.handoffSessionId !== launchId ||
          original.limit?.state !== 'handing-off')) ||
      (role === 'reviewer' && handle.sessionId === original.sessionId)
    )
      throw new LaunchError('refused', 'The prepared chat does not match the pending launch.');
    let next: FlowRun | undefined;
    const result = await store.updateRun(original.issueId, (run) => {
      next = undefined;
      if (
        !run.drain ||
        !(replacement ? sameExceptStamp(run, original) : matchesPendingLaunch(run, original, role))
      )
        return run;
      const pending = {
        ...intent,
        sessionId: handle.sessionId,
        launchPath: handle.launchPath,
        model: handle.model,
        permissionMode: handle.permissionMode,
        dorkosUrl: handle.dorkosUrl,
      };
      next = {
        ...run,
        ...(role === 'worker' ? { sessionId: handle.sessionId } : {}),
        drain: { ...run.drain, rev: run.drain.rev + 1, [role]: pending },
      };
      if (replacement && next.limit) {
        next.limit = { ...next.limit, handoffSessionId: handle.sessionId };
        next.host = handle.host;
        next.runtime = handle.runtime;
        if (handle.account === null) delete next.account;
        else next.account = handle.account;
      }
      return next;
    });
    if (result.status !== 'written' || !next?.drain || !holdsPendingLaunch(store, next, role))
      throw new LaunchError('refused', 'The pending claim changed before preparation.');
    committed = next;
    return { runRev: next.drain.rev, role, sessionId: handle.sessionId };
  };
  return {
    onPrepared,
    expected: () => committed ?? original,
    owns: () => holdsPendingLaunch(store, committed ?? original, role),
    // A worker/reviewer may already have reported. Preserve those writes and
    // only replace our exact pending slot on the same issue and checkout.
    matches: (run: FlowRun) => {
      const expected = committed ?? original;
      return (
        run.issueId === expected.issueId &&
        run.identifier === expected.identifier &&
        run.attemptCount === expected.attemptCount &&
        run.startedAt === expected.startedAt &&
        run.host === expected.host &&
        run.runtime === expected.runtime &&
        run.account === expected.account &&
        run.sessionId === expected.sessionId &&
        run.worktreePath === expected.worktreePath &&
        run.branch === expected.branch &&
        isDeepStrictEqual(run.drain?.[role], expected.drain?.[role])
      );
    },
    check: (handle: SessionHandle) => {
      const saved = committed?.drain?.[role];
      if (
        !saved ||
        !handle.acceptedMessageId ||
        handle.sessionId !== saved.sessionId ||
        handle.host !== saved.host ||
        handle.runtime !== saved.runtime ||
        handle.account !== saved.account ||
        handle.cwd !== saved.cwd ||
        handle.dorkosUrl !== saved.dorkosUrl ||
        handle.launchPath !== 'prepared'
      )
        throw new LaunchError('uncertain', 'The original prepared launch could not be confirmed.');
    },
  };
}
