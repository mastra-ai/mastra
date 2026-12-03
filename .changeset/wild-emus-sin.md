---
'@mastra/core': patch
---

Changed how a durable agent resumes a run on a thread.

- If the resume cannot register the run on the thread, the resume now fails with that error and the error appears on the run's stream, as it already did when starting a run. Before, the run continued without the registration. The run stays suspended, so you can resume it again.
- When your pubsub is shared between processes (for example Redis), resuming a suspended run now checks the thread lease with the pubsub's lease backend before the run continues. If the backend fails, or another run holds the thread, the resume is refused and the run stays suspended. A pubsub used by a single process is not affected.
