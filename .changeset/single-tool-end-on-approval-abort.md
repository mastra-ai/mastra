---
'@mastra/core': patch
---

Fixed `session.abort()` emitting `tool_end` twice for a tool call waiting on approval. Aborting now emits a single denied `tool_end`, the same as an explicit decline. Fixes [#33171](https://github.com/mastra-ai/mastra/issues/33171).
