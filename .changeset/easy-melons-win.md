---
'@mastra/playground-ui': patch
---

Fixed the trace panel header skeleton: it now has the same parts, heights and spacing as the loaded metadata row (entity, status badge, divider, stats), so the row keeps its height and layout when a trace finishes loading.

`TracePanel.MetaSkeleton` takes a `usage` flag to also hold the token and cost stats, for hosts that pass `usage` to `TracePanel.Stats`:

```tsx
<TracePanel.MetaSkeleton usage={Boolean(usage)} />
```
