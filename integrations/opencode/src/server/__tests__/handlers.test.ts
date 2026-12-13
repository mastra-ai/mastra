import type { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { RpcHandlers } from '@opencode/plugin/promise/rpc';
import { describe, expect, it, vi } from 'vitest';
import { addMessages, testEngine } from '../../__tests__/test-utils/engine.js';
import { parseOptions } from '../../config.js';
import type { MastraOm, RpcStatus } from '../../rpc.js';
import type { HandlerRuntime } from '../handlers.js';
import { registerHandlers } from '../handlers.js';
import { createProject } from '../project.js';
import { createStatusStore } from '../status.js';
import { readConfig } from '../turn-state.js';

type Contract = typeof MastraOm;

// What e2e/contract/rpc.test.ts cannot reach: attach outcomes, the clamped footer and /memory view
// with real observations.
async function setup(om: ObservationalMemory, attach?: HandlerRuntime['attach']) {
  const emitted: unknown[] = [];
  const entries = new Map<string, unknown>();
  const shared = new Map<string, unknown>();
  const runtime = {
    status: createStatusStore({ flushMs: 10 }),
    shared: <T>(key: string, init: () => T): T => {
      if (!shared.has(key)) shared.set(key, init());
      return shared.get(key) as T;
    },
    engine: () => om,
    attach: attach ?? (async () => {}),
    clearSession: async () => {},
    session: () => ({}) as ReturnType<HandlerRuntime['session']>,
  } satisfies HandlerRuntime;
  let handlers: RpcHandlers<Contract> | undefined;
  const storage = {
    get: async (key: string) => entries.get(key),
    set: async (key: string, value: unknown) => void entries.set(key, value),
  } as unknown as Plugin.Context['storage'];
  const ctx = {
    location: { directory: '/repo' },
    storage,
    rpc: {
      register: async (_definition: Contract, registered: RpcHandlers<Contract>) => {
        handlers = registered;
        return { dispose: async () => {}, events: { emit: async (...event: unknown[]) => void emitted.push(event) } };
      },
    },
  } as unknown as Plugin.Context;
  await registerHandlers(createProject(ctx, parseOptions(undefined)), runtime);
  const call = (name: keyof Contract['methods'], input: object) => {
    const error = (type: string, message: string, data?: unknown) => ({ type, message, data });
    return (handlers![name] as (input: unknown, context: unknown) => Promise<unknown>)(input, { error });
  };
  return { runtime, emitted, call, storage };
}

const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

describe('memory RPC of a location', () => {
  it('shows the observations, current task and suggested response for /memory view', async () => {
    const { om, storage } = testEngine({});
    const { runtime, call } = await setup(om);
    await storage.saveThread({
      thread: {
        id: 'ses_1',
        resourceId: 'ses_1',
        title: '',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await addMessages(storage, 'ses_1', 10, 'msg');
    await om.observe({ threadId: 'ses_1', writer: runtime.status.writer('ses_1'), force: true });

    const record = (await om.getRecord('ses_1'))!;
    // With recall on, the record wraps observations in group tags the views must not show.
    const grouped = `<observation-group id="g1" range="msg-0:msg-9">\n${record.activeObservations}\n</observation-group>`;
    vi.spyOn(om, 'getRecord').mockResolvedValue({ ...record, activeObservations: grouped });
    await expect(call('observations.get', { sessionID: 'ses_1' })).resolves.toEqual({
      sessionID: 'ses_1',
      observations: record.activeObservations.trim(),
      currentTask: '- Primary: fix the failing build',
      suggestedResponse: 'Run the build again',
      observationTokens: record.observationTokenCount,
      generation: 0,
      updatedAt: new Date(record.updatedAt).getTime(),
    });
  });

  it('lets a hook that records while status.get reads storage win over the stored value', async () => {
    const { runtime, call, storage } = await setup(testEngine({}).om);
    const stored = { messageTokens: 1_000, observationTokens: 2_000 };
    await storage.set('session/ses_8', { managed: true, thresholds: stored });
    const answer = call('status.get', { sessionID: 'ses_8' });
    runtime.status.config('ses_8', { managed: true, thresholds: { messageTokens: 30_000, observationTokens: 40_000 } });
    expect(((await answer) as { status: RpcStatus }).status.messageThreshold).toBe(30_000);
  });

  it('restores a managed session on a model too small for memory as off, in the reply and the event alike', async () => {
    const { emitted, call, storage } = await setup(testEngine({}).om);
    await storage.set('session/ses_5', { managed: true, tooSmall: true });
    const answer = (await call('status.get', { sessionID: 'ses_5' })) as { status: unknown };
    await settle();
    const off = {
      managed: false,
      reason: 'error',
      lastError: expect.objectContaining({ message: expect.any(String) }),
    };
    expect(answer.status).toMatchObject(off);
    expect(emitted).toEqual([['status.changed', { status: answer.status }]]);
    // Read only: the stored decision stays, so memory is on again once the session's model fits.
    expect(await readConfig(storage, 'ses_5')).toEqual({ managed: true, tooSmall: true });
  });

  // Attach answers at its first progress report; a rejection before that reaches the caller, a later
  // one is recorded on the session.
  it.each([
    {
      name: 'refused at once, leaving a running attach alone',
      running: { done: 1, total: 3 },
      attach: async () => Promise.reject(new Error('unavailable: the session is a child session')),
      answer: {
        type: 'unavailable',
        message: 'Memory cannot attach to this session: the session is a child session',
        data: { reason: 'the session is a child session' },
      },
      lastError: undefined,
    },
    {
      name: 'fails before it started',
      attach: async () => Promise.reject(new Error('database is locked')),
      rejects: 'database is locked',
      lastError: 'database is locked',
    },
    {
      name: 'finishes after it started',
      attach: async (_id: string, progress: (done: number, total: number) => void) => {
        progress(0, 3);
        await settle(5);
      },
      answer: {},
      lastError: undefined,
    },
    {
      name: 'fails after it started',
      attach: async (_id: string, progress: (done: number, total: number) => void) => {
        progress(1, 3);
        await settle(5);
        throw new Error('Observer call failed\n{ "status": 500 }');
      },
      answer: {},
      lastError: 'Observer call failed',
    },
  ])('attach $name', async ({ attach, answer, rejects, lastError, running }) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { runtime, call } = await setup(testEngine({}).om, attach);
    if (running) runtime.status.set('ses_4', { attach: running });

    const result = call('attach', { sessionID: 'ses_4' });
    if (rejects) await expect(result).rejects.toThrow(rejects);
    else await expect(result).resolves.toEqual(answer);
    await settle();

    const status = runtime.status.get('ses_4');
    expect(status.attach).toEqual(running);
    expect(status.lastError?.message).toBe(lastError);
    vi.restoreAllMocks();
  });
});
