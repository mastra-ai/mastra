import { describe, expectTypeOf, it } from 'vitest';
import { z } from 'zod/v4';
import type { DataChunkType } from '../stream';
import { createWorkflow } from './create';
import { createStep } from './workflow';

const step = createStep({
  id: 'progress',
  inputSchema: z.object({}),
  outputSchema: z.object({}),
  execute: async ({ writer }) => {
    await writer.custom({ type: 'data-progress', data: { pct: 1 } });
    return {};
  },
});

const workflow = createWorkflow({
  id: 'workflow-progress',
  inputSchema: z.object({}),
  outputSchema: z.object({}),
  steps: [step],
})
  .then(step)
  .commit();

describe('workflow run streams', () => {
  it('narrows custom data and lifecycle chunks without casts (#32983)', async () => {
    const run = await workflow.createRun();
    const output = run.stream({ inputData: {} });

    for (const stream of [output.fullStream, run.observeStream()] as const) {
      for await (const chunk of stream) {
        if (chunk.type === 'data-progress') {
          expectTypeOf(chunk).toEqualTypeOf<DataChunkType>();
          expectTypeOf(chunk.data).toEqualTypeOf<DataChunkType['data']>();
        }
        if (chunk.type === 'workflow-step-start') {
          expectTypeOf(chunk.payload.id).toEqualTypeOf<string>();
        }
      }
    }
  });
});
