/**
 * Trace-only information about a chunk that must not change the chunk visible
 * to callers, persisted to history or published over pubsub. Keyed by object
 * identity and consumed by the loop when it calls the model span tracker.
 */
export type TracingChunkHint = {
  toolResultProviderExecuted?: boolean;
};

const hints = new WeakMap<object, TracingChunkHint>();

export function setTracingChunkHint(chunk: object, hint: TracingChunkHint): void {
  const existing = hints.get(chunk);
  hints.set(chunk, existing ? { ...existing, ...hint } : hint);
}

export function getTracingChunkHint(chunk: object): TracingChunkHint | undefined {
  return hints.get(chunk);
}
