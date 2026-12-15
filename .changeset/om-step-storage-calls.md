---
'@mastra/memory': patch
---

Observational memory spends less time on storage before each model step.

- A step no longer waits for the observation-buffering flag to be written before it records its pending token count. The flag now has its own write queue, buffering writes it once instead of clearing it first, and a stale flag is cleared once instead of on every check.
- Starting a step reads the observational memory record once. Before, it read it three times when the caller had no run state, as with memory hosted behind an API, which rebuilds its processors on every step.
