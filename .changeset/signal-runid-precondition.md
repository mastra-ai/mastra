---
'@mastra/core': patch
---

Fixed `sendMessage`/`sendSignal` with a `runId` delivering into whichever run is active on the thread. A signal pinned to a run that is not the active one now resolves `{ action: 'discard' }` instead of joining another run.
