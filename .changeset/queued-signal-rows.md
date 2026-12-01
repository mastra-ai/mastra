---
'@mastra/core': patch
'@mastra/pg': patch
'@mastra/libsql': patch
---

Storage adapters can now hold a pending signal as "queued": it waits until the run currently serving the thread ends, instead of being taken by that run. `enqueuePendingSignal({ message, queued: true })` stores a queued row while the thread has a signal run (a pending row otherwise). Closing that run, or replacing it with a different run, turns its queued rows into pending rows for the next run. Adapters advertise support with `supportsQueuedSignals`; in-memory, PostgreSQL and LibSQL support it.
