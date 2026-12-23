import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createEventedAgent } from '../durable/create-evented-agent';
import { globalRunRegistry } from '../durable/run-registry';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const answer = { decision: 'yes', confidence: 1, id: 'a', reasoning: 'because' };

// Mimics Postgres jsonb, which reorders object keys (shorter first, then bytewise).
const jsonbOrder = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(jsonbOrder);
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.keys(value)
        .sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
        .map(key => [key, jsonbOrder((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
};

/** An in-memory store whose workflow reads come back with their keys in jsonb order. */
async function createJsonbStore() {
  const storage = new InMemoryStore();
  const workflows = (await storage.getStore('workflows')) as any;
  for (const method of [
    'loadWorkflowRun',
    'loadWorkflowRunHeader',
    'loadWorkflowRunSteps',
    'loadWorkflowRunStep',
    'loadWorkflowRunState',
    'loadWorkflowSnapshot',
    'getWorkflowRunById',
    'updateWorkflowResults',
    'mergeWorkflowRunStepResult',
  ]) {
    const original = workflows[method].bind(workflows);
    workflows[method] = async (...args: unknown[]) => jsonbOrder(await original(...args));
  }
  return storage;
}

let mastra: Mastra | undefined;

afterEach(async () => {
  await mastra?.stopWorkers();
  mastra = undefined;
  globalRunRegistry.clear();
});

describe('durable structured output over storage that reorders object keys (#31264)', () => {
  it.each([1, 2] as const)('sends the same schema on every step (storage v%i)', async storageVersion => {
    const schemas: string[] = [];
    const model = new MockLanguageModelV2({
      doStream: async ({ prompt, responseFormat }) => {
        schemas.push(JSON.stringify((responseFormat as { schema?: unknown }).schema));
        const answered = prompt.some(message => message.role === 'tool');
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'response-metadata', id: 'id-1', modelId: 'mock-model-id', timestamp: new Date(0) },
            ...(answered
              ? [
                  { type: 'text-start', id: 'text-1' },
                  { type: 'text-delta', id: 'text-1', delta: JSON.stringify(answer) },
                  { type: 'text-end', id: 'text-1' },
                  { type: 'finish', finishReason: 'stop', usage },
                ]
              : [
                  { type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' },
                  { type: 'finish', finishReason: 'tool-calls', usage },
                ]),
          ] as any),
        };
      },
    });
    const agent = createEventedAgent({
      agent: new Agent({
        id: 'key-order-agent',
        name: 'Key Order Agent',
        instructions: 'Look it up, then decide.',
        model: model as LanguageModelV2,
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Looks it up',
            inputSchema: z.object({}),
            execute: async () => 'found',
          }),
        },
      }),
      storageVersion,
    });
    mastra = new Mastra({
      agents: { agent: agent as any },
      storage: await createJsonbStore(),
      pubsub: new EventEmitterPubSub(),
      logger: false,
    });
    await mastra.startWorkers();

    const { output, cleanup } = await agent.stream('Decide', {
      structuredOutput: {
        schema: z.object({
          decision: z.string(),
          confidence: z.number(),
          id: z.string(),
          reasoning: z.string(),
        }),
      },
    });
    expect(await output.object).toEqual(answer);
    cleanup();

    expect(schemas).toHaveLength(2);
    expect(Object.keys(JSON.parse(schemas[0]!).properties)).toEqual(['decision', 'confidence', 'id', 'reasoning']);
    expect(schemas[1]).toBe(schemas[0]);
  });
});
