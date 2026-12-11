---
'@mastra/factory': patch
---

Factory now passes the session's thread ID, the ID in the session's URL, to the sandbox provider when it creates or reconnects a session sandbox, so providers can tag the sandbox with it.
