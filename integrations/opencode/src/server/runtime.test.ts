import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Plugin } from '@opencode/plugin';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseOptions } from '../config.js';
import type { RuntimeFactories } from './contracts.js';
import { createMirror } from './mirror.js';
import { getRuntime } from './runtime.js';
import { createStatusStore } from './status.js';

const key = Symbol.for('mastra-om');
const globals = globalThis as Record<symbol, unknown>;

const factories: RuntimeFactories = {
  roleModel: () => () => {
    throw new Error('no model in this test');
  },
  statusStore: createStatusStore,
  mirror: createMirror,
  attach: async () => {
    throw new Error('unavailable');
  },
};

type DeletedEvent = { id: string; type: 'session.deleted'; data: { sessionID: string } };

/**
 * A location context with the parts the runtime touches: its directory, events and storage.
 * Events the test hands to `deliver` reach the runtime's subscription.
 */
function location(directory: string): Plugin.Context & { deliver(event: DeletedEvent): void } {
  const stored = new Map<string, unknown>();
  const pending: DeletedEvent[] = [];
  let wake: (() => void) | undefined;
  return {
    location: { directory },
    /** Queues an event for the stream and wakes its reader. */
    deliver(event: DeletedEvent) {
      pending.push(event);
      wake?.();
    },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          signal?.addEventListener('abort', () => wake?.());
          while (!signal?.aborted) {
            const next = pending.shift();
            if (next) yield next;
            else await new Promise<void>(resolve => (wake = resolve));
          }
        },
      }),
    },
    storage: {
      get: async (name: string) => stored.get(name),
      set: async (name: string, value: unknown) => void stored.set(name, value),
      remove: async (name: string) => void stored.delete(name),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...stored].filter(([name]) => name.startsWith(prefix)).map(([name, value]) => ({ key: name, value })),
      }),
    },
  } as unknown as Plugin.Context & { deliver(event: DeletedEvent): void };
}

/** Lets the runtime's event stream and handlers run. */
const flush = () => new Promise(resolve => setTimeout(resolve, 20));

const base = mkdtempSync(path.join(tmpdir(), 'mastra-om-runtime-'));
const previousData = process.env.XDG_DATA_HOME;
let run = 0;

beforeEach(() => {
  // A fresh data home per test, so each one opens its own database file.
  process.env.XDG_DATA_HOME = path.join(base, String(run++));
  delete globals[key];
});

afterEach(async () => {
  const entry = globals[key] as { runtime?: { dispose(): Promise<void> } } | undefined;
  await entry?.runtime?.dispose();
  delete globals[key];
});

afterAll(() => {
  if (previousData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = previousData;
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    // Windows can keep a closed libsql file mapped until the worker exits; the OS temp cleanup
    // removes it later.
  }
});

