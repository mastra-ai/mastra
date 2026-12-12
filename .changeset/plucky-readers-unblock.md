---
'@mastra/redis-streams': patch
---

Unsubscribing an idle Redis Streams subscription no longer waits out the reader's blocking read.

`RedisStreamsPubSub` used to close the reader with a graceful `QUIT`, which Redis only answers once the reader's in-flight `XREADGROUP ... BLOCK` returns, so each unsubscribe could take up to `blockMs` (1s by default). It now cancels that read with `CLIENT UNBLOCK` before closing, while entries an already-issued read returns are still delivered. The cancel attempt is skipped while a connection is reconnecting and is bounded, so an unsubscribe during a Redis outage is never held up by it. If `CLIENT UNBLOCK` is not permitted (for example by ACL rules), unsubscribe falls back to the previous wait.
