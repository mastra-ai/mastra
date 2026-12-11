import type { Processor } from '../../../processors';
import { isProcessorWorkflow } from '../../../processors/is-processor-workflow';
import { ProcessorState } from '../../../processors/runner';
import type { RunRegistryEntry } from '../types';

/** Values of each processor's `durableState` keys, by processor id. */
export type CarriedProcessorState = Record<string, Record<string, unknown>>;

type ProcessorEntry = Pick<
  RunRegistryEntry,
  | 'inputProcessors'
  | 'llmRequestInputProcessors'
  | 'outputProcessors'
  | 'errorProcessors'
  | 'processorStates'
  | 'holdsCallOutputProcessors'
>;

type AnyProcessor = NonNullable<
  ProcessorEntry['inputProcessors' | 'llmRequestInputProcessors' | 'outputProcessors' | 'errorProcessors']
>[number];

function declaringProcessors(processor: AnyProcessor): Processor[] {
  if (isProcessorWorkflow(processor)) return processor.__durableStateProcessors ?? [];
  return (processor as Processor).durableState?.length ? [processor as Processor] : [];
}

function carryingProcessors(entry: ProcessorEntry): Processor[] {
  // Output processors passed with the call run only in this process, by a step here or by its reader
  // for a step that ran elsewhere, so the state this process holds for them is the newest. Processors
  // with the same id share a state, so that goes for every processor with one of their ids.
  const callOwned = new Set(
    entry.holdsCallOutputProcessors
      ? (entry.outputProcessors ?? []).flatMap(processor => [
          processor.id,
          ...declaringProcessors(processor).map(each => each.id),
        ])
      : [],
  );
  const byId = new Map<string, Processor>();
  for (const processor of [
    ...(entry.inputProcessors ?? []),
    // Holds the input processors that only take part in the model request, which the list above leaves out.
    ...(entry.llmRequestInputProcessors ?? []),
    ...(entry.outputProcessors ?? []),
    ...(entry.errorProcessors ?? []),
  ]) {
    for (const each of declaringProcessors(processor)) {
      if (!callOwned.has(each.id)) byId.set(each.id, each);
    }
  }
  return [...byId.values()];
}

/** Whether any of the run's processors declares `durableState`. */
export function carriesProcessorState(entry: ProcessorEntry | undefined): boolean {
  return !!entry && carryingProcessors(entry).length > 0;
}

/**
 * A copy of a value as storage would return it, so a process that holds the run in memory sees what
 * one that loads it would, and later edits to the live state don't reach a step's saved values.
 * @returns Nothing for a value storage drops, such as `undefined`
 */
function jsonCopy(value: unknown): unknown {
  const json = JSON.stringify(value);
  return json === undefined ? undefined : JSON.parse(json);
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
        Object.fromEntries(
          processor.durableState!.flatMap(key => {
            const value = jsonCopy(state[key]);
            return value === undefined ? [] : [[key, value]];
          }),
        ),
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
      const value = jsonCopy(values[key]);
      if (value === undefined) delete state.customState[key];
      else state.customState[key] = value;
    }
  }
}
