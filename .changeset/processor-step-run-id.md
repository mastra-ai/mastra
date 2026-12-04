---
'@mastra/core': patch
---

Input processors and tools can now tell which agent run they belong to, on regular and durable agent runs alike (including evented workers).

- `processInputStep` now receives `runId` on every step of regular and durable runs. Only legacy (AI SDK v4) model runs passed it before.
- Tools called by an agent get `context.agent.runId`.

Both match the `runId` the run stamps on its output, so a processor or tool can tie what it records to the run.

```ts
const report = createTool({
  id: 'report',
  inputSchema: z.object({ status: z.string() }),
  execute: async ({ status }, context) => {
    await saveReport({ status, runId: context.agent?.runId }); // new
  },
});

const agent = new Agent({
  // ...
  tools: { report },
  inputProcessors: [
    {
      id: 'log-run',
      processInputStep: ({ runId, stepNumber }) => {
        console.log(runId, stepNumber); // previously runId was undefined
      },
    },
  ],
});
```
