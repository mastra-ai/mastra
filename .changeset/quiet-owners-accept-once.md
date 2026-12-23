---
'@mastra/core': patch
---

Fixed agents processing the same signal twice when it was sent again after a delivery timeout. A thread's owner now recognises a signal its live run already has and returns that run's ID. With Observational Memory on, the repeat could stop the run with `Generated message persistence requires every input message ID to be present exactly once.`

Durable agents that share PostgreSQL or LibSQL storage no longer answer a repeated signal twice when the woken run had to wait for another server's run.

A message with `messageId` and `sourcePeerId` attributes can also be sent again after its run failed during preparation. The retry now starts a new run instead of returning the first failure.
