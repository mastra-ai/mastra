import { checkDurableStates } from '../../../processors/durable-state';
import { isProcessorWorkflow } from '../../../processors/is-processor-workflow';
import { ProcessorState } from '../../../processors/runner';
import type { RunRegistryEntry } from '../types';

/** Each processor's `durableState`, by processor id. */
export type CarriedProcessorState = Record<string, Record<string, unknown>>;

type ProcessorEntry = Pick<
  RunRegistryEntry,
  'outputProcessors' | 'processorStates' | 'holdsCallOutputProcessors' | 'carriedProcessorStateSeen'
>;

type AnyProcessor = NonNullable<ProcessorEntry['outputProcessors']>[number];

/** The id of a processor, or of a processor workflow and every processor in it. */
function processorIds(processor: AnyProcessor): string[] {
  if (!isProcessorWorkflow(processor)) return [processor.id];
  return [
    processor.id,
    ...Object.values(processor.steps ?? {}).flatMap(step => {
      const processorId = (step as { processorId?: unknown }).processorId;
      if (typeof processorId === 'string') return [processorId];
      return isProcessorWorkflow(step) ? processorIds(step) : [];
    }),
  ];
}

/**
 * Output processors passed with the call run only in the process that started the run, by a step
 * there or by its reader for a step that ran elsewhere, so that process's values are the newest.
 * Processors with the same id share their values, so that goes for every processor with one of their ids.
 */
function callOwnedIds(entry: ProcessorEntry): Set<string> {
  return new Set(entry.holdsCallOutputProcessors ? (entry.outputProcessors ?? []).flatMap(processorIds) : []);
}

/** JSON with sorted keys, so values a store returned with its keys reordered compare equal. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, each) =>
    each && typeof each === 'object' && !Array.isArray(each)
      ? Object.fromEntries(
          Object.keys(each)
            .sort()
            .map(key => [key, each[key]]),
        )
      : each,
  );
}

/**
 * Copies of the run's processors' `durableState`, to save with a step.
 * @returns Nothing while no processor of the run has put anything in `durableState`
 */
export function readCarriedProcessorState(entry: ProcessorEntry | undefined): CarriedProcessorState | undefined {
  if (!entry?.processorStates) return undefined;
  checkDurableStates(entry.processorStates);
  const skip = callOwnedIds(entry);
  const carried: CarriedProcessorState = {};
  for (const [processorId, state] of entry.processorStates) {
    if (skip.has(processorId) || Object.keys(state.durableState).length === 0) continue;
    carried[processorId] = JSON.parse(JSON.stringify(state.durableState));
  }
  // Once a run has carried values, an empty save tells a process holding old ones to clear them.
  if (Object.keys(carried).length === 0 && entry.carriedProcessorStateSeen === undefined) return undefined;
  entry.carriedProcessorStateSeen = canonicalJson(carried);
  return carried;
}

/**
 * Puts the values a step saved back into the run's processors' `durableState`. This process keeps its own
 * when they are the values it last saved or put back: it may have changed them since, and no other process
 * ran a step in between. Otherwise another process did, and its values replace this process's.
 */
export function applyCarriedProcessorState(
  entry: ProcessorEntry | undefined,
  carried: CarriedProcessorState | undefined,
): void {
  if (!carried || !entry?.processorStates) return;
  const seen = canonicalJson(carried);
  if (entry.carriedProcessorStateSeen === seen) return;
  entry.carriedProcessorStateSeen = seen;
  const skip = callOwnedIds(entry);
  for (const processorId of new Set([...entry.processorStates.keys(), ...Object.keys(carried)])) {
    if (skip.has(processorId)) continue;
    let state = entry.processorStates.get(processorId);
    if (!state) {
      state = new ProcessorState();
      entry.processorStates.set(processorId, state);
    }
    for (const key of Object.keys(state.durableState)) delete state.durableState[key];
    Object.assign(state.durableState, JSON.parse(JSON.stringify(carried[processorId] ?? {})));
  }
}
