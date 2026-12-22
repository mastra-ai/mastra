---
'@mastra/core': patch
---

Added the execution engine rules for thread admission: which memory store admits a durable agent's runs to their threads (including memory given as a function, resolved with the run's request context), how a run waits for, takes over or recovers the thread's current run, that read-only runs are not admitted, and that a follow-up is admitted only while the stored message it answers still waits. The plain engine answers that its runs take the thread lease. Agents do not call these rules yet, so nothing changes for them.
