---
'@mastra/playground-ui': patch
---

Fixed the Factory moves chart drawing two stays at once. A stay too short to see keeps a minimum width, and the next stay's bar now starts where it ends, so the link between them sits at the handover instead of under the short bar. A chart with many quick moves stays inside its box and on one time scale: long stays keep their share of the width, and the time in the tooltip and on the axis always matches the stay under the pointer.

The chart no longer draws a focus outline. For as long as it has keyboard focus, a solid line marks the selected stay's start, apart from the dashed line that follows the pointer. The line stays while the pointer moves over the chart or clicks it, and when you tab in with the pointer resting on the chart.
