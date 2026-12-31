---
'@mastra/core': patch
---

Fixed the in-memory storage letting a late write replace a workflow run that was deleted and started again under the same id.
