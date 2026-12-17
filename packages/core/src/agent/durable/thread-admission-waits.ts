/**
 * Thread admissions each Mastra instance is waiting on, so its shutdown stops them. Starts still
 * waiting for their thread have nothing in the run registry yet. Kept free of imports so the run
 * registry can reach it without depending on admission.
 */
const waitingAdmissions = new WeakMap<object, Set<AbortController>>();

/** Register a waiting admission of `mastra`. Returns the function that removes it. */
export function trackWaitingThreadAdmission(mastra: object, controller: AbortController): () => void {
  const registered = waitingAdmissions.get(mastra) ?? new Set();
  waitingAdmissions.set(mastra, registered);
  registered.add(controller);
  return () => registered.delete(controller);
}

/** Stop every admission `mastra` is waiting on: shutdown. */
export function abortWaitingThreadAdmissions(mastra: object, reason?: unknown): void {
  for (const controller of waitingAdmissions.get(mastra) ?? []) {
    controller.abort(reason ?? new Error('Mastra is shutting down'));
  }
}
