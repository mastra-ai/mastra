import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OBSERVE_AGENT_STREAM_ROUTE } from './agents';

// The first model call dispatches a background task; every later call answers with text.
function backgroundTaskModel() {
  let call = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      call++;
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      const parts: any[] =
        call === 1
          ? [
              { type: 'tool-call', toolCallId: 'call-1', toolName: 'research', input: '{"topic":"otters"}' },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]
          : [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'otters are great' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ];
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: convertArrayToReadableStream([{ type: 'stream-start', warnings: [] }, ...parts]),
      };
    },
  });
}

async function readAll(stream: ReadableStream<any>, ms = 3000) {
  const reader = stream.getReader();
  const types: string[] = [];
  const deadline = setTimeout(() => void reader.cancel(), ms);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return types;
      types.push(value.type);
    }
  } finally {
    clearTimeout(deadline);
  }
}

describe.each([
  ['createDurableAgent', 1],
  ['createDurableAgent', 2],
  ['evented engine', 1],
  ['evented engine', 2],
  ['native durable', 1],
  ['native durable', 2],
] as const)('observe after durable streamUntilIdle (%s, storage v%s)', (kind, storageVersion) => {
  it('replays every run the idle loop started after it has finished', async () => {
    const make = (extra: Record<string, unknown>) =>
      new Agent({
        id: 'bg-agent',
        name: 'bg-agent',
        instructions: 'Use research.',
        model: backgroundTaskModel(),
        memory: new MockMemory(),
        tools: {
          research: createTool({
            id: 'research',
            description: 'Research a topic',
            inputSchema: z.object({ topic: z.string() }),
            execute: async ({ topic }) => {
              // Outlast the dispatching run so the result is handled by a separate completion run.
              await new Promise(r => setTimeout(r, 1500));
              return { summary: topic };
            },
            background: { enabled: true },
          }),
        },
        ...extra,
      });
    const agent: any =
      kind === 'createDurableAgent'
        ? createDurableAgent({ agent: make({}), storageVersion })
        : kind === 'evented engine'
          ? make({ durable: { executionEngine: 'evented', storageVersion } })
          : make({ durable: { storageVersion } });
    const mastra = new Mastra({
      logger: false,
      storage: new InMemoryStore(),
      pubsub: new EventEmitterPubSub(),
      agents: { agent },
      backgroundTasks: { enabled: true },
    });

    const result = await (mastra.getAgent('agent') as any).streamUntilIdle('Research otters.', {
      memory: { thread: 'thread-1', resource: 'user-1' },
      maxSteps: 5,
    });
    const runIds = new Set<string>();
    for await (const chunk of result.fullStream) {
      if (chunk.runId) runIds.add(chunk.runId);
    }
    expect(runIds.size).toBe(2);

    const requestContext = new RequestContext();
    requestContext.set(MASTRA_RESOURCE_ID_KEY, 'user-1');
    for (const runId of runIds) {
      const replay = await OBSERVE_AGENT_STREAM_ROUTE.handler({
        mastra,
        agentId: 'agent',
        runId,
        requestContext,
        abortSignal: new AbortController().signal,
      } as any);
      const types = await readAll(replay as ReadableStream<any>);
      expect(types.at(-1), `run ${runId}`).toBe('finish');
    }
  }, 15_000);
});
