import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import { Mastra } from '../mastra';
import { MockStore } from '../storage/mock';
import { createWorkflow } from './create';
import { createStep } from './workflow';

// #29734 follow-up: only the time-travel target's own loop continues its recorded iteration count,
// and a caller-supplied count must be a positive integer.
function setup() {
  const inputs: number[] = [];
  const counts: number[] = [];
  const call = createStep({
    id: 'call',
    inputSchema: z.object({ n: z.number() }),
    outputSchema: z.object({ n: z.number() }),
    resumeSchema: z.object({ approved: z.boolean() }),
    execute: async ({ inputData, resumeData, suspend }) => {
      inputs.push(inputData.n);
      if (inputData.n === 1 && !resumeData) return suspend({});
      return { n: inputData.n + 1 };
    },
  });
  const prep = createStep({
    id: 'prep',
    inputSchema: z.object({ n: z.number() }),
    outputSchema: z.object({ n: z.number() }),
    execute: async ({ inputData }) => inputData,
  });
  const workflow = createWorkflow({
    id: 'timetravel-loop-before-target',
    inputSchema: z.object({ n: z.number() }),
    outputSchema: z.object({ n: z.number() }),
  })
    .then(prep)
    .dountil(call, async ({ iterationCount }) => {
      counts.push(iterationCount);
      return iterationCount >= 3;
    })
    .commit();
  new Mastra({ workflows: { workflow }, storage: new MockStore(), logger: false });
  const reset = () => {
    inputs.length = 0;
    counts.length = 0;
  };
  return { workflow, inputs, counts, reset };
}

describe('time travel and loop iterationCount (default engine)', () => {
  it('restarts a suspended loop from its first iteration when the target is a step before it', async () => {
    const { workflow, inputs, counts, reset } = setup();
    const runId = randomUUID();
    const suspended = await (await workflow.createRun({ runId })).start({ inputData: { n: 0 } });
    expect(suspended.status).toBe('suspended');
    expect(counts).toEqual([1]);

    reset();
    const replayed = await (
      await workflow.createRun({ runId })
    ).timeTravel({ step: 'prep', resumeData: { approved: true } });

    expect(replayed.status).toBe('suspended');
    expect(inputs).toEqual([0, 1]);
    expect(counts).toEqual([1]);
  });

  it.each([0, -20, 1.5])('rejects a caller-supplied iterationCount of %s', async iterationCount => {
    const { workflow } = setup();
    const runId = randomUUID();
    await (await workflow.createRun({ runId })).start({ inputData: { n: 0 } });

    await expect(
      (await workflow.createRun({ runId })).timeTravel({
        step: 'call',
        context: {
          call: {
            payload: { n: 1 },
            startedAt: Date.now(),
            status: 'suspended',
            metadata: { iterationCount },
          } as any,
        },
      }),
    ).rejects.toThrow(/iterationCount/);
  });

  it.each([
    [1, [1, 2, 3], 4],
    [2, [2, 3], 3],
    [3, [3], 2],
  ])('continues from a caller-supplied iterationCount of %s', async (iterationCount, expectedCounts, n) => {
    const { workflow, counts, reset } = setup();
    const runId = randomUUID();
    await (await workflow.createRun({ runId })).start({ inputData: { n: 0 } });

    reset();
    const result = await (
      await workflow.createRun({ runId })
    ).timeTravel({
      step: 'call',
      resumeData: { approved: true },
      context: {
        call: {
          payload: { n: 1 },
          startedAt: Date.now(),
          status: 'suspended',
          metadata: { iterationCount },
        } as any,
      },
    });

    expect(result).toMatchObject({ status: 'success', result: { n } });
    expect(counts).toEqual(expectedCounts);
  });

  it('keeps the recorded iteration input when the previous step context has no output', async () => {
    const { workflow, inputs, counts, reset } = setup();
    const runId = randomUUID();
    await (await workflow.createRun({ runId })).start({ inputData: { n: 0 } });

    reset();
    const result = await (
      await workflow.createRun({ runId })
    ).timeTravel({
      step: 'call',
      resumeData: { approved: true },
      context: { prep: { status: 'success', payload: { n: 0 }, startedAt: Date.now(), endedAt: Date.now() } as any },
    });

    expect(result).toMatchObject({ status: 'success', result: { n: 3 } });
    expect(inputs).toEqual([1, 2]);
    expect(counts).toEqual([2, 3]);
  });

  it('keeps a recorded null iteration input', async () => {
    const inputs: unknown[] = [];
    let failures = 0;
    const call = createStep({
      id: 'call',
      inputSchema: z.any(),
      outputSchema: z.any(),
      execute: async ({ inputData }) => {
        inputs.push(inputData);
        if (failures++ === 0) throw new Error('transient failure');
        return null;
      },
    });
    const workflow = createWorkflow({ id: 'timetravel-loop-null-input', inputSchema: z.any(), outputSchema: z.any() })
      .dountil(call, async ({ iterationCount }) => iterationCount >= 2)
      .commit();
    new Mastra({ workflows: { workflow }, storage: new MockStore(), logger: false });
    const runId = randomUUID();
    const failed = await (await workflow.createRun({ runId })).start({ inputData: null });
    expect(failed.status).toBe('failed');

    const result = await (await workflow.createRun({ runId })).timeTravel({ step: 'call' });

    expect(result.status).toBe('success');
    expect(inputs).toEqual([null, null, null]);
  });
});
