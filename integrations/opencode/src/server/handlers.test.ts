import type { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { RpcCallContext, RpcHandlers } from '@opencode/plugin/promise/rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseOptions } from '../config.js';
import { MastraOm } from '../rpc.js';
import type { Runtime } from './contracts.js';
import { register, registerInert } from './handlers.js';
import { requestedThresholds } from './settings.js';
import type { SettingsStorage } from './settings.js';
import { createStatusStore } from './status.js';
import { addMessages, testEngine } from './test-engine.js';

type Contract = typeof MastraOm;
type Methods = Contract['methods'];
type Emitted = [name: string, data: unknown];

/** What a typed handler error looks like to the caller, without the host's brand. */
interface TypedError {
  type: string;
  message: string;
  data?: unknown;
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
 * emits, so tests call the handlers the way the host does after it has parsed the input.
 */
function host() {
  let handlers: RpcHandlers<Contract> | undefined;
  const emitted: Emitted[] = [];
  let disposed = false;
  const entries = new Map<string, string>();
  const storage: SettingsStorage = {
    get: async (key) => {
      const value = entries.get(key);
      return value === undefined ? undefined : JSON.parse(value);
    },
    set: async (key, value) => void entries.set(key, JSON.stringify(value)),
  };
  const ctx = {
    storage,
    rpc: {
      register: async (_definition: Contract, registered: RpcHandlers<Contract>) => {
        handlers = registered;
        return {
          dispose: async () => {
            disposed = true;
          },
          events: {
            emit: async (...args: Emitted) => {
              // The host encodes event data with the contract's schema and fails on a mismatch.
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
    return handler(method.input.parse(input), context).then((output) => {
      // The host encodes a result with the output schema, and a typed error with its error schema.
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
function runtimeFor(om: ObservationalMemory, overrides: Partial<Runtime> = {}): Runtime {
  const shared = new Map<string, unknown>();
  return {
    options: parseOptions(undefined),
    status: createStatusStore({ flushMs: 10 }),
    shared: <T>(key: string, init: () => T): T => {
      if (!shared.has(key)) shared.set(key, init());
      return shared.get(key) as T;
    },
    engine: () => om,
    attach: async () => {
      throw new Error('unavailable');
    },
    clearSession: async () => {},
    ...overrides,
  } as Runtime;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('memory RPC of a location', () => {
  it('tells the TUI about an observation as it happens and answers status and observations', async () => {
    const { om, storage } = testEngine({});
    const runtime = runtimeFor(om);
    const location = host();
    const cleanup = await register(location.ctx, runtime);

    const before = (await location.call('status.get', { sessionID: 'ses_1' })) as { status: { messageThreshold: number } };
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
    expect(activity).toMatchObject({ sessionID: 'ses_1', kind: 'observation' });

    const status = (await location.call('status.get', { sessionID: 'ses_1' })) as {
      status: { observationTokens: number };
      activity: unknown[];
    };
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
    await (cleanup as () => Promise<void>)();
    expect(location.isDisposed()).toBe(true);
    const count = location.emitted.length;
    runtime.status.set('ses_1', { phase: 'observing' });
    await settle();
    expect(location.emitted).toHaveLength(count);
  });

  it('answers an empty record for a session nothing observed yet', async () => {
    const { om } = testEngine({});
    const location = host();
    await register(location.ctx, runtimeFor(om));

    await expect(location.call('observations.get', { sessionID: 'ses_new' })).resolves.toEqual({
      sessionID: 'ses_new',
      observationTokens: 0,
      generation: 0,
    });
  });

  it('saves a threshold from the dialog where the next model call picks it up', async () => {
    const { om } = testEngine({});
    const runtime = runtimeFor(om);
    const first = host();
    await register(first.ctx, runtime);

    await expect(first.call('settings.set', { messageTokens: 80_000 })).resolves.toEqual({
      values: { messageTokens: 80_000, observationTokens: 40_000 },
      defaults: { messageTokens: 60_000, observationTokens: 40_000 },
    });
    await expect(requestedThresholds(runtime, first.storage)).resolves.toEqual({
      messageTokens: 80_000,
      observationTokens: 40_000,
    });

    // Another location of the same process sees the change without reading storage again.
    const second = host();
    await register(second.ctx, runtime);
    await expect(second.call('settings.get', {})).resolves.toMatchObject({ values: { messageTokens: 80_000 } });
  });

  it('reports attach as unavailable with a reason the dialog can show', async () => {
    const { om } = testEngine({});
    const runtime = runtimeFor(om, {
      attach: async (sessionID, onProgress) => {
        onProgress(1, 3);
        expect(runtime.status.get(sessionID).attach).toEqual({ done: 1, total: 3 });
        throw new Error('unavailable: the session is a child session');
      },
    });
    const location = host();
    await register(location.ctx, runtime);

    const result = (await location.call('attach', { sessionID: 'ses_1' })) as TypedError;
    expect(result).toEqual({
      type: 'unavailable',
      message: 'Memory cannot attach to this session: the session is a child session',
      data: { reason: 'the session is a child session' },
    });
    expect(runtime.status.get('ses_1').attach).toBeUndefined();
    // The event that ends the progress bar passes the contract's schema.
    await settle();
    expect(location.emitted.at(-1)).toEqual(['status.changed', { status: expect.not.objectContaining({ attach: expect.anything() }) }]);
  });

  it('logs and rejects an attach that fails for another reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { om } = testEngine({});
    const location = host();
    await register(
      location.ctx,
      runtimeFor(om, {
        attach: async () => {
          throw new Error('database is locked');
        },
      }),
    );

    await expect(location.call('attach', { sessionID: 'ses_1' })).rejects.toThrow('database is locked');
    expect(warn).toHaveBeenCalledWith('[mastra-om] The attach memory request failed: database is locked');
  });

  it('clears a session and resets its counters', async () => {
    const { om } = testEngine({});
    const cleared: string[] = [];
    const runtime = runtimeFor(om, {
      clearSession: async (sessionID) => {
        cleared.push(sessionID);
      },
    });
    runtime.status.set('ses_1', { observationTokens: 12_000, pendingTokens: 3_000, bufferedChunks: 2, managed: true });
    const location = host();
    await register(location.ctx, runtime);

    await expect(location.call('clear', { sessionID: 'ses_1' })).resolves.toEqual({});
    expect(cleared).toEqual(['ses_1']);
    expect(runtime.status.get('ses_1')).toMatchObject({
      observationTokens: 0,
      pendingTokens: 0,
      bufferedChunks: 0,
      managed: true,
    });
  });
});

describe('memory RPC when the options are invalid', () => {
  it('tells the TUI why memory is off and refuses changes', async () => {
    const location = host();
    const reason = 'observation.messageTokens: Too small: expected number to be >=5000';
    const cleanup = await registerInert(location.ctx, reason);

    const answer = (await location.call('status.get', { sessionID: 'ses_1' })) as {
      status: Record<string, unknown>;
      activity: unknown[];
    };
    expect(answer.activity).toEqual([]);
    expect(answer.status).toMatchObject({
      sessionID: 'ses_1',
      managed: false,
      reason: 'invalid-options',
      phase: 'idle',
      lastError: { message: reason },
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
    await expect(location.call('attach', { sessionID: 'ses_1' })).resolves.toMatchObject({
      type: 'unavailable',
      data: { reason },
    });
    await expect(location.call('settings.set', { messageTokens: 80_000 })).rejects.toThrow(reason);
    await expect(location.call('clear', { sessionID: 'ses_1' })).rejects.toThrow(reason);

    await (cleanup as () => Promise<void>)();
    expect(location.isDisposed()).toBe(true);
  });
});
