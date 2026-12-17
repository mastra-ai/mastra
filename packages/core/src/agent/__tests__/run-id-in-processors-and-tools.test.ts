/**
 * Input processors (`processInputStep`, every step) and tools (`context.agent.runId`) receive the
 * id of the agent run they are part of, on both the in-process loop and the durable loop. It is the
 * same id the run stamps on its output chunks, so what they record can be tied to the run.
 */
import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable/create-durable-agent';
import { globalRunRegistry } from '../durable/run-registry';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** Calls `lookup` on the first step, then answers. */
function toolThenAnswer() {
  let calls = 0;
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream(
        calls++ === 0
          ? [
              { type: 'stream-start', warnings: [] },
              { type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: '{}' },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]
          : [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'Done' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ],
      ),
      rawCall: { rawPrompt: null, rawSettings: {} },
    }),
  });
}

function lookupTool(toolSaw: Array<string | undefined>) {
  return createTool({
    id: 'lookup',
    description: 'Looks something up.',
    inputSchema: z.object({}),
    execute: async (_input, context) => {
      toolSaw.push(context?.agent?.runId);
      return 'found';
    },
  });
}

function createAgent(
  seen: Array<string | undefined>,
  toolSaw: Array<string | undefined>,
  { globalTool = false }: { globalTool?: boolean } = {},
) {
  return new Agent({
    id: 'run-id-agent',
    name: 'Run id agent',
    instructions: 'Look it up, then answer.',
    model: toolThenAnswer() as LanguageModelV2,
    tools: globalTool ? {} : { lookup: lookupTool(toolSaw) },
    inputProcessors: [
      {
        id: 'record-run-id',
        processInputStep: async ({ runId }) => {
          seen.push(runId);
          return undefined;
        },
      },
    ],
  });
}

/** The distinct run ids the run stamped on its output chunks. */
async function chunkRunIds(fullStream: AsyncIterable<{ runId?: string }>) {
  const ids = new Set<string | undefined>();
  for await (const chunk of fullStream) ids.add(chunk.runId);
  return [...ids];
}

describe('processors and tools receive the run id', () => {
  it('on every step of an agent run', async () => {
    const seen: Array<string | undefined> = [];
    const toolSaw: Array<string | undefined> = [];
    const output = await createAgent(seen, toolSaw).stream('What is it?');

    const stamped = await chunkRunIds(output.fullStream);

    expect(stamped).toEqual([output.runId]);
    expect(seen).toEqual([output.runId, output.runId]);
    expect(toolSaw).toEqual([output.runId]);
  });

  it('on every step of a durable agent run', async () => {
    const seen: Array<string | undefined> = [];
    const toolSaw: Array<string | undefined> = [];
    const durable = createDurableAgent({ agent: createAgent(seen, toolSaw), pubsub: new EventEmitterPubSub() });
    const { output, runId, cleanup } = await durable.stream('What is it?');

    const stamped = await chunkRunIds(output.fullStream);
    cleanup();

    expect(runId).toBeTruthy();
    expect(stamped).toEqual([runId]);
    expect(seen).toEqual([runId, runId]);
    expect(toolSaw).toEqual([runId]);
  });

  // A cold worker's run registry holds no tool snapshot, so a tool the agent
  // doesn't hold is resolved from the Mastra-wide registry and runs without the
  // tool builder.
  it('when a durable run resolves the tool from the Mastra-wide registry', async () => {
    const seen: Array<string | undefined> = [];
    const toolSaw: Array<string | undefined> = [];
    const durable = createDurableAgent({
      agent: createAgent(seen, toolSaw, { globalTool: true }),
      pubsub: new EventEmitterPubSub(),
    });
    new Mastra({ agents: { durable }, tools: { lookup: lookupTool(toolSaw) }, logger: false });
    const get = globalRunRegistry.get.bind(globalRunRegistry);
    const coldWorker = vi.spyOn(globalRunRegistry, 'get').mockImplementation((id, owner) => {
      const entry = get(id, owner);
      return entry && { ...entry, tools: undefined, baseTools: undefined };
    });

    try {
      const { output, runId, cleanup } = await durable.stream('What is it?');
      const stamped = await chunkRunIds(output.fullStream);
      cleanup();

      expect(stamped).toEqual([runId]);
      expect(toolSaw).toEqual([runId]);
    } finally {
      coldWorker.mockRestore();
    }
  });
});
