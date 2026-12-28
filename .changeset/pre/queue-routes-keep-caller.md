---
'@mastra/server': patch
---

Fixed the `queue-message` and `queue-signal` agent routes dropping the caller's request context when the request names a `runId`. The queued message's turn now runs as the caller. The thread messages route also no longer returns a message that is still queued when it's requested by ID.
