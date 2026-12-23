import { describe, expect, it } from 'vitest';
import { MastraError } from '../../../error';
import type { OutputProcessor } from '../../../processors';
import { checkDurableStates, readOnlyDurableState } from '../../../processors/durable-state';
import { ProcessorState } from '../../../processors/runner';
import { applyCarriedProcessorState, readCarriedProcessorState } from './carried-processor-state';

function stateWith(durableState: Record<string, unknown>) {
  const state = new ProcessorState();
  Object.assign(state.durableState, durableState);
  return state;
}

function entry(durableStates: Record<string, Record<string, unknown>> = {}) {
  return {
    processorStates: new Map(Object.entries(durableStates).map(([id, values]) => [id, stateWith(values)])),
  } as Parameters<typeof readCarriedProcessorState>[0] & { processorStates: Map<string, ProcessorState> };
}

function thrown(fn: () => unknown): MastraError {
  try {
    fn();
  } catch (error) {
    return error as MastraError;
  }
  throw new Error('expected a throw');
}

describe("saving and restoring processors' durableState", () => {
  it("saves a copy that later edits to the processor's values don't reach", () => {
    const run = entry({ counter: { tally: { answers: 1 } } });

    const carried = readCarriedProcessorState(run);
    (run.processorStates.get('counter')!.durableState.tally as { answers: number }).answers = 99;

    expect(carried).toEqual({ counter: { tally: { answers: 1 } } });
  });

  it('restores a copy, so editing the restored values leaves the saved ones alone', () => {
    const run = entry();
    const carried = { counter: { tally: { answers: 1 } } };

    applyCarriedProcessorState(run, carried);
    (run.processorStates.get('counter')!.durableState.tally as { answers: number }).answers = 99;

    expect(carried).toEqual({ counter: { tally: { answers: 1 } } });
  });

  it("replaces another process's values wholesale, clearing keys and processors the step didn't save", () => {
    const run = entry({ counter: { tally: 5, stale: true }, gone: { flag: true } });

    applyCarriedProcessorState(run, { counter: { tally: 7 } });

    expect(run.processorStates.get('counter')!.durableState).toEqual({ tally: 7 });
    expect(run.processorStates.get('gone')!.durableState).toEqual({});
  });

  it("keeps this process's values when the step restores what this process saved last", () => {
    const run = entry({ counter: { tally: 1 } });
    const carried = readCarriedProcessorState(run)!;
    run.processorStates.get('counter')!.durableState.tally = 2;

    applyCarriedProcessorState(run, JSON.parse(JSON.stringify(carried)));

    expect(run.processorStates.get('counter')!.durableState).toEqual({ tally: 2 });
  });

  it('saves nothing while no processor has put anything in durableState', () => {
    expect(readCarriedProcessorState(entry({ counter: {} }))).toBeUndefined();
  });

  it('saves an empty set once values were saved, so a process holding them clears them', () => {
    const run = entry({ counter: { tally: 1 } });
    readCarriedProcessorState(run);
    delete run.processorStates.get('counter')!.durableState.tally;

    expect(readCarriedProcessorState(run)).toEqual({});

    const other = entry({ counter: { tally: 1 } });
    applyCarriedProcessorState(other, {});
    expect(other.processorStates.get('counter')!.durableState).toEqual({});
  });

  it('leaves the values of output processors passed with the call, and of their workflows, to the starting process', () => {
    const passed: OutputProcessor = { id: 'passed', processOutputStream: async ({ part }) => part };
    const workflow = {
      id: 'passed-workflow',
      inputSchema: {},
      outputSchema: {},
      execute: async () => ({}),
      steps: { 'processor:inner': { processorId: 'inner' } },
    };
    const run = {
      ...entry({ passed: { tally: 1 }, 'passed-workflow': { tally: 2 }, inner: { tally: 3 }, agent: { tally: 4 } }),
      holdsCallOutputProcessors: true,
      outputProcessors: [passed, workflow as never],
    };

    expect(readCarriedProcessorState(run)).toEqual({ agent: { tally: 4 } });

    applyCarriedProcessorState(run, { agent: { tally: 5 } });
    expect(run.processorStates.get('passed')!.durableState).toEqual({ tally: 1 });
    expect(run.processorStates.get('passed-workflow')!.durableState).toEqual({ tally: 2 });
    expect(run.processorStates.get('inner')!.durableState).toEqual({ tally: 3 });
    expect(run.processorStates.get('agent')!.durableState).toEqual({ tally: 5 });
  });

  it.each([
    { value: new Date(0), kind: 'Date', path: 'durableState.at' },
    { value: new Map(), kind: 'Map', path: 'durableState.at' },
    { value: () => {}, kind: 'function', path: 'durableState.at' },
    { value: Number.NaN, kind: 'NaN', path: 'durableState.at' },
    { value: [1, { deep: Infinity }], kind: 'Infinity', path: 'durableState.at[1].deep' },
  ])('throws naming the processor and the key when it holds a $kind', ({ value, kind, path }) => {
    const run = entry({ counter: { at: value } });

    const error = thrown(() => readCarriedProcessorState(run));

    expect(error).toBeInstanceOf(MastraError);
    expect(error.id).toBe('PROCESSOR_DURABLE_STATE_NOT_JSON');
    expect(error.details).toEqual({ processorId: 'counter', path, kind });
    expect(error.message).toContain('Keep other values in state');
  });

  it('checks the values of output processors passed with the call too', () => {
    const passed: OutputProcessor = { id: 'passed', processOutputStream: async ({ part }) => part };
    const run = {
      ...entry({ passed: { at: new Date(0) } }),
      holdsCallOutputProcessors: true,
      outputProcessors: [passed],
    };

    expect(thrown(() => readCarriedProcessorState(run)).id).toBe('PROCESSOR_DURABLE_STATE_NOT_JSON');
  });

  it('accepts JSON values and keys set to undefined, which storage drops', () => {
    const run = entry({ counter: { a: null, b: 'x', c: [1, true, { d: 2 }], e: undefined, f: Object.create(null) } });

    expect(() => checkDurableStates(run.processorStates)).not.toThrow();
    expect(readCarriedProcessorState(run)).toEqual({ counter: { a: null, b: 'x', c: [1, true, { d: 2 }], f: {} } });
  });
});

describe('a read-only durableState', () => {
  it('throws on writes at any depth and leaves the source alone', () => {
    const source = { tally: { answers: 1 }, list: [1] };
    const copy = readOnlyDurableState(source) as { tally: { answers: number }; list: number[]; added?: number };

    expect(() => {
      copy.tally.answers = 2;
    }).toThrow(TypeError);
    expect(() => copy.list.push(2)).toThrow(TypeError);
    expect(() => {
      copy.added = 1;
    }).toThrow(TypeError);
    source.tally.answers = 3;
    expect(copy.tally.answers).toBe(1);
  });
});
