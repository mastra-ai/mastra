import { describe, expect, it } from 'vitest';
import type { OutputProcessor } from '../../../processors';
import { ProcessorState } from '../../../processors/runner';
import { applyCarriedProcessorState, readCarriedProcessorState } from './carried-processor-state';

const counter: OutputProcessor = {
  id: 'counter',
  durableState: ['tally'],
  processOutputStream: async ({ part }) => part,
};

function entry(customState?: Record<string, unknown>) {
  const processorStates = new Map<string, ProcessorState>();
  if (customState) {
    const state = new ProcessorState();
    Object.assign(state.customState, customState);
    processorStates.set(counter.id, state);
  }
  return { outputProcessors: [counter], processorStates };
}

describe('carried processor state', () => {
  it("keeps a step's values when the live state is edited in place afterwards", () => {
    const run = entry({ tally: { answers: 1 } });

    const carried = readCarriedProcessorState(run);
    (run.processorStates.get(counter.id)!.customState.tally as { answers: number }).answers = 99;

    expect(carried).toEqual({ counter: { tally: { answers: 1 } } });
  });

  it('keeps the carried values when the restored live state is edited in place', () => {
    const run = entry();
    const carried = { counter: { tally: { answers: 1 } } };

    applyCarriedProcessorState(run, carried);
    (run.processorStates.get(counter.id)!.customState.tally as { answers: number }).answers = 99;

    expect(carried).toEqual({ counter: { tally: { answers: 1 } } });
  });
});
