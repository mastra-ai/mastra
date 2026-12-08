import { z } from 'zod/v4';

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

// Only a controller view rebuilt on this worker may supersede the serialized entry.
export const restoredWorkerControllerContexts = new WeakSet<object>();

export function isRestoredWorkerControllerContext(value: unknown): value is object {
  return typeof value === 'object' && value !== null && restoredWorkerControllerContexts.has(value);
}
