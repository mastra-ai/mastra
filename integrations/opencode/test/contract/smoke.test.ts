import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { DEFAULT_TEXT, PACKAGE_DIR, sharedRuntime, startHarness } from './harness.js';
import type { Harness } from './harness.js';

let harness: Harness;

beforeAll(async () => {
  harness = await startHarness();
});

afterAll(async () => {
  await harness?.close();
});

test('the built plugin is active and registers every module', async () => {
  const session = await harness.session('smoke');

  // Plugins load lazily per location; the session above makes this one load them.
  const ours = await harness.plugin('smoke', 'mastra-om');
  expect(ours.state).toEqual({ status: 'active' });
  // Every part a built package exports; the harness refuses to start without the desktop bundle.
  expect(ours.features).toEqual({ server: true, tui: true, rpc: true, gui: true });
  // Loaded from this package's directory, as a local plugin entry in the config names it.
  expect(ours.source.type).toBe('local');
  expect(path.resolve((ours.source as { path: string }).path)).toBe(path.resolve(PACKAGE_DIR));

  const registered = sharedRuntime()?.runtime?.registered;
  expect([...(registered?.values() ?? [])]).toEqual([
    ['agents', 'model', 'turn', 'session-end', 'handlers', 'compaction', 'lifecycle'],
  ]);

  // The database is opened in the isolated data home, never the developer's.
  expect(existsSync(path.join(process.env.XDG_DATA_HOME!, 'opencode', 'plugins', 'mastra-om', 'memory.db'))).toBe(true);

  // A turn runs end to end with the plugin loaded.
  const end = await harness.prompt(session.id, 'Say something.');
  expect(end.type).toBe('session.execution.succeeded');
  const context = await harness.sdk.sessions.context({ sessionID: session.id });
  const reply = context.findLast(message => message.type === 'assistant');
  expect(JSON.stringify(reply)).toContain(DEFAULT_TEXT);
});
