---
'@mastra/core': patch
---

Evented agents now respond faster on each step. When a durable agent runs on the evented engine across processes, each step used to wait for the ownership check of its run to finish before reading the run from storage. The two reads now run at the same time. Both still happen, but each step of an agent turn waits for one storage round trip less.
