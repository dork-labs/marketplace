/** The managed DorkOS start barrier. Only an exact status may resolve a lost answer. */
import { LaunchError, type LaunchRequest, type SessionHandle } from './types.ts';

type Call = (route: string, body?: unknown) => Promise<{ status: number; body: unknown }>;
const root = '/api/runtime-control';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const messageId = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

function object(data: unknown): Record<string, unknown> {
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : {};
}

function canceled(): never {
  throw new LaunchError('not-started', 'The prepared chat was not released.');
}

/** The server may have started the chat. Keep the exact pending claim for reconciliation. */
export function uncertain(): never {
  throw new LaunchError('uncertain', 'DorkOS could not confirm the original chat launch.');
}

/** No fallback after opting in. No host error body or lease enters a handle or exception. */
export async function preparedStart(
  req: LaunchRequest,
  base: string,
  args: Record<string, unknown>,
  call: Call,
  now: () => number
): Promise<SessionHandle> {
  if (!req.onPrepared || req.signal?.aborted) canceled();
  const capabilities = await call(root + '/capabilities');
  const info = object(capabilities.body);
  const control = object(info.preparedStart);
  if (capabilities.status === 401 || capabilities.status === 403)
    throw new LaunchError('auth', 'DorkOS refused access to prepared chats.');
  if (
    capabilities.status !== 200 ||
    info.v !== 1 ||
    control.version !== 1 ||
    control.sameChatId !== true ||
    control.ttlSeconds !== 120
  )
    throw new LaunchError('unsupported', 'This DorkOS host cannot prepare a chat.');
  if (req.signal?.aborted) canceled();
  const prepared = await call(root + '/starts', args);
  const { v, sessionId, leaseId, leaseSecret, expiresAt } = object(prepared.body);
  if (
    prepared.status !== 200 ||
    v !== 1 ||
    typeof sessionId !== 'string' ||
    !uuid.test(sessionId) ||
    typeof leaseId !== 'string' ||
    !uuid.test(leaseId) ||
    typeof leaseSecret !== 'string' ||
    !/^[a-zA-Z0-9_-]{43}$/.test(leaseSecret) ||
    typeof expiresAt !== 'number' ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt > now() + control.ttlSeconds * 1000
  )
    throw new LaunchError('refused', 'DorkOS did not prepare a valid chat.');
  const handle: SessionHandle = {
    host: 'dorkos',
    runtime: req.runtime,
    sessionId,
    account: req.account?.id ?? null,
    cwd: req.cwd,
    launchPath: 'prepared',
    model: req.model,
    permissionMode: req.permissionMode,
    dorkosUrl: base,
  };
  const settle = async (operation: 'releases' | 'status' | 'cancellations') => {
    try {
      const reply = await call(root + '/starts/' + leaseId + '/' + operation, {
        v,
        sessionId,
        leaseSecret,
      });
      const row = object(reply.body);
      if (
        reply.status !== 200 ||
        row.v !== v ||
        row.sessionId !== sessionId ||
        row.leaseId !== leaseId
      )
        return;
      if (
        row.state === 'released' &&
        typeof row.acceptedMessageId === 'string' &&
        messageId.test(row.acceptedMessageId)
      )
        return { acceptedMessageId: row.acceptedMessageId };
      if (row.state === 'refused' || row.state === 'expired' || row.state === 'canceled')
        return { refused: true };
    } catch {
      // Losing the release answer is not permission to release again.
    }
  };
  try {
    if (req.signal?.aborted || now() >= expiresAt) canceled();
    const ack = await req.onPrepared({
      handle: { ...handle },
      operation: 'start',
      launchId: req.sessionId,
    });
    if (
      req.signal?.aborted ||
      now() >= expiresAt ||
      ack?.sessionId !== sessionId ||
      ack.role !== req.role ||
      !Number.isSafeInteger(ack.runRev) ||
      ack.runRev < 1
    )
      canceled();
  } catch {
    await settle('cancellations');
    canceled();
  }
  const receipt = (await settle('releases')) ?? (await settle('status'));
  if (receipt?.refused) throw new LaunchError('refused', 'DorkOS did not start this chat.');
  if (!receipt?.acceptedMessageId) uncertain();
  return { ...handle, acceptedMessageId: receipt.acceptedMessageId };
}
