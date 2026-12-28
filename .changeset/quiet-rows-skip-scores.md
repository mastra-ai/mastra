---
'@mastra/core': patch
---

Fixed experiment scores for items whose agent or workflow call failed. A failed item now gets no score, so it no longer raises or lowers the average of a scorer. `compareExperiments` now returns `delta: null` for a scorer when one of the two experiments has no score for it.
