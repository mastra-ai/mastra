---
'@mastra/core': patch
---

Knowledge stops splitting large pages after detecting overflow beyond the 100 chunks used for semantic search. The `overChunkCap` warning now reports a lower bound of 101 chunks rather than counting the entire page. Keyword search still covers the full body.
