import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { sharedRuntime, startHarness, until } from './harness.js';
import type { Harness } from './harness.js';
import { PROBE_PLUGIN, probe } from './probe.js';

// Host probes S2 and S5 from the design plan's spike table, which need the built plugin loaded
// as a user's config loads it: S2 opens its database, S5 counts locations on its runtime. Memory
// stays on, so these probes only create sessions and load locations; they never prompt or
// compact, which would run the plugin's own hooks against a scripted model with no Observer reply.

let harness: Harness;

beforeAll(async () => {
  harness = await startHarness({ packages: [PROBE_PLUGIN] });
});

afterAll(async () => {
  await harness?.close();
});

describe('S2 storage', () => {
  test('the plugin opens a LibSQL file database inside the host and reads back what it writes', async () => {
    await harness.session('s2');
    await harness.plugin('s2', 'mastra-om');
    const file = path.join(process.env.XDG_DATA_HOME!, 'opencode', 'plugins', 'mastra-om', 'memory.db');
    expect(existsSync(file)).toBe(true);

    // The runtime the built plugin created inside the host, through its own module copy.
    const runtime = sharedRuntime()?.runtime as unknown as {
      engine(sessionID: string): { getStorage(): MemoryStorageLike };
    };
    const storage = runtime.engine('ses_probe_s2').getStorage();
    const now = new Date();
    await storage.saveThread({
      thread: { id: 'ses_probe_s2', resourceId: 'probe', title: 'S2', createdAt: now, updatedAt: now, metadata: {} },
    });
    const thread = await storage.getThreadById({ threadId: 'ses_probe_s2' });
    expect(thread?.title).toBe('S2');
  });
});

/** The part of Mastra's memory storage the S2 probe calls. */
interface MemoryStorageLike {
  saveThread(input: { thread: Record<string, unknown> }): Promise<unknown>;
  getThreadById(input: { threadId: string }): Promise<{ title?: string } | null>;
}

describe('S5 module sharing', () => {
  test('two locations evaluate a local plugin module twice and share one runtime', async () => {
    await harness.session('s5-a');
    await harness.session('s5-b');
    await harness.plugin('s5-a', 'mastra-om');
    await harness.plugin('s5-b', 'mastra-om');
    const a = harness.location('s5-a').directory;
    const b = harness.location('s5-b').directory;

    // One evaluation of the probe plugin's module per location (the probe counts its own; this
    // does not count evaluations of @mastra/opencode): module state is not shared.
    const setups = probe().setups;
    expect(setups).toContain(a);
    expect(setups).toContain(b);
    expect(probe().evaluations.length).toBe(setups.length);
    expect(new Set(probe().evaluations).size).toBe(probe().evaluations.length);

    // The built plugin's runtime on globalThis holds both locations' registrations.
    const registered = await until(
      () => sharedRuntime()?.runtime?.registered,
      map => map !== undefined && map.has(a) && map.has(b),
    );
    expect(registered?.get(a)).toEqual(registered?.get(b));
  });
});
