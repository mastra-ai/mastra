---
'@mastra/core': patch
---

Fixed cancelling a durable agent's `streamUntilIdle()` stream while its run waits on a suspension, such as a tool approval. The run is now released by the time `abortThreadStream()` returns, instead of only once the run's remote stop is acknowledged, so a resume made right after the cancel no longer finds the run still parked.
