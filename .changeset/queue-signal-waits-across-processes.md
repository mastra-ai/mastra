---
'@mastra/core': patch
---

`queueSignal` and `queueMessage` now wait for the thread's run to finish when that run is in another process. Before, the queued input was handed to the other process's run and joined the turn in flight. The handoff now marks the input as queued, and the process holding the thread runs it as its own turn once the current run ends (#29521).
