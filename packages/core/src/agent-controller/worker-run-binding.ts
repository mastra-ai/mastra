import { z } from 'zod/v4';

import { RequestContext } from '../request-context';

export const CONTROLLER_RUN_BINDING_KEY = 'mastra__controllerRunBinding';

export const controllerRunBindingSchema = z.object({
  controllerId: z.string().min(1),
  agentId: z.string().min(1),
  sessionId: z.string().min(1),
  ownerId: z.string(),
  resourceId: z.string().min(1),
  threadId: z.string().min(1),
  modeId: z.string().min(1),
  // What the run started with. A model switch made while a run is in progress applies from the next
  // run, so a server that rebuilds or resumes this run reads these instead of the thread, which may
  // have changed since. A run started before they were recorded has none and keeps reading the
  // thread. A value that does not parse is dropped the same way, so it cannot fail the step.
  modelId: z.string().min(1).optional().catch(undefined),
  /** Values the host resolved once for the run; see `AgentControllerRequestContext.runPins`. */
  pins: z.record(z.string(), z.unknown()).optional().catch(undefined),
  /** The run the model and the pins belong to; see {@link claimControllerRunContext}. */
  runId: z.string().min(1).optional().catch(undefined),
});

export type ControllerRunBinding = z.infer<typeof controllerRunBindingSchema>;

/** The part of a binding that fixes what a run executes with, wherever its steps run. */
export type ControllerRunPins = Pick<ControllerRunBinding, 'modelId' | 'pins'>;

/** Reads the pinned values of a binding loaded from a run's saved request context. Empty when it has none. */
export function readControllerRunPins(binding: unknown): ControllerRunPins {
  const parsed = controllerRunBindingSchema.safeParse(binding);
  if (!parsed.success) return {};
  const { modelId, pins } = parsed.data;
  return { modelId, pins };
}

/**
 * On a controller entry: builds the entry another run reads its model and pins through. The
 * controller sets it, and it survives the shallow copies made of an entry.
 */
export const CONTROLLER_ENTRY_FOR_RUN = Symbol.for('mastra.agentController.entryForRun');

type ControllerEntryForRun = (entry: object, run: ControllerRunBinding) => object;

/**
 * On a controller entry: returns the controller's run hooks. A mode agent that shares its id with
 * one already registered isn't attached to the controller's Mastra, so its runs find the hooks here.
 */
export const CONTROLLER_RUN_HOOKS = Symbol.for('mastra.agentController.runHooks');

/**
 * On a controller entry: builds the stream options of a turn that core starts on the entry's
 * thread by itself, such as the one a finished background task wakes.
 */
export const CONTROLLER_WAKE_OPTIONS = Symbol.for('mastra.agentController.wakeOptions');

type ControllerWakeOptions = (requestContext: RequestContext) => Promise<Record<string, unknown>>;

/**
 * The controller's stream options for a turn `target.agentId` is woken for with a copy of an
 * earlier run's context. Undefined unless that run was the controller's own run of the same agent
 * on the same thread: a subagent's context carries the controller entry too.
 */
export async function controllerWakeOptions(
  requestContext: RequestContext,
  target: { agentId: string; threadId: string; resourceId: string },
): Promise<Record<string, unknown> | undefined> {
  const binding = controllerRunBindingSchema.safeParse(requestContext.getRaw(CONTROLLER_RUN_BINDING_KEY)).data;
  if (
    binding?.agentId !== target.agentId ||
    binding.threadId !== target.threadId ||
    binding.resourceId !== target.resourceId
  ) {
    return undefined;
  }
  const entry = requestContext.get('controller') as { [CONTROLLER_WAKE_OPTIONS]?: ControllerWakeOptions } | undefined;
  return entry?.[CONTROLLER_WAKE_OPTIONS]?.(requestContext);
}

/**
 * Makes the binding in `requestContext` belong to the run that is starting, and returns the
 * controller entry that run reads through.
 *
 * A run can start from another run's request context: a finished background task wakes the
 * thread with a copy of the context of the run that dispatched it, and a queued message with no
 * options of its own inherits the active run's. That context carries the earlier run's binding,
 * with the model and the pins fixed for it. The new run is a run of its own, so it gets a binding
 * with the same identity and nothing fixed yet, and takes the model selected when it starts.
 */
export function claimControllerRunContext<TEntry extends object>(
  requestContext: { getRaw(key: string): unknown; setRaw(key: string, value: unknown): void },
  entry: TEntry,
  runId: string,
): TEntry {
  const binding = requestContext.getRaw(CONTROLLER_RUN_BINDING_KEY) as Partial<ControllerRunBinding> | undefined;
  if (typeof binding !== 'object' || binding === null) return entry;
  if (binding.runId === undefined) {
    // In place: the entry this run reads through holds this same object.
    binding.runId = runId;
    return entry;
  }
  if (binding.runId === runId) return entry;
  const entryForRun = (entry as { [CONTROLLER_ENTRY_FOR_RUN]?: ControllerEntryForRun })[CONTROLLER_ENTRY_FOR_RUN];
  if (typeof entryForRun !== 'function') return entry;
  const { modelId: _modelId, pins: _pins, ...identity } = { ...binding };
  const own = { ...identity, pins: {}, runId } as ControllerRunBinding;
  requestContext.setRaw(CONTROLLER_RUN_BINDING_KEY, own);
  return entryForRun(entry, own) as TEntry;
}

/**
 * The request context the run starting as `runId` executes with. It is `requestContext` itself,
 * unless that carries the binding of another run: the other run may still be using the object, so
 * the new run then gets a copy holding a binding and a controller entry of its own. See
 * {@link claimControllerRunContext}.
 */
export function controllerRunRequestContext(requestContext: RequestContext, runId: string): RequestContext {
  const entry = requestContext.get('controller');
  if (typeof entry !== 'object' || entry === null) return requestContext;
  const binding = requestContext.getRaw(CONTROLLER_RUN_BINDING_KEY) as Partial<ControllerRunBinding> | undefined;
  const ofAnotherRun =
    typeof binding === 'object' && binding !== null && binding.runId !== undefined && binding.runId !== runId;
  if (!ofAnotherRun) {
    claimControllerRunContext(requestContext, entry, runId);
    return requestContext;
  }
  const own = new RequestContext(requestContext.entries());
  own.set('controller', claimControllerRunContext(own, entry, runId));
  return own;
}

// Only a controller view rebuilt on this worker may supersede the serialized entry.
export const restoredWorkerControllerContexts = new WeakSet<object>();

export function isRestoredWorkerControllerContext(value: unknown): value is object {
  return typeof value === 'object' && value !== null && restoredWorkerControllerContexts.has(value);
}
