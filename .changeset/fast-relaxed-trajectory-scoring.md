---
'@mastra/evals': patch
---

Made relaxed trajectory scoring faster when the agent took every expected step. Long trajectories, such as one tool called hundreds of times, now score in under a millisecond instead of hundreds of milliseconds. Scores and results are unchanged.
