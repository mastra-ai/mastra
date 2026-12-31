---
'@mastra/core': patch
---

`agent.subscribeToThread({ threadId, withInitialHistory: { perPage: false } })` now typechecks, so you can load a thread's whole history when subscribing, the same as `memory.recall({ perPage: false })`. This already worked at runtime.
