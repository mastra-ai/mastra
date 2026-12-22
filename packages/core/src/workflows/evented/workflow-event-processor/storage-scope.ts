import { AsyncLocalStorage } from 'node:async_hooks';
import type { PubSub } from '../../../events/pubsub';
import type { Event } from '../../../events/types';
import { applyStatePatch, diffStateAsJson, patchState } from '../../../storage/domains/workflows/state-patch';
import type { StatePatchOp } from '../../../storage/domains/workflows/state-patch';
import type { WorkflowRunState } from '../../../workflows/types';
import { copyState, toJsonState } from '../../nested-state';
import { hydrateStepResults, isStepResultStub } from '../../run-journal';
import type { RunStorage } from '../../run-storage';

/**
 * Storage v2 for the evented engine. Every event of a v2 run carries `storageVersion: 2`, and its
 * dispatch runs in a scope that:
 *
 * - fills the event's step results and state in from the stored run (`hydrateEventData`), so
 *   step messages don't carry them (`publish` trims them);
 * - remembers each run's state as stored (`bases`): state on a step message travels as a patch
 *   against it, and state writes go to the store as patches against it, so concurrent writers
 *   (parallel branches, foreach iterations) keep each other's changes.
 */
type StorageScope = {
  storageVersion: 1 | 2;
  /**
   * Per run id: its state as stored (JSON), as this dispatch last loaded or wrote it. Never changed
   * in place: it is the loaded run's own state, and a write replaces it with a patched copy.
   */
  bases: Map<string, Record<string, unknown>>;
  /**
   * Whether a `workflow.step.run` with this data points past its workflow's last entry, or
   * `undefined` when its workflow isn't known here.
   */
  pastLastEntry?: (data: Record<string, any>) => boolean | undefined;
  /**
   * The id of the step whose record a step message with this data carries a sender stamp for, or
   * `undefined` when there is none (an unknown workflow, a foreach).
   */
  stepIdOf?: (data: Record<string, any>) => string | undefined;
  /**
   * Whether a nested run's `workflow.end` with this data sends its state whole instead of as a
   * patch: its workflow prunes the stored state at finish, or isn't known here.
   */
  keepsEndState?: (data: Record<string, any>) => boolean;
};

const scopes = new AsyncLocalStorage<StorageScope>();

/** Step messages: the processor loads their step results and state from storage. */
export const STEP_MESSAGES = new Set(['workflow.step.run', 'workflow.step.end']);

export function runInStorageScope<T>(
  storageVersion: 1 | 2,
  fn: () => T,
  pastLastEntry?: StorageScope['pastLastEntry'],
  stepIdOf?: StorageScope['stepIdOf'],
  keepsEndState?: StorageScope['keepsEndState'],
): T {
  return scopes.run({ storageVersion, bases: new Map(), pastLastEntry, stepIdOf, keepsEndState }, fn);
}

/** Runs `fn` outside any scope, so timers it sets don't hold on to the dispatch's state. */
export function outsideStorageScope<T>(fn: () => T): T {
  return scopes.exit(fn);
}

export function currentStorageVersion(): 1 | 2 {
  return scopes.getStore()?.storageVersion ?? 1;
}

/** The stored state of `runId` as this dispatch holds it, or undefined on storage v1. */
export function storedStateBase(runId: string): Record<string, unknown> | undefined {
  return scopes.getStore()?.bases.get(runId);
}

export function storageVersionOf(data: unknown): 1 | 2 {
  return (data as { storageVersion?: unknown } | undefined)?.storageVersion === 2 ? 2 : 1;
}

function toJson(state: unknown): Record<string, unknown> {
  const json = toJsonState(state);
  if (!json) {
    throw new Error('Workflow state must be JSON-serializable on storage v2');
  }
  return json;
}

/** The ops that turn the stored state `base` into `state`'s JSON form, without copying `state`. */
function statePatchOn(base: Record<string, unknown>, state: unknown): StatePatchOp[] {
  try {
    return diffStateAsJson(base, state ?? {});
  } catch {
    throw new Error('Workflow state must be JSON-serializable on storage v2');
  }
}

/**
 * A v2 event's data with the stored run filled in: step results the message doesn't carry, and
 * its state (sent whole, or as a patch on the stored state). Start events carry their own.
 */
