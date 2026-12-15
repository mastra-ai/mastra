---
'@mastra/client-js': minor
---

Run queue entries from `runQueue()` now carry `id` and `source`. `source` is `'kickoff'` for a run a host such as Mastra Platform runs on its own runtime, and `'decision'` otherwise. `decisionId` is `null` for a kickoff, so key lists by `id`:

```ts
const queue = await client.getFactory(factoryProjectId).runQueue();
for (const run of queue.claimed) {
  console.log(run.id, run.source, run.decisionId ?? 'kickoff');
}
```
