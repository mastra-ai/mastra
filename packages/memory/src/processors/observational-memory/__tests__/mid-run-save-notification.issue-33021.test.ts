import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Memory } from '../../../index';

/**
 * Issue #33021: `MessageHistory.persistMessages` returned right after calling a
 * `persistMessagesHook` and never called `noteThreadMessagesSaved`, so a hook-backed
 * save (Observational Memory saves each step mid-run) never reached the thread
 * stream's save listener. `trimSaved` therefore never ran during the run, and a
 * subscriber that joined during the next step was replayed steps that were already
 * stored.
 *
 * The first case runs a durable agent with Observational Memory (the hook-backed
 * save path). The second is the control: with Observational Memory off and
 * `savePerStep` on, the same run saves through plain storage, which already
 * notifies, so the saved step is trimmed.
 */

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

const THREAD_ID = 'thread-1';
const RESOURCE_ID = 'user-1';

type StreamPart = Record<string, unknown>;

function finish(reason: 'stop' | 'tool-calls') {
  return { type: 'finish' as const, finishReason: { unified: reason, raw: reason }, usage };
}

function textPart(id: string, text: string): StreamPart[] {
  return [
    { type: 'text-start', id },
    { type: 'text-delta', id, delta: text },
    { type: 'text-end', id },
  ];
}

/** A model that replays one hand-written step per call and then repeats the last one. */
function scriptedModel(steps: StreamPart[][]) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    specificationVersion: 'v4' as const,
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text' as const, text: 'unused' }],
      finishReason: { unified: 'stop' as const, raw: 'stop' as const },
      usage,
      warnings: [],
    }),
    doStream: async () => {
      const step = steps[Math.min(calls, steps.length - 1)]!;
      calls += 1;
      return {
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            for (const part of step) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  };
}

let mastra: Mastra | undefined;

afterEach(async () => {
  await mastra?.stopWorkers();
  mastra = undefined;
});

async function runScenario(mode: 'om' | 'per-step') {
  const storage = new InMemoryStore();
  const mainModel = scriptedModel([
    [
      ...textPart('t1', 'Step one.'),
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'fast', input: '{}' },
      finish('tool-calls'),
    ],
    [
      ...textPart('t2', 'Step two.'),
      { type: 'tool-call', toolCallId: 'call-2', toolName: 'slow', input: '{}' },
      finish('tool-calls'),
    ],
    [...textPart('t3', 'Step three.'), finish('stop')],
  ]);
  // Large thresholds keep the observation and reflection passes out of the way: this
  // test is about the step save, not about observation.
  const observerModel = scriptedModel([[...textPart('o', 'observation'), finish('stop')]]);

  let markSlowStarted: () => void = () => {};
  const slowStarted = new Promise<void>(resolve => {
    markSlowStarted = () => resolve();
  });
  let releaseSlow: () => void = () => {};
  const slowGate = new Promise<void>(resolve => {
    releaseSlow = () => resolve();
  });

  const fast = createTool({
    id: 'fast',
    description: 'A fast tool.',
    inputSchema: z.object({}),
    outputSchema: z.object({ ok: z.number() }),
    execute: async () => ({ ok: 1 }),
  });
  // Step two is held open by this tool, so the subscriber joins while the second
  // step is still running.
  const slow = createTool({
    id: 'slow',
    description: 'A slow tool.',
    inputSchema: z.object({}),
    outputSchema: z.object({ ok: z.number() }),
    execute: async () => {
      markSlowStarted();
      await slowGate;
      return { ok: 2 };
    },
  });

  const memory = new Memory({
    storage,
    options: {
      lastMessages: 20,
      ...(mode === 'om'
        ? {
            observationalMemory: {
              model: observerModel as any,
              observation: { messageTokens: 1_000_000 },
              reflection: { observationTokens: 1_000_000 },
            },
          }
        : {}),
    },
  });

  const agent = createDurableAgent({
    agent: new Agent({
      id: 'mid-run-save-notification',
      name: 'Mid-run save notification',
      instructions: 'Run the tools.',
      model: mainModel as any,
      memory,
      tools: { fast, slow },
    }),
  });
  mastra = new Mastra({ storage, agents: { 'mid-run-save-notification': agent }, logger: false });
  const registered = mastra.getAgent('mid-run-save-notification');

  let runDone: Promise<void> | undefined;
  let consume: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined;

  try {
    const streamOptions: any = { memory: { thread: THREAD_ID, resource: RESOURCE_ID } };
    if (mode === 'per-step') streamOptions.savePerStep = true;

    const run = await registered.stream('go', streamOptions);
    runDone = (async () => {
      try {
        for await (const _chunk of run.fullStream) {
          // Drain the run so it progresses.
        }
      } catch {
        // The assertions below are about what the subscriber saw.
      }
    })();

    // Step one is persisted and step two is in flight behind the slow tool.
    await slowStarted;

    await vi.waitFor(
      async () => {
        const { messages } = await memory.recall({ threadId: THREAD_ID, resourceId: RESOURCE_ID });
        expect(messages.some(message => JSON.stringify(message.content ?? '').includes('Step one.'))).toBe(true);
      },
      { timeout: 10_000 },
    );

    // A plain subscriber: no `withInitialHistory`, so nothing here comes from saved
    // history. Everything it sees is replayed from the run's live buffer.
    const subscription = await registered.subscribeToThread({ threadId: THREAD_ID, resourceId: RESOURCE_ID });
    unsubscribe = () => subscription.unsubscribe();

    const replayed: any[] = [];
    consume = (async () => {
      for await (const chunk of subscription.stream as AsyncIterable<any>) {
        replayed.push(chunk);
      }
    })();

    await vi.waitFor(
      () => {
        expect(
          replayed.some(chunk => chunk.type === 'text-delta' && chunk.payload?.text === 'Step two.'),
        ).toBe(true);
      },
      { timeout: 10_000 },
    );

    return {
      replayedText: replayed.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload?.text),
      replayedToolCallIds: replayed.filter(chunk => chunk.type === 'tool-call').map(chunk => chunk.payload?.toolCallId),
    };
  } finally {
    releaseSlow();
    unsubscribe?.();
    await runDone?.catch(() => undefined);
    await consume?.catch(() => undefined);
  }
}

describe('Mid-run save notification for hook-backed saves (#33021)', () => {
  it('does not replay a saved Observational Memory step to a subscriber that joins during the next step (#33021)', async () => {
    const { replayedText, replayedToolCallIds } = await runScenario('om');

    // The step that is still running reaches the subscriber.
    expect(replayedText).toContain('Step two.');
    expect(replayedToolCallIds).toContain('call-2');

    // The step that was already persisted mid-run does not.
    expect(replayedText).not.toContain('Step one.');
    expect(replayedToolCallIds).not.toContain('call-1');
  });

  it('replays the same baseline when Observational Memory is off and savePerStep is on', async () => {
    const { replayedText, replayedToolCallIds } = await runScenario('per-step');

    expect(replayedText).toContain('Step two.');
    expect(replayedToolCallIds).toContain('call-2');
    expect(replayedText).not.toContain('Step one.');
    expect(replayedToolCallIds).not.toContain('call-1');
  });
});
