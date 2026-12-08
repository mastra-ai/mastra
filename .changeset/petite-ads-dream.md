---
'@mastra/memory': patch
---

Fixed `memory.recall()` ignoring the `include` option. Messages named in `include`, with the context requested around them, now come back next to the page, including messages a branch thread inherits. Included messages from other threads are left out.
