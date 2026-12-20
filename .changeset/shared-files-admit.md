---
'@mastra/libsql': patch
---

Improved the LibSQL memory store so it can admit one run at a time per thread in a single write transaction, as the Postgres store does. The check covers runs in other processes that share the same database file or remote database, and it rejects stale or superseded runs. Admitting a run also takes the stored messages it starts with, so a cancel can no longer remove a message that a run has already started on. Durable agents whose memory is on a LibSQL file or a remote LibSQL database now use it instead of the thread lease, so a turn sent from another process waits for the thread's running turn and then sees its reply.
