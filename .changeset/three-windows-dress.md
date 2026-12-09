---
'@mastra/valkey-streams': patch
'@mastra/redis-streams': patch
'@mastra/core': patch
---

Fixed evented durable agents streaming duplicate output after a worker takeover. A worker that was paused mid-step, and whose step was taken over by another worker, no longer publishes its stale output to the run stream when it resumes, even after the run finished. Readers observing past the run's finish no longer see stray text from the superseded worker.
