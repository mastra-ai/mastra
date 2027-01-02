/**
 * Durable agent with observational memory: a continuation after a client tool result must keep the
 * earlier server tool call from the same turn, in the model request and in the stored message (#33932).
 */
import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Memory } from '../../../../../memory/src';
import { ObservationalMemoryProcessor } from '../../../../../memory/src/processors/observational-memory';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { isObservationalMemoryEnabled } from '../../../memory/types';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';

function fakeModel(prompts: unknown[]) {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      prompts.push(prompt);
      const json = JSON.stringify(prompt);
      const last = prompt.at(-1) as { role?: string } | undefined;
      const toolCalls =
        last?.role === 'user'
          ? [{ toolCallId: 'call_look', toolName: 'look_up', input: '{}' }]
          : json.includes('SEVEN-RESULT') && !json.includes('The person said yes.')
            ? [{ toolCallId: 'call_card', toolName: 'ask_person', input: '{}' }]
            : null;
      const stream = toolCalls
        ? [
            { type: 'stream-start' as const, warnings: [] },
            { type: 'response-metadata' as const, id: 'r', modelId: 'mock', timestamp: new Date(0) },
            ...toolCalls.map(call => ({
              type: 'tool-call' as const,
              toolCallType: 'function' as const,
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              input: call.input,
              providerExecuted: false,
            })),
            {
              type: 'finish' as const,
              finishReason: 'tool-calls' as const,
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            },
          ]
        : [
            { type: 'stream-start' as const, warnings: [] },
            { type: 'response-metadata' as const, id: 'r', modelId: 'mock', timestamp: new Date(0) },
            { type: 'text-start' as const, id: 't' },
            { type: 'text-delta' as const, id: 't', delta: 'Done.' },
            { type: 'text-end' as const, id: 't' },
            {
              type: 'finish' as const,
              finishReason: 'stop' as const,
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            },
          ];
      return {
        stream: convertArrayToReadableStream(stream),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
}

async function drain(stream: { fullStream: AsyncIterable<unknown> }) {
  const chunks: unknown[] = [];
  for await (const chunk of stream.fullStream) {
    chunks.push(chunk);
  }
  return chunks;
}

async function runClientToolContinuation({ observationalMemory }: { observationalMemory: boolean }) {
  const prompts: unknown[] = [];
  const model = fakeModel(prompts);
  const storage = new InMemoryStore();
  const memory = new Memory({
    storage,
    options: {
      semanticRecall: false,
      workingMemory: { enabled: false },
      ...(observationalMemory
        ? {
            observationalMemory: {
              enabled: true,
              scope: 'thread',
              // No observation or reflection should run during this short conversation.
              observation: { model, messageTokens: 100_000, bufferTokens: false },
              reflection: { model, observationTokens: 100_000 },
            },
          }
        : {}),
    } as never,
  });
  const base = new Agent({
    id: `durable-${observationalMemory ? 'om' : 'no-om'}-continuation`,
    name: 'durable-continuation',
    instructions: 'Help.',
    model: model as unknown as LanguageModelV2,
    memory,
    tools: {
      look_up: createTool({
        id: 'look_up',
        description: 'Looks up.',
        inputSchema: z.object({}),
        execute: async () => 'SEVEN-RESULT',
      }),
    },
  });
  const pubsub = new EventEmitterPubSub();
  const durable = createDurableAgent({ agent: base, pubsub });
  new Mastra({ agents: { repro: durable as never }, storage, pubsub, logger: false });
  const thread = `thread-33932-${observationalMemory ? 'om' : 'no-om'}`;
  const resource = `resource-33932-${observationalMemory ? 'om' : 'no-om'}`;
  const options = {
    memory: { thread, resource },
    clientTools: {
      ask_person: { id: 'ask_person', description: 'Asks the person.', inputSchema: z.object({}) },
    },
    closeOnSuspend: true,
  };
  const omSteps = observationalMemory
    ? vi.spyOn(ObservationalMemoryProcessor.prototype, 'processInputStep')
    : undefined;

  try {
    const first = await durable.stream([{ role: 'user', content: 'Do it.' }], options);
    await drain(first);
    first.cleanup();

    const second = await durable.stream(
      [
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'call_card',
              toolName: 'ask_person',
              result: 'The person said yes.',
            },
          ],
        },
      ] as never,
      options,
    );
    const secondChunks = await drain(second);
    second.cleanup();
    // Durable finalization persists asynchronously after the stream closes.
    await new Promise(resolve => setTimeout(resolve, 100));

    const { messages } = await memory.recall({ threadId: thread, resourceId: resource });
    return {
      messages,
      observationalMemoryEnabled: isObservationalMemoryEnabled(memory.getMergedThreadConfig()?.observationalMemory),
      omStepCalls: omSteps?.mock.calls.length ?? 0,
      prompts,
      secondChunks,
    };
  } finally {
    omSteps?.mockRestore();
    await pubsub.close();
  }
}

function expectContinuationKeptBothToolResults(result: Awaited<ReturnType<typeof runClientToolContinuation>>) {
  const continuationRequest = JSON.stringify(result.prompts.at(-1));
  expect(continuationRequest).toContain('SEVEN-RESULT');
  expect(continuationRequest).toContain('The person said yes.');
  expect(JSON.stringify(result.secondChunks)).toContain('Done.');

  const assistantMessages = result.messages.filter(message => message.role === 'assistant');
  const tools = assistantMessages.flatMap(message =>
    message.content.parts
      .filter((part: any) => part.type === 'tool-invocation')
      .map((part: any) => part.toolInvocation.toolName),
  );
  expect(tools).toEqual(expect.arrayContaining(['look_up', 'ask_person']));
  expect(JSON.stringify(assistantMessages)).toContain('Done.');
}

describe('DurableAgent client tool continuation (#33932)', () => {
  it('keeps an earlier server tool call when observational memory owns the turn', async () => {
    const result = await runClientToolContinuation({ observationalMemory: true });

    // The repro must exercise OM configured on the Memory instance, not the serialized durable flag.
    expect(result.observationalMemoryEnabled).toBe(true);
    expect(result.omStepCalls).toBeGreaterThan(0);
    expectContinuationKeptBothToolResults(result);
  });

  it('keeps both tool calls without observational memory (early-flush control)', async () => {
    const result = await runClientToolContinuation({ observationalMemory: false });

    expect(result.observationalMemoryEnabled).toBe(false);
    expectContinuationKeptBothToolResults(result);
  });
});
