---
'@mastra/core': minor
'@mastra/memory': minor
---

Add `observationalMemory.tokenEstimator` to estimate text with a synchronous local tokenizer. Supply a stable `id` and a `countString(text)` method. Change the ID when the algorithm changes. If the estimator fails, Memory uses `tokenx` for that text without saving the fallback as a custom count.

Core keeps references to recalled messages in run snapshots when a custom estimator adds token counts.

The retention floor now uses the Observer's counter. Even without a custom estimator, this can change how many messages remain in context because image estimates now account for the configured model during retention.
