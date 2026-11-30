import type { TUIState } from './state.js';

/**
 * Create the thread a `/new` left pending. An isolated thread gets `isolatedMemory` in its first
 * insert, so a sibling thread's observer never lists it as an ordinary thread.
 */
export async function createPendingThread(state: TUIState): Promise<void> {
  await state.session.thread.create(state.pendingThreadIsolatedMemory ? { isolatedMemory: true } : {});
  state.pendingThreadIsolatedMemory = false;
}
