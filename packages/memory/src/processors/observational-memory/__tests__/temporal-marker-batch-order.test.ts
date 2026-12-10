/**
 * Temporal-gap markers must reach Memory before the user message they precede (#32774).
 *
 * With `temporalMarkers` on, Observational Memory adds a gap marker that is stamped 1 ms before
 * the user message but added to the run's MessageList after it. On step 1+, OM saves the
 * previous step's input and response together. Assert the incoming save order, since stored
 * reads sort by timestamp and cannot detect an insertion-ordered input drain.
 *
 * This runs a real Agent + Memory + ObservationalMemory turn through `agent.stream()` with a real
 * OpenAI provider pointed at AIMock: step 0 calls a tool, step 1 answers.
 */

import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { GeneratedMessagePersistenceInput } from '../../../branching/core-compat';
import { Memory } from '../../../index';

const ACTOR = 'actor-model';
const OBSERVER = 'observer-model';
const USER_REQUEST = 'USER_REQUEST_MARKER: look up order 4471.';
const FINAL_ANSWER = 'Order 4471 has shipped.';
const threadId = 'temporal-marker-batch-order';
const resourceId = 'r';

let mock: LLMock;

beforeAll(async () => {
  mock = new LLMock({ port: 0 });
  await mock.start();
});

afterAll(async () => {
  await mock.stop();
});

type ChatMessage = { role: string; content?: unknown };
const lastMessage = (req: { messages: ChatMessage[] }) => req.messages.at(-1);

function textMessage(id: string, role: 'user' | 'assistant', text: string, createdAt: Date): MastraDBMessage {
  return {
    id,
    threadId,
    resourceId,
    role,
    type: 'text',
    content: { format: 2, parts: [{ type: 'text', text }] },
    createdAt,
  };
}

describe('OM temporal-gap markers in a multi-step run (#32774)', () => {
  it('saves the step-0 input with its gap marker and finishes the run', async () => {
    mock.on(
      { endpoint: 'chat', model: ACTOR, predicate: req => lastMessage(req)?.role === 'user' },
      { toolCalls: [{ id: 'call_0', name: 'lookup', arguments: JSON.stringify({ orderId: '4471' }) }] },
    );
    mock.on(
      { endpoint: 'chat', model: ACTOR, predicate: req => lastMessage(req)?.role === 'tool' },
      { content: FINAL_ANSWER },
    );

    const baseURL = `${mock.url.replace(/\/+$/, '')}/v1`;
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL });
    const storage = new InMemoryStore();
    const savedBatches: string[][] = [];
    class RecordingMemory extends Memory {
      protected override __mastraPersistGeneratedMessages(
        input: GeneratedMessagePersistenceInput,
        generatedMessageIds: readonly string[],
      ) {
        savedBatches.push(input.messages.map(message => message.id));
        return super.__mastraPersistGeneratedMessages(input, generatedMessageIds);
      }
    }
    const memory = new RecordingMemory({
      storage,
      options: {
        observationalMemory: {
          enabled: true,
          temporalMarkers: true,
          // High thresholds: nothing is observed, so step 1 is the first save of the turn.
          observation: { model: openai.chat(OBSERVER), messageTokens: 100_000, bufferTokens: false },
          reflection: { model: openai.chat(OBSERVER), observationTokens: 500_000 },
        },
      },
    });

    // Earlier history, two hours ago, so the new user message opens a temporal gap.
    const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await memory.createThread({ threadId, resourceId });
    await memory.saveMessages({
      messages: [
        textMessage('prev-user', 'user', 'Hello', earlier),
        textMessage('prev-reply', 'assistant', 'Hi there', new Date(earlier.getTime() + 1000)),
      ],
    });

    const lookup = createTool({
      id: 'lookup',
      description: 'Look up an order',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async ({ orderId }) => ({ orderId, status: 'shipped' }),
    });

    const agent = new Agent({
      id: 'temporal-marker-agent',
      name: 'temporal-marker-agent',
      instructions: 'Use the lookup tool.',
      model: openai.chat(ACTOR),
      tools: { lookup },
      memory,
    });

    const errors: unknown[] = [];
    const stream = await agent.stream(USER_REQUEST, {
      memory: { thread: threadId, resource: resourceId },
      maxSteps: 3,
      onError: ({ error }) => {
        errors.push(error);
      },
    });

    let text = '';
    for await (const chunk of stream.fullStream) {
      if (chunk.type === 'error') errors.push(chunk.payload.error);
      if (chunk.type === 'text-delta') text += chunk.payload.text;
    }

    expect(errors.map(error => (error instanceof Error ? error.message : String(error)))).toEqual([]);
    expect(text).toBe(FINAL_ANSWER);

    const memoryStore = await storage.getStore('memory');
    const { messages } = await memoryStore!.listMessages({ threadId, perPage: false });
    const userIndex = messages.findIndex(
      message => message.role === 'user' && JSON.stringify(message.content).includes('USER_REQUEST_MARKER'),
    );
    const gapIndex = messages.findIndex(message => message.id.startsWith('__temporal_gap_'));
    expect(userIndex).toBeGreaterThan(-1);
    expect(gapIndex).toBeGreaterThan(-1);
    const userId = messages[userIndex]!.id;
    const gapId = messages[gapIndex]!.id;
    const inputBatch = savedBatches.find(batch => batch.includes(userId) && batch.includes(gapId));
    expect(inputBatch).toBeDefined();
    expect(inputBatch!.filter(id => id === gapId || id === userId)).toEqual([gapId, userId]);
    // The marker is stored right before the message it precedes.
    expect(gapIndex).toBe(userIndex - 1);
    expect(JSON.stringify(messages.at(-1)?.content)).toContain(FINAL_ANSWER);
  });
});
