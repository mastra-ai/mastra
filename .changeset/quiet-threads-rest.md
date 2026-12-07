---
'@mastra/core': patch
---

Evented `AgentController` runs read their thread from storage once when a server first restores the run's session, where they read it before every step. In a run with one tool call that removes 22 thread reads.

Deleting a session's current thread still stops its run. A thread row removed another way, such as a direct `memory.deleteThread` call, no longer ends an evented run at its next step.
