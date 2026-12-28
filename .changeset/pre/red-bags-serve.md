---
"@mastra/temporal": minor
---

Added tracing for Temporal workflows. When observability is configured, a run now records one trace with the workflow run, each step, and the agent and tool calls made inside steps. Nested workflows and resumed runs are part of the same trace. The run result includes `traceId` and `spanId`, and steps receive `tracingContext`.

```ts
const run = await mastra.getWorkflow('incrementWorkflow').createRun();
const result = await run.start({
  inputData: { value: 5 },
  tracingOptions: { metadata: { tenantId: 'tenant-1' } },
});

console.log(result.traceId);
```
