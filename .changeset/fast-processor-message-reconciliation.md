---
'@mastra/core': patch
---

Sped up processors that return a message array on long message histories. Finding which messages a processor removed now uses a set of the returned message IDs, so the history is no longer scanned once for every previous message. Message removal and ordering are unchanged. Fixes [#32265](https://github.com/mastra-ai/mastra/issues/32265).
