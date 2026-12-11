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

/** Copies of a processor's `durableState` keys from a state. */
function declaredValues(processor: Processor, state: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    processor.durableState!.flatMap(key => {
      const value = jsonCopy(state[key]);
      return value === undefined ? [] : [[key, value]];
    }),
  );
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
    processors.map(processor => [
      processor.id,
      declaredValues(processor, entry.processorStates!.get(processor.id)?.customState ?? {}),
    ]),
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

/**
 * A view of a processor's state in which its `durableState` keys are `own`'s. Its other keys, stream
 * parts and span are the run's.
 */
function withOwnKeys(state: ProcessorState, keys: readonly string[], own: Record<string, unknown>): ProcessorState {
  const run = state.customState;
  const isOwn = (key: string | symbol) => typeof key === 'string' && keys.includes(key);
  // A proxy can only report a non-configurable property its target has, so `own` mirrors the run's.
  const mirror = (key: string | symbol) => {
    const descriptor = Reflect.getOwnPropertyDescriptor(run, key);
    if (descriptor && !descriptor.configurable) Reflect.defineProperty(own, key, descriptor);
    return descriptor;
  };
  const customState = new Proxy(own, {
    get: (_, key) => Reflect.get(isOwn(key) ? own : run, key),
    set: (_, key, value) => Reflect.set(isOwn(key) ? own : run, key, value),
    has: (_, key) => Reflect.has(isOwn(key) ? own : run, key),
    deleteProperty: (_, key) => Reflect.deleteProperty(isOwn(key) ? own : run, key),
    defineProperty: (_, key, descriptor) => {
      if (isOwn(key)) return Reflect.defineProperty(own, key, descriptor);
      if (!Reflect.defineProperty(run, key, descriptor)) return false;
      mirror(key);
      return true;
    },
    getOwnPropertyDescriptor: (_, key) => (isOwn(key) ? Reflect.getOwnPropertyDescriptor(own, key) : mirror(key)),
    ownKeys: () => [...new Set([...Reflect.ownKeys(run).filter(key => !isOwn(key)), ...Reflect.ownKeys(own)])],
  });
  return new Proxy(state, { get: (target, key) => (key === 'customState' ? customState : Reflect.get(target, key)) });
}

/**
 * A tool call step's processor states: the run's states, with the step's views in place of the states
 * of processors that declare `durableState`. A state the step creates is the run's, so side-by-side
 * steps share it as they do without views.
 */
class ToolStepProcessorStates extends Map<string, ProcessorState> {
  constructor(
    private readonly run: Map<string, ProcessorState>,
    private readonly views: Map<string, ProcessorState>,
  ) {
    super();
  }

  get(id: string): ProcessorState | undefined {
    return this.views.get(id) ?? this.run.get(id);
  }

  has(id: string): boolean {
    return this.run.has(id);
  }

  set(id: string, state: ProcessorState): this {
    this.run.set(id, state);
    return this;
  }

  delete(id: string): boolean {
    return this.run.delete(id);
  }

  clear(): void {
    this.run.clear();
  }

  get size(): number {
    return this.run.size;
  }

  private withViews(): Map<string, ProcessorState> {
    return new Map([...this.run].map(([id, state]) => [id, this.views.get(id) ?? state]));
  }

  keys() {
    return this.run.keys();
  }

  values() {
    return this.withViews().values();
  }

  entries() {
    return this.withViews().entries();
  }

  [Symbol.iterator]() {
    return this.entries();
  }

  forEach(callback: (state: ProcessorState, id: string, map: Map<string, ProcessorState>) => void, thisArg?: unknown) {
    this.withViews().forEach((state, id) => callback.call(thisArg, state, id, this));
  }
}

/**
 * The processor states a tool call step runs its processors with. Each processor's `durableState` keys
 * start from a copy of the carried values, or of this process's values when none were carried, and stay
 * the step's own: tool calls that run side by side don't see each other's edits, and none reach the run's
 * state. Everything else is the run's state.
 * @returns Nothing when no processor declares `durableState` or the process holds no processor states,
 * so the step uses the run's states as they are
 */
export function toolStepProcessorStates(
  entry: ProcessorEntry | undefined,
  carried: CarriedProcessorState | undefined,
): Map<string, ProcessorState> | undefined {
  if (!entry?.processorStates) return undefined;
  const run = entry.processorStates;
  const processors = carryingProcessors(entry);
  if (processors.length === 0) return undefined;
  const views = new Map<string, ProcessorState>();
  for (const processor of processors) {
    let state = run.get(processor.id);
    if (!state) {
      state = new ProcessorState();
      run.set(processor.id, state);
    }
    const own = declaredValues(processor, carried?.[processor.id] ?? state.customState);
    views.set(processor.id, withOwnKeys(state, processor.durableState!, own));
  }
  return new ToolStepProcessorStates(run, views);
}
