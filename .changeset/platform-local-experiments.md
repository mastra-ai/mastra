---
'@mastra/platform': minor
---

`dataset.startExperiment()` and `dataset.startExperimentAsync()` now work on Mastra Platform datasets. Before, they threw and you had to loop over items with `createExperiment`, `submitExperimentResult` and `finalizeExperiment` yourself.

The target runs on your machine with core's experiment runner (concurrency, timeouts, retries, scorers), and the experiment is saved on the Platform: it's created when the run starts, each item's result and scores upload as the item finishes, and it's finalized at the end. Pass an agent registered in your `Mastra` as `target`, or an inline `task`. A managed agent from `project.getAgent()` works as a target too, so each item runs on the Platform and is scored locally.

```ts
const support = await project.getAgent('agent_123');
const mastra = new Mastra({ agents: { support } });

const dataset = await project.datasets.get({ id: 'ds_123' });
const summary = await dataset.startExperiment({ target: support, scorers: [accuracy], maxConcurrency: 5 });

console.log(`${summary.succeededCount}/${summary.totalItems} succeeded`, summary.experimentId);
```

The experiment is finalized when the run ends, even when some uploads failed: as `failed` when the run failed (a `beforeAll` that throws, a cancelled `signal`, every item failing, or 3 uploads failing in a row), otherwise as `completed`. A Platform on an older core records `completed` either way. A failed upload doesn't stop the run: the item gets `persistenceError`, counts in `summary.persistenceFailures`, and shows as skipped on the Platform. Scores the Platform may be missing are listed in `scoreFailures`. String `targetType`/`targetId` targets aren't supported; start those runs from the Platform UI.

Dataset requests now retry rate limits (429) with backoff, and retry server errors and dropped connections for calls that are safe to repeat, such as reads, result submissions and finalizing. Managed agents also return scorer data (`returnScorerData`), so scorers see the run's input and reply as they do for a local agent.
