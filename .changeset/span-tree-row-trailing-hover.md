---
'@mastra/playground-ui': patch
---

Fixed the trailing cell of span tree rows (`renderTrailing` on `TraceSpanTree`, `renderRowTrailing` on `TracePanel.Spans`) sitting outside its row. Hovering or selecting a row now highlights its trailing cell too, and clicking the trailing cell selects that span.

Added `renderTrailing` to `TraceSpanTimeline`, so the timeline can show a cell at the end of each row, after the bar. `TracePanel.Spans` now passes `renderRowTrailing` to both layouts, so the cell no longer disappears when the reader switches to the timeline.

```tsx
<TracePanel.Spans renderRowTrailing={({ span }) => <Cost span={span} />} />
```
