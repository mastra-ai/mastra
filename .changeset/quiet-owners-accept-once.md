---
'@mastra/core': patch
---

Fixed agents processing the same signal twice when it was sent again after a delivery timeout. A thread's owner now recognises a signal its live run already has and returns that run's ID. With Observational Memory on, the repeat could stop the run with `Generated message persistence requires every input message ID to be present exactly once.`

A message with `messageId` and `sourcePeerId` attributes can also be sent again after its run failed during preparation. The retry now starts a new run instead of returning the first failure.
