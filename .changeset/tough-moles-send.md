---
'@mastra/playground-ui': patch
---

Fixed the loading spinner in buttons: it now sits centered, and it is sized to the label (16px at every button size) instead of growing with the icon, matching the spinner in ProgressStatus. A spinner passed as a button's icon gets the same size and centering.
