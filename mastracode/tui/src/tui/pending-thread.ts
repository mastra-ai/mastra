import type { TUIState } from './state.js';

/**
 * Create the thread a `/new` left pending. An isolated thread gets `isolatedMemory` in its first
 * insert, so a sibling thread's observer never lists it as an ordinary thread. The flag is taken
 * when creation starts, so a `/new --isolated` issued while this creation runs keeps its own flag,
 * and a failed creation puts the flag back for the retry.
 */
export function createPendingThread(state: TUIState): ReturnType<TUIState['session']['thread']['create']> {
  const isolatedMemory = state.pendingThreadIsolatedMemory === true;
  state.pendingThreadIsolatedMemory = false;
  const creation = state.session.thread.create(isolatedMemory ? { isolatedMemory: true } : {});
  if (isolatedMemory) {
    creation.catch(() => {
      state.pendingThreadIsolatedMemory = true;
    });
  }
  return creation;
}
