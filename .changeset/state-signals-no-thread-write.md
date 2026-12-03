---
'@mastra/core': patch
---

Fixed state signals undoing a thread rename made during a run. A state signal saved the whole thread, with the title it read at the start of the step, to record its tracking in `metadata.mastra.stateSignals`. State signals no longer read or write the thread: whether an update is unchanged, and its next version, now come from the newest state signal for the lane in the context window.

What changes for you:

- `computeStateSignal` gets `tracking` and `lastSnapshot` from the context window only. When the lane's snapshot has left the window, `lastSnapshot` is `undefined` instead of loaded from storage. The next version follows the newest row of the lane still in the window, and starts at 1 when the window has no row for the lane.
- The browser state lane sends a fresh snapshot when its snapshot has left the window, so the model still sees a close after a restart while a browser update is in the window.
- `Agent.sendStateSignal()` has no context window to compare against, so it stores every update and no longer returns `{ skipped: true, reason: 'unchanged' }`. Each of its updates is stored at version 1, so a lane's versions can go back to 1 after an external send.
- `computeStateSignal` and a processor's `sendStateSignal` no longer throw `could not load thread` when the thread isn't stored yet.
- Mastra no longer writes `metadata.mastra.stateSignals`. Existing values are left on the thread and ignored.
