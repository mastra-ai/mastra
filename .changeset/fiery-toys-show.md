---
'@mastra/memory': patch
---

Observational memory's per-step save now appears as a `memory: save` span under `memory: recall`, and `memory: recall` records how long each of its phases took (save, thread reads, record refresh, building context, and more) in its metadata, so slow recalls can be broken down in traces.

```ts
const trace = await mastraClient.getTrace(traceId);
const recall = trace.spans.find(span => span.name === 'memory: recall');
console.log(recall?.metadata?.phasesMs); // milliseconds per phase, keyed by phase name
```
