import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createGate, createRestartScenario } from './restart-harness';

const scenarios: ReturnType<typeof createRestartScenario<'durable'>>[] = [];
const gates: ReturnType<typeof createGate>[] = [];

afterEach(async () => {
  for (const gate of gates) gate.release();
  for (const scenario of scenarios) await scenario.stop();
  gates.length = 0;
  scenarios.length = 0;
});

describe.each(['durable'] as const)('recovered %s run default lifecycle callbacks', kind => {
  it('calls defaultOptions.onFinish after recovery', async () => {
    const gate = createGate();
    gates.push(gate);
    const finishedGenerations: number[] = [];
    const scenario = createRestartScenario({
      kind,
      runId: `recover-default-callbacks-${kind}`,
      build: ({ core, generation }) =>
        new core.Agent({
          id: 'recover-default-callbacks',
          name: 'Recover default callbacks',
          instructions: 'Answer.',
          model: new MockLanguageModelV2({
            doStream: async () => {
              if (generation === 1) await gate.wait();
              return {
                stream: convertArrayToReadableStream([
                  { type: 'stream-start', warnings: [] },
                  { type: 'response-metadata', id: 'response', modelId: 'script', timestamp: new Date(0) },
                  { type: 'text-start', id: 'answer' },
                  { type: 'text-delta', id: 'answer', delta: 'answer' },
                  { type: 'text-end', id: 'answer' },
                  { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
                ]),
                rawCall: { rawPrompt: null, rawSettings: {} },
              };
            },
          }),
          defaultOptions: {
            onFinish: () => {
              finishedGenerations.push(generation);
            },
          },
        }),
    });
    scenarios.push(scenario);
    const original = await scenario.start(({ agent, runId }) => agent.stream('hi', { runId }));
    const drained = original.driven
      .then((result: any) =>
        (async () => {
          for await (const _ of result.fullStream) {
            /* drain original after release */
          }
        })(),
      )
      .catch(() => undefined);
    await gate.reached;
    const recovered = await scenario.restart(await original.checkpoint());
    expect(recovered.streamErrors).toEqual([]);
    expect(recovered.text).toBe('answer');
    expect(finishedGenerations).toContain(2);
    gate.release();
    await drained;
  }, 30_000);

  it('calls defaultOptions.onError once when the recovered run fails before a step runs', async () => {
    const gate = createGate();
    gates.push(gate);
    const errors: { generation: number; message: string }[] = [];
    const scenario = createRestartScenario({
      kind,
      runId: `recover-default-on-error-${kind}`,
      build: ({ core, generation }) =>
        new core.Agent({
          id: 'recover-default-on-error',
          name: 'Recover default onError',
          instructions: 'Answer.',
          model: new MockLanguageModelV2({
            doStream: async () => {
              await gate.wait();
              throw new Error('the original model call never returns');
            },
          }),
          defaultOptions: {
            onError: ({ error }) => {
              errors.push({ generation, message: error instanceof Error ? error.message : String(error) });
            },
          },
        }),
    });
    scenarios.push(scenario);
    // Call-time toolsets die with the process that started the run, so the recovered run fails.
    const original = await scenario.start(({ agent, core, runId }) =>
      agent.stream('hi', {
        runId,
        toolsets: {
          live: {
            lookup: core.createTool({
              id: 'lookup',
              description: 'Look something up.',
              inputSchema: z.object({}),
              execute: async () => 'found',
            }),
          },
        },
      }),
    );
    original.driven.catch(() => undefined);
    await gate.reached;
    const recovered = await scenario.restart(await original.checkpoint());
    expect(recovered.streamErrors).toEqual([expect.stringContaining('toolsets')]);
    await vi.waitFor(() => expect(errors.filter(({ generation }) => generation === 2)).toHaveLength(1));
    expect(errors.find(({ generation }) => generation === 2)?.message).toContain('toolsets');
  }, 30_000);
});
