---
'@mastra/react': minor
'@mastra/playground-ui': minor
'mastra': patch
---

Studio now shows what an experiment's LLM judges cost, as a separate **Judge cost** figure on the experiment page and on the compare page. The target's own cost is now named after the target, such as **Agent cost** or **Workflow cost**, so it no longer reads as a total that includes the judges.

`useExperimentsItemUsage` returns the judges' totals next to the experiment totals:

```ts
const { data } = useExperimentsItemUsage({ experiments, supportsMetrics });
data[experimentId]?.summary; // the target's own tokens and cost
data[experimentId]?.judge; // the LLM judges' tokens and cost
```
