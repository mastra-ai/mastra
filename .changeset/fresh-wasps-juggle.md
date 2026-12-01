---
'@mastra/core': patch
---

Fixed thread followers reporting a lost lease for a run another process finished. When the process that started a run on the evented engine exits (for example during a deploy) and another process completes it, followers of the thread now receive the rest of the run's output and its final status instead of an error saying the run lost its lease. This needs a server cache shared by all processes, such as `RedisServerCache` passed as `new Mastra({ cache })`; with the default in-memory cache, followers behave as before.
