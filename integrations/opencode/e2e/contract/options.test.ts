import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { PACKAGE_DIR, startHarness } from './harness.js';
import type { Harness } from './harness.js';
import { runtime, units } from './memory.js';

// One OpenCode server serves several projects; each project's opencode.json sets its own options.
const PROJECTS = {
  memory: { observation: { messageTokens: 20_000 } },
  off: { enabled: false },
  norecall: { recall: false, observation: { messageTokens: 30_000 } },
} as const;

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function project(h: Harness, name: string, options: unknown) {
  const { directory } = h.location(name);
  writeFileSync(
    path.join(directory, 'opencode.json'),
    JSON.stringify({ plugins: [{ package: PACKAGE_DIR, options }] }),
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

    expect((await units(memory!.id)).length).toBeGreaterThan(0);
    expect(runtime().session(memory!.id).thresholds?.messageTokens).toBe(20_000);
    expect(memory!.tools).toContain('recall');

    expect((await units(norecall!.id)).length).toBeGreaterThan(0);
    expect(runtime().session(norecall!.id).thresholds?.messageTokens).toBe(30_000);
    expect(norecall!.tools).not.toContain('recall');
  });
});
