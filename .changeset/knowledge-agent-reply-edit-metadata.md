---
'@mastra/core': patch
---

Agent item edits preserve the timestamp from the current record rather than a stale preflight read. The append tool schema now declares the existing timestamp syntax requirement.
