---
"@mastra/temporal": minor
---

Added spans for `.parallel()`, `.branch()`, `.foreach()`, loops, and sleeps to the trace of a Temporal workflow run. Their steps and condition checks are now recorded under them, as the default workflow engine does. Each of these spans adds two activities to the run.

```ts
const workflow = createWorkflow({ id: 'order' }).parallel([charge, reserve]).sleep(1000).commit();
```

The trace of a run now has this shape. Before, both steps were directly under the run span and the sleep had no span.

```text
workflow run: 'order'
├─ parallel: '2 branches'
│  ├─ workflow step: 'charge'
│  └─ workflow step: 'reserve'
└─ sleep: 1000ms
```
