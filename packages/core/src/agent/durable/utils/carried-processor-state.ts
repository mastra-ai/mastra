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

/** A processor id and the `durableState` keys every processor with that id declares. */
type CarriedKeys = { id: string; durableState: readonly string[] };

function carryingProcessors(entry: ProcessorEntry): CarriedKeys[] {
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
  const byId = new Map<string, Set<string>>();
  for (const processor of [
    ...(entry.inputProcessors ?? []),
    // Holds the input processors that only take part in the model request, which the list above leaves out.
    ...(entry.llmRequestInputProcessors ?? []),
    ...(entry.outputProcessors ?? []),
    ...(entry.errorProcessors ?? []),
  ]) {
    for (const each of declaringProcessors(processor)) {
      if (callOwned.has(each.id)) continue;
      const keys = byId.get(each.id) ?? new Set<string>();
      for (const key of each.durableState ?? []) keys.add(key);
      byId.set(each.id, keys);
    }
  }
  return [...byId].map(([id, keys]) => ({ id, durableState: [...keys] }));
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
function declaredValues(processor: CarriedKeys, state: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    processor.durableState.flatMap(key => {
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
    const custom = state.customState;
    const refused = processor.durableState.flatMap(key => {
      const value = jsonCopy(values[key]);
      const applied = value === undefined ? Reflect.deleteProperty(custom, key) : Reflect.set(custom, key, value);
      return applied ? [] : [[key, value] as const];
    });
    if (refused.length > 0) state.customState = withCarriedValues(custom, refused);
  }
}

/**
 * A copy of a state that refused carried values, because a processor sealed or froze it, holding
 * those values. Its other keys and whether it takes new ones stay as they were.
 */
function withCarriedValues(
  state: Record<string, unknown>,
  values: ReadonlyArray<readonly [string, unknown]>,
): Record<string, unknown> {
  const descriptors = Object.getOwnPropertyDescriptors(state);
  for (const [key, value] of values) {
    if (value === undefined) delete descriptors[key];
    else descriptors[key] = { value, writable: true, enumerable: true, configurable: true };
  }
  const copy = Object.create(Reflect.getPrototypeOf(state), descriptors) as Record<string, unknown>;
  if (!Reflect.isExtensible(state)) Reflect.preventExtensions(copy);
  return copy;
}

/**
 * A view of a processor's state in which its `durableState` keys are `own`'s. Its other keys, stream
 * parts and span are the run's.
 */
function withOwnKeys(state: ProcessorState, keys: readonly string[], own: Record<string, unknown>): ProcessorState {
  const run = state.customState;
  const isOwn = (key: string | symbol) => typeof key === 'string' && keys.includes(key);
  Object.setPrototypeOf(own, Reflect.getPrototypeOf(run));
  // The engine checks what a proxy reports against its target, `own`. So `own` copies the run's
  // non-configurable keys, and all of the run's keys once the run's state takes no new ones, which
  // another step's view may have caused.
  const sync = () => {
    // Another step's view may have changed the run's prototype. A run's state that takes no new keys
    // keeps its prototype, so `own` has it before it stops taking new ones too.
    const prototype = Reflect.getPrototypeOf(run);
    if (Reflect.getPrototypeOf(own) !== prototype) Reflect.setPrototypeOf(own, prototype);
    const pinAll = !Reflect.isExtensible(run);
    for (const key of new Set([...Reflect.ownKeys(run), ...Reflect.ownKeys(own)])) {
      if (isOwn(key)) continue;
      const descriptor = Reflect.getOwnPropertyDescriptor(run, key);
      if (!descriptor) Reflect.deleteProperty(own, key);
      else if (pinAll || !descriptor.configurable || Reflect.getOwnPropertyDescriptor(own, key)) {
        Reflect.defineProperty(own, key, descriptor);
      }
    }
    if (pinAll) Reflect.preventExtensions(own);
  };
  const target = (key: string | symbol) => (isOwn(key) ? own : run);
  const customState = new Proxy(own, {
    get: (_, key, receiver) => Reflect.get(target(key), key, receiver),
    set: (_, key, value, receiver) => Reflect.set(target(key), key, value, receiver),
    has: (_, key) => {
      sync();
      return Reflect.has(target(key), key);
    },
    deleteProperty: (_, key) => {
      sync();
      const deleted = Reflect.deleteProperty(target(key), key);
      sync();
      return deleted;
    },
    defineProperty: (_, key, descriptor) => {
      sync();
      const defined = Reflect.defineProperty(target(key), key, descriptor);
      sync();
      return defined;
    },
    getOwnPropertyDescriptor: (_, key) => {
      sync();
      return Reflect.getOwnPropertyDescriptor(target(key), key);
    },
    ownKeys: () => {
      sync();
      return [...new Set([...Reflect.ownKeys(run).filter(key => !isOwn(key)), ...Reflect.ownKeys(own)])];
    },
    isExtensible: () => {
      sync();
      return Reflect.isExtensible(own);
    },
    preventExtensions: () => {
      Reflect.preventExtensions(run);
      sync();
      return true;
    },
    getPrototypeOf: () => {
      sync();
      return Reflect.getPrototypeOf(own);
    },
    setPrototypeOf: (_, prototype) => {
      sync();
      return Reflect.setPrototypeOf(run, prototype) && Reflect.setPrototypeOf(own, prototype);
    },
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
    views.set(processor.id, withOwnKeys(state, processor.durableState, own));
  }
  return new ToolStepProcessorStates(run, views);
}
