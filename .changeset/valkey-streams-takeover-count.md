---
'@mastra/valkey-streams': patch
---

Fixed an evented workflow step that crashes its worker being retried forever. When a worker died mid-step, the next worker to pick the message up saw it as a first attempt again, so the retry limit never ran out. Each takeover now counts as a delivery attempt, so the run fails after its retries are used.
