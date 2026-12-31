import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createDorkosLauncher } from '../../scripts/launchers/dorkos.ts';
import type { LaunchRequest, PreparationAck } from '../../scripts/launchers/types.ts';

const acceptedMessageId = '01JABCDEFG1234567890ABCDEF';

function fixture(origin?: { DORKOS_URL: string; DORKOS_API_URL?: string }) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'flow-launch-'));
  onTestFinished(() => rmSync(cwd, { force: true, recursive: true }));
  const promptFile = path.join(cwd, 'brief.md');
  writeFileSync(promptFile, 'Sort the blue pieces.');
  const sessionId = randomUUID();
  const leaseId = randomUUID();
  const leaseSecret = 'f'.repeat(43);
  const env = {
    DORKOS_API_URL: 'http://127.0.0.1:6241',
    ...origin,
    DORKOS_API_KEY: 'fixture-api',
    DORKOS_AGENT_TOKEN: 'fixture-agent',
    DORK_HOME: cwd,
  };
  const controls = {
    lookup: 'ok',
    supported: true,
    lost: false,
    wrongLease: false,
    wrongChat: false,
    wrongAccount: false,
    wrongMessage: false,
    locked: false,
    waiting: false,
  };
  const calls: string[] = [];
  const req: LaunchRequest = {
    role: 'worker',
    runtime: 'codex',
    model: 'sample-model',
    identifier: 'EX-7',
    account: null,
    cwd,
    promptFile,
    sessionId: randomUUID(),
    permissionMode: 'acceptEdits',
    title: 'Sorting',
    onPrepared: async () => ({ runRev: 1, role: 'worker', sessionId }),
  };
  const launcher = createDorkosLauncher({
    env,
    osHome: cwd,
    now: () => 1000,
    sleep: async () => {},
    startTimeoutMs: 0,
    fetch: async (url, init) => {
      const route = new URL(String(url)).pathname;
      const op = route.split('/').at(-1)!;
      calls.push(op);
      expect(init?.redirect).toBe('manual');
      expect(init?.headers).toMatchObject({
        'x-dorkos-agent': 'fixture-agent',
      });
      expect(new Headers(init?.headers).get('authorization')).toBe(
        env.DORKOS_API_KEY ? 'Bearer fixture-api' : null
      );
      if (controls.locked) return new Response(null, { status: 401 });
      if (op === 'capabilities')
        return Response.json({
          v: 1,
          preparedStart: { version: 1, sameChatId: controls.supported, ttlSeconds: 120 },
        });
      if (op === 'starts') {
        expect(JSON.parse(String(init!.body))).toMatchObject({
          runtime: req.runtime,
          model: req.model,
          cwd,
          permissionMode: req.permissionMode,
        });
        return Response.json(
          { v: 1, sessionId, leaseId, leaseSecret, expiresAt: 121000 },
          { status: controls.waiting ? 202 : 200 }
        );
      }
      if (op === sessionId && controls.lookup === 'missing')
        return new Response(null, { status: 404 });
      if (op === sessionId && controls.lookup === 'malformed') return Response.json(null);
      if (op === sessionId)
        return Response.json({
          id: controls.wrongChat ? randomUUID() : sessionId,
          runtime: req.runtime,
          account: controls.wrongAccount ? 'another' : null,
        });
      if (op === 'messages')
        return Response.json(
          {
            sessionId: controls.wrongMessage ? randomUUID() : sessionId,
            messageId: acceptedMessageId,
          },
          { status: 202 }
        );
      expect(route).toBe('/api/runtime-control/starts/' + leaseId + '/' + op);
      expect(JSON.parse(String(init!.body))).toEqual({ v: 1, sessionId, leaseSecret });
      if (op === 'releases' && controls.lost) throw new Error('Lost reply');
      return Response.json({
        v: 1,
        sessionId,
        leaseId: controls.wrongLease ? randomUUID() : leaseId,
        state: op === 'cancellations' ? 'canceled' : 'released',
        acceptedMessageId,
      });
    },
  });
  return { req, launcher, calls, controls, env, sessionId, leaseSecret };
}

