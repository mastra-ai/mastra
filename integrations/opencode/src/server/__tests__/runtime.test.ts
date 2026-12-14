import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Plugin } from '@opencode/plugin';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseOptions } from '../../config.js';
import type { RpcStatus } from '../../rpc.js';
import { createMirror } from '../mirror.js';
import { createProject } from '../project.js';
import { getRuntime } from '../runtime.js';
import type { RuntimeFactories } from '../runtime.js';
import { createStatusStore } from '../status.js';

const key = Symbol.for('mastra-om');
const globals = globalThis as Record<symbol, unknown>;

const factories: RuntimeFactories = {
  roleModel: () => () => {
    throw new Error('no model in this test');
  },
  statusStore: enabled => createStatusStore({ enabled }),
  mirror: createMirror,
  attach: async () => {
    throw new Error('unavailable');
  },
};

type DeletedEvent = { id: string; type: 'session.deleted'; data: { sessionID: string } };

// `deliver` feeds the runtime's event subscription.
function location(directory: string): Plugin.Context & { deliver(event: DeletedEvent): void } {
  const stored = new Map<string, unknown>();
  const pending: DeletedEvent[] = [];
  let wake: (() => void) | undefined;
  return {
    location: { directory },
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
    },
  } as unknown as Plugin.Context & { deliver(event: DeletedEvent): void };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 20));

const base = mkdtempSync(path.join(tmpdir(), 'mastra-om-runtime-'));
const previousData = process.env.XDG_DATA_HOME;
let run = 0;

beforeEach(() => {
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
    // Windows can keep a closed libsql file mapped until the worker exits.
  }
});

describe('process runtime', () => {
  it('stays open while a location is still setting up when the other one unloads', async () => {
    const options = parseOptions(undefined);
    const first = getRuntime(factories);
    const a = first.connect(createProject(location('/a'), options));
    await first.ready();
    a.registered(['turn']);

    // Location B reserves its place before awaiting anything, then A unloads mid-setup.
    const second = getRuntime(factories);
    expect(second).toBe(first);
    const b = second.connect(createProject(location('/b'), options));
    await a.disconnect();
    expect(second.disposed).toBe(false);
    await second.ready();
    b.registered(['turn']);
    expect([...second.registered.keys()]).toEqual(['/b']);

    await b.disconnect();
    expect(second.disposed).toBe(true);
  });

  it("keeps a session on its own directory's load through a reload, and shows the reload's options", async () => {
    const options = parseOptions(undefined);
    const runtime = getRuntime(factories);
    const b = runtime.connect(createProject(location('/b'), options));
    const old = createProject(location('/a'), options);
    const oldConnection = runtime.connect(old);
    await runtime.ready();
    runtime.session('ses_a').project = old;
    runtime.status.config('ses_a', { project: old.key, managed: true });
    const published: RpcStatus[] = [];
    runtime.status.subscribe(change => change.status && published.push(change.status));
    const reloaded = createProject(location('/a'), parseOptions({ enabled: false }));
    const reloadedConnection = runtime.connect(reloaded);
    expect(runtime.projectFor('ses_a')).toBe(old);
    await vi.waitFor(() => expect(published.map(status => status.reason)).toContain('disabled'));

    await oldConnection.disconnect();
    expect(runtime.projectFor('ses_a')).toBe(reloaded);
    await reloadedConnection.disconnect();
    await b.disconnect();
    expect(runtime.disposed).toBe(true);
  });

  it('removes the stored flags of a cleared session, keeps its helper sessions and resets its state', async () => {
    const runtime = getRuntime(factories);
    const ctx = location('/a');
    runtime.connect(createProject(ctx, parseOptions(undefined)));
    await runtime.ready();
    await ctx.storage.set('session/ses_1', { managed: true });
    await ctx.storage.set('helper/ses_1/contract/scripted', 'ses_helper');
    const before = runtime.session('ses_1');
    before.step = 3;
    before.lastUserId = 'msg_1';
    before.config = { thresholds: { messageTokens: 30_000, observationTokens: 40_000 } };
    const firstAbort = before.abort;

    await runtime.clearSession('ses_1');

    expect(await ctx.storage.get('session/ses_1')).toBeUndefined();
    expect(await ctx.storage.get('helper/ses_1/contract/scripted')).toBe('ses_helper');
    expect(firstAbort.signal.aborted).toBe(true);
    const after = runtime.session('ses_1');
    expect(after).toBe(before);
    expect(after.abort.signal.aborted).toBe(false);
    expect(after).toMatchObject({ step: 0, managed: { value: false } });
    expect(after.lastUserId).toBeUndefined();
    expect(after.config).toBeUndefined();
  });

  it('forgets a deleted session once the work queued on it finished', async () => {
    const runtime = getRuntime(factories);
    const ctx = location('/a');
    runtime.connect(createProject(ctx, parseOptions(undefined)));
    await runtime.ready();
    const state = runtime.session('ses_1');
    let releaseTurn!: () => void;
    const turn = state.mutex.run(() => new Promise<void>(resolve => (releaseTurn = resolve)));

    ctx.deliver({ id: 'evt_1', type: 'session.deleted', data: { sessionID: 'ses_1' } });
    await flush();
    expect(runtime.session('ses_1')).toBe(state);

    releaseTurn();
    await turn;
    await flush();
    expect(runtime.session('ses_1')).not.toBe(state);
  });
});
