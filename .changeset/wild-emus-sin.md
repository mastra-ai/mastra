---
'@mastra/core': patch
---

Changed how an agent resumes a suspended run on a thread.

- If a durable resume cannot register the run on the thread, the resume now fails with that error before the run continues. Before, the run continued without the registration. The run stays suspended, sessions following the thread keep showing it as waiting, and you can resume it again.
- When your pubsub is shared between processes (for example Redis), resuming a durable run now checks the thread lease with the pubsub's lease backend before the run continues. If the backend fails, or another run holds the thread, the resume is refused and the run stays suspended. A pubsub used by a single process is not affected.
- Resuming a suspended run whose thread lease had lapsed, on a durable or a regular agent, now gives up when the lease backend does not answer within two lease TTLs (30 seconds by default), and the resume fails. Before, it waited indefinitely.
