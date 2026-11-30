import type { TUIState } from './state.js';

/** Leave the session waiting for a new thread, replacing any earlier pending request and its isolation. */
export function requestPendingThread(state: TUIState, isolatedMemory: boolean): void {
  state.pendingNewThread = true;
  state.pendingThreadIsolatedMemory = isolatedMemory;
  state.pendingThreadRequest = (state.pendingThreadRequest ?? 0) + 1;
}

export interface PendingThreadRequest {
  isolatedMemory: boolean;
  id: number | undefined;
}

/** Take the pending request's isolation, so a later `/new` can't change a thread already asked for. */
export function takePendingThreadRequest(state: TUIState): PendingThreadRequest {
  const request = { isolatedMemory: state.pendingThreadIsolatedMemory === true, id: state.pendingThreadRequest };
  state.pendingThreadIsolatedMemory = false;
  return request;
}

/**
 * Create the thread for a taken request. An isolated thread gets `isolatedMemory` in its first
 * insert, so a sibling thread's observer never lists it as an ordinary thread. A failed creation
 * puts the flag back for the retry unless a newer request replaced it.
 */
export function createRequestedThread(
  state: TUIState,
  { isolatedMemory, id }: PendingThreadRequest,
): ReturnType<TUIState['session']['thread']['create']> {
  const creation = state.session.thread.create(isolatedMemory ? { isolatedMemory: true } : {});
  if (isolatedMemory) {
    creation.catch(() => {
      if (state.pendingThreadRequest === id) state.pendingThreadIsolatedMemory = true;
    });
  }
  return creation;
}

/** Create the thread a `/new` left pending. */
export function createPendingThread(state: TUIState): ReturnType<TUIState['session']['thread']['create']> {
  return createRequestedThread(state, takePendingThreadRequest(state));
}
