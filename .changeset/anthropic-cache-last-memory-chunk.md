---
'@mastra/code-sdk': patch
---

Anthropic now reads back the observation chunks a memory update leaves unchanged. Mastra Code marks the last observation chunk for caching, so the next request reads the older chunks from the cache along with the instructions and tools, instead of only up to the mark before memory. A request still carries at most four cache marks, counting the slot automatic caching takes when request-level `cacheControl` is set.
