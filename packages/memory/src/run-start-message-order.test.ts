import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Memory } from './index';

const resourceId = 'order-resource';
const threadId = 'order-thread';
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

/** Run 1 calls the tool twice and then answers; every later request gets a plain answer. */
function createModel(prompts: unknown[][]) {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      const n = prompts.length;
      const content =
        n <= 2
          ? [{ type: 'tool-call' as const, toolCallId: `call-${n}`, toolName: 'work', input: JSON.stringify({ n }) }]
          : [
              { type: 'text-start' as const, id: 'text' },
              { type: 'text-delta' as const, id: 'text', delta: `answer ${n}` },
              { type: 'text-end' as const, id: 'text' },
            ];
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          ...content,
          { type: 'finish' as const, finishReason: n <= 2 ? ('tool-calls' as const) : ('stop' as const), usage },
        ]),
      };
    },
  });
}

/** One short label per prompt message, so a failure shows the two orders side by side. */
function outline(prompt: unknown[]) {
  return prompt
    .filter(message => (message as { role: string }).role !== 'system')
    .map(message => {
      const { role, content } = message as {
        role: string;
        content: { type: string; text?: string; toolCallId?: string }[];
      };
      return `${role}: ${content.map(part => part.text ?? `${part.type} ${part.toolCallId}`).join(' | ')}`;
    });
}

describe('message order when the next run starts', () => {
  it.each([
    { behavior: 'persist' as const, observational: false },
    { behavior: 'deliver' as const, observational: false },
    { behavior: 'persist' as const, observational: true },
    { behavior: 'deliver' as const, observational: true },
  ])(
    'keeps the first run in place after a mid-run notification: $behavior, observational memory $observational',
    async ({ behavior, observational }) => {
      const prompts: unknown[][] = [];
      const storage = new InMemoryStore();
      const model = createModel(prompts);
      const memory = new Memory({
        storage,
        options: {
          generateTitle: false,
          lastMessages: 40,
          ...(observational ? { observationalMemory: { enabled: true, scope: 'thread' as const, model } } : {}),
        },
      });
      const agent: Agent = new Agent({
        id: 'order-agent',
        name: 'order-agent',
        instructions: 'Work.',
        model,
        memory,
        tools: {
          work: createTool({
            id: 'work',
            description: 'Work.',
            inputSchema: z.object({ n: z.number() }),
            execute: async ({ n }) => {
              await new Promise(resolve => setTimeout(resolve, 10));
              if (n === 1) {
                const sent = agent.sendSignal(
                  { type: 'notification', tagName: 'notification-summary', contents: 'one pending' },
                  { resourceId, threadId, ifActive: { behavior } },
                );
                await sent.persisted;
              }
              await new Promise(resolve => setTimeout(resolve, 10));
              return { done: n };
            },
          }),
        },
      });
      const run = async (text: string) => {
        const stream = await agent.stream(text, { memory: { thread: threadId, resource: resourceId }, maxSteps: 5 });
        await stream.consumeStream();
      };

      await run('first question');
      const lastOfFirstRun = outline(prompts.at(-1)!);
      await run('second question');
      const firstOfSecondRun = outline(prompts.at(-1)!);

      expect(lastOfFirstRun).toHaveLength(behavior === 'deliver' ? 6 : 5);
      expect(firstOfSecondRun.slice(0, lastOfFirstRun.length)).toEqual(lastOfFirstRun);
      expect(firstOfSecondRun.filter(line => line.includes('one pending'))).toHaveLength(1);
    },
  );
});
