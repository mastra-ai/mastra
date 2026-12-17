---
'@mastra/memory': patch
---

Observational memory spends less time on storage before each model step.

- Improved step startup: a step's commits no longer queue behind the observation-buffering flag write. The flag now has its own write queue, and only the end of a step waits for it, alongside the pending-token write, so a next step running in another process still sees the buffer this one started. Buffering writes the flag once instead of clearing it first, and a stale flag is cleared once instead of on every check.
- Reduced record reads: starting a step reads the observational memory record once. Before, it read it three times when the caller had no run state, as with memory hosted behind an API, which rebuilds its processors on every step.
