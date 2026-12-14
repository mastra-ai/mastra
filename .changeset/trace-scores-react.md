---
'@mastra/react': minor
---

Added `useTraceScores()` to `@mastra/react/hooks/scores`: a trace's scores whichever of its spans they were saved on, polled like `useTraceSpanScores()`. Fixes [#32336](https://github.com/mastra-ai/mastra/issues/32336).

```tsx
const { data } = useTraceScores({ traceId, page });
```