it('waits for the canonical pending claim, recovers one lost release and sends a continuation normally', async () => {
  const f = fixture();
  f.controls.lost = true;
  let ack!: (value: PreparationAck) => void;
  f.req.onPrepared = vi.fn(({ handle, operation, launchId }) => {
    expect(handle.sessionId).toBe(f.sessionId);
    expect(operation).toBe('start');
    expect(launchId).toBe(f.req.sessionId);
    expect(JSON.stringify(handle)).not.toContain(f.leaseSecret);
    return new Promise<PreparationAck>((resolve) => {
      ack = resolve;
    });
  });
  const started = f.launcher.start(f.req);
  await vi.waitFor(() => expect(ack).toBeDefined());
  expect(f.calls).toEqual(['capabilities', 'starts']);
  ack({ runRev: 3, role: 'worker', sessionId: f.sessionId });
  const handle = await started;
  expect(handle).toMatchObject({
    sessionId: f.sessionId,
    acceptedMessageId,
    launchPath: 'prepared',
  });
  expect(JSON.stringify(handle)).not.toContain(f.leaseSecret);
  await f.launcher.send(handle, f.req.promptFile);
  expect(f.calls).toEqual([
    'capabilities',
    'starts',
    'releases',
    'status',
    f.sessionId,
    f.sessionId,
    'messages',
  ]);
  f.controls.wrongChat = true;
  await expect(f.launcher.send(handle, f.req.promptFile)).rejects.toMatchObject({
    code: 'refused',
  });
  f.controls.wrongChat = false;
  f.controls.wrongAccount = true;
  await expect(f.launcher.send(handle, f.req.promptFile)).rejects.toMatchObject({
    code: 'refused',
  });
  expect(f.calls.filter((op) => op === 'messages')).toHaveLength(1);
  f.controls.wrongAccount = false;
  f.controls.wrongMessage = true;
  await expect(f.launcher.send(handle, f.req.promptFile)).rejects.toMatchObject({
    code: 'uncertain',
  });
  expect(f.calls.filter((op) => op === 'messages')).toHaveLength(2);
});

it.each(['replaced', 'aborted', 'wrong-role'])(
  'cancels before release on %s acknowledgment',
  async (reason) => {
    const f = fixture();
    const abort = new AbortController();
    f.req.signal = abort.signal;
    f.req.onPrepared = async () => {
      if (reason === 'replaced') throw new Error('Replaced');
      if (reason === 'aborted') abort.abort();
      return {
        runRev: 1,
        role: reason === 'wrong-role' ? 'reviewer' : 'worker',
        sessionId: f.sessionId,
      };
    };
    await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'not-started' });
    expect(f.calls).toEqual(['capabilities', 'starts', 'cancellations']);
  }
);

it.each(['wrongLease', 'wrongChat'] as const)(
  'never replays a lost release on %s',
  async (kind) => {
    const f = fixture();
    f.controls.lost = true;
    f.controls[kind] = true;
    await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'uncertain' });
    expect(f.calls).toEqual([
      'capabilities',
      'starts',
      'releases',
      'status',
      ...(kind === 'wrongChat' ? [f.sessionId] : []),
    ]);
  }
);

it('refuses an older host, absent API or agent access, and an unsupported account without a fallback', async () => {
  const f = fixture();
  f.controls.supported = false;
  await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'unsupported' });
  f.controls.supported = true;
  f.controls.locked = true;
  await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'auth' });
  f.controls.locked = false;
  f.env.DORKOS_API_KEY = '';
  await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'auth' });
  f.env.DORKOS_API_KEY = 'fixture-api';
  f.env.DORKOS_AGENT_TOKEN = '';
  await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'auth' });
  f.env.DORKOS_AGENT_TOKEN = 'fixture-agent';
  f.req.account = { id: 'alternate', runtime: 'codex', path: f.req.cwd };
  await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'unsupported' });
  expect(f.calls).toEqual(['capabilities', 'capabilities']);
});

it('never releases a start waiting for approval, even if it looks like a lease', async () => {
  const f = fixture();
  f.controls.waiting = true;
  await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'refused' });
  expect(f.calls).toEqual(['capabilities', 'starts']);
});

it('requires the configured model, including the OpenCode service name', async () => {
  const f = fixture();
  delete f.req.model;
  await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'unsupported' });
  f.req.runtime = 'opencode';
  f.req.model = 'sample-model';
  await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'unsupported' });
  expect(f.calls).toEqual([]);
  f.req.model = 'sample/sample-model';
  await expect(f.launcher.start(f.req)).resolves.toMatchObject({ runtime: 'opencode' });
});

it.each([undefined, 'https://other.invalid', 'https://example.invalid'])(
  'sends nothing to a remote URL without a matching trusted origin (%s)',
  async (DORKOS_API_URL) => {
    const f = fixture({ DORKOS_URL: 'https://example.invalid', DORKOS_API_URL });
    await expect(f.launcher.start(f.req)).rejects.toMatchObject({ code: 'auth' });
    expect(f.calls).toEqual([]);
  }
);

it('recognizes a missing confirmed chat only on the original host and an authenticated 404', async () => {
  const f = fixture();
  const handle = await f.launcher.start(f.req);
  f.controls.wrongChat = true;
  expect(await f.launcher.state(handle)).toMatchObject({ kind: 'unknown', cannotTell: true });
  f.controls.lookup = 'malformed';
  expect(await f.launcher.state(handle)).toMatchObject({ kind: 'unknown', cannotTell: true });
  f.controls.lookup = 'missing';
  expect(
    await f.launcher.state({ ...handle, dorkosUrl: 'http://127.0.0.1:4241' })
  ).not.toHaveProperty('gone');
  expect(await f.launcher.state(handle)).toMatchObject({ kind: 'unknown', gone: true });
});
