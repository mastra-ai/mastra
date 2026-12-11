import type { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { RpcCallContext, RpcHandlers } from '@opencode/plugin/promise/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addMessages, scriptedModel, testEngine } from '../../test/support/engine.js';
import { parseOptions } from '../config.js';
import { MastraOm } from '../rpc.js';
import type { RpcActivity, RpcStatus } from '../rpc.js';
import type { HandlerRuntime } from './handlers.js';
import { registerHandlers, registerInert } from './handlers.js';
import { requestedThresholds } from './settings.js';
import type { SettingsStorage } from './settings.js';
import { createStatusStore } from './status.js';

type Contract = typeof MastraOm;
type Methods = Contract['methods'];
type Emitted = [name: string, data: unknown];

/** What a typed handler error looks like to the caller, without the host's brand. */
interface TypedError {
  type: string;
  message: string;
  data?: unknown;
}

/** What `status.get` answers. */
interface StatusAnswer {
  status: RpcStatus;
  activity: RpcActivity[];
}

/**
 * Fails like the host's encoder on a field present with the value undefined, which zod accepts
 * for an optional field but OpenCode answers with "Server failed to encode its response".
 */
function encodable<T>(value: T): T {
  expect(JSON.parse(JSON.stringify(value))).toStrictEqual(value);
  return value;
}

/**
 * A location's `ctx.rpc.register` and `ctx.storage`, recording what the plugin registers and
 * emits, so tests call the handlers the way the host does: input parsed first, the result or the
 * typed error checked against the contract's schemas, events checked before they are kept.
 */
function host() {
  let handlers: RpcHandlers<Contract> | undefined;
  const emitted: Emitted[] = [];
  let disposed = false;
  const entries = new Map<string, string>();
  const storage: SettingsStorage = {
    /** Reads a stored JSON value. */
    get: async key => {
      const value = entries.get(key);
      return value === undefined ? undefined : JSON.parse(value);
    },
    /** Stores a value as JSON. */
    set: async (key, value) => void entries.set(key, JSON.stringify(value)),
  };
  const ctx = {
    storage,
    rpc: {
      /** Keeps the handlers and returns a registration whose events are checked and recorded. */
      register: async (_definition: Contract, registered: RpcHandlers<Contract>) => {
        handlers = registered;
        return {
          /** Marks the registration removed. */
          dispose: async () => {
            disposed = true;
          },
          events: {
            /** Encodes the event like the host and records it while the registration is live. */
            emit: async (...args: Emitted) => {
              const schema = MastraOm.events[args[0] as keyof Contract['events']].schema;
              if (!disposed) emitted.push([args[0], schema.parse(encodable(args[1]))]);
            },
          },
        };
      },
    },
  } as unknown as Plugin.Context;

  /** Calls a method as the host does, with an error factory that builds the typed error. */
  const call = <Name extends keyof Methods & string>(name: Name, input: Parameters<RpcHandlers<Contract>[Name]>[0]) => {
    if (handlers === undefined) throw new Error('nothing registered');
    const context = {
      signal: new AbortController().signal,
      error: (type: string, message: string, data?: unknown) => ({ type, message, data }),
    } as unknown as RpcCallContext<Methods[Name]>;
    const handler = handlers[name] as (input: unknown, context: unknown) => Promise<unknown>;
    const method: Methods[keyof Methods] = MastraOm.methods[name];
    return handler(method.input.parse(input), context).then(output => {
      const failure = output as TypedError;
      if ('errors' in method && typeof failure.type === 'string' && failure.type in method.errors) {
        method.errors[failure.type as keyof typeof method.errors].parse(failure.data);
        return output;
      }
      return method.output.parse(encodable(output));
    });
  };
  return { ctx, storage, emitted, call, isDisposed: () => disposed };
}

/** The runtime surface the handlers use, over a real engine and a real status store. */
function runtimeFor(om: ObservationalMemory, overrides: Partial<HandlerRuntime> = {}) {
  const shared = new Map<string, unknown>();
  const runtime = {
    options: parseOptions(undefined),
    status: createStatusStore({ flushMs: 10 }),
    /** One value per key for the runtime's life, as the real runtime keeps them. */
    shared: <T>(key: string, init: () => T): T => {
      if (!shared.has(key)) shared.set(key, init());
      return shared.get(key) as T;
    },
    engine: () => om,
    /** Refuses, as the runtime does while backlog attach is not built. */
    attach: async () => {
      throw new Error('unavailable');
    },
    clearSession: async () => {},
    ...overrides,
  } satisfies HandlerRuntime;
  return runtime;
}

/** Waits past the status store's notification delay. */
const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

/** A promise with its resolve and reject, to control when a fake attach ends. */
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('memory RPC of a location', () => {
  it('tells the TUI about an observation as it happens and answers status and observations', async () => {
    const { om, storage } = testEngine({});
    const runtime = runtimeFor(om);
    const location = host();
    const cleanup = await registerHandlers(location.ctx, runtime);

    const before = (await location.call('status.get', { sessionID: 'ses_1' })) as StatusAnswer;
    // Nothing reported yet, so the footer gets the thresholds the session would run with.
    expect(before.status).toMatchObject({ messageThreshold: 60_000, observationThreshold: 40_000, managed: false });

    await storage.saveThread({
      thread: { id: 'ses_1', resourceId: 'ses_1', title: '', metadata: {}, createdAt: new Date(), updatedAt: new Date() },
    });
    await addMessages(storage, 'ses_1', 10, 'msg');
    await om.observe({ threadId: 'ses_1', writer: runtime.status.writer('ses_1'), force: true });
    await settle();

    const names = location.emitted.map(([name]) => name);
    expect(names).toContain('status.changed');
    const activity = location.emitted.find(([name]) => name === 'activity')![1];
    expect(activity).toMatchObject({ sessionID: 'ses_1', kind: 'observation', role: 'observer' });

    const status = (await location.call('status.get', { sessionID: 'ses_1' })) as StatusAnswer;
    expect(status.status.observationTokens).toBeGreaterThan(0);
    expect(status.activity).toEqual([expect.objectContaining({ kind: 'observation' })]);

    const record = await om.getRecord('ses_1');
    await expect(location.call('observations.get', { sessionID: 'ses_1' })).resolves.toEqual({
      sessionID: 'ses_1',
      observations: record!.activeObservations,
      currentTask: '- Primary: fix the failing build',
      suggestedResponse: 'Run the build again',
      observationTokens: record!.observationTokenCount,
      generation: 0,
      updatedAt: new Date(record!.updatedAt).getTime(),
    });

    // After the location unloads, it neither emits nor keeps its registration.
    await cleanup();
    expect(location.isDisposed()).toBe(true);
    const count = location.emitted.length;
    runtime.status.set('ses_1', { phase: 'observing' });
    await settle();
    expect(location.emitted).toHaveLength(count);
  });

  it('tells the TUI which model to change when the Observer fails', async () => {
    const { om, storage } = testEngine({
      observer: scriptedModel('', Object.assign(new Error('model not found: openai/gpt-0'), { statusCode: 404 })),
    });
    const runtime = runtimeFor(om);
    const location = host();
    await registerHandlers(location.ctx, runtime);
    await addMessages(storage, 'ses_2', 10, 'msg');

    await om.observe({ threadId: 'ses_2', writer: runtime.status.writer('ses_2'), force: true }).catch(() => {});
    await settle();

    const failure = {
      at: expect.any(Number),
      kind: 'failure',
      role: 'observer',
      text: expect.stringContaining('model not found'),
    };
    const answer = (await location.call('status.get', { sessionID: 'ses_2' })) as StatusAnswer;
    expect(answer.activity).toEqual([failure]);
    expect(answer.status.lastError?.message).toContain('model not found');
    expect(location.emitted).toContainEqual(['activity', { ...failure, sessionID: 'ses_2' }]);
  });

  it('answers an empty record for a session nothing observed yet', async () => {
    const { om } = testEngine({});
    const location = host();
    await registerHandlers(location.ctx, runtimeFor(om));

    await expect(location.call('observations.get', { sessionID: 'ses_new' })).resolves.toEqual({
      sessionID: 'ses_new',
      observationTokens: 0,
      generation: 0,
    });
  });

  it('saves a threshold every location of the process reads back, and moves the footer at once', async () => {
    const { om } = testEngine({});
    const runtime = runtimeFor(om);
    runtime.status.set('ses_3', { managed: true, messageThreshold: 60_000, observationThreshold: 40_000 });
    const first = host();
    await registerHandlers(first.ctx, runtime);
    await settle();
    first.emitted.length = 0;

    await expect(first.call('settings.set', { messageTokens: 80_000 })).resolves.toEqual({
      values: { messageTokens: 80_000, observationTokens: 40_000 },
      defaults: { messageTokens: 60_000, observationTokens: 40_000 },
    });
    // What the turn driver reads before each model call.
    await expect(requestedThresholds(runtime, first.storage)).resolves.toEqual({
      messageTokens: 80_000,
      observationTokens: 40_000,
    });

    // The footer of a live session shows the requested value before its next model call.
    await settle();
    expect(first.emitted).toEqual([
      ['status.changed', { status: expect.objectContaining({ sessionID: 'ses_3', messageThreshold: 80_000 }) }],
    ]);

    // Another location of the same process sees the change without reading storage again.
    const second = host();
    await registerHandlers(second.ctx, runtime);
    await expect(second.call('settings.get', {})).resolves.toMatchObject({ values: { messageTokens: 80_000 } });
  });

  it('answers attach with the typed unavailable error when the runtime refuses at once', async () => {
    const { om } = testEngine({});
    const runtime = runtimeFor(om, {
      attach: async () => {
        throw new Error('unavailable: the session is a child session');
      },
    });
    const location = host();
    await registerHandlers(location.ctx, runtime);

    await expect(location.call('attach', { sessionID: 'ses_4' })).resolves.toEqual({
      type: 'unavailable',
      message: 'Memory cannot attach to this session: the session is a child session',
      data: { reason: 'the session is a child session' },
    });
    // A refused attach leaves no trace: no session, no event.
    await settle();
    expect(location.emitted).toEqual([]);
  });

  it('answers attach once it has started and reports progress and the end through the status', async () => {
    const { om } = testEngine({});
    const finish = deferred();
    const runtime = runtimeFor(om, {
      attach: async (_sessionID, onProgress) => {
        onProgress(0, 3);
        await finish.promise;
        onProgress(3, 3);
      },
    });
    const location = host();
    await registerHandlers(location.ctx, runtime);

    await expect(location.call('attach', { sessionID: 'ses_5' })).resolves.toEqual({});
    expect(runtime.status.get('ses_5').attach).toEqual({ done: 0, total: 3 });

    finish.resolve();
    await settle();
    expect(runtime.status.get('ses_5').attach).toBeUndefined();
    // The event that ends the progress bar passes the contract's schema.
    expect(location.emitted.at(-1)).toEqual([
      'status.changed',
      { status: expect.not.objectContaining({ attach: expect.anything() }) },
    ]);
  });

  it('records an attach that fails after it started, since no caller waits for it any more', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { om } = testEngine({});
    const finish = deferred();
    const runtime = runtimeFor(om, {
      attach: async (_sessionID, onProgress) => {
        onProgress(1, 3);
        await finish.promise;
      },
    });
    const location = host();
    await registerHandlers(location.ctx, runtime);

    await expect(location.call('attach', { sessionID: 'ses_6' })).resolves.toEqual({});
    finish.reject(new Error('Observer call failed\n{ "status": 500 }'));
    await settle();

    const answer = (await location.call('status.get', { sessionID: 'ses_6' })) as StatusAnswer;
    expect(answer.status.attach).toBeUndefined();
    expect(answer.status.lastError).toEqual({ message: 'Observer call failed', at: expect.any(Number) });
    expect(answer.activity).toEqual([{ at: expect.any(Number), kind: 'failure', text: 'Attach failed: Observer call failed' }]);
  });

  it('logs and rejects an attach that fails before it started', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { om } = testEngine({});
    const runtime = runtimeFor(om, {
      attach: async () => {
        throw new Error('database is locked');
      },
    });
    const location = host();
    await registerHandlers(location.ctx, runtime);

    await expect(location.call('attach', { sessionID: 'ses_7' })).rejects.toThrow('database is locked');
    expect(warn).toHaveBeenCalledWith(
      '[mastra-om] The attach memory request failed:',
      expect.objectContaining({ message: 'database is locked' }),
    );
    expect(runtime.status.get('ses_7').lastError?.message).toBe('database is locked');
  });

  it('clears a session back to an empty memory that is still managed', async () => {
    const { om } = testEngine({});
    const cleared: string[] = [];
    const runtime = runtimeFor(om, {
      clearSession: async sessionID => {
        cleared.push(sessionID);
      },
    });
    const writer = runtime.status.writer('ses_8');
    runtime.status.set('ses_8', {
      managed: true,
      models: { observer: 'contract/scripted', reflector: 'contract/scripted' },
      observationTokens: 12_000,
      pendingTokens: 3_000,
      bufferedChunks: 2,
    });
    runtime.status.activity('ses_8', { at: 1, kind: 'observation', text: 'Observed 3k -> 0.4k tokens in 1.0s' });
    // A blocking observation left open, which a clear must not bring back.
    await writer.custom({
      type: 'data-om-observation-start',
      data: { cycleId: 'c1', operationType: 'observation', tokensToObserve: 3_000 },
    });
    const location = host();
    await registerHandlers(location.ctx, runtime);

    await expect(location.call('clear', { sessionID: 'ses_8' })).resolves.toEqual({});
    expect(cleared).toEqual(['ses_8']);
    const answer = (await location.call('status.get', { sessionID: 'ses_8' })) as StatusAnswer;
    expect(answer.activity).toEqual([]);
    expect(answer.status).toMatchObject({
      phase: 'idle',
      observationTokens: 0,
      pendingTokens: 0,
      bufferedChunks: 0,
      managed: true,
      models: { observer: 'contract/scripted', reflector: 'contract/scripted' },
    });
  });
});

