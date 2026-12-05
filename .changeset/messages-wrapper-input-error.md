---
'@mastra/core': patch
---

Passing `{ messages: [...] }` to `agent.generate()` or `agent.stream()` now throws a clear error telling you to pass the messages array directly, instead of a confusing missing-content error.
