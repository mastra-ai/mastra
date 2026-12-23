---
'@mastra/core': patch
---

Fixed messages sent right after stopping a run being lost when thread leases are stored on a remote backend such as Redis. The message was delivered to the stopped run instead of starting a new one.
