/**
 * Observational memory turned on only in the call's `memory.options`, on a Memory without OM.
 *
 * Memory.getMergedThreadConfig treats that opt-in as off, so `agent.network()` and per-step saving
 * must read the merged config too: network runs instead of rejecting OM, and savePerStep still saves.
 */
import { randomUUID } from 'node:crypto';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const usage = { inputTokens: 5, outputTokens: 5, totalTokens: 10 };

function textStream(text: string) {
  return {
    rawCall: { rawPrompt: null, rawSettings: {} },
    warnings: [],
    stream: convertArrayToReadableStream([
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: randomUUID(), modelId: 'mock', timestamp: new Date(0) },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: text },
      { type: 'text-end', id: 't1' },
      { type: 'finish', finishReason: 'stop', usage },
    ]),
  } as any;
}

function newMemory() {
  return new Memory({
    storage: new LibSQLStore({ id: randomUUID(), url: ':memory:' }),
    options: { lastMessages: 10, semanticRecall: false, generateTitle: false },
  });
}

describe('call-only observational memory on a Memory without OM', () => {
  it('network() runs instead of rejecting observational memory', async () => {
    const reply = (prompt: unknown) => {
      const text = JSON.stringify(prompt);
      if (text.includes('Please select the most appropriate primitive')) {
        return JSON.stringify({ primitiveId: 'none', primitiveType: 'none', prompt: '', selectionReason: 'done' });
      }
      if (text.includes('You need to evaluate if the task is complete')) {
        return JSON.stringify({ isComplete: true, finalResult: 'Done', completionReason: 'done' });
      }
      return 'Done';
    };
    const model = new MockLanguageModelV2({
      doGenerate: async ({ prompt }) => ({
        content: [{ type: 'text', text: reply(prompt) }],
        finishReason: 'stop',
        usage,
        warnings: [],
      }),
      doStream: async ({ prompt }) => textStream(reply(prompt)),
    });
    const agent = new Agent({ id: 'net', name: 'net', instructions: 'Route.', model, memory: newMemory() });

    const stream = await agent.network('Do something', {
      memory: { thread: randomUUID(), resource: randomUUID(), options: { observationalMemory: true } },
    });
    const chunks: any[] = [];
    for await (const chunk of stream) chunks.push(chunk);

    const finish = chunks.find(c => c.type === 'network-execution-event-finish');
    expect(finish?.payload).toMatchObject({ isComplete: true });
  });

  it('savePerStep stores step 1 before step 2 runs', async () => {
    const memory = newMemory();
    const thread = randomUUID();
    const resource = randomUUID();
    let storedBeforeStep2: string[] | undefined;
    let call = 0;
    const model = new MockLanguageModelV2({
      doStream: async () => {
        call++;
        if (call === 1) {
          return {
            rawCall: { rawPrompt: null, rawSettings: {} },
            warnings: [],
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'response-metadata', id: 'r1', modelId: 'mock', timestamp: new Date(0) },
              { type: 'tool-call', toolCallId: 'c1', toolName: 'lookup', input: '{"city":"Lisbon"}' },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]),
          } as any;
        }
        const { messages } = await memory.recall({ threadId: thread, resourceId: resource });
        storedBeforeStep2 = messages.map(m => m.role);
        throw new Error('step 2 failed');
      },
    });
    const lookup = createTool({
      id: 'lookup',
      description: 'Look up the weather',
      inputSchema: z.object({ city: z.string() }),
      execute: async () => ({ weather: 'sunny' }),
    });
    const agent = new Agent({ id: 'steps', name: 'steps', instructions: 'hi', model, memory, tools: { lookup } });

    const stream = await agent.stream('Weather in Lisbon?', {
      savePerStep: true,
      memory: { thread, resource, options: { observationalMemory: true } },
    });
    await stream.consumeStream();

    expect(call).toBe(2);
    expect(storedBeforeStep2).toEqual(['user', 'assistant']);
  });
});
