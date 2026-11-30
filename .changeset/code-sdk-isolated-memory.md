---
'@mastra/code-sdk': minor
---

Added the `isolatedMemory` state. A thread with `isolatedMemory: true` starts with no memory from other threads: its observations and recall search stay inside the thread, and Knowledge (its tools, usage instructions and pinned pages) is off for it.
