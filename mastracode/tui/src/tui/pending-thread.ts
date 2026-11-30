import type { TUIState } from './state.js';

/** Leave the session waiting for a new thread, replacing any earlier pending request and its isolation. */
export function requestPendingThread(state: TUIState, isolatedMemory: boolean): void {
  state.pendingNewThread = true;
  state.pendingThreadIsolatedMemory = isolatedMemory;
  state.pendingThreadRequest = (state.pendingThreadRequest ?? 0) + 1;
}

/**
 * Create the thread a `/new` left pending. An isolated thread gets `isolatedMemory` in its first
 * insert, so a sibling thread's observer never lists it as an ordinary thread. The flag is taken
 * when creation starts, so a `/new --isolated` issued while this creation runs keeps its own flag.
 * A failed creation puts the flag back for the retry unless a newer request replaced it.
 */
export function createPendingThread(state: TUIState): ReturnType<TUIState['session']['thread']['create']> {
  const isolatedMemory = state.pendingThreadIsolatedMemory === true;
  const request = state.pendingThreadRequest;
  state.pendingThreadIsolatedMemory = false;
  const creation = state.session.thread.create(isolatedMemory ? { isolatedMemory: true } : {});
  if (isolatedMemory) {
    creation.catch(() => {
      if (state.pendingThreadRequest === request) state.pendingThreadIsolatedMemory = true;
    });
  }
  return creation;
}