describe('memory RPC when the server part cannot run', () => {
  it.each([
    { reason: 'invalid-options' as const, message: 'observation.messageTokens must be at least 5000' },
    { reason: 'error' as const, message: 'The memory database could not be opened: disk full' },
  ])('tells the TUI why memory is off ($reason) and refuses changes with that reason', async inert => {
    const location = host();
    const cleanup = await registerInert(location.ctx, inert);

    const answer = (await location.call('status.get', { sessionID: 'ses_1' })) as StatusAnswer;
    expect(answer.activity).toEqual([]);
    expect(answer.status).toMatchObject({
      sessionID: 'ses_1',
      managed: false,
      reason: inert.reason,
      phase: 'idle',
      lastError: { message: inert.message },
    });
    await expect(location.call('settings.get', {})).resolves.toEqual({
      values: { messageTokens: 60_000, observationTokens: 40_000 },
      defaults: { messageTokens: 60_000, observationTokens: 40_000 },
    });
    await expect(location.call('observations.get', { sessionID: 'ses_1' })).resolves.toEqual({
      sessionID: 'ses_1',
      observationTokens: 0,
      generation: 0,
    });
    const refusal = { type: 'unavailable', message: `Memory is off. ${inert.message}`, data: { reason: inert.message } };
    await expect(location.call('attach', { sessionID: 'ses_1' })).resolves.toEqual(refusal);
    await expect(location.call('settings.set', { messageTokens: 80_000 })).resolves.toEqual(refusal);
    await expect(location.call('clear', { sessionID: 'ses_1' })).resolves.toEqual(refusal);

    await (cleanup as () => Promise<void>)();
    expect(location.isDisposed()).toBe(true);
  });
});
