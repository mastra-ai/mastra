import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';

import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function toolCallStream(calls: Array<{ id: string; toolName: string }>) {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', id: 'r-0', modelId: 'mock-model', timestamp: new Date(0) },
    ...calls.map(c => ({ type: 'tool-call', toolCallId: c.id, toolName: c.toolName, input: '{}' })),
    { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
  ];
}

const textStream = [
  { type: 'stream-start', warnings: [] },
  { type: 'response-metadata', id: 'r-1', modelId: 'mock-model', timestamp: new Date(0) },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'done' },
  { type: 'text-end', id: 't' },
  { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
];

describe('durable step tool manifest', () => {
  it('saves every tool the model step offered, with its origin, on each tool call', async () => {
    let call = 0;
    const model = new MockLanguageModelV2({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            const chunks =
              call++ === 0
                ? toolCallStream([
                    { id: 'call-echo', toolName: 'echo' },
                    { id: 'call-note', toolName: 'note' },
                    { id: 'call-search', toolName: 'search' },
                  ])
                : textStream;
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }) as any,
      }),
    });
    const echo = createTool({ id: 'echo', description: 'echo', inputSchema: z.object({}), execute: async () => 'e' });
    const search = createTool({
      id: 'search',
      description: 'search',
      inputSchema: z.object({}),
      execute: async () => 's',
    });
    const note = createTool({ id: 'note', description: 'note', inputSchema: z.object({}), execute: async () => 'n' });

    const storage = new InMemoryStore();
    const pubsub = new EventEmitterPubSub();
    const toolCallInputs: unknown[] = [];
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, event) => {
      if (topic === 'workflows') toolCallInputs.push(event);
      return publish(topic, event);
    };
    const agent = new Agent({
      id: 'manifest-agent',
      name: 'manifest-agent',
      instructions: 'test',
      model,
      tools: { echo, lookup: echo },
      // Agent processors run inside one combined processor workflow; each is still named.
      inputProcessors: [
        { id: 'adds-note', processInputStep: ({ tools }) => ({ tools: { ...tools, note } }) },
        { id: 'replaces-echo', processInputStep: ({ tools }) => ({ tools: { ...tools, echo: note } }) },
        { id: 'drops-lookup', processInputStep: ({ tools: { lookup: _, ...rest } = {} }) => ({ tools: rest }) },
        { id: 'readds-lookup', processInputStep: ({ tools }) => ({ tools: { ...tools, lookup: search } }) },
      ],
      durable: { executionEngine: 'evented' },
    });
    const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
    cleanup.push(() => mastra.shutdown());

    const output = await mastra.getAgentById('manifest-agent').stream('go', {
      toolsets: { web: { search: echo }, research: { search, 'tickets.find': search } },
    });
    for await (const _ of output.fullStream);

    // The manifest each published tool call carries, by call id.
    const offered = new Map<string, unknown>();
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      const { toolCallId, offeredTools } = value as Record<string, unknown>;
      if (typeof toolCallId === 'string' && offeredTools) offered.set(toolCallId, offeredTools);
      Object.values(value).forEach(visit);
    };
    visit(toolCallInputs);
    expect([...offered.keys()].sort()).toEqual(['call-echo', 'call-note', 'call-search']);
    for (const manifest of offered.values()) {
      expect(manifest).toEqual({
        echo: 'processor:replaces-echo',
        note: 'processor:adds-note',
        lookup: 'processor:readds-lookup',
        // `research` is later, so its `search` replaces `web`'s, as in the agent.
        search: 'toolset:research',
        // Registered as `tickets.find`; the model sees the formatted name.
        tickets_find: 'toolset:research',
      });
    }
  });
});
