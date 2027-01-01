/** An entry that a storage v2 write adds to a run. */
export interface NewRunEntry {
  kind: 'step' | 'step-patch' | 'state' | 'state-base' | 'state-patch';
  step_id: string | null;
  payload: unknown;
}

/**
 * The entries a storage v2 write adds: one per step, in order, then one per step patch, then the
 * state or state base (a checkpoint with neither starts the state over at `{}`), then the state
 * patch unless a full state was given.
 */
export function journalEntries(
  steps: Record<string, unknown>,
  { state, stateBase, statePatch }: { state?: unknown; stateBase?: unknown; statePatch?: unknown },
  checkpoint: boolean,
  stepPatches: Record<string, unknown> = {},
): NewRunEntry[] {
  const entries: NewRunEntry[] = [];
  for (const [stepId, result] of Object.entries(steps)) {
    entries.push({ kind: 'step', step_id: stepId, payload: result });
  }
  for (const [stepId, ops] of Object.entries(stepPatches)) {
    entries.push({ kind: 'step-patch', step_id: stepId, payload: ops });
  }
  if (state !== undefined) entries.push({ kind: 'state', step_id: null, payload: state });
  else if (stateBase !== undefined) entries.push({ kind: 'state-base', step_id: null, payload: stateBase });
  else if (checkpoint) entries.push({ kind: 'state', step_id: null, payload: {} });
  if (state === undefined && statePatch !== undefined) {
    entries.push({ kind: 'state-patch', step_id: null, payload: statePatch });
  }
  return entries;
}

type StoredStep = { status?: unknown; metadata?: Record<string, any> | null } | null | undefined;

/**
 * A step result written by a guarded continuation: the given result, keeping the stored
 * metadata it doesn't override, and marked so the continuation doesn't start again.
 */
export function continuedResult<T extends { metadata?: Record<string, any> }>(stored: StoredStep, given: T): T {
  return { ...given, metadata: { ...stored?.metadata, ...given.metadata, __continuationStarted: true } };
}

/**
 * Whether starting `stepId` retires the stored predecessor `previous` names: only while the stored
 * predecessor is still the successful occurrence `previous.eventId` started.
 */
export function isRetiredBy(
  stored: StoredStep,
  stepId: string,
  previous: { stepId: string; eventId: string },
): boolean {
  return previous.stepId !== stepId && stored?.status === 'success' && stored.metadata?.startedBy === previous.eventId;
}

/** The predecessor result a start guard retires along with the step it starts (see {@link isRetiredBy}). */
export function retiredPreviousStep<T extends { metadata?: Record<string, any> }>(
  context: Record<string, any>,
  stepId: string,
  startGuard: { previousStep?: { stepId: string; eventId: string; result: T } } | undefined,
): [stepId: string, result: T] | undefined {
  const previous = startGuard?.previousStep;
  if (!previous) return undefined;
  const stored: StoredStep = context[previous.stepId];
  if (!isRetiredBy(stored, stepId, previous)) return undefined;
  return [previous.stepId, continuedResult(stored, previous.result)];
}

/**
 * Sets `key` as an own property, so a step id such as `__proto__` stays a key of the record
 * rather than setting its prototype.
 */
export function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true });
}
