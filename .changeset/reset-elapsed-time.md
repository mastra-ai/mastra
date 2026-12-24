---
'@mastra/core': patch
---

`TimeSignalProvider` now accepts `timeOrigin` in Unix milliseconds. Pass the start time used by your elapsed-time formatter. Changing it gives the model a fresh time snapshot instead of reusing the previous run's elapsed time on the same thread.
