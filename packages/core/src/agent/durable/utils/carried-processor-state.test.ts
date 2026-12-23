import { describe, expect, it } from 'vitest';
import type { OutputProcessor } from '../../../processors';
import { ProcessorState } from '../../../processors/runner';
import {
  applyCarriedProcessorState,
  readCarriedProcessorState,
  toolStepProcessorStates,
} from './carried-processor-state';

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

  it("gives each tool call step its own copy of the carried values, and leaves the run's alone", () => {
    const run = entry({ tally: { answers: 5 } });
    const carried = { counter: { tally: { answers: 1 } } };

    const first = toolStepProcessorStates(run, carried)!;
    const second = toolStepProcessorStates(run, carried)!;
    (first.get(counter.id)!.customState.tally as { answers: number }).answers = 99;
    first.get(counter.id)!.customState.tally = { answers: 98 };

    expect(second.get(counter.id)!.customState.tally).toEqual({ answers: 1 });
    expect(run.processorStates.get(counter.id)!.customState.tally).toEqual({ answers: 5 });
    expect(carried).toEqual({ counter: { tally: { answers: 1 } } });
  });

  it("starts a tool call step from this process's values when none were carried", () => {
    const run = entry({ tally: { answers: 5 } });

    const step = toolStepProcessorStates(run, undefined)!;
    (step.get(counter.id)!.customState.tally as { answers: number }).answers = 99;

    expect(run.processorStates.get(counter.id)!.customState.tally).toEqual({ answers: 5 });
  });

  it("keeps a tool call step's other keys and new states in the run's state", () => {
    const run = entry({ tally: { answers: 1 }, buffered: 'a' });

    const step = toolStepProcessorStates(run, undefined)!;
    const state = step.get(counter.id)!;
    state.customState.buffered = 'b';
    state.streamParts.push({ type: 'text-delta' } as never);
    step.set('other', new ProcessorState());

    expect(Object.keys(state.customState).sort()).toEqual(['buffered', 'tally']);
    expect(run.processorStates.get(counter.id)!.customState.buffered).toBe('b');
    expect(run.processorStates.get(counter.id)!.streamParts).toHaveLength(1);
    expect(run.processorStates.get('other')).toBe(step.get('other'));
  });

  it('gives every tool call step a state another step creates later', () => {
    const run = entry({ tally: { answers: 1 } });
    const first = toolStepProcessorStates(run, undefined)!;
    const second = toolStepProcessorStates(run, undefined)!;

    const created = new ProcessorState();
    first.set('tool-only', created);

    expect(second.get('tool-only')).toBe(created);
    expect(second.has('tool-only')).toBe(true);
    expect(second.size).toBe(2);
    expect([...second.keys()]).toEqual([counter.id, 'tool-only']);
    const [view, other] = [...second.values()];
    expect(view).toBe(second.get(counter.id));
    expect(other).toBe(created);
  });

  it("lets a tool call step define its own keys and the run's as non-configurable", () => {
    const run = entry({ tally: { answers: 1 } });
    const state = toolStepProcessorStates(run, undefined)!.get(counter.id)!.customState;

    Object.defineProperty(state, 'tally', { value: { answers: 99 }, enumerable: true, configurable: false });
    Object.defineProperty(state, 'pinned', { value: 'p', writable: true, enumerable: true, configurable: false });
    state.pinned = 'q';
    Object.defineProperty(state, 'pinned', { writable: false });

    expect(Object.getOwnPropertyDescriptor(state, 'tally')).toMatchObject({
      value: { answers: 99 },
      configurable: false,
    });
    expect(Object.getOwnPropertyDescriptor(state, 'pinned')).toMatchObject({ value: 'q', writable: false });
    expect(Reflect.set(state, 'pinned', 'r')).toBe(false);
    expect(Object.keys(state).sort()).toEqual(['pinned', 'tally']);
    expect(run.processorStates.get(counter.id)!.customState).toEqual({ tally: { answers: 1 }, pinned: 'q' });
  });

  it.each([
    { change: 'seal', apply: Object.seal, applied: Object.isSealed },
    { change: 'freeze', apply: Object.freeze, applied: Object.isFrozen },
    { change: 'preventExtensions', apply: Object.preventExtensions, applied: (o: object) => !Object.isExtensible(o) },
  ])("lets a tool call step $change state that mixes its own keys and the run's", ({ apply, applied }) => {
    const run = entry({ tally: { answers: 1 }, buffered: 'b' });
    const runState = run.processorStates.get(counter.id)!.customState;
    const state = toolStepProcessorStates(run, undefined)!.get(counter.id)!.customState;

    apply(state);

    expect(applied(state)).toBe(true);
    expect(Object.keys(state).sort()).toEqual(['buffered', 'tally']);
    expect({ ...state }).toEqual({ tally: { answers: 1 }, buffered: 'b' });
    expect(Reflect.set(state, 'added', 1)).toBe(false);
    expect(Object.isExtensible(runState)).toBe(false);
    expect(Object.getOwnPropertyDescriptor(runState, 'tally')).toMatchObject({ configurable: true, writable: true });
  });

  it.each([
    { held: "a process that didn't hold the key", run: () => entry({ buffered: 'b' }) },
    { held: 'the process that held the key', run: () => entry({ tally: { answers: 1 }, buffered: 'b' }) },
  ])('restores carried values after a tool call step froze its state on $held', ({ run: makeRun }) => {
    const run = makeRun();
    Object.freeze(toolStepProcessorStates(run, { counter: { tally: { answers: 1 } } })!.get(counter.id)!.customState);

    applyCarriedProcessorState(run, { counter: { tally: { answers: 2 } } });

    const state = run.processorStates.get(counter.id)!.customState;
    expect(state).toEqual({ tally: { answers: 2 }, buffered: 'b' });
    expect(Object.isExtensible(state)).toBe(false);
    expect(Object.getOwnPropertyDescriptor(state, 'buffered')).toMatchObject({ writable: false, configurable: false });
    expect(Object.getOwnPropertyDescriptor(state, 'tally')).toMatchObject({ writable: true, configurable: true });
  });

  it("clears a frozen state's key when no value was carried for it", () => {
    const run = entry({ tally: { answers: 1 }, buffered: 'b' });
    Object.freeze(run.processorStates.get(counter.id)!.customState);

    applyCarriedProcessorState(run, { counter: {} });

    expect(run.processorStates.get(counter.id)!.customState).toEqual({ buffered: 'b' });
  });

  it("keeps a tool call step's state consistent when another step stops the run's state taking keys", () => {
    const run = entry({ tally: { answers: 1 }, buffered: 'b', dropped: 'd' });
    const [first, second] = [run, run].map(r => toolStepProcessorStates(r, undefined)!.get(counter.id)!.customState);

    Object.preventExtensions(first!);
    expect(Object.isExtensible(second!)).toBe(false);
    delete second!.dropped;

    expect(Reflect.set(second!, 'added', 1)).toBe(false);
    expect(Object.keys(first!).sort()).toEqual(['buffered', 'tally']);
    expect('dropped' in first!).toBe(false);
    expect(Object.getOwnPropertyDescriptor(first!, 'dropped')).toBeUndefined();
    expect(first!.buffered).toBe('b');
  });

  it("gives a tool call step's state the prototype it sets", () => {
    const run = entry({ tally: { answers: 1 } });
    const state = toolStepProcessorStates(run, undefined)!.get(counter.id)!.customState;
    const prototype = { inherited: 'i' };

    Object.setPrototypeOf(state, prototype);

    expect(Object.getPrototypeOf(state)).toBe(prototype);
    expect(state.inherited).toBe('i');
    expect(Object.getPrototypeOf(run.processorStates.get(counter.id)!.customState)).toBe(prototype);
    expect(Object.getPrototypeOf(toolStepProcessorStates(run, undefined)!.get(counter.id)!.customState)).toBe(
      prototype,
    );
  });

  it('gives every tool call step the prototype another step sets, even once its state takes no new keys', () => {
    const run = entry({ tally: { answers: 1 } });
    const [first, second] = [run, run].map(r => toolStepProcessorStates(r, undefined)!.get(counter.id)!.customState);
    const prototype = { inherited: 'i' };

    Object.setPrototypeOf(first!, prototype);

    expect(Object.getPrototypeOf(second!)).toBe(prototype);
    Object.preventExtensions(second!);
    expect(Object.getPrototypeOf(second!)).toBe(prototype);
    expect(() => Object.setPrototypeOf(second!, prototype)).not.toThrow();
    expect(second!.inherited).toBe('i');
  });

  it("runs a tool call step's accessors on the step's state", () => {
    const run = entry({ tally: { answers: 1 }, buffered: 'b' });
    const runState = run.processorStates.get(counter.id)!.customState;
    Object.defineProperty(runState, 'answers', {
      get(this: { tally: { answers: number } }) {
        return this.tally.answers;
      },
      set(this: { tally: { answers: number } }, answers: number) {
        this.tally = { answers };
      },
      enumerable: true,
      configurable: true,
    });
    Object.defineProperty(runState, 'note', {
      get(this: { buffered: string }) {
        return this.buffered;
      },
      set(this: { buffered: string }, note: string) {
        this.buffered = note;
      },
      configurable: true,
    });
    const state = toolStepProcessorStates(run, { [counter.id]: { tally: { answers: 7 } } })!.get(
      counter.id,
    )!.customState;

    expect(state.answers).toBe(7);
    state.answers = 8;
    expect(state.tally).toEqual({ answers: 8 });
    expect(state.answers).toBe(8);
    state.note = 'n';
    expect(state.note).toBe('n');
    expect(runState.buffered).toBe('n');
    expect(runState.tally).toEqual({ answers: 1 });
  });

  it("leaves a run whose processors carry no state on the run's states", () => {
    expect(toolStepProcessorStates({ outputProcessors: [], processorStates: new Map() }, undefined)).toBeUndefined();
  });
});