export function hydrateEventData(
  type: string,
  data: Record<string, any>,
  stored: WorkflowRunState | null | undefined,
): Record<string, any> {
  const scope = scopes.getStore()!;
  // Stores load a v2 run's state as JSON, and `stored` is this dispatch's own load, so it is the base as it is.
  const base = stored?.value ?? {};
  scope.bases.set(data.runId, base);
  if (type === 'workflow.start') return data;

  const { statePatch, ...rest } = data;
  // A message that carries its state whole (one that isn't trimmed, or another run's hand-back) keeps it.
  const state =
    rest.state ?? rest.stepResults?.__state ?? applyStatePatch(copyState(base), (statePatch ?? []) as StatePatchOp[]);
  const { __state: _storedState, ...storedSteps } = (stored?.context ?? {}) as Record<string, any>;
  return {
    ...rest,
    state,
    stepResults: { ...storedSteps, __state: state, ...rest.stepResults },
  };
}

/**
 * A step message's data without what the next dispatch loads: the step results, and the state,
 * which becomes a patch on the run's stored state. Another run's state (a nested run handing back
 * to its parent) is sent whole. The step's own occurrence stamp, as the sender held it, travels as
 * `sentStartedBy` (`null` for none): the step guards compare it with the stored one, as on v1.
 */
function trimStepEventData(type: string, data: Record<string, any>, scope: StorageScope): Record<string, any> {
  const { state, stepResults, prevResult: sent, sentStartedBy: _received, ...rest } = data;
  const trimmed: Record<string, any> = rest;
  let prevResult = sent;

  const stepId = stepResults ? scope.stepIdOf?.(data) : undefined;
  if (stepId !== undefined) trimmed.sentStartedBy = stepResults[stepId]?.metadata?.startedBy ?? null;

  // A step run doesn't read its predecessor's input. Past the last entry it ends the run, which
  // stores the result as sent.
  if (type === 'workflow.step.run' && prevResult && 'payload' in prevResult && scope.pastLastEntry?.(data) === false) {
    const { payload: _payload, ...result } = prevResult;
    prevResult = result;
  }

  const base = scope.bases.get(data.runId);
  if (!base) {
    if (prevResult !== undefined) trimmed.prevResult = prevResult;
    if (state !== undefined) trimmed.state = state;
    return trimmed;
  }

  // The state the receiving handler would resolve (see `resolveCurrentState`).
  const current = prevResult?.__state ?? stepResults?.__state ?? state;
  if (prevResult != null) {
    const { __state: _state, ...result } = prevResult;
    trimmed.prevResult = result;
  }
  if (current !== undefined) {
    const statePatch = statePatchOn(base, current);
    if (statePatch.length > 0) trimmed.statePatch = statePatch;
  }
  return trimmed;
}

/**
 * A nested run's `workflow.end` data with its state once: as a patch on the run's stored state,
 * or whole when there is no base or the run's finish prune would replace that state before a
 * redelivery. The receiver puts `stepResults.__state` back. A bail's result carries the same state
 * as `__state`, which goes too. A root end keeps both copies: callers read it as published.
 */
function trimNestedEndData(data: Record<string, any>, scope: StorageScope): Record<string, any> {
  const { state, stepResults, prevResult, ...trimmed } = data;
  // The state `processWorkflowEnd` resolves (see `resolveCurrentState`).
  const current = stepResults?.__state ?? state;
  if (stepResults) {
    const { __state: _state, ...results } = stepResults;
    trimmed.stepResults = results;
  }
  if (prevResult != null) {
    const { __state: _state, ...result } = prevResult;
    trimmed.prevResult = result;
  }
  if (current === undefined) return trimmed;

  const base = scope.bases.get(data.runId);
  if (!base || (scope.keepsEndState?.(data) ?? true)) {
    trimmed.state = current;
    return trimmed;
  }
  const statePatch = statePatchOn(base, current);
  if (statePatch.length > 0) trimmed.statePatch = statePatch;
  return trimmed;
}

/**
 * A nested run's parent (or ancestor) descriptor without the parent's step results, which its
 * dispatches load, and without the nested step's input unless `keepInput`: the nested run's start
 * stores that input as the step's payload in the parent. It keeps the nested step's occurrence
 * stamp as `startedBy`, for the parent's step guards when the nested run hands back.
 */
function trimParent(parent: Record<string, any>, keepInput: boolean): Record<string, any> {
  const { stepResults, input, parentWorkflow, startedBy: kept, ...rest } = parent;
  // Fresh step results decide, even without a stamp: a stamp the descriptor kept is older.
  const startedBy = stepResults ? stepResults[parent.stepId]?.metadata?.startedBy : kept;
  return {
    ...rest,
    ...(startedBy !== undefined && { startedBy }),
    ...(keepInput && { input }),
    ...(parentWorkflow && { parentWorkflow: trimParent(parentWorkflow, false) }),
  };
}

/** Events that start a nested run, whose start needs its parent descriptor's `input`. */
const NESTED_START_EVENTS = new Set(['workflow.start', 'workflow.resume']);

/**
 * `stepResults` without the stubs a step message's dispatch loads (see `stubStepResult`). The
 * receiving dispatch loads those steps as stored, while a stub sent on would replace them: a
 * serializing pubsub turns it into a plain result without its output.
 */
