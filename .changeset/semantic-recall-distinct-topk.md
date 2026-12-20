---
'@mastra/memory': patch
---

Semantic recall now returns `topK` distinct messages. Previously several chunks of one long message could fill the `topK` slots, so fewer messages came back than asked for even when more matched. Recall now widens the vector query until it finds `topK` distinct messages (or the store runs out) and keeps each message's best-scoring chunk.
