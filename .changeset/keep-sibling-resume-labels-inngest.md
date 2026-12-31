---
'@mastra/inngest': patch
---

Fixed resume labels being cleared on Inngest when one of several suspended steps is resumed. Steps still waiting in a `.parallel()` or `.branch()` block now keep their labels, so resuming them by label delivers the data to the right step. Previously that data could be dropped without an error. Labels are also kept when the block is inside a nested workflow.
