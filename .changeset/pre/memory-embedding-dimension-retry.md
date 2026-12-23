---
'@mastra/core': patch
---

Fixed one failed embedder call disabling semantic recall until restart. `Memory` cached a failed embedding dimension probe, so every later call returned the same error. A failed probe is now retried on the next call; a successful one is still cached.
