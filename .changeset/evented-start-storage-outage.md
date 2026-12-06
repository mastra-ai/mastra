---
'@mastra/core': patch
---

Fixed evented agent runs ending as failed while a worker still runs them, when the PubSub backend rejected the start and storage was unavailable at that moment. The process that started the run could not tell whether a worker had taken it, and still ended the run as failed for clients following the thread, while the worker went on and ended it a second time. Now that process leaves the run to the worker that took it, or to recovery, and `start()` of an evented workflow still rejects with the publish error.
