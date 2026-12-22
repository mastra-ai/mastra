---
'@mastra/core': patch
---

Fixed `observe()` returning "Run not found" for finished durable agent runs, including the run that handles a background task's result.

- Runs started by a durable `streamUntilIdle` now keep their replay history after the stream finishes, for the configured cleanup window. Calling `cleanup()` still releases them right away.
- When another server process ran a run's steps and each process has its own in-memory cache, that process can now authorize replay of the output it holds. Deployments sharing one cache (for example Redis) were not affected.
