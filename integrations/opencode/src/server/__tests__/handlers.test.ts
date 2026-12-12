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
import type { Project } from '../project.js';
import { createStatusStore } from '../status.js';
import { readFlags, writeFlags } from '../turn-state.js';

type Contract = typeof MastraOm;

// What e2e/contract/rpc.test.ts cannot reach: attach outcomes, the clamped footer and /memory view
// with real observations.
async function setup(
  om: ObservationalMemory,
  attach?: HandlerRuntime['attach'],
  context = 200_000,
  options = parseOptions(undefined),
) {
  const emitted: unknown[] = [];
  const entries = new Map<string, unknown>();
  const shared = new Map<string, unknown>();
  // As the runtime: a session's project once one served it, else the first location's.
  const locations: Project[] = [];
  const states = new Map<string, { project?: Project }>();
  const runtime = {
    status: createStatusStore({ flushMs: 10 }),
    shared: <T>(key: string, init: () => T): T => {
      if (!shared.has(key)) shared.set(key, init());
      return shared.get(key) as T;
    },
    engine: () => om,
    attach: attach ?? (async () => {}),
    clearSession: async () => {},
    projectFor: (sessionID: string) => states.get(sessionID)?.project ?? locations[0],
    session: (sessionID: string) => {
      if (!states.has(sessionID)) states.set(sessionID, {});
      return states.get(sessionID) as ReturnType<HandlerRuntime['session']>;
    },
  } satisfies HandlerRuntime;
  // Sessions live in `/repo` unless `owners` says otherwise.
  const owners = new Map<string, string>();
  const location = async (directory: string) => {
    let handlers: RpcHandlers<Contract> | undefined;
    const ctx = {
      location: { directory },
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({
          model: { providerID: 'p', id: 'm' },
          location: { directory: owners.get(sessionID) ?? '/repo' },
        }),
      },
      model: { list: async () => ({ data: [{ providerID: 'p', id: 'm', limit: { context } }] }) },
      storage: {
        get: async (key: string) => entries.get(key),
        set: async (key: string, value: unknown) => void entries.set(key, value),
      },
      rpc: {
        register: async (_definition: Contract, registered: RpcHandlers<Contract>) => {
          handlers = registered;
          return { dispose: async () => {}, events: { emit: async (...event: unknown[]) => void emitted.push(event) } };
        },
      },
    } as unknown as Plugin.Context;
    const project = createProject(ctx, options);
    locations.push(project);
    await registerHandlers(project, runtime);
    return (name: keyof Contract['methods'], input: object) => {
      const error = (type: string, message: string, data?: unknown) => ({ type, message, data });
      return (handlers![name] as (input: unknown, context: unknown) => Promise<unknown>)(input, { error });
    };
  };
  const call = await location('/repo');
  const storage = locations[0]!.ctx.storage;
  return { runtime, emitted, call, storage, location, owners };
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

  it("divides the footer by the guarded threshold of the session's model before the engine reports", async () => {
    const { call } = await setup(testEngine({}).om);
    const answer = (await call('status.get', { sessionID: 'ses_2' })) as { status: { messageThreshold: number } };
    // 15% requested; the docs' "about 29,600 on a 200,000-token model".
    expect(answer.status.messageThreshold).toBe(29_598);
  });

  it('moves the footer to the guarded threshold of a save, and back to the default on a reset', async () => {
    const { runtime, emitted, call } = await setup(testEngine({}).om);
    runtime.status.set('ses_7', { managed: true, messageThreshold: 29_598, observationThreshold: 39_464 });
    await settle();
    emitted.length = 0;

    await call('settings.set', { messageTokens: 60_000 });
    await settle();
    // 60,000 and 20% of the window do not fit it either: the guard scales both.
    const saved = { sessionID: 'ses_7', messageThreshold: 37_539, observationThreshold: 25_026 };
    expect(emitted).toEqual([['status.changed', { status: expect.objectContaining(saved) }]]);
    // Saving the same value again changes nothing, so no event.
    await call('settings.set', { messageTokens: 60_000 });
    await settle();
    expect(emitted).toHaveLength(1);

    await call('settings.set', { messageTokens: null });
    const answer = (await call('status.get', { sessionID: 'ses_7' })) as { status: RpcStatus };
    // No role model resolves here, so OpenCode's 32,000 output caps the reflection threshold.
    expect(answer.status).toMatchObject({ messageThreshold: 29_598, observationThreshold: 32_000 });
  });

  it("after a restart, a save updates the saving project's restored sessions only", async () => {
    const { runtime, call, storage, location, owners } = await setup(testEngine({}).om);
    const other = await location('/other');
    owners.set('ses_b', '/other');
    await writeFlags(storage, 'ses_b', { managed: true });
    // A client of the first project asks first; then the session's own project restores it.
    await call('status.get', { sessionID: 'ses_b' });
    runtime.status.reset('ses_b');
    await other('status.get', { sessionID: 'ses_b' });

    await other('settings.set', { messageTokens: 60_000 });
    expect(runtime.status.get('ses_b').messageThreshold).toBe(37_539);
    await call('settings.set', { messageTokens: null });
    expect(runtime.status.get('ses_b').messageThreshold).toBe(37_539);
  });

  it('says memory is off by the options, sends no status events, and keeps the shared status', async () => {
    const { runtime, emitted, call, storage } = await setup(
      testEngine({}).om,
      undefined,
      undefined,
      parseOptions({ enabled: false }),
    );
    await writeFlags(storage, 'ses_6', { managed: true });
    // Another, enabled project's request left the session managed in the shared runtime.
    runtime.status.set('ses_6', { managed: true, phase: 'observing', attach: { done: 1, total: 3 } });
    runtime.status.activity('ses_6', { at: 1, kind: 'observation', text: 'Observed.' });
    const answer = (await call('status.get', { sessionID: 'ses_6' })) as { status: RpcStatus };
    await settle();
    expect(answer.status).toMatchObject({ managed: false, reason: 'disabled', phase: 'idle' });
    expect(answer.status.attach).toBeUndefined();
    expect(emitted.map(event => (event as unknown[])[0])).toEqual(['activity']);
    expect(runtime.status.get('ses_6')).toMatchObject({ managed: true, phase: 'observing' });
    expect(await readFlags(storage, 'ses_6')).toEqual({ managed: true });
  });

  it('restores a managed session on a model too small for memory as off, in the reply and the event alike', async () => {
    const { emitted, call, storage } = await setup(testEngine({}).om, undefined, 1_000);
    await writeFlags(storage, 'ses_5', { managed: true });
    const answer = (await call('status.get', { sessionID: 'ses_5' })) as { status: unknown };
    await settle();
    const off = {
      managed: false,
      reason: 'error',
      lastError: expect.objectContaining({ message: expect.any(String) }),
    };
    expect(answer.status).toMatchObject(off);
    expect(emitted).toEqual([['status.changed', { status: answer.status }]]);
    // The stored decision stays, so memory is on again once the session's model fits.
    expect(await readFlags(storage, 'ses_5')).toEqual({ managed: true });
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
