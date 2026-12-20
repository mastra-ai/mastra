---
'@mastra/libsql': patch
---

Added thread admission to the LibSQL memory store, as the Postgres store has it. Admitting a run records it as the thread's run in one write transaction, which holds the database's write lock, so it is atomic for every connection to the same database file or remote database. The store refuses a run whose execution was superseded or has settled, and a claim or close from an execution that lost its run. Durable agents whose memory is on a LibSQL database file or a remote LibSQL database now use it instead of the thread lease.
