---
'@mastra/playground-ui': patch
---

Fixed the Factory moves chart drawing two stays at once. A stay too short to see keeps a minimum width, and the next stay's bar now starts where it ends, so the link between them sits at the handover instead of under the short bar. A stay that has only just started no longer sits under the end of the one before it. The chart also no longer draws a focus outline: with keyboard focus, the selected stay's lane lights up and its tooltip shows beside it.
