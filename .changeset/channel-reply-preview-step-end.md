---
'@mastra/core': patch
---

Fixed chat replies from evented agents showing twice or staying after a failed call when a run's steps run on more than one server.

- When another server posts a `reply_in_thread` reply, the streamed preview is now removed at the end of that step instead of at the end of the run, so a reply sent before a long job no longer shows twice for the whole job.
- When a run is aborted, errors or is stopped by a tripwire, the streamed preview of a reply that ran or failed on another server is now removed instead of being left in the thread as if it were sent.
