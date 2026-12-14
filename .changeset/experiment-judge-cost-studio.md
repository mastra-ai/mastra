---
'@mastra/react': patch
'@mastra/playground-ui': patch
'mastra': patch
---

Studio now shows what an experiment's LLM judges cost, as a separate **Judge cost** figure on the experiment page and on the compare page. **Total cost** still shows only the target's own cost.

`useExperimentsItemUsage` returns the judges' totals next to the experiment totals:

```ts
const { data } = useExperimentsItemUsage({ experiments, supportsMetrics });
data[experimentId]?.summary; // the target's own tokens and cost
data[experimentId]?.judge; // the LLM judges' tokens and cost
```
