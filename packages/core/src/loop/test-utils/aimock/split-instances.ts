import type { SplitEngineVariant, SplitTrace } from './types';

/** How one `Mastra` instance of a `split*` scenario is built. */
export interface SplitHost {
  name: string;
  /**
   * `false` builds the instance with `workers: false`. `'now'` starts its workers when it is built.
   * `'on-handoff'` starts them only once the first instance has stopped its workers, so which
   * instance runs the first model call and which runs the rest is fixed.
   */
  workers: SplitWorkers;
  /** Record which instance called the model (and hand off during the first call). */
  wrapModel<T>(model: T): T;
  /** Record which instance executed each tool. */
  wrapTools<T extends Record<string, any>>(tools: T): T;
}

export type SplitWorkers = false | 'now' | 'on-handoff';

const HANDOFF_TIMEOUT_MS = 10_000;

/**
 * Wraps every model an agent can resolve: a model, a function returning one (sync or async), or a
 * fallback list whose entries are models, functions or `{ model }` configs. Without this, a scenario
 * with a dynamic model or a model list would call the model unrecorded and never hand off.
 */
function wrapModelConfig<T>(model: T, onCall: () => Promise<void>): T {
  if (typeof model === 'function') {
    return ((...args: unknown[]) => {
      const resolved = (model as (...args: unknown[]) => unknown)(...args);
      return resolved instanceof Promise
        ? resolved.then(value => wrapModelConfig(value, onCall))
        : wrapModelConfig(resolved, onCall);
    }) as T;
  }
  if (Array.isArray(model)) {
    return model.map(entry =>
      entry && typeof entry === 'object' && 'model' in entry
        ? { ...entry, model: wrapModelConfig(entry.model, onCall) }
        : wrapModelConfig(entry, onCall),
    ) as T;
  }
  if (!model || typeof (model as any).doStream !== 'function') return model;
  return new Proxy(model as any, {
    get(target, prop) {
      if (prop === 'doStream' || prop === 'doGenerate') {
        return async (...args: unknown[]) => {
          await onCall();
          return target[prop](...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Instance names and when each starts workers, per split shape. Instance `A` always starts the run. */
export const SPLIT_LAYOUTS: Record<
  SplitEngineVariant,
  ReadonlyArray<readonly [name: string, workers: SplitWorkers]>
> = {
  split: [
    ['A', false],
    ['B', 'now'],
  ],
  'split-handoff': [
    ['A', 'now'],
    ['B', 'on-handoff'],
  ],
  'split-three': [
    ['A', false],
    ['B', 'now'],
    ['C', 'on-handoff'],
  ],
};

/**
 * Shared bookkeeping for the instances of one `split*` scenario: records which instance ran each model
 * and tool call and, for the hand-off shapes, stops the workers of the instance that runs the first model
 * call while that call is held, the way a deploy stops the old process mid-step.
 */
export function createSplitCoordinator(shape: SplitEngineVariant, pubsub: any) {
  const trace: SplitTrace = { shape, modelCalls: [], toolCalls: [] };
  const instances = new Map<string, any>();
  const deferred: string[] = [];

  // Stopping an instance's workers unsubscribes it from the `workflows` topic; only the stopped
  // instance does so, so the next such unsubscribe marks the hand-off as done.
  const unsubscribed: Array<() => void> = [];
  const unsubscribe = pubsub.unsubscribe.bind(pubsub);
  pubsub.unsubscribe = async (topic: string, ...rest: unknown[]) => {
    const result = await unsubscribe(topic, ...rest);
    if (topic === 'workflows') for (const resolve of unsubscribed.splice(0)) resolve();
    return result;
  };

  async function handOff(from: string): Promise<void> {
    trace.handedOffFrom = from;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<void>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`split-instances: ${from} did not stop its workers`)),
        HANDOFF_TIMEOUT_MS,
      );
      unsubscribed.push(resolve);
      // Not awaited: with a drain timeout it waits for the step this call belongs to. A rejection
      // still fails the hand-off instead of surfacing as an unhandled rejection.
      instances.get(from).stopWorkers({ drainTimeout: HANDOFF_TIMEOUT_MS }).catch(reject);
    });
    try {
      await done;
    } finally {
      clearTimeout(timer);
    }
    // Subscribe the next instance before the held call returns, so it receives the next step.
    for (const name of deferred) await instances.get(name).startWorkers();
  }

  async function onModelCall(host: string): Promise<void> {
    trace.modelCalls.push(host);
    if (shape !== 'split' && trace.handedOffFrom === undefined) await handOff(host);
  }

  function host(name: string, workers: SplitWorkers): SplitHost {
    if (workers === 'on-handoff') deferred.push(name);
    return {
      name,
      workers,
      wrapModel(model) {
        return wrapModelConfig(model, () => onModelCall(name));
      },
      wrapTools(tools) {
        return Object.fromEntries(
          Object.entries(tools).map(([key, tool]) => {
            if (!tool || typeof tool.execute !== 'function') return [key, tool];
            const clone = Object.assign(Object.create(Object.getPrototypeOf(tool)), tool);
            clone.execute = (...args: unknown[]) => {
              trace.toolCalls.push({ host: name, toolName: tool.id ?? key });
              return tool.execute.call(clone, ...args);
            };
            return [key, clone];
          }),
        ) as typeof tools;
      },
    };
  }

  return {
    trace,
    host,
    attach(name: string, mastra: any) {
      instances.set(name, mastra);
    },
  };
}
