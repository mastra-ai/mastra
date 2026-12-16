---
'@mastra/react': patch
'mastra': patch
---

Opening an experiment that finished more than a minute ago now loads its usage with one request. Before, an experiment without an LLM judge sent five requests over about ten seconds, waiting for judge usage that never comes. Pass `completedAt` with each experiment to get this in your own app:

```ts
useExperimentsItemUsage({
  experiments: [{ id: experiment.id, status: experiment.status, completedAt: experiment.completedAt ?? undefined }],
  supportsMetrics,
});
```
