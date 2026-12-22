---
'@mastra/memory': patch
'@mastra/core': patch
---

Fixed long semantic recall queries exceeding the embedder's input limit. Recall queries are now split the same way saved messages are, using the embedder's `maxInputTokens` (or `semanticRecall.maxChunkChars`), instead of a fixed 4,096-token chunk size. When the embedder declares `maxInputTokens`, a larger `maxChunkChars` is now capped at the matching character estimate. This is an estimate, so unusually dense text can still exceed the limit. Observation chunks are unchanged, so re-indexing an observation replaces its existing rows.
