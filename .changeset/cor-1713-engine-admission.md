---
'@mastra/core': patch
---

Added the execution engine rules for thread admission: which memory store admits a durable agent's runs to their threads, how an admitted run waits for, takes over or recovers the thread's run, and the plain engine's answer that its runs take the thread lease. Agents do not call these yet, so nothing changes for them.
