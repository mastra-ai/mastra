---
'@mastra/memory': patch
---

Fixed long semantic recall queries exceeding the embedder's input limit. Recall queries are now split the same way saved messages are, using the embedder's `maxInputTokens` (or `semanticRecall.maxChunkChars`), instead of a fixed 4,096-token chunk size.
