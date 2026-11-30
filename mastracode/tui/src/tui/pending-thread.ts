import type { PendingThreadRequest, TUIState } from './state.js';

const creations = new WeakMap<PendingThreadRequest, Promise<void>>();

/** Leave the session waiting for a new thread, replacing any earlier pending request. */
export function requestPendingThread(state: TUIState, isolatedMemory: boolean): void {
  state.pendingNewThread = true;
  state.pendingThreadRequest = Object.freeze({ isolatedMemory });
}

/** The request the pending new thread will be created for. */
export function pendingThreadRequest(state: TUIState): PendingThreadRequest {
  state.pendingThreadRequest ??= Object.freeze({ isolatedMemory: false });
  return state.pendingThreadRequest;
}

/**
 * Create the thread for a request captured when a prompt was submitted. Submissions captured under
 * the same request share one creation, and a creation waits for any earlier one, so a `/new` or a
 * thread or resource switch made meanwhile never changes the thread a submitted prompt goes to. An isolated thread gets
 * `isolatedMemory` in its first insert, so a sibling thread's observer never lists it as ordinary.
 * A failed creation leaves its request pending for the retry unless a newer request replaced it.
 */
export function createThreadForRequest(state: TUIState, request: PendingThreadRequest): Promise<void> | undefined {
  const existing = creations.get(request);
  if (existing) return existing;
  const inFlight = state.pendingNewThreadCreation;
  const current = state.pendingThreadRequest === request;
  if (current) {
    state.pendingNewThread = false;
    state.pendingThreadRequest = undefined;
  }
  const start = () =>
    Promise.resolve(state.session.thread.create(request.isolatedMemory ? { isolatedMemory: true } : {}));
  const creation: Promise<void> = (inFlight ? inFlight.then(start, start) : start()).then(
    () => undefined,
    (error: unknown) => {
      creations.delete(request);
      if (current && state.pendingNewThreadCreation === creation && !state.pendingNewThread) {
        state.pendingNewThread = true;
        state.pendingThreadRequest = request;
      }
      throw error;
    },
  );
  creations.set(request, creation);
  state.pendingNewThreadCreation = creation;
  const clear = () => {
    if (state.pendingNewThreadCreation === creation) state.pendingNewThreadCreation = undefined;
  };
  creation.then(clear, clear);
  return creation;
}

/** Create the thread a `/new` left pending, or a new ordinary thread when none is pending. */
export async function createPendingThread(state: TUIState): Promise<void> {
  state.pendingNewThread = true;
  await createThreadForRequest(state, pendingThreadRequest(state));
}
