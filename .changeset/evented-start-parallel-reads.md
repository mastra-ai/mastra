---
'@mastra/core': patch
---

Evented workflow runs, and nested runs inside them, start sooner: the run's resource ID and its stored header are now read at the same time instead of one after the other. Both reads still happen, so a run start no longer waits for two storage round trips in a row, only one.
