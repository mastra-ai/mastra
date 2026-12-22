---
'@mastra/server': patch
---

Fixed agent thread subscription streams leaking heartbeat timers and listeners when a client disconnects while the subscription is being established.
