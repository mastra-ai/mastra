---
'@mastra/memory': patch
---

Semantic recall now returns up to `topK` distinct messages instead of counting chunks, so several chunks of one message no longer push other matches out. Recall widens the chunk query to find more messages, keeping each message's best match across queries. If the vector store rejects a larger request (for example Vectorize's 50-result limit), recall retries with a size in between. It stops once it has `topK` eligible messages, after eight queries, or when the store returns fewer results than requested (which can happen before every match is found), and returns the messages found so far. This applies to recall on threads without branches; branch-aware recall is unchanged.
