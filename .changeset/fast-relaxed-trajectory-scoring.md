---
'@mastra/evals': patch
---

Made relaxed trajectory scoring faster when every expected step appears in order, even with extra steps in between. Long trajectories, such as one tool called hundreds of times, now score in about a millisecond instead of hundreds of milliseconds. Scores and results are unchanged.
