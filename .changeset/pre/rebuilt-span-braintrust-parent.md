---
'@mastra/braintrust': patch
---

Fixed spans created under a workflow run rebuilt from another process being dropped. They now log as children of the row the other process logged, in one Braintrust trace.
