---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Fixed Knowledge imports that slowed down or timed out when pages have a type or properties. One such page made Core save its whole batch one item at a time. These pages are now saved in the same batched write as plain pages. The speedup needs both the updated `@mastra/core` and the updated store package; with only one of them, imports save as before.
