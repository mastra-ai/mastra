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

/** A location context with the parts the runtime touches: its directory, events and storage. */
function location(directory: string): Plugin.Context {
  const stored = new Map<string, unknown>();
  return {
    location: { directory },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {},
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
  } as unknown as Plugin.Context;
}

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

  it('gives a build a newer build retired a disposed runtime that never opens the database', async () => {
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

  it('removes the stored flags of a cleared session, keeps its helper sessions and forgets its state', async () => {
    const runtime = getRuntime(parseOptions(undefined), factories);
    const ctx = location('/a');
    runtime.connect(ctx);
    await runtime.ready();
    await ctx.storage.set('session/ses_1', { managed: true });
    await ctx.storage.set('helper/ses_1/contract/scripted', 'ses_helper');
    await ctx.storage.set('helper/ses_2/contract/scripted', 'ses_other');
    const before = runtime.session('ses_1');
    before.step = 3;

    await runtime.clearSession('ses_1');

    expect(await ctx.storage.get('session/ses_1')).toBeUndefined();
    // Helper sessions are transport and stay for reuse after a memory clear.
    expect(await ctx.storage.get('helper/ses_1/contract/scripted')).toBe('ses_helper');
    expect(await ctx.storage.get('helper/ses_2/contract/scripted')).toBe('ses_other');
    expect(before.abort.signal.aborted).toBe(true);
    expect(runtime.session('ses_1')).not.toBe(before);
  });
});