function withoutStubs(stepResults: Record<string, unknown>): Record<string, unknown> {
  if (!Object.values(stepResults).some(isStepResultStub)) return stepResults;
  return Object.fromEntries(Object.entries(stepResults).filter(([, result]) => !isStepResultStub(result)));
}

function scopedEvent(topic: string, event: Omit<Event, 'id' | 'createdAt'>): Omit<Event, 'id' | 'createdAt'> {
  const scope = scopes.getStore();
  if (topic !== 'workflows' || scope?.storageVersion !== 2 || !event.data) return event;
  const data = STEP_MESSAGES.has(event.type)
    ? trimStepEventData(event.type, event.data, scope)
    : event.type === 'workflow.end' && event.data.parentWorkflow
      ? trimNestedEndData(event.data, scope)
      : { ...event.data };
  if (data.stepResults && event.type !== 'workflow.start') data.stepResults = withoutStubs(data.stepResults);
  if (data.parentWorkflow) data.parentWorkflow = trimParent(data.parentWorkflow, NESTED_START_EVENTS.has(event.type));
  if (data.parentContext) data.parentContext = trimParent(data.parentContext, false);
  return { ...event, data: { ...data, storageVersion: 2 } };
}

const scopedPubSubs = new WeakMap<PubSub, PubSub>();

/** `pubsub`, with `workflows` events published in a v2 scope tagged and trimmed. */
export function scopedPubSub(pubsub: PubSub): PubSub {
  let scoped = scopedPubSubs.get(pubsub);
  if (!scoped) {
    scoped = new Proxy(pubsub, {
      get(target, prop) {
        if (prop === 'publish') {
          return (topic: string, event: Omit<Event, 'id' | 'createdAt'>) =>
            target.publish(topic, scopedEvent(topic, event));
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    scopedPubSubs.set(pubsub, scoped);
  }
  return scoped;
}

/** `results` with its stubs (see `stubStepResult`) swapped for the stored results they stand for. */
export async function storedResults<R extends Record<string, any>>(
  runStorage: Pick<RunStorage, 'loadSteps'>,
  runId: string,
  results: R,
): Promise<R> {
  if (!Object.values(results).some(isStepResultStub)) return results;
  const copy = { ...results };
  await hydrateStepResults({ runId, loadSteps: stepIds => runStorage.loadSteps(stepIds) }, copy);
  return copy;
}

/** `runStorage`, with whole-state writes in a v2 scope sent as patches on the run's stored state. */
export function scopedRunStorage(runId: string, runStorage: RunStorage): RunStorage {
  const scope = scopes.getStore();
  if (scope?.storageVersion !== 2) return runStorage;

  const toPatch = async <W extends { state?: Record<string, any> }>({ state, ...write }: W) => {
    if (state === undefined) return write;
    const base = scope.bases.get(runId) ?? (await runStorage.loadState());
    const statePatch = statePatchOn(base, state);
    scope.bases.set(runId, patchState(base, statePatch));
    return statePatch.length > 0 ? { ...write, statePatch } : write;
  };

  // A step message's dispatch holds the results of steps outside its entry as stubs. A write of a
  // stub writes the stored result it stands for. A predecessor a step retires is named by
  // `continued` instead, and the store marks its own stored result.
  const unstubbed = async (write: Parameters<RunStorage['writeStepResult']>[0]) => {
    if (!isStepResultStub(write.result)) return write;
    const stored = await storedResults(runStorage, runId, { [write.stepId]: write.result });
    return { ...write, result: stored[write.stepId]! };
  };

  const overrides: Partial<RunStorage> = {
    writeStepResult: async write => {
      const patched = await toPatch(await unstubbed(write));
      try {
        return await runStorage.writeStepResult(patched);
      } catch (error) {
        // A rejected write (a step guard conflict) leaves the stored state as it was, not as `toPatch` assumed.
        scope.bases.delete(runId);
        throw error;
      }
    },
    mergeStepResult: async write => runStorage.mergeStepResult(await toPatch(write)),
    writeState: async write => runStorage.writeState(await toPatch(write)),
    writeSnapshot: async (snapshot, resourceId, opts) => {
      const written = await runStorage.writeSnapshot(snapshot, resourceId, opts);
      if (!written || opts?.stateBase) scope.bases.delete(runId);
      else scope.bases.set(runId, toJson(snapshot.value));
      return written;
    },
    delete: async opts => {
      await runStorage.delete(opts);
      scope.bases.delete(runId);
    },
  };

  return new Proxy(runStorage, {
    get(target, prop) {
      const override = overrides[prop as keyof RunStorage];
      if (override) return override;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
