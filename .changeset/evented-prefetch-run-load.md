---
'@mastra/core': patch
---

Evented agents now respond faster on each step. When a durable agent runs on the evented engine across processes, each step used to wait for the ownership check of its run to finish before reading the run from storage. The two reads now run at the same time, which removes one storage round trip from every step of an agent turn.
