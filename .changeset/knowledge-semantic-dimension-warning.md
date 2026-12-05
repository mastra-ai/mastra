---
'@mastra/core': patch
---

Knowledge search now warns when the embedder returns vectors of a different size than the ones already in the semantic index, and says to run `knowledge.reembed()`. Before, semantic search for pages, notes and sequence items quietly found nothing and only keyword results came back, with no sign why. Keyword results still answer in this case.
