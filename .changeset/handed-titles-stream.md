---
'@mastra/core': patch
---

Fixed durable agents not streaming the generated thread title as a `data-thread-title` chunk when a process other than the one that started a `stream()` run finished it.
