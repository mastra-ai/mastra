---
'@mastra/playground-ui': patch
---

The timing, token and cost figures in the trace panel's summary row now open their tooltips below them, so the tooltips no longer cover the panel's title and actions. `DataPanel.Meta` takes a new `tooltipSide` prop to pick where its tooltip opens (`top` by default).
