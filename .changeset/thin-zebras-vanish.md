---
'@mastra/playground-ui': minor
---

Added `showGaps` to `MetricsLineChart`: a bucket with no value breaks the line and its fill instead of drawing straight across it, so a quiet hour no longer looks like data. A reading with a gap on both sides gets a dot so it stays visible. Off by default.

```tsx
<MetricsLineChart data={latencyByHour} series={percentileSeries} showGaps />
```
