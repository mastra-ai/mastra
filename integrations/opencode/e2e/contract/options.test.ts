import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { MastraOm } from '../../src/rpc.js';
import { PACKAGE_DIR, startHarness } from './harness.js';
import type { Harness } from './harness.js';
import { runtime, units } from './memory.js';

// One OpenCode server serves several projects; each project's opencode.json sets its own options.
const PROJECTS = {
  memory: { observation: { messageTokens: 20_000 } },
  off: { enabled: false },
  norecall: { recall: false, observation: { messageTokens: 25_000 } },
} as const;

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function project(h: Harness, name: string, options: unknown, config: Record<string, unknown> = {}) {
  const { directory } = h.location(name);
  writeFileSync(
    path.join(directory, 'opencode.json'),
    JSON.stringify({ plugins: [{ package: PACKAGE_DIR, options }], ...config }),
  );
  const session = await h.session(name);
  await h.plugin(name, 'mastra-om');
  const prompt = `Hello from ${name}.`;
  expect((await h.prompt(session.id, prompt)).type).toBe('session.execution.succeeded');
  const request = h.model.requests.find(r => r.tools.length > 0 && r.user.includes(prompt));
  expect(request).toBeDefined();
  return { id: session.id, tools: request!.tools };
}

describe('options of several projects in one OpenCode server', () => {
  // A fresh server per case, so the first project to load creates the runtime.
  test.each([
    ['memory-first', ['memory', 'off', 'norecall'] as const],
    ['off-first', ['off', 'norecall', 'memory'] as const],
  ])('each project keeps its own options, %s', async (label, order) => {
    const h = (harness = await startHarness({ perLocation: true }));
    const opened: Partial<Record<keyof typeof PROJECTS, { id: string; tools: string[] }>> = {};
    for (const name of order) opened[name] = await project(h, `${label}-${name}`, PROJECTS[name]);
    const { memory, off, norecall } = opened;

    expect(await units(off!.id)).toEqual([]);
    expect(runtime().status.get(off!.id)).toMatchObject({ managed: false, reason: 'disabled' });
    expect(off!.tools).not.toContain('recall');
    // Before its first message, a session there answers off from the asking project's options.
    const fresh = await h.session(`${label}-off`);
    const location = h.location(`${label}-off`);
    const asked = await h.sdk.rpc(MastraOm)['status.get']({ sessionID: fresh.id }, { location });
    expect(asked.status).toMatchObject({ managed: false, reason: 'disabled' });

    expect((await units(memory!.id)).length).toBeGreaterThan(0);
    expect(runtime().session(memory!.id).config?.thresholds?.messageTokens).toBe(20_000);
    expect(memory!.tools).toContain('recall');

    expect((await units(norecall!.id)).length).toBeGreaterThan(0);
    expect(runtime().session(norecall!.id).config?.thresholds?.messageTokens).toBe(25_000);
    expect(norecall!.tools).not.toContain('recall');
  });

  test("default thresholds follow the session model's window, capped by the Observer's", async () => {
    const h = (harness = await startHarness({
      options: {},
      limits: { session: { context: 1_000_000, output: 64_000 }, alt: { context: 200_000, output: 32_000 } },
      config: { agents: { 'mastra-observer': { model: 'alt/helper' } } },
    }));
    const session = await h.session('window');
    await h.plugin('window', 'mastra-om');
    expect((await h.prompt(session.id, 'Hello.')).type).toBe('session.execution.succeeded');
    // 15% and 20% of 1,000,000; the Observer's 200,000 window caps messages at 70,370 and the
    // Reflector (the session's small model) caps observations at its 64,000 output.
    const thresholds = runtime().session(session.id).config?.thresholds;
    expect(thresholds).toEqual({ messageTokens: 70_370, observationTokens: 64_000 });
  });

  // A project can give a model id its own limits, so each project's window is its own.
  test.each([
    ['large-first', [1_000_000, 160_000]],
    ['small-first', [160_000, 1_000_000]],
  ])('the same model id with a different window per project, %s', async (label, windows) => {
    const h = (harness = await startHarness({ perLocation: true }));
    const thresholds = new Map<number, unknown>();
    for (const context of windows) {
      const scripted = { limit: { context, output: 128_000 } };
      const { id } = await project(h, `${label}-${context}`, {}, { providers: { contract: { models: { scripted } } } });
      thresholds.set(context, runtime().session(id).config?.thresholds);
    }
    // 15% of 1,000,000 stops at the 100,000 ceiling; 160,000 leaves a guard budget of 73,043.
    expect(thresholds.get(1_000_000)).toEqual({ messageTokens: 100_000, observationTokens: 128_000 });
    expect(thresholds.get(160_000)).toEqual({ messageTokens: 21_070, observationTokens: 28_093 });
  });

  test('a session answers its stored status from any project', async () => {
    const h = (harness = await startHarness({ perLocation: true }));
    const memory = await project(h, 'stored-memory', PROJECTS.memory);
    await project(h, 'stored-norecall', PROJECTS.norecall);
    // As after a restart: no status and no config in the process.
    delete runtime().session(memory.id).config;
    runtime().status.reset(memory.id);

    const rpc = h.sdk.rpc(MastraOm);
    const { status } = await rpc['status.get']({ sessionID: memory.id }, { location: h.location('stored-norecall') });
    expect(status).toMatchObject({ managed: true, messageThreshold: 20_000, models: expect.any(Object) });
  });

  // The `/memory` override is global; each project keeps its own default.
  test('a save sticks for every project from its next message, and a reset returns each to its own default', async () => {
    const h = (harness = await startHarness({ perLocation: true }));
    const memory = await project(h, 'save-memory', PROJECTS.memory);
    const norecall = await project(h, 'save-norecall', PROJECTS.norecall);
    const rpc = h.sdk.rpc(MastraOm);
    const read = (name: string) => rpc['settings.get']({}, { location: h.location(name) });
    const save = (name: string, messageTokens: number | null) =>
      rpc['settings.set']({ messageTokens }, { location: h.location(name) });
    const next = async (id: string) => {
      await h.prompt(id, 'Next.');
      return runtime().status.get(id).messageThreshold;
    };

    // 20,000 is the saving project's own default.
    await save('save-memory', 20_000);
    await expect(read('save-norecall')).resolves.toMatchObject({ values: { messageTokens: 20_000 } });
    expect(runtime().status.get(norecall.id).messageThreshold).toBe(25_000);
    expect(await next(norecall.id)).toBe(20_000);

    await save('save-norecall', null);
    await expect(read('save-memory')).resolves.toMatchObject({ values: { messageTokens: 20_000 } });
    await expect(read('save-norecall')).resolves.toMatchObject({ values: { messageTokens: 25_000 } });
    expect(await next(memory.id)).toBe(20_000);
    expect(await next(norecall.id)).toBe(25_000);
  });
});
