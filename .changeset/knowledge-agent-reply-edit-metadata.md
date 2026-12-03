---
'@mastra/core': patch
---

Refuse agent replies to deleted replies before resolving their live root. Agent item edits preserve the timestamp and parent from the current record rather than a stale preflight read. The append tool schema now declares the existing timestamp syntax requirement.
