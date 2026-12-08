---
'@mastra/core': patch
---

Fixed evented agent runs ending as failed while a worker still runs them, when the PubSub backend rejected the start and storage was unavailable at that moment. The process that started the run could not tell whether a worker had taken it, and still ended the run as failed for clients following the thread, while the worker went on and ended it a second time. Now that process retries until storage tells whether a worker took the run. When a worker took it, the worker ends it and `start()` waits for its result. When no worker took it, the run ends as failed once.

If storage gives no answer for longer than a run's lease, the process that started the run still ends it as failed without knowing whether a worker runs it, as before this change.
