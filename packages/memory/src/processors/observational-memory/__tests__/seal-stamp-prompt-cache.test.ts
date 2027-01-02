import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { Memory } from '../../../index';
import { getPartKeys } from '../observation-turn/step';

type LanguageModelV2StreamPart =
  Awaited<ReturnType<MockLanguageModelV2['doStream']>>['stream'] extends ReadableStream<infer Part> ? Part : never;

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const STEPS = 30;

function stream(text: string, calls: LanguageModelV2StreamPart[] = []) {
  return {
    stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: text },
      { type: 'text-end', id: 't' },
      ...calls,
      { type: 'finish', finishReason: calls.length ? 'tool-calls' : 'stop', usage },
    ]),
  };
}

describe('sealed messages and the prompt cache', () => {
  it('removes the messages a summary replaces in the same request that adds it', async ({ onTestFinished }) => {
    // Two seals in the same millisecond would hide the changed timestamp on fast machines.
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => ++now);
    onTestFinished(() => clock.mockRestore());
    const requests: string[][] = [];
    const main = new MockLanguageModelV2({
      doStream: async ({ prompt }) => {
        requests.push(
          prompt.flatMap(message =>
            [message.content]
              .flat()
              .map(part =>
                JSON.stringify([message.role, part], (key, value) => (key === 'providerOptions' ? undefined : value)),
              ),
          ),
        );
        const n = requests.length;
        if (n === STEPS) return stream('Done');
        return stream(
          `Step ${n}`,
          [0, 1, 2].map(c => ({
            type: 'tool-call',
            toolCallId: `call-${n}-${c}`,
            toolName: 'look',
            input: JSON.stringify({ n: n * 10 + c }),
          })),
        );
      },
    });
    let summaries = 0;
    const summary = () => `<observations>\n* SUMMARY-${++summaries}\n</observations>`;
    const observer = new MockLanguageModelV2({
      doStream: async () => stream(summary()),
      doGenerate: async () => ({
        content: [{ type: 'text', text: summary() }],
        finishReason: 'stop',
        usage,
        warnings: [],
      }),
    });
    const memory = new Memory({
      storage: new InMemoryStore(),
      options: { lastMessages: false, observationalMemory: { model: observer } },
    });
    const agent = new Agent({
      id: 'cache',
      name: 'cache',
      instructions: 'Look around.',
      model: main,
      memory,
      tools: {
        look: createTool({
          id: 'look',
          description: 'Look',
          inputSchema: z.object({ n: z.number() }),
          execute: async ({ n }) => {
            // Finish the previous buffer before the next step can activate it.
            await memory.settled();
            return `result ${n} `.repeat(400);
          },
        }),
      },
    });
    const run = await agent.stream('Go', { memory: { thread: 't', resource: 'r' }, maxSteps: STEPS + 5 });
    await run.consumeStream();
    await memory.settled();

    const summariesIn = (request: string[]) => [...new Set(request.join().match(/SUMMARY-\d+/g) ?? [])].join();
    const swaps: number[] = [];
    const changedWithoutSummary: number[] = [];
    requests.forEach((request, i) => {
      if (i === 0) return;
      const before = requests[i - 1]!;
      if (summariesIn(request) !== summariesIn(before)) swaps.push(i + 1);
      else if (before.some((block, k) => block !== request[k])) changedWithoutSummary.push(i + 1);
    });
    expect(requests).toHaveLength(STEPS);
    expect(swaps.length).toBeGreaterThan(0);
    expect(changedWithoutSummary).toEqual([]);
  });

  it('ignores only the seal stamp when it compares parts', () => {
    const keys = (part: object) => getPartKeys({ content: { parts: [part] } } as unknown as MastraDBMessage);
    const text = { type: 'text', text: 'a' };
    const sealed = { mastra: { sealedAt: 1 } };
    expect(keys({ ...text, metadata: sealed })).toEqual(keys(text));
    expect(keys({ type: 'step-start', metadata: { mastra: { sealedAt: 2 } } })).toEqual(keys({ type: 'step-start' }));
    expect(keys({ ...text, metadata: { app: 1, ...sealed } })).toEqual(keys({ ...text, metadata: { app: 1 } }));
    expect(keys({ ...text, metadata: { app: 2 } })).not.toEqual(keys({ ...text, metadata: { app: 1 } }));
    const metadata = { mastra: { other: true }, app: 1 };
    expect(keys({ ...text, metadata: { ...metadata, mastra: { other: true, sealedAt: 2 } } })).toEqual(
      keys({ ...text, metadata }),
    );
    expect(keys({ ...text, metadata })).not.toEqual(keys({ ...text, metadata: { app: 1 } }));
    expect(keys({ ...text, metadata: { sealedAt: 1 } })).not.toEqual(keys(text));
  });
});
