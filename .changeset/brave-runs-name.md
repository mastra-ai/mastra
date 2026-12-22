---
'@mastra/core': patch
---

Fixed durable and evented agents ignoring the Mastra `idGenerator` for run IDs. `generate()` and `stream()` without a `runId` now name the run with your `idGenerator`, as regular agents already did.

```ts
const mastra = new Mastra({
  agents: { support: durableAgent },
  idGenerator: context => (context?.idType === 'run' ? `run-${crypto.randomUUID()}` : crypto.randomUUID()),
});

const { runId } = await durableAgent.generate('Hello'); // 'run-…'
```
