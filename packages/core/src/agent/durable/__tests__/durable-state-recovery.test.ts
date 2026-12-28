import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { consumeText, createGate, createRestartScenario } from './restart-harness';

/**
 * A recovered run continues in a process whose processors start with empty state. Their
 * durableState comes back from what the run saved.
 */
describe('processors durableState across recovery', () => {
  it.each(['durable', 'evented'] as const)('restores durableState when a %s run recovers', async kind => {
    const gate = createGate();
    const log: string[] = [];
    const scenario = createRestartScenario({
      kind,
      storageMode: 'serializing',
      runId: `durable-state-recovery-${kind}`,
      build: ({ core, generation }) => {
        const process = `G${generation}`;
        const note = core.createTool({
          id: 'note',
          description: 'Take a note',
          inputSchema: z.object({ step: z.number() }),
          execute: async ({ step }) => {
            if (generation === 1 && step === 2) await gate.wait();
            return { noted: step };
          },
        });
        return new core.Agent({
          id: 'recovery-agent',
          name: 'recovery-agent',
          instructions: 'Take notes.',
          tools: { note },
          outputProcessors: [
            {
              id: 'answer-counter',
              processOutputStream: async ({ part, durableState }) => {
                if (part.type === 'text-delta') durableState.answers = ((durableState.answers as number) ?? 0) + 1;
                return part;
              },
              processOutputStep: async ({ messages, durableState }) => {
                log.push(`end:${durableState.answers}@${process}`);
                return messages;
              },
              processToolResult: async ({ durableState }) => {
                log.push(`tool:${durableState.answers}@${process}`);
              },
            },
          ],
          model: new MockLanguageModelV2({
            doStream: async ({ prompt }) => {
              const step =
                prompt.filter(m => Array.isArray(m.content) && m.content.some(part => part.type === 'tool-result'))
                  .length + 1;
              return {
                stream: convertArrayToReadableStream([
                  { type: 'stream-start', warnings: [] },
                  { type: 'text-start' as const, id: `t${step}` },
                  { type: 'text-delta' as const, id: `t${step}`, delta: `step ${step} ` },
                  { type: 'text-end' as const, id: `t${step}` },
                  ...(step < 3
                    ? [
                        {
                          type: 'tool-call' as const,
                          toolName: 'note',
                          toolCallId: `note-${step}`,
                          input: JSON.stringify({ step }),
                        },
                      ]
                    : []),
                  {
                    type: 'finish',
                    finishReason: step < 3 ? 'tool-calls' : 'stop',
                    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                  },
                ]),
              };
            },
          }),
        });
      },
    });
    let originalText: Promise<string> | undefined;
    try {
      const original = await scenario.start(async ({ agent, runId }) => {
        originalText = consumeText(await agent.stream('go', { runId, maxSteps: 5 }));
        return originalText;
      });
      await gate.reached;
      const recovered = await scenario.restart(await original.checkpoint());

      expect(recovered.executionError).toBeUndefined();
      expect(log).toEqual(['end:1@G1', 'tool:1@G1', 'end:2@G1', 'tool:2@G2', 'end:3@G2']);
    } finally {
      gate.release();
      await originalText?.catch(() => {});
      await scenario.stop();
    }
  });
});
