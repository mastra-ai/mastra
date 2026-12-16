---
'@mastra/client-js': minor
---

Run queue entries from `runQueue()` now carry an `id`. `decisionId` is `null` for a run a host such as Mastra Platform runs on its own runtime, so key lists by `id`:

```ts
const queue = await client.getFactory(factoryProjectId).runQueue();
for (const run of queue.claimed) {
  console.log(run.id, run.decisionId ?? 'run by the host');
}
```
