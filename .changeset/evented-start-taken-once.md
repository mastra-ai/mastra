---
'@mastra/core': patch
---

Fixed evented workflow runs ending as failed while a worker still runs them. A PubSub backend such as Redis Streams can store a start event and still report the publish as failed. Before, `start()` then rejected and saved the run as failed, while the worker that got the event ran it anyway. Now, when a worker already took the start, `start()` waits for the run's result as for any dispatched run, and `startAsync()` resolves with the run's `runId` instead of rejecting. A worker drops a start whose run was already saved as failed or canceled.

A duplicate delivery of a start no longer runs the run again once it is past its start.

An evented run now has the status `pending` from `start()` until a worker takes it, then `running`. Runs of durable agents that stay `pending` because the process that started them stopped are recovered by `recoverActiveRuns()`.

Both guarantees need a storage adapter that updates workflow runs atomically, such as `@mastra/pg` and `@mastra/libsql`. With Redis, Valkey, Elasticsearch, and other adapters without atomic workflow updates, the run can still end as failed while a worker runs it, and a duplicate start runs the run again.
