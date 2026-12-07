---
'@mastra/core': patch
---

Evented `AgentController` runs read their thread from storage once when a server first restores the run's session, where they read it before every step. In a run with one tool call that removes 22 thread reads. This applies with a pubsub that delivers across processes, such as Redis Streams, and a workflows store that supports run fencing, such as Postgres. Other setups still read the thread before every step.

Deleting a session's current thread still stops its run. A thread row removed another way, such as a direct `memory.deleteThread` call, no longer ends an evented run at its next step.
