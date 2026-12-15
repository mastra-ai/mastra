---
'@mastra/core': minor
---

**Background tasks count crashes apart from tool errors.** A task now has two budgets: `maxRetries` for errors its tool throws, and the new `maxDeliveryAttempts` (default 5) for attempts lost when a worker crashes or its lease lapses. Losing a worker no longer spends a retry, and each retry starts with fresh deliveries. Set `maxDeliveryAttempts: 1` to stop a lost attempt from running again; a tool that must run at most once also needs `maxRetries: 0`, because a retry after a tool error runs it again.

```ts
const mastra = new Mastra({
  backgroundTasks: { enabled: true, maxDeliveryAttempts: 3 },
});

const sendEmail = createTool({
  id: 'send-email',
  // Runs at most once: no retry after an error, no second run after a crash.
  background: { enabled: true, maxRetries: 0, maxDeliveryAttempts: 1 },
  // ...
});
```

**A task without retries runs again after a crash.** A task with `maxRetries: 0`, the default, used to fail with `Worker process terminated before task completed` when its worker crashed. It now runs again on another worker, up to `maxDeliveryAttempts` times. Set `maxDeliveryAttempts: 1` to keep the old behavior. Tasks created before upgrading keep their old budget. A crash still spends one of their retries.

**Shutdown hands running tasks to the next worker.** A graceful shutdown hands back every running task that can run again, whatever its `maxRetries`, without spending either budget. Only a task with no delivery left, such as one with `maxDeliveryAttempts: 1`, fails on shutdown, and so does a task whose tool is running the answer to `resume()`: the answer isn't stored, so the next worker would ask the same question again. A worker crash in that window fails the task too.

**Lost tasks are taken over with a backoff.** After a lease lapses, a task waits 1 second before another worker takes it over, doubling with each delivery it already lost, up to 30 seconds, so a task that crashes workers doesn't take them down back to back.