describe('process runtime', () => {
  it('stays open while a location is still setting up when the other one unloads', async () => {
    const options = parseOptions(undefined);
    const first = getRuntime(options, factories);
    const a = first.connect(location('/a'));
    await first.ready();
    a.registered(['turn']);

    // Location B reserves its place before awaiting anything, then A unloads mid-setup.
    const second = getRuntime(options, factories);
    expect(second).toBe(first);
    const b = second.connect(location('/b'));
    await a.disconnect();
    expect(second.disposed).toBe(false);
    await second.ready();
    b.registered(['turn']);
    expect([...second.registered.keys()]).toEqual(['/b']);

    await b.disconnect();
    expect(second.disposed).toBe(true);
  });

  it('reopens the database for the next location after the last one left', async () => {
    const options = parseOptions(undefined);
    const first = getRuntime(options, factories);
    const a = first.connect(location('/a'));
    await first.ready();
    await a.disconnect();

    const next = getRuntime(options, factories);
    expect(next).not.toBe(first);
    next.connect(location('/a'));
    await next.ready();
    expect(next.engine('ses_1').getStorage()).toBeDefined();
    await expect(first.ready()).rejects.toThrow(/disposed/);
    expect(() => first.engine('ses_1')).toThrow(/disposed/);
  });

  it('gives a retired build a disposed runtime that never opens the database', async () => {
    const options = parseOptions(undefined);
    const current = getRuntime(options, factories);
    const entry = globals[key] as { build: string; retired: Set<string> };
    // Pretend a newer build took over and retired this one.
    globals[key] = { ...entry, build: 'newer-build', runtime: undefined, retired: new Set([entry.build]) };
    await current.dispose();

    const stale = getRuntime(options, factories);
    expect(stale.disposed).toBe(true);
    await expect(stale.ready()).rejects.toThrow(/disposed/);
    expect((globals[key] as { build: string }).build).toBe('newer-build');
  });

  it('shares one value per key across every location of the process', async () => {
    const runtime = getRuntime(parseOptions(undefined), factories);
    const nonces = runtime.shared('nonces', () => new Map<string, string>());
    nonces.set('n1', 'ses_1');
    expect(
      getRuntime(parseOptions(undefined), factories)
        .shared('nonces', () => new Map())
        .get('n1'),
    ).toBe('ses_1');
  });

  it('removes the stored flags of a cleared session, keeps its helper sessions and resets its state', async () => {
    const runtime = getRuntime(parseOptions(undefined), factories);
    const ctx = location('/a');
    runtime.connect(ctx);
    await runtime.ready();
    await ctx.storage.set('session/ses_1', { managed: true });
    await ctx.storage.set('helper/ses_1/contract/scripted', 'ses_helper');
    await ctx.storage.set('helper/ses_2/contract/scripted', 'ses_other');
    const before = runtime.session('ses_1');
    before.step = 3;
    before.lastUserId = 'msg_1';
    before.thresholds = { messageTokens: 30_000, observationTokens: 40_000 };
    const firstAbort = before.abort;

    await runtime.clearSession('ses_1');

    expect(await ctx.storage.get('session/ses_1')).toBeUndefined();
    // Helper sessions carry model requests and stay for reuse after a memory clear.
    expect(await ctx.storage.get('helper/ses_1/contract/scripted')).toBe('ses_helper');
    expect(await ctx.storage.get('helper/ses_2/contract/scripted')).toBe('ses_other');
    expect(firstAbort.signal.aborted).toBe(true);
    const after = runtime.session('ses_1');
    expect(after).toBe(before);
    expect(after.abort.signal.aborted).toBe(false);
    expect(after).toMatchObject({ step: 0, managed: { value: false } });
    expect(after.lastUserId).toBeUndefined();
    expect(after.thresholds).toBeUndefined();
  });

  it('never runs two turns of one session side by side across a clear', async () => {
    const runtime = getRuntime(parseOptions(undefined), factories);
    runtime.connect(location('/a'));
    await runtime.ready();
    const state = runtime.session('ses_1');
    const order: string[] = [];
    let releaseTurn!: () => void;
    const turnHeld = new Promise<void>(resolve => (releaseTurn = resolve));

    const turn1 = state.mutex.run(async () => {
      order.push('turn-1:start');
      await turnHeld;
      order.push('turn-1:end');
    });
    const clearing = runtime.clearSession('ses_1');
    // A turn that took the state before the clear and queues behind it.
    const turn2 = state.mutex.run(async () => {
      order.push('turn-2:start');
      await flush();
      order.push('turn-2:end');
    });
    releaseTurn();
    await clearing;
    // A caller arriving after the clear gets the same object, so it queues behind turn 2.
    const turn3 = runtime.session('ses_1').mutex.run(async () => {
      order.push('turn-3');
    });
    await Promise.all([turn1, turn2, turn3]);

    expect(order).toEqual(['turn-1:start', 'turn-1:end', 'turn-2:start', 'turn-2:end', 'turn-3']);
  });

  it('forgets a deleted session once the work queued on it finished', async () => {
    const runtime = getRuntime(parseOptions(undefined), factories);
    const ctx = location('/a');
    runtime.connect(ctx);
    await runtime.ready();
    const state = runtime.session('ses_1');
    let releaseTurn!: () => void;
    const turn = state.mutex.run(() => new Promise<void>(resolve => (releaseTurn = resolve)));

    ctx.deliver({ id: 'evt_1', type: 'session.deleted', data: { sessionID: 'ses_1' } });
    await flush();
    // The running turn still holds the object.
    expect(runtime.session('ses_1')).toBe(state);

    releaseTurn();
    await turn;
    await flush();
    expect(runtime.session('ses_1')).not.toBe(state);
  });

  it('keeps no state for a deleted session that a late handler asks for', async () => {
    const runtime = getRuntime(parseOptions(undefined), factories);
    const ctx = location('/a');
    runtime.connect(ctx);
    await runtime.ready();
    runtime.session('ses_1');
    ctx.deliver({ id: 'evt_1', type: 'session.deleted', data: { sessionID: 'ses_1' } });
    await flush();

    // Each late call gets usable state, and none of it is kept.
    const late = runtime.session('ses_1');
    late.step = 4;
    expect(runtime.session('ses_1')).not.toBe(late);
    expect(runtime.session('ses_1').step).toBe(0);
    await runtime.clearSession('ses_1');
    expect(runtime.session('ses_1')).not.toBe(runtime.session('ses_1'));
  });
});
