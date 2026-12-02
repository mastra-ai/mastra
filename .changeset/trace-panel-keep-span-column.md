---
'@mastra/playground-ui': minor
---

`TracePanel.Body` takes `keepSpan` to keep its right column open while no span is selected, for a `span` slot that has something of its own to show then (e.g. a Messages tab beside the span's details). `TracesDataList.NameCell` takes `wrap` to put a long name on a second line instead of cutting it off.

```tsx
<TracePanel.Body side={review} main={spans} span={<MessagesOrSpan />} keepSpan />
<TracesDataList.NameCell name={row.name} parentSpanId={row.parentSpanId} wrap />
```

Both default off; existing hosts see no change.
