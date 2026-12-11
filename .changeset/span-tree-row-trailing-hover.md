---
'@mastra/playground-ui': patch
---

Fixed the trailing cell of span tree rows (`renderTrailing` on `TraceSpanTree`, `renderRowTrailing` on `TracePanel.Spans`) sitting outside its row. Hovering or selecting a row now highlights its trailing cell too, and clicking the trailing cell selects that span.
