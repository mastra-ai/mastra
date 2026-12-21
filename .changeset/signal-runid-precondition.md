---
'@mastra/core': patch
---

Fixed `sendMessage`/`sendSignal` with a `runId` delivering into whichever run is active on the thread. When a different run of the same agent is active, a signal pinned to another run now resolves `{ action: 'discard' }` instead of joining it. On an idle thread a pinned signal still follows `ifIdle` (default `wake`).
