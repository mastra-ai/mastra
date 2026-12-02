---
'@mastra/playground-ui': minor
---

`TracePanel` and `TracesExplorer.Panel` take `keepSpan` to keep `TracePanel.Body`'s right column open while no span is selected, for a `span` slot that has something of its own to show then (e.g. a Messages tab beside the span's details). `TracesExplorer.Panel` then opens the drawer at the width it uses for an open span, so the spans and the right column both fit.

```tsx
<TracesExplorer.Panel spans={spans} keepSpan>
  <TracesExplorer.PanelFrame body={<TracePanel.Body main={spanTree} span={<MessagesOrSpan />} />} />
</TracesExplorer.Panel>
```

`TracesDataList.NameCell` takes `wrap` to put a long name on a second line instead of cutting it off.

```tsx
<TracesDataList.NameCell name={row.name} parentSpanId={row.parentSpanId} wrap />
```

Both default off; existing hosts see no change.
