---
'@mastra/memory': patch
---

`Memory` now updates thread metadata through its storage's atomic update when `@mastra/core` batches state signal tracking. With `@mastra/pg` the tracking of a model step is merged into the latest thread metadata under a row lock, so concurrent writers from other processes keep their changes. The tracking save no longer re-applies a string `metadata.workingMemory` to the resource on this path. Older `@mastra/core` versions do not call the new method.
