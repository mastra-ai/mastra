---
'@mastra/core': minor
'@mastra/server': minor
'@mastra/client-js': minor
'mastra': patch
'@mastra/playground-ui': patch
---

Added an `agent-controller` experiment target. Each dataset item runs as a message in a new session of a registered agent controller. Agents that read the live controller context, such as Mastra Code's `code-agent`, can now run in experiments. Before, they failed with `getState is not a function`.

```ts
await dataset.startExperiment({
  targetType: 'agent-controller',
  targetId: 'code',
  agentModel: 'anthropic/claude-sonnet-5-5',
  scorers: [scorer],
});
```

`POST /datasets/:datasetId/experiments/:experimentId/items/:itemId/run` now accepts `agentModel`. With RBAC on, `agent-controller` targets need the `agent-controller:execute` permission.
