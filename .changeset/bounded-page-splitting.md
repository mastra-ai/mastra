---
'@mastra/core': patch
---

Knowledge stops splitting large pages after detecting overflow beyond the 100 chunks used for semantic search. The `overChunkCap` warning now reports a lower bound of 101 chunks rather than counting the entire page. Keyword search still covers the full body.
Chunk boundaries may change for long unbroken text. Knowledge restarts affected older page prefixes instead of mixing two splitters.
The optional onRejectedInput callback receives reason, revision and characters when a page or note exceeds the embedding model input limit.
