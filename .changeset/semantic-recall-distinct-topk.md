---
'@mastra/memory': patch
---

Semantic recall now returns up to `topK` distinct messages instead of counting chunks, so several chunks of one message no longer push other matches out. Recall widens the chunk query to find more messages, stopping after eight queries, when the vector store has no more results, or when the store rejects a larger request (for example Vectorize's 50-result limit); in those cases it returns the messages found so far.
