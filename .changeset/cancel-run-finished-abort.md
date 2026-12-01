---
'@mastra/server': patch
'@mastra/client-js': patch
'@mastra/react': patch
---

Stop retrying a run cancellation once the run has already finished. When the target run's record shows it finished, the abort endpoints now answer `{ aborted: false, reason: 'finished' }`, and the client-side cancellation loops in `abortRun()`/`abortThread()` and `useChat().cancelRun()` treat that marker as terminal. A Stop on an already-finished run now settles after a single abort request instead of retrying every 100 ms for 10 seconds and failing with `Agent run cancellation was not acknowledged`. The additive `reason` field is optional, so older servers and older clients keep their existing behavior.

Fixes #31985.
