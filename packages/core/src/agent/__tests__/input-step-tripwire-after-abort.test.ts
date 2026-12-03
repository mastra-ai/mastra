/**
 * A run aborted while a tool was running must end aborted, even when an input
 * processor then trips at the next step (#32324).
 *
 * A sub-agent delegation that is aborted returns normally, so the loop starts
 * another step. An input processor that sees the fired signal there (Observational
 * Memory does) calls `abort()`. That TripWire used to end the run as a tripwire,
 * with no `abort` chunk and `finishReason: 'other'`.
 */
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Processor } from '../../processors';
import { createTool } from '../../tools';
import { Agent } from '../agent';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function makeToolCallingModel() {
  let calls = 0;
  return new MockLanguageModelV2({
    doStream: async () => {
      calls++;
      return {
        stream: convertArrayToReadableStream(
          calls === 1
            ? [
                { type: 'stream-start', warnings: [] },
                { type: 'tool-call', toolCallId: 'call-1', toolName: 'delegate', input: '{}' },
                { type: 'finish', finishReason: 'tool-calls', usage },
              ]
            : [
                { type: 'stream-start', warnings: [] },
                { type: 'text-start', id: 'text' },
                { type: 'text-delta', id: 'text', delta: 'should not run' },
                { type: 'text-end', id: 'text' },
                { type: 'finish', finishReason: 'stop', usage },
              ],
        ),
      };
    },
  });
}

/** Like an aborted delegation: the run is aborted while it runs, but it returns normally. */
function makeAbortingTool(controller: AbortController) {
  return createTool({
    id: 'delegate',
    description: 'Delegate to a sub-agent',
    inputSchema: z.object({}),
    execute: async () => {
      controller.abort();
      return { text: '' };
    },
  });
}

/** Trips once the run's signal has fired, as Observational Memory does at the next step. */
const abortOnFiredSignal = (hook: 'processInputStep' | 'processLLMRequest'): Processor => ({
  id: `aborted-run-guard-${hook}`,
  [hook]: async ({ abort, abortSignal }: { abort: (reason: string) => never; abortSignal?: AbortSignal }) => {
    if (abortSignal?.aborted) abort('Agent execution was aborted');
    return hook === 'processInputStep' ? {} : undefined;
  },
});

describe.each(['processInputStep', 'processLLMRequest'] as const)(
  '%s tripwire after the run was aborted (#32324)',
  hook => {
    it('ends the run aborted instead of as a tripwire', async () => {
      const controller = new AbortController();
      const agent = new Agent({
        id: 'supervisor',
        name: 'supervisor',
        instructions: 'test',
        model: makeToolCallingModel(),
        tools: { delegate: makeAbortingTool(controller) },
        inputProcessors: [abortOnFiredSignal(hook)],
      });

      const output = await agent.stream('hi', { abortSignal: controller.signal });
      const types: string[] = [];
      for await (const chunk of output.fullStream) types.push((chunk as { type: string }).type);

      expect(types).toContain('tool-result');
      expect(types).not.toContain('tripwire');
      expect(types).not.toContain('text-delta');
      expect(types).toContain('abort');
      await expect(output.finishReason).resolves.toBe('aborted');
    });
  },
);
