---
'@mastra/editor': patch
---

Fixed LLM-judge scorers created in the editor ignoring a dataset item's ground truth. The judge now sees the ground truth in experiments, so it can mark an answer that doesn't match as wrong. Scores can change for experiments on datasets that have ground truth.
