---
'@mastra/core': patch
---

`Mastra.stopWorkers()` now unsubscribes its user event listeners concurrently instead of one at a time, so a pubsub whose unsubscribe waits on a blocking read pays that wait once per shutdown rather than once per listener. If one unsubscribe fails, the others still complete and `stopWorkers()` rejects with that error; a later `startWorkers()` subscribes the listeners that were removed again.
