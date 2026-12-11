import type { Processor } from '../../../processors';
import { isProcessorWorkflow } from '../../../processors/is-processor-workflow';
import { ProcessorState } from '../../../processors/runner';
import type { RunRegistryEntry } from '../types';

/** Values of each processor's `durableState` keys, by processor id. */
export type CarriedProcessorState = Record<string, Record<string, unknown>>;

type ProcessorEntry = Pick<
  RunRegistryEntry,
  'inputProcessors' | 'outputProcessors' | 'errorProcessors' | 'processorStates'
>;

function carryingProcessors(entry: ProcessorEntry): Processor[] {
  const byId = new Map<string, Processor>();
  for (const processor of [
    ...(entry.inputProcessors ?? []),
    ...(entry.outputProcessors ?? []),
    ...(entry.errorProcessors ?? []),
  ]) {
    const declaring = isProcessorWorkflow(processor)
      ? (processor.__durableStateProcessors ?? [])
      : (processor as Processor).durableState?.length
        ? [processor as Processor]
        : [];
    for (const each of declaring) byId.set(each.id, each);
  }
  return [...byId.values()];
}

/**
 * Reads the `durableState` keys of the run's processors from their states.
 * @returns Nothing when no processor declares any, or the process holds no processor states
 */
export function readCarriedProcessorState(entry: ProcessorEntry | undefined): CarriedProcessorState | undefined {
  if (!entry?.processorStates) return undefined;
  const processors = carryingProcessors(entry);
  if (processors.length === 0) return undefined;
  return Object.fromEntries(
    processors.map(processor => {
      const state = entry.processorStates!.get(processor.id)?.customState ?? {};
      return [
        processor.id,
        Object.fromEntries(processor.durableState!.flatMap(key => (key in state ? [[key, state[key]]] : []))),
      ];
    }),
  );
}

/**
 * Puts carried values back into the run's processor states. They replace what this process
 * holds, which is stale when another process ran the steps in between; a declared key
 * with no carried value is cleared.
 */
export function applyCarriedProcessorState(
  entry: ProcessorEntry | undefined,
  carried: CarriedProcessorState | undefined,
): void {
  if (!carried || !entry?.processorStates) return;
  for (const processor of carryingProcessors(entry)) {
    const values = carried[processor.id];
    if (!values) continue;
    let state = entry.processorStates.get(processor.id);
    if (!state) {
      state = new ProcessorState();
      entry.processorStates.set(processor.id, state);
    }
    for (const key of processor.durableState!) {
      if (key in values) state.customState[key] = values[key];
      else delete state.customState[key];
    }
  }
}
