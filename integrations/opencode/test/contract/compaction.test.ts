import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { resourceIdOf } from '../../src/server/mirror.js';
import { startHarness } from './harness.js';
import type { Harness } from './harness.js';
import {
  AFTER_PLUGIN,
  agentRequests,
  beforePlugin,
  bulk,
  coverage,
  invalid,
  runtime,
  scriptMemoryModels,
  texts,
} from './memory.js';

// The compaction hook in a real in-process OpenCode host with the built plugin: a manual
// compaction and a provider overflow on a managed session are served from observations, and the
// next model request carries the checkpoint, the observations and nothing twice.

/** The start of the summary the plugin hands OpenCode (`SUMMARY_KEPT` in src/server/compaction.ts). */
const SUMMARY = 'Earlier messages of this conversation are summarized in the <observations> block of the system prompt';

/** Tokens the plugin keeps as text beside the summary (`KEEP_TOKENS` in src/server/compaction.ts). */
const KEEP_TOKENS = 4_000;

let harness: Harness;
let models: ReturnType<typeof scriptMemoryModels>;

beforeAll(async () => {
  // A threshold high enough that the prompts below are neither observed nor blocked on by the
  // turn driver before the compaction.
  harness = await startHarness({
    options: { observation: { messageTokens: 20_000 } },
    plugins: [beforePlugin],
    packages: [AFTER_PLUGIN],
  });
  models = scriptMemoryModels(harness);
});

afterAll(async () => {
  await harness?.close();
});

describe('compaction of a managed session', () => {
  test('a manual compaction is served from observations and the next request repeats nothing', async () => {
    const session = await harness.session('compaction-manual');
    await harness.plugin('compaction-manual', 'mastra-om');
    for (const label of ['FIRSTASK', 'SECONDASK']) {
      expect((await harness.prompt(session.id, `${label}: ${bulk(label, 3_000)}`)).type).toBe('session.execution.succeeded');
    }
    const kept = 'Third request, kept beside the summary.';
    await harness.prompt(session.id, kept);
    // Precondition: more pending than the kept range holds, so the catch-up has something to observe.
    expect(runtime().status.get(session.id)).toMatchObject({ managed: true });
    expect(runtime().status.get(session.id).pendingTokens).toBeGreaterThan(KEEP_TOKENS);

    await harness.sdk.sessions.compact({ sessionID: session.id });
    await harness.waitFor('session.compaction.ended', (event) => event.data.sessionID === session.id);
    // Observed by the catch-up, or by background buffering it activated.
    expect(models.observer.length).toBeGreaterThan(0);
    expect((await runtime().engine(session.id).getRecord(session.id, resourceIdOf(session.id)))?.activeObservations).toBeTruthy();
    const rows = await harness.sdk.sessions.context({ sessionID: session.id });
    expect(rows[0]).toMatchObject({ type: 'compaction', status: 'completed', summary: expect.stringContaining(SUMMARY) });

    const since = harness.model.requests.length;
    await harness.prompt(session.id, 'Fourth request after compaction.');
    const [request] = agentRequests(harness, since);
    const all = texts(request!).join('\n');
    expect(all).toContain('<conversation-checkpoint>');
    expect(all.split(kept)).toHaveLength(2);
    expect(all).not.toContain('FIRSTASK item 0');
    expect(request!.system.join('\n')).toContain('<observations>');
    expect(texts(request!).at(-1)).toBe('Fourth request after compaction.');
    expect(invalid(request!.messages)).toEqual([]);
    expect(coverage(session.id)).toEqual([]);
  });

  test('an overflow is recovered through the hook and the retry keeps the request', async () => {
    const session = await harness.session('compaction-overflow');
    await harness.plugin('compaction-overflow', 'mastra-om');
    await harness.prompt(session.id, `OVERFLOWPREP: ${bulk('OVERFLOWPREP', 6_000)}`);
    expect(runtime().status.get(session.id).pendingTokens).toBeGreaterThan(KEEP_TOKENS);

    const since = harness.model.requests.length;
    harness.model.enqueue({ overflow: true }, { text: 'Answer after the retry.' });
    const end = await harness.prompt(session.id, 'This request overflows.');
    expect(end.type).toBe('session.execution.succeeded');

    const [overflowed, retry] = agentRequests(harness, since);
    expect(texts(overflowed!).at(-1)).toBe('This request overflows.');
    // The plugin's continuation message, then the checkpoint holding the request as recent text.
    const retried = texts(retry!);
    expect(retried).toHaveLength(2);
    expect(retried[0]).toContain('<system-reminder>');
    expect(retried[1]).toContain(SUMMARY);
    expect(retried[1]).toContain('[User]: This request overflows.');
    expect(retried.join('\n').split('This request overflows.')).toHaveLength(2);
    expect(retried.join('\n')).not.toContain('OVERFLOWPREP item 0');
    expect(retry!.system.join('\n')).toContain('<observations>');
    expect(invalid(retry!.messages)).toEqual([]);
    expect(coverage(session.id)).toEqual([]);
  });
});
